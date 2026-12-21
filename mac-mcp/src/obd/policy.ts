import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { BridgeError, cleanText } from "../errors.js";

/**
 * The OBD reader's read-only line policy (policy/obd.json), the gate every line passes before it
 * is written to the reader, and the builder that makes those lines from numbers. Rules: the
 * transport spike's §4 (docs/history/spikes/2026-12-05-obd-reader-and-transport.md); every case in
 * policy/cases/obd-cases.json is a test. Default deny: anything the file does not list is refused.
 */

const HEX2 = /^[0-9A-F]{2}$/;
const Hex2 = z.string().regex(HEX2, "must be two upper-case hex digits");

const ServiceRule = z.strictObject({
  name: z.string().min(1),
  /** "any": one PID byte; "none": nothing after the service; a list: one of these PID bytes. */
  pid: z.union([z.literal("any"), z.literal("none"), z.array(Hex2).min(1)]),
  /** The one frame byte that must follow the PID (service 02's freeze frame). */
  frame: Hex2.optional(),
  /** Whether one response-count digit 1–F may end the line. */
  responseCount: z.boolean(),
});

const ObdPolicySchema = z
  .strictObject({
    version: z.literal(1),
    comment: z.string().optional(),
    at: z.strictObject({
      exact: z.array(z.string().regex(/^AT[0-9A-Z@]+$/, "must be an upper-case AT command")),
      timeout: z
        .strictObject({ prefix: z.string().regex(/^AT[0-9A-Z]+$/), min: Hex2, max: Hex2, note: z.string().optional() })
        .refine((t) => parseInt(t.min, 16) <= parseInt(t.max, 16), "min must not be above max"),
    }),
    st: z.strictObject({
      exact: z.array(z.string().regex(/^ST[0-9A-Z]+$/, "must be an upper-case ST command")),
      note: z.string().optional(),
    }),
    services: z.record(Hex2, ServiceRule),
    refused: z.record(Hex2, z.string().min(1)),
  })
  .refine((p) => Object.keys(p.services).every((s) => !(s in p.refused)), "a service is both allowed and refused");

/** The parsed policy/obd.json. */
export type ObdPolicy = z.infer<typeof ObdPolicySchema>;
export type ServiceRule = z.infer<typeof ServiceRule>;

/** policy/obd.json at the repo root: three levels above src/obd/ and dist/obd/ (the staged install keeps that shape). */
export function defaultObdPolicyPath(): string {
  return fileURLToPath(new URL("../../../policy/obd.json", import.meta.url));
}

function obdPolicyUnavailable(reason: string): BridgeError {
  return new BridgeError(
    "policy_unavailable",
    `The OBD reader's policy file could not be loaded on this Mac (${cleanText(reason, 200)}), so nothing is sent to the reader. ` +
      "The user needs to restore a valid policy/obd.json in the bimmer-bridge repo and restart the MCP server (restart Claude).",
  );
}

/** Reads and validates policy/obd.json; throws `policy_unavailable` on a missing or malformed file. */
export function loadObdPolicy(path: string): ObdPolicy {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch (e) {
    throw obdPolicyUnavailable(e instanceof Error ? e.message : String(e));
  }
  const parsed = ObdPolicySchema.safeParse(raw);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    throw obdPolicyUnavailable(first ? `${first.path.join(".") || "(root)"}: ${first.message}` : "invalid");
  }
  return parsed.data;
}

export type LineRefusal =
  | "empty"
  | "malformed"
  | "service_refused"
  | "service_not_listed"
  | "pid_not_listed"
  | "shape"
  | "at_not_listed"
  | "st_not_listed";

export type LineVerdict = { allowed: true } | { allowed: false; reason: LineRefusal };

const ALLOW: LineVerdict = { allowed: true };
const refuse = (reason: LineRefusal): LineVerdict => ({ allowed: false, reason });

/**
 * Judges the exact line the transport is about to write (no CR: the transport adds it). Upper
 * case, digits and `@` only; anything else, including a space or a CR inside, is malformed.
 */
export function judgeLine(p: ObdPolicy, line: string): LineVerdict {
  if (line === "") return refuse("empty");
  if (!/^[0-9A-Z@]+$/.test(line)) return refuse("malformed");
  if (line.startsWith("AT")) return judgeAt(p, line);
  if (line.startsWith("ST")) return p.st.exact.includes(line) ? ALLOW : refuse("st_not_listed");
  if (line.length < 2 || !/^[0-9A-F]+$/.test(line)) return refuse("malformed");

  const service = line.slice(0, 2);
  if (Object.hasOwn(p.refused, service)) return refuse("service_refused");
  const rule = Object.hasOwn(p.services, service) ? p.services[service] : undefined;
  if (!rule) return refuse("service_not_listed");
  return judgeTail(rule, line.slice(2));
}

function judgeAt(p: ObdPolicy, line: string): LineVerdict {
  if (p.at.exact.includes(line)) return ALLOW;
  const t = p.at.timeout;
  if (line.startsWith(t.prefix)) {
    const v = line.slice(t.prefix.length);
    if (HEX2.test(v) && parseInt(v, 16) >= parseInt(t.min, 16) && parseInt(v, 16) <= parseInt(t.max, 16)) return ALLOW;
  }
  return refuse("at_not_listed");
}

/** What follows the service byte: PID, frame and response count, each as the rule says. */
function judgeTail(rule: ServiceRule, tail: string): LineVerdict {
  let rest = tail;
  if (rule.pid !== "none") {
    if (rest.length < 2) return refuse("shape");
    const pid = rest.slice(0, 2);
    if (Array.isArray(rule.pid) && !rule.pid.includes(pid)) return refuse("pid_not_listed");
    rest = rest.slice(2);
    if (rule.frame !== undefined) {
      if (rest.slice(0, 2) !== rule.frame) return refuse("shape");
      rest = rest.slice(2);
    }
  }
  if (rest === "") return ALLOW;
  if (rule.responseCount && /^[1-9A-F]$/.test(rest)) return ALLOW;
  return refuse("shape");
}

/** What a tool asks for, as numbers: tools never pass a line. */
export interface ObdRequest {
  service: number;
  pid?: number;
  frame?: number;
  responses?: number;
}

const isByte = (n: unknown): n is number => Number.isInteger(n) && (n as number) >= 0 && (n as number) <= 0xff;
const hex = (n: number, digits: number) => n.toString(16).toUpperCase().padStart(digits, "0");

/** Builds the line for a request from range-checked integers, then runs it through `judgeLine`. */
export function buildRequest(p: ObdPolicy, r: ObdRequest): { line: string } | { refused: LineRefusal } {
  if (!isByte(r.service)) return { refused: "shape" };
  const service = hex(r.service, 2);
  if (Object.hasOwn(p.refused, service)) return { refused: "service_refused" };
  const rule = Object.hasOwn(p.services, service) ? p.services[service] : undefined;
  if (!rule) return { refused: "service_not_listed" };

  let line = service;
  if (rule.pid === "none") {
    if (r.pid !== undefined || r.frame !== undefined) return { refused: "shape" };
  } else {
    if (!isByte(r.pid)) return { refused: "shape" };
    line += hex(r.pid, 2);
    if (rule.frame !== undefined) {
      if (!isByte(r.frame)) return { refused: "shape" };
      line += hex(r.frame, 2);
    } else if (r.frame !== undefined) return { refused: "shape" };
  }
  if (r.responses !== undefined) {
    if (!rule.responseCount || !Number.isInteger(r.responses) || r.responses < 1 || r.responses > 0xf) return { refused: "shape" };
    line += hex(r.responses, 1);
  }

  const v = judgeLine(p, line);
  return v.allowed ? { line } : { refused: v.reason };
}
