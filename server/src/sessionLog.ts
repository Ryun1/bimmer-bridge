import { closeSync, constants, fstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, writeSync } from "node:fs";
import { join } from "node:path";
import type { JobResult } from "./apiTypes.js";
import { isObject, keptEntriesWarning, type ResultSet } from "./formatCommon.js";
import { newestOf, readingOf, type Reading, type ReadStore } from "./readings.js";
import { SnapshotFiles } from "./snapshotStore.js";

/**
 * The stored reads: every full car read of a car session, appended to one file per session,
 * `<dir>/<start as YYYY-MM-DDTHH-mm-ssZ>.jsonl`, one line per read. A line is never changed: a job
 * read again in the session is another line, and a file is only ever opened to read or to append.
 * The `.json` sessions of earlier versions are read too (snapshotStore.ts).
 *
 * The store never fails a tool call: every file error is logged and the read prints as usual. A log
 * line never quotes a stored line, which can hold the VIN.
 */

/** The version of a line this server writes and reads. A line of another version stays, unused. */
const LINE_VERSION = 1;

/** One line of a session file. */
interface Line {
  v: typeof LINE_VERSION;
  /** When it was taken (ISO 8601). */
  at: string;
  /** The name the job was sent to, and the SGBD that answered when the engine named one. */
  asked: string;
  variant: string | null;
  job: string;
  args: string;
  sets: ResultSet[];
}

const FILE_NAME = /^(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})Z\.jsonl?$/;

/** A session start (ms) as the stores name it: `YYYY-MM-DDTHH:mm:ssZ`. */
export const startText = (ms: number): string => new Date(ms).toISOString().replace(/\.\d+Z$/, "Z");

function isLine(v: unknown): v is Line {
  return (
    isObject(v) &&
    v.v === LINE_VERSION &&
    [v.at, v.asked, v.job, v.args].every((x) => typeof x === "string") &&
    (v.variant === null || typeof v.variant === "string") &&
    Array.isArray(v.sets) &&
    v.sets.every(isObject)
  );
}

export class SessionLog implements ReadStore {
  private readonly dir: string;
  private readonly now: () => number;
  private readonly log: (m: string) => void;
  private readonly older: SnapshotFiles;
  /** What was logged of a file, so that each thing is said once. */
  private readonly logged = new Set<string>();
  /** The time of the last read stored (ms). */
  private last = Number.NEGATIVE_INFINITY;

  constructor(dir: string, now: () => number = Date.now, log: (m: string) => void = () => {}) {
    this.dir = dir;
    this.now = now;
    this.log = log;
    this.older = new SnapshotFiles(dir, log);
  }

  /**
   * Stores a full read in the session that started at `sessionStart` (ms); the read as stored, or
   * null when it was not. Only a job status of OKAY is stored, and not a read trimmed with `results`.
   */
  record(sessionStart: number, req: { ecu: string; job: string; args?: string | undefined; results?: string | undefined }, r: JobResult): Reading | null {
    if (r.jobStatus !== "OKAY" || (req.results ?? "").trim() !== "") return null;
    const start = startText(sessionStart);
    const line: Line = {
      v: LINE_VERSION,
      at: new Date(this.time()).toISOString(),
      asked: req.ecu.toUpperCase(),
      variant: r.variant ?? null,
      job: req.job.toUpperCase(),
      args: (req.args ?? "").trim(),
      sets: r.sets,
    };
    return this.append(this.path(start), JSON.stringify(line)) ? readingOf(start, line) : null;
  }

  /** The stored sessions, newest first, whichever kind of file holds them. */
  sessions(): { start: string }[] {
    let names: string[];
    try {
      names = readdirSync(this.dir);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") this.log(`warning: could not list ${this.dir} (${(e as Error).message})`);
      return [];
    }
    const starts = names.flatMap((n) => {
      const m = FILE_NAME.exec(n);
      return m ? [`${m[1]}T${m[2]}:${m[3]}:${m[4]}Z`] : [];
    });
    return [...new Set(starts)].sort().reverse().map((start) => ({ start }));
  }

  readings(start: string): Reading[] | null {
    const all = [...this.older.readings(start), ...this.lines(start)];
    return all.length ? all : null;
  }

  /**
   * The variant (the SGBD that answered) of the newest stored read sent to `ecu` (any case) that
   * names one; null when none. Reads session files newest first until one has such a read.
   */
  newestVariant(ecu: string): string | null {
    const name = ecu.toUpperCase();
    for (const s of this.sessions()) {
      const r = newestOf((this.readings(s.start) ?? []).filter((x) => x.asked === name && x.variant !== null));
      if (r) return r.variant;
    }
    return null;
  }

  private path(start: string): string {
    return join(this.dir, `${start.replace(/:/g, "-")}.jsonl`);
  }

  /** Now, later than the last read stored: the reads of one request arrive in the same millisecond, and a view tells which came first by the time. */
  private time(): number {
    const now = this.now();
    this.last = now <= this.last && this.last - now < 1000 ? this.last + 1 : now;
    return this.last;
  }

  /** The reads of the session's `.jsonl` file, in the order they were stored. */
  private lines(start: string): Reading[] {
    const path = this.path(start);
    let text: string;
    try {
      text = readFileSync(path, "utf8");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") this.logOnce(path, "unreadable", `warning: could not read ${path} (${(e as Error).message}); its reads are not shown.`);
      return [];
    }
    const out: Reading[] = [];
    const torn: string[] = [];
    const unknown: string[] = [];
    text.split("\n").forEach((l, i) => {
      if (l.trim() === "") return;
      let v: unknown;
      try {
        v = JSON.parse(l);
      } catch {
        torn.push(`line ${i + 1}`);
        return;
      }
      if (isLine(v)) out.push(readingOf(start, v));
      else unknown.push(`line ${i + 1}`);
    });
    // A write another process has not finished, or one cut off by a crash or a full disk.
    if (torn.length) this.logOnce(path, "torn", `warning: ${path} has a line that is not whole (${torn.slice(0, 5).join(", ")}${torn.length > 5 ? ", …" : ""}): left in the file, not used.`);
    if (unknown.length) this.logOnce(path, "unknown", keptEntriesWarning(path, unknown));
    return out;
  }

  /**
   * One line at the end of the file, in one write: with O_APPEND two processes' lines never mix. A
   * file that does not end in a line break has a line cut off: this one starts on a new line.
   */
  private append(path: string, line: string): boolean {
    let fd: number | undefined;
    try {
      mkdirSync(this.dir, { recursive: true, mode: 0o700 });
      fd = openSync(path, constants.O_RDWR | constants.O_APPEND | constants.O_CREAT, 0o600);
      const size = fstatSync(fd).size;
      const end = Buffer.alloc(1);
      const cut = size > 0 && readSync(fd, end, 0, 1, size - 1) === 1 && end[0] !== 0x0a;
      const bytes = Buffer.from(`${cut ? "\n" : ""}${line}\n`, "utf8");
      const written = writeSync(fd, bytes);
      if (written !== bytes.length) throw new Error(`${written} of ${bytes.length} bytes were written`);
      return true;
    } catch (e) {
      this.log(`warning: could not save the read to ${path} (${(e as Error).message}); it is shown without being stored.`);
      return false;
    } finally {
      try {
        if (fd !== undefined) closeSync(fd);
      } catch {
        // The line is written; a failed close does not undo that.
      }
    }
  }

  private logOnce(path: string, what: string, message: string): void {
    const key = `${what} ${path}`;
    if (this.logged.has(key)) return;
    this.logged.add(key);
    this.log(message);
  }
}
