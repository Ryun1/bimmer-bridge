import { mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import type { JobResult } from "./apiTypes.js";
import { isObject, keptEntriesWarning, type ResultSet } from "./formatCommon.js";
import { readingOf, type Reading, type ReadStore } from "./readings.js";

/**
 * The snapshot store: every full car read of a car session, one JSON file per session
 * (`<dir>/<start as YYYY-MM-DDTHH-mm-ssZ>.json`). Within a session the last read of each
 * `ECU:JOB[:args]` wins. Like the history store it never fails a tool call: every file error is
 * logged and the read prints as usual.
 */

/** One stored read. */
export interface SnapshotRead {
  ecu: string;
  job: string;
  args: string;
  /** When it was taken (ISO 8601). */
  at: string;
  /** The SGBD that answered, when the agent said. */
  variant: string | null;
  sets: ResultSet[];
}

export interface SessionSnapshot {
  /** The session's start, ISO 8601 to the second (`YYYY-MM-DDTHH:mm:ssZ`). */
  start: string;
  /** Keyed `ECU:JOB` or `ECU:JOB:args`, upper case, args trimmed. */
  reads: Record<string, SnapshotRead>;
}

const FILE_NAME = /^(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})Z\.json$/;

/** The session start as `YYYY-MM-DDTHH:mm:ssZ`. */
function startText(ms: number): string {
  return new Date(ms).toISOString().replace(/\.\d+Z$/, "Z");
}

function fileName(start: string): string {
  return `${start.replace(/:/g, "-")}.json`;
}

function isRead(v: unknown): v is SnapshotRead {
  if (!isObject(v)) return false;
  // Every view scans all reads of a session, so one that passes here must not break them.
  if (v.variant !== undefined && v.variant !== null && typeof v.variant !== "string") return false;
  return typeof v.ecu === "string" && typeof v.job === "string" && typeof v.args === "string" && typeof v.at === "string" && Array.isArray(v.sets) && v.sets.every(isObject);
}

export class SnapshotStore implements ReadStore {
  private readonly dir: string;
  private readonly now: () => number;
  private readonly log: (m: string) => void;
  /** The files whose unrecognised entries were logged. */
  private readonly keptLogged = new Set<string>();

  constructor(dir: string, now: () => number = Date.now, log: (m: string) => void = () => {}) {
    this.dir = dir;
    this.now = now;
    this.log = log;
  }

  /**
   * Stores a full read in the session that started at `sessionStart` (ms); true when written.
   * Only a job status of OKAY is stored, and not a read trimmed with `results`. A file that
   * exists but cannot be read is never overwritten: that would drop the session's other reads.
   * What this server does not recognise in it (a newer server's fields and entries) is written back.
   */
  record(sessionStart: number, req: { ecu: string; job: string; args?: string; results?: string }, r: JobResult): boolean {
    if (r.jobStatus !== "OKAY" || (req.results ?? "").trim() !== "") return false;
    const start = startText(sessionStart);
    const path = join(this.dir, fileName(start));
    const { stored, readable } = this.read(path, start);
    if (!readable) return false;
    const args = (req.args ?? "").trim();
    const ecu = req.ecu.toUpperCase();
    const job = req.job.toUpperCase();
    const read: SnapshotRead = { ecu, job, args, at: new Date(this.now()).toISOString(), variant: r.variant ?? null, sets: r.sets };
    const key = args === "" ? `${ecu}:${job}` : `${ecu}:${job}:${args.toUpperCase()}`;
    const next = { ...stored, start, reads: { ...stored.reads, [key]: read } };
    try {
      mkdirSync(this.dir, { recursive: true });
      // Per write, so two server processes never rename each other's half-written file.
      const tmp = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
      writeFileSync(tmp, JSON.stringify(next, null, 2) + "\n", "utf8");
      renameSync(tmp, path);
      return true;
    } catch (e) {
      this.log(`warning: could not save the read to ${path} (${(e as Error).message}); it is shown without being stored.`);
      return false;
    }
  }

  /** The stored sessions, newest first. `start` is what `load` takes. */
  sessions(): { start: string; file: string }[] {
    let names: string[];
    try {
      names = readdirSync(this.dir);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") this.log(`warning: could not list ${this.dir} (${(e as Error).message})`);
      return [];
    }
    return names
      .flatMap((n) => {
        const m = FILE_NAME.exec(n);
        return m ? [{ start: `${m[1]}T${m[2]}:${m[3]}:${m[4]}Z`, file: join(this.dir, n) }] : [];
      })
      .sort((a, b) => (a.start < b.start ? 1 : a.start > b.start ? -1 : 0));
  }

  /**
   * The variant (the SGBD that answered) of the newest stored read sent to `ecu` (any case) that
   * names one; null when none. Reads session files newest first until one has such a read.
   */
  newestVariant(ecu: string): string | null {
    const name = ecu.toUpperCase();
    for (const s of this.sessions()) {
      const reads = Object.values(this.load(s.start)?.reads ?? {}).filter((r) => r.ecu.toUpperCase() === name && typeof r.variant === "string" && r.variant !== "");
      if (!reads.length) continue;
      reads.sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0));
      return reads[0]!.variant;
    }
    return null;
  }

  /** The snapshot of the session with this start (as `sessions()` gives it); null when missing or unreadable. */
  load(start: string): SessionSnapshot | null {
    const { snapshot } = this.read(join(this.dir, fileName(start)), start);
    return Object.keys(snapshot.reads).length ? snapshot : null;
  }

  /** The session's reads as Readings (readings.ts); null when missing or unreadable. */
  readings(start: string): Reading[] | null {
    const s = this.load(start);
    return s && Object.values(s.reads).map((r) => readingOf(start, { ...r, asked: r.ecu, variant: r.variant ?? null }));
  }

  /**
   * The file's snapshot, the file as `stored` (unrecognised entries included), and whether it may be
   * rewritten: missing, invalid or misshapen reads as empty and may be replaced; any other read
   * error may not.
   */
  private read(path: string, start: string): { snapshot: SessionSnapshot; stored: { reads: Record<string, unknown> }; readable: boolean } {
    const empty = (readable: boolean) => ({ snapshot: { start, reads: {} }, stored: { reads: {} }, readable });
    let text: string;
    try {
      text = readFileSync(path, "utf8");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return empty(true);
      this.log(`warning: could not read ${path} (${(e as Error).message}); it is not written until it can be read.`);
      return empty(false);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      this.log(`warning: ${path} is not valid JSON; the next read replaces it.`);
      return empty(true);
    }
    const reads = (parsed as { reads?: unknown } | null)?.reads;
    if (typeof reads !== "object" || reads === null || Array.isArray(reads)) {
      this.log(`warning: ${path} is not a snapshot; the next read replaces it.`);
      return empty(true);
    }
    const snapshot: SessionSnapshot = { start, reads: {} };
    const unknown: string[] = [];
    for (const [k, v] of Object.entries(reads)) {
      if (isRead(v)) snapshot.reads[k] = v;
      else unknown.push(k);
    }
    if (unknown.length && !this.keptLogged.has(path)) {
      this.keptLogged.add(path);
      this.log(keptEntriesWarning(path, unknown));
    }
    return { snapshot, stored: parsed as { reads: Record<string, unknown> }, readable: true };
  }
}
