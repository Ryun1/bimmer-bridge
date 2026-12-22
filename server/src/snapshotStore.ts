import { readFileSync } from "node:fs";
import { join } from "node:path";
import { isObject, keptEntriesWarning, type ResultSet } from "./formatCommon.js";
import { readingOf, type Reading } from "./readings.js";

/**
 * The car sessions stored before the session log (sessionLog.ts): one JSON file per session,
 * `<dir>/<start as YYYY-MM-DDTHH-mm-ssZ>.json`, with the last read of each `ECU:JOB[:args]`. They
 * are read, never written: whatever is in one, it stays as it is.
 */

/** One read as a `.json` session holds it. */
export interface SnapshotRead {
  ecu: string;
  job: string;
  args: string;
  /** When it was taken (ISO 8601). */
  at: string;
  /** The SGBD that answered, when the engine said. */
  variant: string | null;
  sets: ResultSet[];
}

export interface SessionSnapshot {
  /** The session's start, ISO 8601 to the second (`YYYY-MM-DDTHH:mm:ssZ`). */
  start: string;
  /** Keyed `ECU:JOB` or `ECU:JOB:args`, upper case, args trimmed. */
  reads: Record<string, SnapshotRead>;
}

function isRead(v: unknown): v is SnapshotRead {
  if (!isObject(v)) return false;
  // Every view scans all reads of a session, so one that passes here must not break them.
  if (v.variant !== undefined && v.variant !== null && typeof v.variant !== "string") return false;
  return typeof v.ecu === "string" && typeof v.job === "string" && typeof v.args === "string" && typeof v.at === "string" && Array.isArray(v.sets) && v.sets.every(isObject);
}

export class SnapshotFiles {
  private readonly dir: string;
  private readonly log: (m: string) => void;
  /** The files something was logged of. */
  private readonly logged = new Set<string>();

  constructor(dir: string, log: (m: string) => void = () => {}) {
    this.dir = dir;
    this.log = log;
  }

  /** The reads of the session's file, in its order; none when it is missing, unreadable or not a snapshot. */
  readings(start: string): Reading[] {
    const path = join(this.dir, `${start.replace(/:/g, "-")}.json`);
    let text: string;
    try {
      text = readFileSync(path, "utf8");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") this.logOnce(path, `warning: could not read ${path} (${(e as Error).message}); its reads are not shown.`);
      return [];
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      this.logOnce(path, `warning: ${path} is not valid JSON; it is left as it is and not used.`);
      return [];
    }
    const reads = isObject(parsed) ? parsed.reads : undefined;
    if (!isObject(reads)) {
      this.logOnce(path, `warning: ${path} is not a session this server knows; it is left as it is and not used.`);
      return [];
    }
    const unknown = Object.keys(reads).filter((k) => !isRead(reads[k]));
    if (unknown.length) this.logOnce(path, keptEntriesWarning(path, unknown));
    return Object.values(reads)
      .filter(isRead)
      .map((r) => readingOf(start, { ...r, asked: r.ecu, variant: r.variant ?? null }));
  }

  private logOnce(path: string, message: string): void {
    if (this.logged.has(path)) return;
    this.logged.add(path);
    this.log(message);
  }
}
