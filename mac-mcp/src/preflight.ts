// Pre-flight telegram check: judges a job's code on the Mac, with the TS port of the agent's
// telegram rule, before the job is sent. The agent's gate refuses a non-read telegram and then
// refuses everything until it restarts, so a job it would refuse is better never sent
// (docs/history/specs/2026-12-03-addendum-n8-n15.md, 1.3).

import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { dirname } from "node:path";
import { BridgeError, cleanText } from "./errors.js";
import { analyseJob, type SentTelegram } from "./sgbdCode.js";
import { CONCEPT_BMW_FAST, type TelegramRule } from "./telegramRule.js";

export type Verdict = "clear" | "would_latch" | "not_checked";

export interface JobResultInfo {
  name: string;
  comment: string;
}

export interface PreflightVerdict {
  verdict: Verdict;
  detail: string;
  /** The SGBD variant whose code was judged; "" when no code was read. */
  variant: string;
  /** The job's results (name and description), as the file describes them; empty when no code was read. */
  results: JobResultInfo[];
}

export interface DescribedJob {
  /** Base64 of the job's code; null when the agent did not return it (older than 0.9.0). */
  code: string | null;
  variant: string;
  results: JobResultInfo[];
}

export interface PreflightDeps {
  /** The job read from its SGBD file; null when the file could not be read (a group name, no such job). */
  describe: (ecu: string, job: string) => Promise<DescribedJob | null>;
  /** The variant of the newest stored read of this name; null when none. */
  storedVariant: (ecu: string) => string | null;
  rule: TelegramRule;
  /** `<dataDir>/preflight-cache.json`; null stores nothing on disk. */
  cachePath: string | null;
  /** Agent version and telegrams.json hash: a cache saved under another stamp is dropped. */
  stamp: string;
  log: (m: string) => void;
}

const TESTER = 0xf1;
/** Target used for an unknown address besides the reviewed ones: the DME, any ordinary ECU. */
const ANY_ECU = 0x12;

const hex = (b: number) => b.toString(16).toUpperCase().padStart(2, "0");

/** Where the service byte sits in the request: the first of 3, 4, 6 that holds it, known. */
function serviceAt(t: SentTelegram): number {
  for (const p of [3, 4, 6]) if (t.bytes[p] === t.service && t.known[p]) return p;
  return 3;
}

/** "$30 01 (InputOutputControlByLocalIdentifier)": the service and the byte after it when known. */
function describeSend(t: SentTelegram): string {
  const at = serviceAt(t);
  const next = at + 1 < t.bytes.length && t.known[at + 1] ? ` ${hex(t.bytes[at + 1]!)}` : "";
  return `$${hex(t.service)}${next} (${t.name})`;
}

type SendVerdict = "clear" | "would_latch" | "unknown_bytes";

/**
 * One exact send under the rule, as BMW-FAST. A target of 00 or one the replay could not follow
 * is a wildcard: any reviewed address, or an ordinary ECU. Other bytes the replay could not
 * follow are wildcards too, filled every way that could pass: from the stale value, with one
 * value throughout (0-255), or from a reviewed entry's data. If any fill passes the verdict is
 * `unknown_bytes` (not proven either way); if none does, `would_latch`.
 */
function judgeSend(rule: TelegramRule, t: SentTelegram): SendVerdict {
  const entries = rule.exactEntries();
  const n = t.bytes.length;
  const wildTarget = !t.known[1] || t.bytes[1] === 0;
  const targets = wildTarget ? [...new Set([ANY_ECU, ...entries.map((e) => e.address)])] : [t.bytes[1]!];

  const build = (target: number, fill: (i: number) => number): Uint8Array => {
    const f = Uint8Array.from(t.bytes);
    f[1] = target;
    if (!t.known[2]) f[2] = TESTER;
    for (let i = 3; i < n; i++) if (!t.known[i]) f[i] = fill(i) & 0xff;
    // A length byte the replay could not follow is whatever the frame needs.
    if ((f[0]! & 0x3f) === 0 && n > 3 && !t.known[3]) f[3] = (n - 4) & 0xff;
    return f;
  };
  const passes = (fill: (i: number) => number, only?: number[]) =>
    (only ?? targets).some((target) => rule.evaluate(CONCEPT_BMW_FAST, build(target, fill)).allowed);

  if (!t.known.slice(3).some((k) => !k) && t.known[2]) {
    // Every byte but perhaps the target is known: compared exactly.
    if (!passes((i) => t.bytes[i]!)) return "would_latch";
    return t.known[1] ? "clear" : "unknown_bytes";
  }
  if (passes((i) => t.bytes[i]!)) return "unknown_bytes";
  for (let v = 0; v < 256; v++) if (passes(() => v)) return "unknown_bytes";
  for (const e of entries) {
    for (const start of [3, 4, 6]) {
      const fill = (i: number) => (i - start >= 0 && i - start < e.data.length ? e.data[i - start]! : t.bytes[i]!);
      if (passes(fill, wildTarget ? [e.address] : undefined)) return "unknown_bytes";
    }
  }
  return "would_latch";
}

/**
 * The verdict on a job's code (spec 1.3, "Precision rules"). Jumps are not followed, so every
 * send in the code counts, whatever the arguments. `clear` only when every send was read whole
 * and the rule allows each.
 */
export function judgeCode(rule: TelegramRule, code: Buffer): { verdict: Verdict; detail: string } {
  if (rule.loadError !== null) return { verdict: "not_checked", detail: `the Mac's telegram rule did not load (${rule.loadError})` };
  const a = analyseJob(code);
  let unproven = a.unresolved;
  let firstUnknown: SentTelegram | undefined;
  let checked = 0;
  for (const t of a.sent) {
    if (!t.exact) {
      unproven++;
      continue;
    }
    const v = judgeSend(rule, t);
    if (v === "would_latch") return { verdict: "would_latch", detail: `sends ${describeSend(t)}; the telegram gate refuses it` };
    if (v === "unknown_bytes") firstUnknown ??= t;
    else checked++;
  }
  const unread = (k: number) => `${k} send${k === 1 ? "" : "s"} could not be read`;
  if (firstUnknown !== undefined) {
    const rest = unproven > 0 ? `; ${unread(unproven)}` : "";
    return { verdict: "not_checked", detail: `sends ${describeSend(firstUnknown)} with bytes set only when it runs; the telegram gate may refuse it${rest}` };
  }
  if (unproven > 0) return { verdict: "not_checked", detail: unread(unproven) };
  return { verdict: "clear", detail: `${checked} request${checked === 1 ? "" : "s"} checked; the telegram gate allows each` };
}

const VERDICTS: readonly string[] = ["clear", "would_latch", "not_checked"];

function isVerdict(v: unknown): v is PreflightVerdict {
  if (typeof v !== "object" || v === null) return false;
  const o = v as Record<string, unknown>;
  return (
    typeof o.verdict === "string" &&
    VERDICTS.includes(o.verdict) &&
    typeof o.detail === "string" &&
    typeof o.variant === "string" &&
    Array.isArray(o.results) &&
    o.results.every((r) => typeof r === "object" && r !== null && typeof (r as JobResultInfo).name === "string" && typeof (r as JobResultInfo).comment === "string")
  );
}

const keyOf = (ecu: string, job: string) => `${ecu}:${job}`.toUpperCase();

/**
 * Pre-flight verdicts per `ECU:JOB`, cached in memory and in `cachePath` (dropped when the stamp
 * changes). A verdict on code that could not be read is kept in memory only, and only while the
 * stored variant for the name stays the same.
 */
export class Preflight {
  private readonly entries = new Map<string, PreflightVerdict>();
  private readonly misses = new Map<string, { variant: string | null; verdict: PreflightVerdict }>();

  private readonly deps: PreflightDeps;

  constructor(deps: PreflightDeps) {
    this.deps = deps;
    this.load();
  }

  /** The verdict on one job, reading its code from the agent when it is not cached. Never throws. */
  async check(ecu: string, job: string): Promise<PreflightVerdict> {
    const key = keyOf(ecu, job);
    const cached = this.entries.get(key);
    if (cached) return cached;
    const stored = this.storedVariant(ecu);
    const miss = this.misses.get(key);
    if (miss && miss.variant === stored) return miss.verdict;

    let described = await this.describe(ecu, job);
    if ((described === null || described.code === null) && stored !== null && stored.toUpperCase() !== ecu.toUpperCase()) {
      described = await this.describe(stored, job);
    }
    if (described === null || described.code === null) {
      const verdict: PreflightVerdict = {
        verdict: "not_checked",
        detail: "the job's code could not be read from its SGBD file, and no stored read names its variant",
        variant: "",
        results: [],
      };
      this.misses.set(key, { variant: stored, verdict });
      return verdict;
    }
    const judged = judgeCode(this.deps.rule, Buffer.from(described.code, "base64"));
    const verdict: PreflightVerdict = { ...judged, variant: described.variant, results: described.results };
    this.entries.set(key, verdict);
    this.misses.delete(key);
    this.save();
    return verdict;
  }

  /** The cached verdict on one job, without reading anything; undefined when not cached. */
  peek(ecu: string, job: string): PreflightVerdict | undefined {
    const key = keyOf(ecu, job);
    const cached = this.entries.get(key);
    if (cached) return cached;
    const miss = this.misses.get(key);
    return miss && miss.variant === this.storedVariant(ecu) ? miss.verdict : undefined;
  }

  private storedVariant(ecu: string): string | null {
    try {
      return this.deps.storedVariant(ecu);
    } catch (e) {
      this.deps.log(`warning: pre-flight could not read the stored variant of ${cleanText(ecu, 80)} (${(e as Error).message}).`);
      return null;
    }
  }

  private async describe(ecu: string, job: string): Promise<DescribedJob | null> {
    try {
      return await this.deps.describe(ecu, job);
    } catch (e) {
      this.deps.log(`warning: pre-flight could not read ${cleanText(ecu, 80)} ${cleanText(job, 80)} from its SGBD file (${(e as Error).message}).`);
      return null;
    }
  }

  private load(): void {
    const path = this.deps.cachePath;
    if (path === null) return;
    let text: string;
    try {
      text = readFileSync(path, "utf8");
    } catch (e) {
      this.deps.log(`pre-flight: ${path} could not be read (${(e as Error).message}); starting with an empty cache.`);
      return;
    }
    let file: unknown;
    try {
      file = JSON.parse(text);
    } catch (e) {
      this.deps.log(`pre-flight: ${path} is not valid JSON (${(e as Error).message}); starting with an empty cache.`);
      return;
    }
    const f = file as { stamp?: unknown; entries?: unknown };
    if (typeof file !== "object" || file === null || typeof f.entries !== "object" || f.entries === null || Array.isArray(f.entries)) {
      this.deps.log(`pre-flight: ${path} is not a pre-flight cache; starting with an empty cache.`);
      return;
    }
    if (f.stamp !== this.deps.stamp) {
      this.deps.log(`pre-flight: ${path} was saved for another agent or telegram rule; starting with an empty cache.`);
      return;
    }
    for (const [k, v] of Object.entries(f.entries as Record<string, unknown>)) {
      if (isVerdict(v)) this.entries.set(k.toUpperCase(), { verdict: v.verdict, detail: v.detail, variant: v.variant, results: v.results.map((r) => ({ name: r.name, comment: r.comment })) });
    }
  }

  private save(): void {
    const path = this.deps.cachePath;
    if (path === null) return;
    const file = { stamp: this.deps.stamp, entries: Object.fromEntries(this.entries) };
    try {
      mkdirSync(dirname(path), { recursive: true });
      // Per write, so two server processes never rename each other's half-written file.
      const tmp = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
      writeFileSync(tmp, JSON.stringify(file, null, 2) + "\n", "utf8");
      renameSync(tmp, path);
    } catch (e) {
      this.deps.log(`warning: pre-flight could not save ${path} (${(e as Error).message}); verdicts are kept for this run only.`);
    }
  }
}

/** The refusal for jobs the pre-flight found would latch the agent's gate; it names every one. Nothing was sent. */
export function wouldLatchError(items: { ecu: string; job: string; detail: string }[]): BridgeError {
  const what = items.map((i) => `${cleanText(i.ecu, 80)} ${cleanText(i.job, 80)} ${i.detail}`).join("; ");
  return new BridgeError(
    "job_would_latch",
    `not sent: ${what}. The agent's telegram gate would refuse this request and latch until restart.`,
  );
}
