// Pre-flight telegram check: judges a job's code on the Mac, with the TS port of the agent's
// telegram rule, before the job is sent. The agent's gate refuses a non-read telegram and then
// refuses everything until it restarts, so a job it would refuse is better never sent
// (docs/history/specs/2026-12-03-addendum-n8-n15.md, 1.3).

import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { dirname, isAbsolute, join } from "node:path";
import type { SgbdFiles } from "./backend.js";
import { BridgeError, cleanText, toBridgeError } from "./errors.js";
import { ANALYSER_VERSION, analyseJob, type SentTelegram } from "./sgbdCode.js";
import type { SessionLog } from "./sessionLog.js";
import { CONCEPT_BMW_FAST, type TelegramRule } from "./telegramRule.js";
import { sgbdFileSha256 } from "./sgbdFile.js";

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
  /** The SGBD file the job was read from, as describe-file names it (`NVE_65.prg`); absent from a stub. */
  file?: string | undefined;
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
  /**
   * Native: the SHA-256 of an SGBD file in the engine's Ecu folder, or null when this Mac cannot
   * read it (sgbdFile.ts). A verdict is kept only with its file's hash, and stands only while the
   * file still has it. Absent on the VM, whose files the Mac cannot see.
   */
  fingerprint?: ((file: string) => string | null) | undefined;
  /**
   * Native: why no SGBD file can be read on this Mac at all (the engine's Ecu folder is not an
   * absolute path); logged once, on the first verdict not kept, in place of the per-file line.
   */
  folderNote?: string | undefined;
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

/** A well-formed BMW-FAST frame carrying `data`; null when it is too long for one. */
function fastFrame(target: number, data: number[]): Uint8Array | null {
  if (data.length === 0 || data.length > 0xff) return null;
  return Uint8Array.from(data.length <= 0x3f ? [0x80 | data.length, target, TESTER, ...data] : [0x80, target, TESTER, data.length, ...data]);
}

/**
 * One exact send under the rule, as BMW-FAST. A target of 00 or one the replay could not follow
 * is a wildcard: any reviewed address, or an ordinary ECU.
 *
 * Seen whole (header length matches the bytes, no tail of unknown length): every byte known is
 * compared exactly (`clear` or `would_latch`); bytes the replay could not follow are wildcards
 * (`unknown_bytes` if a fill could pass, else `would_latch`).
 *
 * Not seen whole (the job completes the header length when it runs, or appends a string of
 * unknown length): the length is never judged. The known data bytes are a prefix of what is sent;
 * `unknown_bytes` if the service passes by itself (a read, the default session, an adapter read)
 * or a reviewed entry's data could start with them, else `would_latch`. Never `clear`.
 */
function judgeSend(rule: TelegramRule, t: SentTelegram): SendVerdict {
  const entries = rule.exactEntries();
  const n = t.bytes.length;
  const wildTarget = !t.known[1] || t.bytes[1] === 0;
  const targets = wildTarget ? [...new Set([ANY_ECU, ...entries.map((e) => e.address)])] : [t.bytes[1]!];
  const allows = (frame: Uint8Array | null) => frame !== null && rule.evaluate(CONCEPT_BMW_FAST, frame).allowed;
  const whole = t.lengthOk && !t.tailUnknown;

  if (whole) {
    const build = (target: number, fill: (i: number) => number): Uint8Array => {
      const f = Uint8Array.from(t.bytes);
      f[1] = target;
      if (!t.known[2]) f[2] = TESTER;
      for (let i = 3; i < n; i++) if (!t.known[i]) f[i] = fill(i) & 0xff;
      return f;
    };
    const passes = (fill: (i: number) => number) => targets.some((target) => allows(build(target, fill)));
    if (t.known.every((k, i) => k || i === 1)) {
      // Every byte but perhaps the target is known: compared exactly.
      if (!passes((i) => t.bytes[i]!)) return "would_latch";
      return t.known[1] ? "clear" : "unknown_bytes";
    }
    if (passes((i) => t.bytes[i]!)) return "unknown_bytes";
    for (let v = 0; v < 256; v++) if (passes(() => v)) return "unknown_bytes";
  }

  // The data as sent (or a prefix of it, when not seen whole), unknown bytes as wildcards.
  const at = serviceAt(t);
  const data = t.bytes.slice(at);
  const known = t.known.slice(at);
  const prefixes = [data.length];
  // When the bytes run past the length the header declares, the request may end there.
  const declared = (t.bytes[0]! & 0x3f) !== 0 ? t.bytes[0]! & 0x3f : at === 4 && t.known[3] ? t.bytes[3]! : 0;
  if (!whole && declared > 0 && declared < data.length) prefixes.push(declared);

  for (const len of prefixes) {
    const p = data.slice(0, len);
    const fits = (d: Uint8Array) => (whole ? d.length === len : d.length >= len) && p.every((b, i) => !known[i] || d[i] === b);
    // A reviewed entry for a possible address whose data could be what is sent.
    if (entries.some((e) => (wildTarget || e.address === t.bytes[1]) && fits(e.data))) return "unknown_bytes";
    if (whole) continue;
    // The service by itself: a read, the default session or an adapter read, whatever follows.
    const fill = (v: number) => p.map((b, i) => (known[i] ? b : v));
    for (let v = 0; v < 256; v++) {
      for (const d of [fill(v), [...fill(v), v]]) {
        if (targets.some((target) => allows(fastFrame(target, d)))) return "unknown_bytes";
      }
    }
  }
  return "would_latch";
}

/**
 * The verdict on a job's code (spec 1.3, "Precision rules"). Jumps are not followed, so every
 * send in the code counts, whatever the arguments. `would_latch` comes from the code read in
 * order alone. `clear` needs more: the code followed to its end, every send read whole with no
 * value carried across a jump's target, and the rule allowing each.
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
  if (code.length === 0) return { verdict: "not_checked", detail: "its SGBD file gives no code for it" };
  if (!a.followed) return { verdict: "not_checked", detail: "its code could not be followed to its end" };
  // A jump may bring other values to its target than the code read in order leaves there.
  const { sent, unresolved } = a.onEveryPath;
  const past = unresolved + sent.filter((t) => !t.exact || judgeSend(rule, t) !== "clear").length;
  if (past > 0) return { verdict: "not_checked", detail: `${unread(past)} past a jump; the telegram gate may refuse ${past === 1 ? "it" : "them"}` };
  return { verdict: "clear", detail: `${checked} request${checked === 1 ? "" : "s"} checked; the telegram gate allows each` };
}

/**
 * For the desk views of a job (ediabas_describe, ediabas_find_jobs): why the telegram gate refuses
 * its code (base64), or null when that cannot be said. Null is no promise: a run is checked again.
 */
export function gateRefusal(rule: TelegramRule, code: string | null | undefined): string | null {
  if (!code) return null;
  const v = judgeCode(rule, Buffer.from(code, "base64"));
  return v.verdict === "would_latch" ? v.detail : null;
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
    o.results.every((r) => typeof r === "object" && r !== null && typeof (r as JobResultInfo).name === "string" && typeof (r as JobResultInfo).comment === "string") &&
    optString(o.file) &&
    optString(o.sha256) &&
    optString(o.via)
  );
}

const optString = (x: unknown) => x === undefined || typeof x === "string";

/**
 * A verdict as cached: on native with the file it was judged from and that file's SHA-256, and,
 * for a name read through its stored variant (a group), that variant (`via`).
 */
interface CacheEntry extends PreflightVerdict {
  file?: string | undefined;
  sha256?: string | undefined;
  via?: string | undefined;
}

const verdictOf = (e: CacheEntry): PreflightVerdict => ({ verdict: e.verdict, detail: e.detail, variant: e.variant, results: e.results });

const keyOf = (ecu: string, job: string) => `${ecu}:${job}`.toUpperCase();

/**
 * Pre-flight verdicts per `ECU:JOB`, cached in memory and in `cachePath` (dropped when the stamp
 * changes). A verdict on code that could not be read is kept in memory only, and only while the
 * stored variant for the name stays the same.
 *
 * Another process (tools/preflight-check.ts warm) may write the same file while a server runs: a
 * miss reads the file again before asking the agent, and a save merges what the file holds under
 * the same stamp (this process's verdict wins for the same job), so neither drops the other's.
 */
export class Preflight {
  private readonly entries = new Map<string, CacheEntry>();
  private readonly misses = new Map<string, { variant: string | null; verdict: PreflightVerdict }>();
  /** `folderNote` has been logged (once per Preflight, so once per stamp). */
  private folderNoted = false;

  private readonly deps: PreflightDeps;

  constructor(deps: PreflightDeps) {
    this.deps = deps;
    this.load();
  }

  /** The verdict on one job, reading its code from the agent when it is not cached. Never throws. */
  async check(ecu: string, job: string): Promise<PreflightVerdict> {
    const key = keyOf(ecu, job);
    const cached = this.current(key, ecu);
    if (cached) return cached;
    const stored = this.storedVariant(ecu);
    const miss = this.misses.get(key);
    if (miss && miss.variant === stored) return miss.verdict;
    // Warmed by another process since this one loaded the file.
    this.adopt(this.readFile(false));
    const warmed = this.current(key, ecu);
    if (warmed) return warmed;

    let threw = false;
    const read = async (name: string): Promise<DescribedJob | null> => {
      const r = await this.describe(name, job);
      if (r === "threw") threw = true;
      return r === "threw" ? null : r;
    };
    let described = await read(ecu);
    let via: string | undefined;
    if ((described === null || described.code === null) && stored !== null && stored.toUpperCase() !== ecu.toUpperCase()) {
      described = await read(stored);
      via = stored;
    }
    if (described === null || described.code === null) {
      const verdict: PreflightVerdict = {
        verdict: "not_checked",
        detail: "the job's code could not be read from its SGBD file, and no stored read names its variant",
        variant: "",
        results: [],
      };
      // A failed call (agent unreachable for a moment) is asked again next time; an answer without code is remembered.
      if (!threw) this.misses.set(key, { variant: stored, verdict });
      return verdict;
    }
    const judged = judgeCode(this.deps.rule, Buffer.from(described.code, "base64"));
    const verdict: PreflightVerdict = { ...judged, variant: described.variant, results: described.results };
    const entry: CacheEntry = via === undefined ? { ...verdict } : { ...verdict, via };
    if (this.deps.fingerprint) {
      // Native: kept only with the hash of the file it was judged from (a group's: its variant's .prg).
      const sha256 = described.file === undefined ? null : this.deps.fingerprint(described.file);
      if (sha256 === null) {
        if (this.deps.folderNote === undefined) this.deps.log(`pre-flight: ${cleanText(described.file ?? "the SGBD file", 80)} could not be read on this Mac; the verdict on ${cleanText(ecu, 80)} ${cleanText(job, 80)} is not kept.`);
        else if (!this.folderNoted) this.deps.log(this.deps.folderNote);
        this.folderNoted = true;
        return verdict;
      }
      entry.file = described.file;
      entry.sha256 = sha256;
    }
    this.entries.set(key, entry);
    this.misses.delete(key);
    this.save();
    return verdict;
  }

  /**
   * The cached verdict for `key` while it still stands, else undefined (and it is forgotten): an
   * entry read through a stored variant (`via`) while that is still the name's stored variant; on
   * native, while its file still hashes the same.
   */
  private current(key: string, ecu: string): PreflightVerdict | undefined {
    const e = this.entries.get(key);
    if (!e) return undefined;
    const variantStands = e.via === undefined || this.storedVariant(ecu)?.toUpperCase() === e.via.toUpperCase();
    const fp = this.deps.fingerprint;
    const fileStands = !fp || (e.file !== undefined && e.sha256 !== undefined && fp(e.file) === e.sha256);
    if (variantStands && fileStands) return verdictOf(e);
    this.entries.delete(key);
    return undefined;
  }

  /** The cached verdict on one job, without reading anything; undefined when not cached. */
  peek(ecu: string, job: string): PreflightVerdict | undefined {
    const key = keyOf(ecu, job);
    const cached = this.current(key, ecu);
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

  private async describe(ecu: string, job: string): Promise<DescribedJob | null | "threw"> {
    try {
      return await this.deps.describe(ecu, job);
    } catch (e) {
      this.deps.log(`warning: pre-flight could not read ${cleanText(ecu, 80)} ${cleanText(job, 80)} from its SGBD file (${(e as Error).message}).`);
      return "threw";
    }
  }

  private load(): void {
    this.adopt(this.readFile(true));
  }

  /** Entries of the file not already held in memory are taken; this process's own verdicts stay. */
  private adopt(found: Map<string, CacheEntry>): void {
    for (const [k, v] of found) if (!this.entries.has(k)) this.entries.set(k, v);
  }

  /**
   * The verdicts the cache file holds under this stamp; empty when there is no file, it cannot be
   * read or parsed, or it was saved under another stamp. `noisy` logs why (at load only).
   */
  private readFile(noisy: boolean): Map<string, CacheEntry> {
    const found = new Map<string, CacheEntry>();
    const path = this.deps.cachePath;
    if (path === null) return found;
    const log = noisy ? this.deps.log : () => {};
    let text: string;
    try {
      text = readFileSync(path, "utf8");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") log(`pre-flight: no cache yet at ${path}; starting with an empty cache.`);
      else log(`pre-flight: ${path} could not be read (${(e as Error).message}); starting with an empty cache.`);
      return found;
    }
    let file: unknown;
    try {
      file = JSON.parse(text);
    } catch (e) {
      log(`pre-flight: ${path} is not valid JSON (${(e as Error).message}); starting with an empty cache.`);
      return found;
    }
    const f = file as { stamp?: unknown; entries?: unknown };
    if (typeof file !== "object" || file === null || typeof f.entries !== "object" || f.entries === null || Array.isArray(f.entries)) {
      log(`pre-flight: ${path} is not a pre-flight cache; starting with an empty cache.`);
      return found;
    }
    if (f.stamp !== this.deps.stamp) {
      log(`pre-flight: ${path} was saved for another agent or telegram rule; starting with an empty cache.`);
      return found;
    }
    for (const [k, v] of Object.entries(f.entries as Record<string, unknown>)) {
      if (isVerdict(v)) {
        const o = v as CacheEntry;
        found.set(k.toUpperCase(), {
          verdict: o.verdict,
          detail: o.detail,
          variant: o.variant,
          results: o.results.map((r) => ({ name: r.name, comment: r.comment })),
          ...(o.file === undefined ? {} : { file: o.file }),
          ...(o.sha256 === undefined ? {} : { sha256: o.sha256 }),
          ...(o.via === undefined ? {} : { via: o.via }),
        });
      }
    }
    return found;
  }

  private save(): void {
    const path = this.deps.cachePath;
    if (path === null) return;
    // What another process saved under this stamp since this one read the file is kept; this
    // process's verdict wins for the same job. A file under another stamp is replaced.
    this.adopt(this.readFile(false));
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

/** The refusal for jobs the pre-flight found would latch the engine's frame gate; it names every one. Nothing was sent. */
export function wouldLatchError(items: { ecu: string; job: string; detail: string }[]): BridgeError {
  const what = items.map((i) => `${cleanText(i.ecu, 80)} ${cleanText(i.job, 80)} ${i.detail}`).join("; ");
  return new BridgeError(
    "job_would_latch",
    `not sent: ${what}. The engine's frame gate would refuse this request and latch until the owner clears it (ediabasd unlatch).`,
  );
}

/** config.local.json `preflight` and `preflightExceptions` (jobs upper-cased "ECU:JOB"). */
export interface PreflightConfig {
  mode: "enforce" | "warn";
  exceptions: { job: string; reason: string }[];
}

/**
 * What to do with one verdict under the config: `block` for a would-latch job that must not be
 * sent; `warning` (the line printed before its output) for one the config lets run. `name` goes
 * before the detail in the warning, for a batch.
 */
export function preflightDecision(
  v: { verdict: Verdict; detail: string },
  cfg: PreflightConfig,
  ecu: string,
  job: string,
  name = "",
): { block: boolean; warning: string | null } {
  if (v.verdict !== "would_latch") return { block: false, warning: null };
  const key = keyOf(ecu, job);
  const exception = cfg.exceptions.find((e) => e.job.toUpperCase() === key);
  const detail = name ? `${name} ${v.detail}` : v.detail;
  if (exception) return { block: false, warning: `WARNING: pre-flight would block this (${detail}); allowed by preflightExceptions: ${cleanText(exception.reason, 200)}` };
  if (cfg.mode === "warn") return { block: false, warning: `WARNING: pre-flight: ${detail}` };
  return { block: true, warning: null };
}

/** `check`, but a failure of the pre-flight itself is `not_checked` (logged), never a refusal. */
export async function safeCheck(p: Preflight, ecu: string, job: string, log: (m: string) => void): Promise<PreflightVerdict> {
  try {
    return await p.check(ecu, job);
  } catch (e) {
    log(`warning: pre-flight of ${cleanText(ecu, 80)} ${cleanText(job, 80)} failed (${(e as Error).message}); the job is sent unchecked.`);
    return { verdict: "not_checked", detail: "the pre-flight failed", variant: "", results: [] };
  }
}

/**
 * The pre-flight of every job a request would send (each `ECU:JOB` once), before anything is
 * sent. Throws `job_would_latch` naming every would-latch job the config does not let run;
 * otherwise returns the warning lines to print before the output (none for a clear or
 * not-checked job). In a request of more than one item each warning names its job.
 */
export async function preflightOrThrow(
  p: Preflight,
  cfg: PreflightConfig,
  items: readonly { ecu: string; job: string }[],
  log: (m: string) => void = () => {},
): Promise<string[]> {
  const seen = new Set<string>();
  const unique = items.filter((i) => {
    const k = keyOf(i.ecu, i.job);
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
  const named = unique.length > 1;
  const blocked: { ecu: string; job: string; detail: string }[] = [];
  const warnings: string[] = [];
  for (const i of unique) {
    const v = await safeCheck(p, i.ecu, i.job, log);
    const d = preflightDecision(v, cfg, i.ecu, i.job, named ? `${cleanText(i.ecu, 80)} ${cleanText(i.job, 80)}` : "");
    if (d.block) blocked.push({ ecu: i.ecu, job: i.job, detail: v.detail });
    else if (d.warning !== null) warnings.push(d.warning);
  }
  if (blocked.length) throw wouldLatchError(blocked);
  return warnings;
}

/** Agent errors that mean the SGBD file has no code to give (a group file, no such job, an agent before 0.9.0): no use asking again. */
const NO_CODE_ERRORS: ReadonlySet<string> = new Set(["sgbd_unreadable", "job_not_found", "ecu_not_found", "bad_request", "not_found"]);

/**
 * What the pre-flight cache is stamped with: the agent's version (on native the engine's name and
 * version), the Mac's telegrams.json hash and the Mac's analyser version; on native also the engine's Ecu folder,
 * `sgbdFolder`, whose files the Mac then hashes for each verdict. Never the VM's ecuPath: the Mac
 * cannot read the VM's files.
 */
export type StampHealth = { version?: string | undefined; telegramsSha256?: string | null | undefined; sgbdFolder?: string | undefined };

/**
 * The Preflight the server and tools/preflight-check.ts both use: codes read through the agent's
 * describe-file, the stored variant from the snapshots, the cache at `<dataDir>/preflight-cache.json`
 * under the stamp of the agent version and telegrams.json hash from /health (on native also the
 * Ecu folder; each verdict then keeps its SGBD file's hash).
 */
export function createPreflight(o: {
  client: Pick<SgbdFiles, "describeFileJob">;
  snapshots: Pick<SessionLog, "newestVariant"> | undefined;
  rule: TelegramRule;
  dataDir: string | undefined;
  health: StampHealth | null;
  log: (m: string) => void;
}): { preflight: Preflight; stamp: string } {
  const stamp = preflightStamp(o.health);
  const folder = o.health?.sgbdFolder;
  const preflight = new Preflight({
    describe: async (ecu, job) => {
      try {
        const d = await o.client.describeFileJob({ ecu, job });
        return { code: d.code ?? null, variant: d.variant ?? d.ecu, results: d.results.map((r) => ({ name: r.name, comment: r.comment ?? "" })), file: d.file };
      } catch (e) {
        if (NO_CODE_ERRORS.has(toBridgeError(e).code)) return null;
        throw e;
      }
    },
    storedVariant: (ecu) => o.snapshots?.newestVariant(ecu) ?? null,
    rule: o.rule,
    cachePath: o.dataDir === undefined ? null : join(o.dataDir, "preflight-cache.json"),
    stamp,
    log: o.log,
    ...(folder === undefined ? {} : { fingerprint: (file: string) => sgbdFileSha256(folder, file) }),
    ...(folder === undefined || isAbsolute(folder)
      ? {}
      : { folderNote: `pre-flight: the engine's ecuPath (${cleanText(folder, 200)}) is not an absolute path, so this Mac cannot read its SGBD files and keeps no pre-flight verdict: each job's code is read again before every send. Make ecuPath absolute in the engine's config.` }),
  });
  return { preflight, stamp };
}

/**
 * The stamp's input on the native backend: the engine's name and version (so the .NET reference
 * engine and the Zig build keep separate caches), the telegram rule this Mac holds, and the
 * engine's Ecu folder, whose SGBD files the Mac hashes for each verdict.
 */
export function nativeHealthStamp(h: { engine: string; version: string; ecuPath?: string | undefined }, telegramsSha256: string | null): StampHealth {
  return { version: `${h.engine} ${h.version}`, telegramsSha256, ...(h.ecuPath === undefined ? {} : { sgbdFolder: h.ecuPath }) };
}

/** The stamp: also the Mac's analyser version (`ANALYSER_VERSION`; `analyser` is for tests). */
export function preflightStamp(h: StampHealth | null, analyser: number = ANALYSER_VERSION): string {
  const folder = h?.sgbdFolder === undefined ? "" : `; folder ${h.sgbdFolder}`;
  return `agent ${h?.version ?? "unknown"}; telegrams ${h?.telegramsSha256?.toLowerCase() ?? "unknown"}; analyser ${analyser}${folder}`;
}
