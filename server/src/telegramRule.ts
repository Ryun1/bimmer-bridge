import { readFileSync } from "node:fs";
import { DEFAULT_TELEGRAMS_PATH, findDuplicateKey, findNonIntegerLiteral } from "./policy.js";

/**
 * TypeScript port of the agent's telegram rule (reference/engine/Core/TelegramRule.cs),
 * evaluated as docs/api.md "Telegram rule" says, steps 1 to 7. Same step order, same reasons,
 * same strict file validation; policy/cases/telegram-cases.json checks both. A file that fails to
 * load or validate refuses every telegram (reason `rule_unavailable`).
 */

/** The only `version` this port implements (the agent's SupportedVersion). */
export const SUPPORTED_VERSION = 2;

export const REASON_UNAVAILABLE = "rule_unavailable";
export const REASON_NO_CONCEPT = "no_concept";
export const REASON_UNKNOWN_CONCEPT = "unknown_concept";
export const REASON_DS2 = "ds2";
export const REASON_MALFORMED = "malformed";
export const REASON_ADAPTER = "adapter";
export const REASON_SERVICE = "service";
export const REASON_AMBIGUOUS = "ambiguous";

export const CONCEPT_DS2 = 0x0006;
export const CONCEPT_KWP2000_BMW = 0x010c;
export const CONCEPT_KWP2000_STAR = 0x010d;
export const CONCEPT_BMW_FAST = 0x010f;
export const CONCEPT_DCAN = 0x0110;

const TESTER = 0xf1;
const SESSION_SERVICE = 0x10;
const MAX_DEPTH = 8;

const TOP_KEYS = ["version", "readServices", "defaultSession", "adapterReads", "exact"];
const EXACT_KEYS = ["address", "data", "note"];

export interface TelegramVerdict {
  allowed: boolean;
  reason: string | null;
}

class RuleFormatError extends Error {}

const ALLOW: TelegramVerdict = { allowed: true, reason: null };
const refuse = (reason: string): TelegramVerdict => ({ allowed: false, reason });

/** Space-separated hex bytes ("82 12 F1", any case) to bytes; null for anything else. */
export function parseHex(text: string | null | undefined): Uint8Array | null {
  if (text === null || text === undefined) return null;
  const parts = text.split(" ").filter((p) => p !== "");
  const out = new Uint8Array(parts.length);
  for (const [i, p] of parts.entries()) {
    if (!/^[0-9A-Fa-f]{2}$/.test(p)) return null;
    out[i] = parseInt(p, 16);
  }
  return out;
}

const isUpperHexByte = (s: string): boolean => /^[0-9A-F]{2}$/.test(s);

function hasLoneSurrogate(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff) {
      const n = s.charCodeAt(i + 1);
      if (n >= 0xdc00 && n <= 0xdfff) i++;
      else return true;
    } else if (c >= 0xdc00 && c <= 0xdfff) {
      return true;
    }
  }
  return false;
}

/** True when any string value or object key of a parsed document holds a lone surrogate (a JSON escape such as "\\ud800"). */
function hasEscapedLoneSurrogate(v: unknown): boolean {
  if (typeof v === "string") return hasLoneSurrogate(v);
  if (typeof v !== "object" || v === null) return false;
  if (Array.isArray(v)) return v.some(hasEscapedLoneSurrogate);
  return Object.entries(v).some(([k, x]) => hasLoneSurrogate(k) || hasEscapedLoneSurrogate(x));
}

function depthOf(v: unknown): number {
  if (typeof v !== "object" || v === null) return 0;
  let max = 0;
  for (const c of Array.isArray(v) ? v : Object.values(v)) max = Math.max(max, depthOf(c));
  return max + 1;
}

function obj(el: unknown, where: string, keys: string[]): Record<string, unknown> {
  if (typeof el !== "object" || el === null || Array.isArray(el)) throw new RuleFormatError(`${where} must be an object`);
  const o = el as Record<string, unknown>;
  for (const k of Object.keys(o)) {
    if (!keys.includes(k)) throw new RuleFormatError(`${where} has an unknown key '${k}'; this bridge does not understand it`);
  }
  for (const k of keys) {
    if (!Object.hasOwn(o, k)) throw new RuleFormatError(`${where} is missing '${k}'`);
  }
  return o;
}

function byte(el: unknown, where: string): number {
  if (typeof el !== "string" || !isUpperHexByte(el)) {
    throw new RuleFormatError(`${where} must be one byte as two upper-case hex digits, such as "1A"`);
  }
  return parseInt(el, 16);
}

function byteArray(el: unknown, where: string): number[] {
  if (!Array.isArray(el)) throw new RuleFormatError(`${where} must be an array of bytes`);
  return el.map((x) => byte(x, where + " entry"));
}

function bytes(el: unknown, where: string): Uint8Array {
  const parts = typeof el === "string" ? el.split(" ") : null;
  if (parts === null || parts.some((p) => !isUpperHexByte(p))) {
    throw new RuleFormatError(`${where} must be bytes as two upper-case hex digits separated by single spaces, such as "30 91 01 01"`);
  }
  return Uint8Array.from(parts.map((p) => parseInt(p, 16)));
}

const sameBytes = (a: Uint8Array, b: Uint8Array): boolean => a.length === b.length && a.every((x, i) => x === b[i]);

/**
 * The data bytes of a well-formed frame: byte 0 addressing 10 or 11, source F1, a non-zero
 * length, and the frame ending with the data or one checksum byte after it; with `prefix`, the
 * frame need only hold all the data and may run on past it.
 */
function tryData(frame: Uint8Array, fastFraming: boolean, prefix: boolean): Uint8Array | null {
  if (frame.length < 3 || (frame[0]! & 0x80) === 0 || frame[2] !== TESTER) return null;
  let length: number;
  let start: number;
  if (!fastFraming) {
    if (frame.length < 4) return null;
    length = frame[3]!;
    start = 4;
  } else if ((frame[0]! & 0x3f) !== 0) {
    length = frame[0]! & 0x3f;
    start = 3;
  } else if (frame.length < 4) {
    return null;
  } else if (frame[3] !== 0) {
    length = frame[3]!;
    start = 4;
  } else {
    if (frame.length < 6) return null;
    length = (frame[4]! << 8) | frame[5]!;
    start = 6;
  }
  const end = start + length;
  const fits = prefix ? frame.length >= end : frame.length === end || frame.length === end + 1;
  if (length === 0 || !fits) return null;
  return frame.subarray(start, end);
}

export class TelegramRule {
  private readonly readServices = new Set<number>();
  private readonly adapterReads = new Set<number>();
  private readonly exact: { address: number; data: Uint8Array }[] = [];
  private defaultSession = 0;

  /** Why the rule is unusable; null when it loaded. */
  readonly loadError: string | null;
  /** The file's `version`; null when it did not load. */
  readonly version: number | null;

  private constructor(loadError: string | null, version: number | null) {
    this.loadError = loadError;
    this.version = version;
  }

  /** Parses and validates telegrams JSON. Never throws. */
  static parse(json: string): TelegramRule {
    if (hasLoneSurrogate(json)) {
      return new TelegramRule("telegrams.json: it has text that is not valid Unicode (a lone surrogate)", null);
    }
    let root: unknown;
    try {
      root = JSON.parse(json);
    } catch (e) {
      return new TelegramRule(`telegrams.json is not valid JSON: ${(e as Error).message}`, null);
    }
    try {
      if (hasEscapedLoneSurrogate(root)) throw new RuleFormatError("it has text that is not valid Unicode (a lone surrogate)");
      if (depthOf(root) > MAX_DEPTH) throw new RuleFormatError("it is nested too deeply");
      const dup = findDuplicateKey(json);
      if (dup !== null) throw new RuleFormatError(`it has a duplicate key '${dup}'`);
      if (findNonIntegerLiteral(json) !== null) throw new RuleFormatError("version must be a positive integer");
      return TelegramRule.build(root);
    } catch (e) {
      if (e instanceof RuleFormatError) return new TelegramRule(`telegrams.json: ${e.message}`, null);
      throw e;
    }
  }

  /** Loads the rule from a file (default policy/telegrams.json); an unreadable file does not load. */
  static load(path: string = DEFAULT_TELEGRAMS_PATH): TelegramRule {
    let text: string;
    try {
      text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(readFileSync(path));
    } catch (e) {
      return new TelegramRule(`telegrams.json cannot be read: ${(e as Error).message}`, null);
    }
    return TelegramRule.parse(text);
  }

  private static build(root: unknown): TelegramRule {
    const top = obj(root, "the file", TOP_KEYS);
    const v = top.version;
    if (typeof v !== "number" || !Number.isInteger(v) || v < 1 || v > 2147483647) {
      throw new RuleFormatError("version must be a positive integer");
    }
    if (v !== SUPPORTED_VERSION) {
      throw new RuleFormatError(`version ${v} is not supported; this bridge implements version ${SUPPORTED_VERSION}`);
    }
    const rule = new TelegramRule(null, v);
    const hex = (b: number): string => b.toString(16).toUpperCase().padStart(2, "0");
    for (const b of byteArray(top.readServices, "readServices")) {
      if (b === 0x10 || b === 0x30 || b === 0x31) {
        throw new RuleFormatError(`readServices must not list ${hex(b)}: it is never a read by service`);
      }
      if (rule.readServices.has(b)) throw new RuleFormatError(`readServices lists ${hex(b)} twice`);
      rule.readServices.add(b);
    }
    rule.defaultSession = byte(top.defaultSession, "defaultSession");
    for (const b of byteArray(top.adapterReads, "adapterReads")) {
      if (rule.adapterReads.has(b)) throw new RuleFormatError(`adapterReads lists ${hex(b)} twice`);
      rule.adapterReads.add(b);
    }
    if (!Array.isArray(top.exact)) throw new RuleFormatError("exact must be an array");
    for (const [i, entryEl] of top.exact.entries()) {
      const where = `exact[${i}]`;
      const entry = obj(entryEl, where, EXACT_KEYS);
      const address = byte(entry.address, where + ".address");
      const data = bytes(entry.data, where + ".data");
      if (typeof entry.note !== "string" || entry.note.trim() === "") {
        throw new RuleFormatError(`${where}.note must say what the telegram is and who reviewed it`);
      }
      if (rule.exact.some((e) => e.address === address && sameBytes(e.data, data))) {
        throw new RuleFormatError(`${where} is listed twice`);
      }
      rule.exact.push({ address, data });
    }
    return rule;
  }

  /** The reviewed exact telegrams (address byte and data bytes), copied. */
  exactEntries(): { address: number; data: Uint8Array }[] {
    return this.exact.map((e) => ({ address: e.address, data: e.data.slice() }));
  }

  /** Judges one telegram as sent, under the concept last set for the interface (null when none was set). */
  evaluate(concept: number | null, frame: Uint8Array): TelegramVerdict {
    if (this.loadError !== null) return refuse(REASON_UNAVAILABLE);

    // 1. Concept. KWP2000 BMW is refused: the interface sends telegrams of its own under it.
    let fastFraming: boolean;
    if (concept === null) return refuse(REASON_NO_CONCEPT);
    if (concept === CONCEPT_BMW_FAST || concept === CONCEPT_DCAN) fastFraming = true;
    else if (concept === CONCEPT_KWP2000_STAR) fastFraming = false;
    else if (concept === CONCEPT_DS2) return refuse(REASON_DS2);
    else return refuse(REASON_UNKNOWN_CONCEPT);

    // 2. Frame.
    const data = tryData(frame, fastFraming, false);
    if (data === null) return refuse(REASON_MALFORMED);
    const refusal = this.judge(frame, data);
    if (refusal !== null) return refuse(refusal);

    // 7. Both framings: the other reading of the same bytes must not be something refused.
    const other = tryData(frame, !fastFraming, true);
    if (other !== null && this.judge(frame, other) !== null) return refuse(REASON_AMBIGUOUS);
    return ALLOW;
  }

  /** Steps 3 to 6 on one reading of the frame: null when allowed, else the reason. */
  private judge(frame: Uint8Array, data: Uint8Array): string | null {
    const target = frame[1]!;
    const service = data[0]!;
    // 3. Adapter: the cable itself.
    if (target === TESTER) return this.adapterReads.has(service) ? null : REASON_ADAPTER;
    // 4. Read services, and the default session exactly.
    if (this.readServices.has(service)) return null;
    if (data.length === 2 && service === SESSION_SERVICE && data[1] === this.defaultSession) return null;
    // 5. Exact, reviewed telegrams.
    for (const e of this.exact) {
      if (e.address === target && sameBytes(e.data, data)) return null;
    }
    // 6.
    return REASON_SERVICE;
  }
}
