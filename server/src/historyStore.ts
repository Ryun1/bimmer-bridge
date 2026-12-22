import type { Meaning } from "./valueMeanings.js";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { dirname } from "node:path";
import type { JobResult } from "./apiTypes.js";
import type { OdometerOffsets } from "./mileage.js";
import { isObject, keptEntriesWarning, type ResultSet } from "./formatCommon.js";
import type { CarEvent } from "./carLog.js";

/**
 * The previous-read store: the last full car read of each history-type job, so a view can mark
 * what is new since a read from an EARLIER car session (a re-run in the same session still
 * compares with yesterday). One small JSON file, keyed `SGBD:JOB`:
 * `{ "<key>": { previous?: Entry, current?: Entry } }`, where `current` is the newest read and
 * `previous` the newest read from a car session before `current`'s.
 *
 * The store never fails a tool call: every file error is logged and the read prints as usual.
 */

/** One stored read: when it was taken (ISO 8601) and its result sets. */
export interface StoredRead {
  at: string;
  sets: ResultSet[];
}

/** As held in the file: the read plus the car session (its start, ms) it came from. */
type Entry = StoredRead & { session: number };
type FileShape = Record<string, { previous?: Entry; current?: Entry }>;

/** What a history job's view is given besides the result. */
export interface ViewContext {
  /** The read to compare with: the newest from an earlier car session. */
  previous?: StoredRead;
  /** Why the read is not compared, when it is a history job but has no `previous`. */
  notCompared?: string;
  /** Every result of the same ediabas_jobs call, in order (a view may use a sibling's data). */
  batch?: JobResult[];
  /** The module odometer offsets from config.local.json (odometerOffsets); default none. */
  offsets?: OdometerOffsets;
  /** What the SGBD says the values of each result (upper-case RESULT name) mean; none when it could not be read. */
  meanings?: Map<string, Meaning>;
  /** When the read was taken (ms since the epoch), for the KGM wake-up rows' times; without it no time is printed. */
  readAt?: number;
  /** KGM block 1: when the block 3 in `batch` was read (ms), when that is not `readAt`: its newest row is the wake-up of that read. */
  block3ReadAt?: number;
  /** KGM block 1: block 3's read to compare with (as `previous` is for block 3), so both tables check one counter alike. */
  block3Previous?: StoredRead;
  /** The car log's live events: a dated wake-up row names the fuses out at its time; none: nothing added. */
  carLog?: CarEvent[];
}

export const NOT_COMPARED_TRIMMED = "trimmed with results";
export const NOT_COMPARED_FIRST = "no read from an earlier car session stored";
export const NOT_COMPARED_NONE = "no earlier read stored";
export const NOT_COMPARED_UNSTORED = "the read could not be stored (see the server log)";
export const NOT_COMPARED_STATUS = "job status not reported as OKAY";
export const NOT_COMPARED_EMPTY = "no result sets returned";

/** The jobs whose reads are stored, by SGBD. */
const HISTORY_JOBS: Record<string, readonly string[]> = {
  KGM_60: ["STATUS_HISTORIENSPEICHER_LESEN_BLOCK_1", "STATUS_HISTORIENSPEICHER_LESEN_BLOCK_2", "STATUS_HISTORIENSPEICHER_LESEN_BLOCK_3"],
  N62_TUE: ["STATUS_SYSTEMCHECK_PM_INFO_1", "STATUS_SYSTEMCHECK_PM_INFO_2"],
  CAS: ["STATUS_ZVFH_RINGBUFFER"],
};

/**
 * Stored jobs that log as they happen (a press of the remote with the ignition on adds an entry):
 * compared with the last stored read, even from the same car session, and they may be watched.
 */
const LIVE_JOBS = new Set(["CAS:STATUS_ZVFH_RINGBUFFER"]);

/** True when `key` (from historyKey) is compared with the last stored read rather than an earlier session's. */
export function comparesWithLastRead(key: string): boolean {
  return LIVE_JOBS.has(key);
}

/**
 * True for a stored-history job name (any case) whose values change only between car sessions,
 * whatever SGBD it is asked of: a group name can resolve to KGM_60 or N62_TUE, and the names are
 * distinctive. The live jobs (LIVE_JOBS) are not among them.
 */
export function isHistoryJobName(job: string): boolean {
  const name = job.toUpperCase();
  return Object.entries(HISTORY_JOBS).some(([sgbd, jobs]) => jobs.includes(name) && !LIVE_JOBS.has(`${sgbd}:${name}`));
}

/** `"SGBD:JOB"` (upper case; SGBD is the variant that answered, else the name asked for) for a history job, else null. */
export function historyKey(r: JobResult, requestedEcu: string): string | null {
  let sgbd = (r.variant ?? requestedEcu).toUpperCase();
  const job = r.job.toUpperCase();
  // Every CAS variant's ring buffer is one key, as the view (formatRingBuffer.ts) takes any CAS*.
  if (job === "STATUS_ZVFH_RINGBUFFER" && sgbd.startsWith("CAS")) sgbd = "CAS";
  return HISTORY_JOBS[sgbd]?.includes(job) ? `${sgbd}:${job}` : null;
}

function isEntry(v: unknown): v is Entry {
  if (!isObject(v)) return false;
  const e = v;
  return (
    typeof e.at === "string" &&
    typeof e.session === "number" &&
    Array.isArray(e.sets) &&
    e.sets.every(isObject)
  );
}

export class HistoryStore {
  private readonly path: string;
  private readonly now: () => number;
  private readonly log: (m: string) => void;
  private corruptLogged = false;
  private keptLogged = false;

  constructor(path: string, now: () => number = Date.now, log: (m: string) => void = () => {}) {
    this.path = path;
    this.now = now;
    this.log = log;
  }

  /** The read to compare with in the car session that started at `sessionStart`: the newest from an earlier session. */
  baseline(key: string, sessionStart: number): StoredRead | undefined {
    const slot = this.load()[key];
    if (!slot) return undefined;
    const pick = slot.current && slot.current.session < sessionStart ? slot.current : slot.previous;
    return pick && pick.session < sessionStart ? { at: pick.at, sets: pick.sets } : undefined;
  }

  /** The newest stored read, whatever car session it came from. */
  latest(key: string): StoredRead | undefined {
    const c = this.load()[key]?.current;
    return c ? { at: c.at, sets: c.sets } : undefined;
  }

  /**
   * Stores a full read; true when it was written. A read from a new car session moves `current`
   * to `previous` first. A file that exists but cannot be read (EACCES, EIO…) is never
   * overwritten: that would drop every other key in it. What this server does not recognise in
   * the file (a newer server's fields and entries) is written back; one that a new
   * read replaces goes to the slot's `unrecognised` list first, and an unrecognised `current` does
   * not push out the `previous` to compare with.
   */
  record(key: string, sessionStart: number, sets: ResultSet[]): boolean {
    // Re-read so that another server process's keys survive.
    const { stored, readable } = this.read();
    if (!readable) return false;
    const slot = isObject(stored[key]) ? stored[key] : {};
    const old = isEntry(slot.current) ? slot.current : undefined;
    const previous = old && old.session !== sessionStart ? old : slot.previous;
    const replaced = [...(previous !== slot.previous ? [slot.previous] : []), slot.current].filter((e) => e !== undefined && !isEntry(e));
    const aside = replaced.length ? { unrecognised: [...(Array.isArray(slot.unrecognised) ? slot.unrecognised : []), ...replaced] } : {};
    const current: Entry = { at: new Date(this.now()).toISOString(), session: sessionStart, sets };
    const next = { ...stored, [key]: { ...slot, ...(previous ? { previous } : {}), current, ...aside } };
    try {
      mkdirSync(dirname(this.path), { recursive: true });
      // Per write, so two server processes never rename each other's half-written file.
      const tmp = `${this.path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
      writeFileSync(tmp, JSON.stringify(next, null, 2) + "\n", "utf8");
      renameSync(tmp, this.path);
      return true;
    } catch (e) {
      this.log(`warning: could not save the last read to ${this.path} (${(e as Error).message}); the read is shown without being stored.`);
      return false;
    }
  }

  /** The whole file; empty when missing, unreadable or not the expected shape (logged once). */
  private load(): FileShape {
    return this.read().file;
  }

  /**
   * The whole file, the file as `stored` (unrecognised entries included), and whether it may be
   * rewritten: a missing file, invalid JSON or the wrong
   * shape reads as empty and may be replaced; any other read error (EACCES, EIO…) may not.
   */
  private read(): { file: FileShape; stored: Record<string, unknown>; readable: boolean } {
    let text: string;
    try {
      text = readFileSync(this.path, "utf8");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return { file: {}, stored: {}, readable: true };
      this.warnOnce(`could not read ${this.path} (${(e as Error).message}); it is not written until it can be read`);
      return { file: {}, stored: {}, readable: false };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      this.warnOnce(`${this.path} is not valid JSON`);
      return { file: {}, stored: {}, readable: true };
    }
    if (!isObject(parsed)) {
      this.warnOnce(`${this.path} is not a JSON object`);
      return { file: {}, stored: {}, readable: true };
    }
    const out: FileShape = {};
    const unknown: string[] = [];
    for (const [key, slot] of Object.entries(parsed)) {
      if (!isObject(slot)) {
        unknown.push(key);
        continue;
      }
      for (const part of ["previous", "current"]) if (slot[part] !== undefined && !isEntry(slot[part])) unknown.push(`${key} ${part}`);
      out[key] = {
        ...(isEntry(slot.previous) ? { previous: slot.previous } : {}),
        ...(isEntry(slot.current) ? { current: slot.current } : {}),
      };
    }
    if (unknown.length && !this.keptLogged) {
      this.keptLogged = true;
      this.log(keptEntriesWarning(this.path, unknown));
    }
    return { file: out, stored: parsed, readable: true };
  }

  private warnOnce(why: string): void {
    if (this.corruptLogged) return;
    this.corruptLogged = true;
    this.log(`warning: last-read store ignored: ${why}; history jobs are not compared with an earlier read until it is rewritten.`);
  }
}
