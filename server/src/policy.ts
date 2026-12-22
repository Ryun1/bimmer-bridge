import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { BridgeError, cleanText } from "./errors.js";
import { CP1252_HIGH } from "./formatCommon.js";

/**
 * The EDIABAS job policy (policy/policy.json), evaluated exactly as docs/api.md "Job policy"
 * steps 1–7. The Mac runs it before any request leaves, so a refused job never reaches the engine.
 * The description screen is the engine's job; the Mac only reports `screen: true` (it still
 * validates `descriptionScreen`, so both sides accept the same files).
 */

/** policy/policy.json at the repo root: two levels above both src/ and dist/. */
export const DEFAULT_POLICY_PATH = fileURLToPath(new URL("../../policy/policy.json", import.meta.url));

/**
 * policy/deny-reasons.json: why each deny.ecuJobs entry is refused (Mac only; the agent never
 * reads it and it never changes a verdict). Not part of policy.json, whose parsers reject unknown keys.
 */
export const DEFAULT_DENY_REASONS_PATH = fileURLToPath(new URL("../../policy/deny-reasons.json", import.meta.url));

/**
 * Reasons keyed `ECU:JOB` (upper-case) or `*:JOB` (every ECU). A missing or malformed file logs
 * to stderr and yields no reasons: refusals then carry the generic text, and the policy still loads.
 */
export function loadDenyReasons(path: string = DEFAULT_DENY_REASONS_PATH, read: (p: string) => string | Buffer = (p) => readFileSync(p)): Map<string, string> {
  const out = new Map<string, string>();
  try {
    const raw: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.from(read(path))));
    const parsed = z.strictObject({ comment: z.string().optional(), reasons: z.record(z.string().min(1), z.string().min(1)) }).parse(raw);
    for (const [k, v] of Object.entries(parsed.reasons)) out.set(k.toUpperCase(), v);
  } catch (e) {
    process.stderr.write(`[bimmer-bridge] ${path} could not be read (${e instanceof Error ? e.message : String(e)}); refusals carry no reasons\n`);
    out.clear();
  }
  return out;
}

/**
 * policy/telegrams.json, the telegram rule the engine's frame gate is built from. The Mac compares
 * the file's SHA-256 with the gate's list before every ediabas_* tool, and bridge_health shows both.
 */
export const DEFAULT_TELEGRAMS_PATH = fileURLToPath(new URL("../../policy/telegrams.json", import.meta.url));

/** Lower-case hex SHA-256 of a file's bytes; null when it cannot be read. */
export function fileSha256(path: string = DEFAULT_TELEGRAMS_PATH, read: (p: string) => string | Buffer = (p) => readFileSync(p)): string | null {
  try {
    return createHash("sha256").update(Buffer.from(read(path))).digest("hex");
  } catch {
    return null;
  }
}

// As strict as the agent's parser (JobPolicy.cs), checked by policy/cases/policy-parse-cases.json:
// unknown keys, duplicate keys, empty names and out-of-range numbers make the policy invalid,
// so the Mac never silently ignores a rule the agent would refuse to load.
const INT32_MAX = 2147483647;
const Names = z.array(z.string().min(1));
/**
 * Upper-case names (allow and deny lists, restricted ECU keys). Evaluation compares them with
 * the upper-cased ECU and job as written, so anything else could never match. Unchanged by
 * upper-casing and no lower-case letter (ß has no single upper-case form): the agent applies
 * the same two tests.
 */
const isUpper = (s: string) => s === s.toUpperCase() && !/\p{Ll}/u.test(s);
const UpperName = z.string().min(1).refine(isUpper, "must be upper-case");
const UpperNames = z.array(UpperName);
/**
 * allow.patterns: compiled here by JavaScript and in the VM by .NET. The dialects differ on
 * escapes (\d, \w, \p{..}, \_) and on non-ASCII, and agree without them.
 */
const Patterns = z.array(
  z.string().min(1).refine((s) => !/[\\\u0080-\uffff]/.test(s), "must not contain a backslash or a non-ASCII character"),
);
/** Lower-case, non-empty and each listed once (descriptionScreen.ignore). */
const LowerNames = z
  .array(z.string().min(1).refine((s) => s === s.toLowerCase(), "must be lower-case"))
  .refine((a) => new Set(a).size === a.length, "must not list an entry twice");

/**
 * allow.byteArgs (version 8): `{ ECU: { JOB: length } }`, upper-case names, each ECU with at
 * least one job, each length 1 to 1024. That every pair is on its ECU's restrictedEcus list is
 * checked in parsePolicy.
 */
const BYTE_ARGS_MAX = 1024;
const ByteArgs = z.record(
  UpperName,
  z.record(UpperName, z.number().int().min(1).max(BYTE_ARGS_MAX)).refine((jobs) => Object.keys(jobs).length > 0, "must name at least one job"),
);

const PolicySchema = z.strictObject({
  version: z.number().int().min(1).max(INT32_MAX),
  /** What the last changes to the file were (1 to 300 characters); bridge_health prints it. */
  revision: z.string().min(1).max(300).optional(),
  namePattern: z.string().min(1),
  maxArgLength: z.number().int().nonnegative().max(INT32_MAX),
  allow: z.strictObject({
    globalExact: UpperNames,
    patterns: Patterns,
    restrictedEcus: z.record(UpperName, UpperNames),
    byteArgs: ByteArgs.optional(),
  }),
  deny: z.strictObject({ substrings: UpperNames, tokens: UpperNames, ecuJobs: z.record(UpperName, UpperNames) }),
  descriptionScreen: z.strictObject({ terms: Names.min(1), ignore: LowerNames }),
});

/**
 * The first key that appears twice in one object of `text`, else null. `JSON.parse` keeps the
 * last of duplicate keys; the agent refuses them. `text` must already be valid JSON.
 */
export function findDuplicateKey(text: string): string | null {
  // One entry per open object (its keys so far) or array (null).
  const stack: (Set<string> | null)[] = [];
  let expectKey = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '"') {
      let j = i + 1;
      while (text[j] !== '"') j += text[j] === "\\" ? 2 : 1;
      const top = stack[stack.length - 1];
      if (expectKey && top) {
        const key = JSON.parse(text.slice(i, j + 1)) as string;
        if (top.has(key)) return key;
        top.add(key);
        expectKey = false;
      }
      i = j;
    } else if (ch === "{") {
      stack.push(new Set());
      expectKey = true;
    } else if (ch === "[") {
      stack.push(null);
      expectKey = false;
    } else if (ch === "}" || ch === "]") {
      stack.pop();
      expectKey = false;
    } else if (ch === ",") {
      expectKey = !!stack[stack.length - 1];
    }
  }
  return null;
}

/** Top-level keys whose value must be written as an integer literal: `JSON.parse` reads `3.0`
 * and `3e0` as 3, the agent refuses them. So must every length under `allow.byteArgs`. */
const INTEGER_KEYS = new Set(["version", "maxArgLength"]);

/** The key path of a number that must be an integer literal: `version`, `maxArgLength`, or `allow.byteArgs.<ECU>.<JOB>`. */
function mustBeInteger(path: (string | null)[]): boolean {
  if (path.length === 1) return INTEGER_KEYS.has(path[0]!);
  return path.length === 4 && path[0] === "allow" && path[1] === "byteArgs" && path[2] !== null && path[3] !== null;
}

/**
 * The first key (top-level, or `allow.byteArgs.<ECU>.<JOB>`) whose number must be and is not
 * written as a plain integer (`-?digits`), else null. `text` must already be valid JSON.
 */
export function findNonIntegerLiteral(text: string): string | null {
  // One entry per open object (the key being read, once seen) or array (always null).
  const stack: { object: boolean; key: string | null }[] = [];
  let expectKey = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '"') {
      let j = i + 1;
      while (text[j] !== '"') j += text[j] === "\\" ? 2 : 1;
      const top = stack[stack.length - 1];
      if (expectKey && top?.object) {
        top.key = JSON.parse(text.slice(i, j + 1)) as string;
        expectKey = false;
        const path = stack.map((s) => s.key);
        if (mustBeInteger(path)) {
          const m = /^\s*:\s*(-?[0-9][0-9.eE+-]*)/.exec(text.slice(j + 1));
          if (m && !/^-?(0|[1-9][0-9]*)$/.test(m[1]!)) return path.join(".");
        }
      }
      i = j;
    } else if (ch === "{" || ch === "[") {
      stack.push({ object: ch === "{", key: null });
      expectKey = ch === "{";
    } else if (ch === "}" || ch === "]") {
      stack.pop();
      expectKey = false;
    } else if (ch === ",") {
      expectKey = stack[stack.length - 1]?.object === true;
    }
  }
  return null;
}

/** A UTF-16 surrogate that is not half of a pair: the agent cannot read such a string. */
const LONE_SURROGATE = /[\uD800-\uDFFF]/u;

export interface Policy {
  version: number;
  /** policy.json `revision`: says what changed; never affects a verdict. */
  revision: string | null;
  maxArgLength: number;
  namePattern: RegExp;
  globalExact: Set<string>;
  patterns: RegExp[];
  restrictedEcus: Map<string, Set<string>>;
  /**
   * allow.byteArgs: the restricted-ECU jobs whose `args` may hold any non-zero Windows-1252
   * byte, by upper-case ECU, then job, to the most characters. Empty for a file without it.
   */
  byteArgs: Map<string, Map<string, number>>;
  denySubstrings: string[];
  denyTokens: string[];
  /** deny.ecuJobs: jobs refused on one ECU only (they send write services; tools/sgbd-sweep.ts). */
  denyEcuJobs: Map<string, Set<string>>;
  /** descriptionScreen.ignore: validated here, used only by the agent's screen. */
  screenIgnore: string[];
}

export interface Verdict {
  allowed: boolean;
  rule: string;
  /** The agent must screen the job's description before running it. */
  screen: boolean;
  /** Why a deny.ecuJob refusal applies (policy/deny-reasons.json); only set by PolicyGuard. */
  reason?: string;
}

export interface JobRequest {
  ecu: string;
  job: string;
  args?: string | undefined;
  results?: string | undefined;
}

/** Parse and compile a policy. Throws on anything malformed (the caller fails closed). */
export function parsePolicy(text: string): Policy {
  let loneSurrogate = false;
  const json: unknown = JSON.parse(text, (k: string, v: unknown) => {
    if (LONE_SURROGATE.test(k) || (typeof v === "string" && LONE_SURROGATE.test(v))) loneSurrogate = true;
    return v;
  });
  if (loneSurrogate) throw new Error("it has text that is not valid Unicode (a lone surrogate)");
  const duplicate = findDuplicateKey(text);
  if (duplicate !== null) throw new Error(`it has the key "${duplicate}" twice in one object`);
  const nonInteger = findNonIntegerLiteral(text);
  if (nonInteger !== null) throw new Error(`"${nonInteger}" must be written as a whole number`);
  const raw = PolicySchema.parse(json);
  const restrictedEcus = new Map(Object.entries(raw.allow.restrictedEcus).map(([k, v]) => [k, new Set(v)]));
  const byteArgs = new Map<string, Map<string, number>>();
  for (const [ecu, jobs] of Object.entries(raw.allow.byteArgs ?? {})) {
    const allowed = restrictedEcus.get(ecu);
    if (!allowed) throw new Error(`allow.byteArgs names "${ecu}", which is not a key of allow.restrictedEcus`);
    for (const job of Object.keys(jobs)) {
      if (!allowed.has(job)) throw new Error(`allow.byteArgs.${ecu} names "${job}", which is not in allow.restrictedEcus.${ecu}`);
    }
    byteArgs.set(ecu, new Map(Object.entries(jobs)));
  }
  const compile = (p: string) => new RegExp(p);
  return {
    version: raw.version,
    revision: raw.revision ?? null,
    maxArgLength: raw.maxArgLength,
    namePattern: compile(raw.namePattern),
    globalExact: new Set(raw.allow.globalExact),
    patterns: raw.allow.patterns.map(compile),
    restrictedEcus,
    byteArgs,
    denySubstrings: raw.deny.substrings,
    denyTokens: raw.deny.tokens,
    denyEcuJobs: new Map(Object.entries(raw.deny.ecuJobs).map(([k, v]) => [k, new Set(v)])),
    screenIgnore: raw.descriptionScreen.ignore,
  };
}

/** The whole string must match: a match that leaves a trailing newline (or anything) does not count. */
function fullMatch(re: RegExp, s: string): boolean {
  const m = re.exec(s);
  return m !== null && m.index === 0 && m[0].length === s.length;
}

function printableAscii(s: string, max: number): boolean {
  return s.length <= max && /^[ -~]*$/.test(s);
}

/**
 * At most `max` characters, each one Windows-1252 byte from 0x01 to 0xFF: U+0001-U+007F,
 * U+00A0-U+00FF, and CP1252_HIGH (bytes 0x80-0x9F; it holds no U+0080). Every such character is
 * one UTF-16 unit, so `length` counts characters; a surrogate is never one of them.
 */
export function win1252Bytes(s: string, max: number): boolean {
  if (s.length > max) return false;
  for (const ch of s) {
    const c = ch.charCodeAt(0);
    if (ch.length !== 1 || !((c >= 0x01 && c <= 0x7f) || (c >= 0xa0 && c <= 0xff) || CP1252_HIGH.includes(ch))) return false;
  }
  return true;
}

export function evaluate(policy: Policy, req: JobRequest): Verdict {
  const deny = (rule: string): Verdict => ({ allowed: false, rule, screen: false });

  // 1. Shape
  if (!fullMatch(policy.namePattern, req.ecu)) return deny("shape.ecu");
  if (!fullMatch(policy.namePattern, req.job)) return deny("shape.job");
  // allow.byteArgs: the exact (ECU, job) pair, upper-cased (both are ASCII by now), for `args` only.
  const byteMax = policy.byteArgs.get(req.ecu.toUpperCase())?.get(req.job.toUpperCase());
  if (req.args !== undefined && !(byteMax === undefined ? printableAscii(req.args, policy.maxArgLength) : win1252Bytes(req.args, byteMax))) return deny("shape.args");
  if (req.results !== undefined && !printableAscii(req.results, policy.maxArgLength)) return deny("shape.results");

  // 2. Upper-case (shape already limits names to what namePattern allows)
  const ecu = req.ecu.toUpperCase();
  const job = req.job.toUpperCase();

  // 3. Deny. Entries are upper-case (the parser refuses others) and compared as written, as the agent does.
  for (const s of policy.denySubstrings) if (job.includes(s)) return deny(`deny.substring:${s}`);
  const tokens = job.split("_").filter((t) => t.length > 0);
  for (const t of policy.denyTokens) if (tokens.includes(t)) return deny(`deny.token:${t}`);
  if (policy.denyEcuJobs.get(ecu)?.has(job)) return deny("deny.ecuJob");

  // 4. Restricted ECU: nothing else applies to it
  const restricted = policy.restrictedEcus.get(ecu);
  if (restricted) return restricted.has(job) ? { allowed: true, rule: "allow.ecu", screen: false } : deny("ecu_restricted");

  // 5–7
  if (policy.globalExact.has(job)) return { allowed: true, rule: "allow.global", screen: false };
  if (policy.patterns.some((p) => fullMatch(p, job))) return { allowed: true, rule: "allow.pattern", screen: true };
  return deny("default_deny");
}

/** Step 1 only, for `ediabas_describe`: the job name passes shape rules only. */
export function checkShape(policy: Policy, ecu: string, job?: string): string | null {
  if (!fullMatch(policy.namePattern, ecu)) return "shape.ecu";
  if (job !== undefined && !fullMatch(policy.namePattern, job)) return "shape.job";
  return null;
}

// ---------------------------------------------------------------------------

export function policyUnavailable(reason: string): BridgeError {
  return new BridgeError(
    "policy_unavailable",
    `The job policy file could not be loaded on this Mac (${cleanText(reason, 200)}), so every EDIABAS tool refuses and nothing was sent. ` +
      "The user needs to restore a valid policy/policy.json in the bimmer-bridge repo and restart the MCP server (restart Claude).",
  );
}

const RULE_MEANING: Record<string, string> = {
  "shape.ecu": "the ECU name has characters or a length the bridge does not accept",
  "shape.job": "the job name has characters or a length the bridge does not accept",
  "shape.args":
    "the arguments are too long or have a character the bridge does not accept: for a job listed in allow.byteArgs, up to that many characters, each a Windows-1252 byte 0x01-0xFF; for every other job, printable ASCII up to maxArgLength",
  "shape.results": "the result filter is too long or contains characters other than printable ASCII",
  ecu_restricted: "this ECU only allows a fixed list of jobs",
  default_deny: "the job is not on the read-only allow list",
  "deny.ecuJob": "this job on this ECU sends a write service despite its name",
};

function ruleMeaning(rule: string): string {
  if (RULE_MEANING[rule]) return RULE_MEANING[rule];
  if (rule.startsWith("deny.")) return "the job name marks it as something other than a read";
  return "refused by the job policy";
}

/** `job_not_allowed`, raised on the Mac. Says which rule refused it and not to look for another way. */
export function jobNotAllowed(ecu: string, job: string, rule: string, reason?: string): BridgeError {
  const e = new BridgeError(
    "job_not_allowed",
    `Refused by the job policy: ${cleanText(ecu, 80) || "(empty)"} ${cleanText(job, 80) || "(empty)"} (rule ${cleanText(rule, 80)}: ${reason ? cleanText(reason, 300) : ruleMeaning(rule)}). ` +
      "Nothing was sent. The bridge is read-only; do not look for another job, ECU or tool to do the same thing. Tell the user it was refused.",
  );
  e.rule = rule;
  return e;
}

/**
 * Holds the loaded policy, or the reason it could not be loaded. Loaded once; every check
 * fails closed with `policy_unavailable` when loading failed.
 */
export class PolicyGuard {
  private readonly policy: Policy | null;
  private readonly loadError: string | null;
  /** SHA-256 (lower-case hex) of the exact bytes parsed; null when nothing loaded from a file. */
  readonly sha256: string | null;
  private readonly reasons: Map<string, string>;

  private constructor(policy: Policy | null, loadError: string | null, sha256: string | null = null, reasons: Map<string, string> = new Map()) {
    this.reasons = reasons;
    this.policy = policy;
    this.loadError = loadError;
    this.sha256 = sha256;
  }

  static load(path: string = DEFAULT_POLICY_PATH, read: (p: string) => string | Buffer = (p) => readFileSync(p), reasonsPath: string = DEFAULT_DENY_REASONS_PATH): PolicyGuard {
    try {
      // Hash the bytes that are parsed, so the hash is of what this Mac enforces.
      const bytes = Buffer.from(read(path));
      const policy = parsePolicy(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
      return new PolicyGuard(policy, null, createHash("sha256").update(bytes).digest("hex"), loadDenyReasons(reasonsPath));
    } catch (e) {
      const reason = e instanceof z.ZodError ? "it does not have the expected fields" : e instanceof Error ? e.message : String(e);
      return new PolicyGuard(null, `${path}: ${reason}`);
    }
  }

  static fromPolicy(policy: Policy): PolicyGuard {
    return new PolicyGuard(policy, null);
  }

  /** Why `ecu job` is refused by deny.ecuJobs, from deny-reasons.json; undefined when none is recorded. */
  reason(ecu: string, job: string): string | undefined {
    const e = ecu.toUpperCase();
    const j = job.toUpperCase();
    return this.reasons.get(`${e}:${j}`) ?? this.reasons.get(`*:${j}`);
  }

  /** Version of the loaded policy, or null when it could not be loaded. */
  get version(): number | null {
    return this.policy?.version ?? null;
  }

  /** The loaded policy's `revision` text, or null when it has none or did not load. */
  get revision(): string | null {
    return this.policy?.revision ?? null;
  }

  get error(): string | null {
    return this.loadError;
  }

  /** Throws `policy_unavailable` unless the policy loaded. */
  require(): Policy {
    if (!this.policy) throw policyUnavailable(this.loadError ?? "unknown reason");
    return this.policy;
  }

  /** Full evaluation; throws `job_not_allowed` (or `policy_unavailable`). */
  check(req: JobRequest): Verdict {
    const v = evaluate(this.require(), req);
    if (!v.allowed) throw jobNotAllowed(req.ecu, req.job, v.rule, v.rule === "deny.ecuJob" ? this.reason(req.ecu, req.job) : undefined);
    return v;
  }

  /** Verdict without throwing on a refusal (still throws `policy_unavailable`). */
  evaluate(req: JobRequest): Verdict {
    const v = evaluate(this.require(), req);
    const reason = !v.allowed && v.rule === "deny.ecuJob" ? this.reason(req.ecu, req.job) : undefined;
    return reason === undefined ? v : { ...v, reason };
  }

  /** Shape-only check for describe; throws `job_not_allowed`. */
  checkShape(ecu: string, job?: string): void {
    const rule = checkShape(this.require(), ecu, job);
    if (rule) throw jobNotAllowed(ecu, job ?? "", rule);
  }
}

/** Throws `job_not_allowed` naming every refused item; nothing is sent then. */
export function checkAll(policy: PolicyGuard, items: readonly JobRequest[]): void {
  const refused: { ecu: string; job: string; rule: string; reason?: string | undefined }[] = [];
  for (const item of items) {
    const v = policy.evaluate(item);
    if (!v.allowed) refused.push({ ecu: item.ecu, job: item.job, rule: v.rule, reason: v.reason });
  }
  if (refused.length === 1) throw jobNotAllowed(refused[0]!.ecu, refused[0]!.job, refused[0]!.rule, refused[0]!.reason);
  if (refused.length > 1) {
    const list = refused.map((r) => `${cleanText(r.ecu, 80) || "(empty)"} ${cleanText(r.job, 80) || "(empty)"} (rule ${r.rule}${r.reason ? `: ${cleanText(r.reason, 300)}` : ""})`).join("; ");
    const e = new BridgeError(
      "job_not_allowed",
      `Refused by the job policy: ${list}. Nothing was sent. The bridge is read-only; do not look for another job, ECU or tool to do the same thing. Tell the user it was refused.`,
    );
    e.rule = refused[0]!.rule;
    throw e;
  }
}
