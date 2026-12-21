import { z } from "zod";
import { parseHex, REASON_UNAVAILABLE, type TelegramRule } from "./telegramRule.js";

/**
 * The Mac's second, independent check of a native job: the engine lists every frame libkline
 * logged for the request (`sent`, docs/api.md "Methods and their results"), and each is judged here with
 * the Mac's own port of the telegram rule (telegramRule.ts), which shares no code with the
 * engine's frame gate. Pure: no I/O. Anything the Mac cannot judge is a finding, never a pass.
 */

/** Spaced hex of the engine's largest frame (0x800 bytes): two digits a byte, one space between. */
const MAX_HEX = 3 * 0x800 - 1;

/** Strict: a key the Mac does not know could change what the record means, so it is unreadable. */
export const SentLogSchema = z.object({
  live: z.boolean(),
  complete: z.boolean(),
  frames: z
    .array(
      z.object({
        concept: z.number().int().min(0).max(0xffffffff).nullable(),
        hex: z.string().max(MAX_HEX),
        status: z.enum(["sent", "failed", "cancelled"]),
      })
      .strict(),
    )
    .max(4096),
}).strict();
export type SentLog = z.infer<typeof SentLogSchema>;

export type SentFinding =
  /** The rule refuses this frame (`index` in the record). */
  | { kind: "refused"; index: number; concept: number | null; frame: Uint8Array; reason: string }
  /** No `sent` in the answer, or the record says it is not complete. */
  | { kind: "no_record" | "incomplete" }
  /** The record, or a frame in it, cannot be read. */
  | { kind: "unreadable"; detail: string };

const DETAIL_MAX = 200;

/** One line of at most DETAIL_MAX characters, control characters as spaces. */
function clean(s: string): string {
  // eslint-disable-next-line no-control-regex
  const t = s.replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ").trim();
  return t.length > DETAIL_MAX ? `${t.slice(0, DETAIL_MAX - 1)}…` : t;
}

function firstIssue(error: z.ZodError): string {
  const issue = error.issues[0];
  if (issue === undefined) return "it does not match the contract";
  const where = issue.path.length > 0 ? `${issue.path.join(".")}: ` : "";
  return clean(`${where}${issue.message}`) || "it does not match the contract";
}

/**
 * Judges what the engine says it sent for one job or jobs request, ok or not. Null when every
 * frame is allowed and the record is whole; otherwise the first finding, in this order: no
 * record, a record that cannot be read, an incomplete record, then each frame in turn (unreadable
 * or refused). A whole record that lists no frame is no finding, live or not: libkline logs every
 * frame before it is written, and `complete` says the engine copied that log whole, so an empty
 * list is a true "nothing was written" (a job that only reads the cable's lines, as UTILITY
 * STATUS_ZUENDUNG does, opens the cable and writes no frame). A rule that did not load refuses
 * every frame (`rule_unavailable`).
 */
export function judgeSent(rule: TelegramRule, sent: unknown): SentFinding | null {
  if (sent === undefined) return { kind: "no_record" };
  const parsed = SentLogSchema.safeParse(sent);
  if (!parsed.success) return { kind: "unreadable", detail: firstIssue(parsed.error) };
  const log = parsed.data;
  if (!log.complete) return { kind: "incomplete" };
  for (const [index, f] of log.frames.entries()) {
    const bytes = parseHex(f.hex);
    if (bytes === null) return { kind: "unreadable", detail: `frame ${index} is not spaced hex bytes` };
    if (bytes.length === 0) return { kind: "unreadable", detail: `frame ${index} is empty` };
    const verdict = rule.evaluate(f.concept, bytes);
    if (!verdict.allowed) return { kind: "refused", index, concept: f.concept, frame: bytes, reason: verdict.reason ?? REASON_UNAVAILABLE };
  }
  return null;
}

/**
 * For the audit line: the bytes of every frame a record lists as `sent`, in order, and how many
 * it lists as `failed` or `cancelled`; null when the record cannot be read (judgeSent then
 * reports it). Nothing here is written anywhere.
 */
export function sentFrames(sent: unknown): { sent: Uint8Array[]; failed: number } | null {
  const parsed = SentLogSchema.safeParse(sent);
  if (!parsed.success) return null;
  const out: { sent: Uint8Array[]; failed: number } = { sent: [], failed: 0 };
  for (const f of parsed.data.frames) {
    const bytes = parseHex(f.hex);
    // As judgeSent: a frame that is not spaced hex, or empty, cannot be read, so neither can the count.
    if (bytes === null || bytes.length === 0) return null;
    if (f.status === "sent") out.sent.push(bytes);
    else out.failed++;
  }
  return out;
}

/** Adds one frame to the audit line's hash: its 2-byte big-endian length, then its bytes, so frame boundaries count. */
export function framesDigest(hash: { update(b: Uint8Array): unknown }, frame: Uint8Array): void {
  hash.update(Uint8Array.from([(frame.length >> 8) & 0xff, frame.length & 0xff]));
  hash.update(frame);
}
