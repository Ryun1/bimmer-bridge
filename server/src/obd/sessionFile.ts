import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * One OBD log session as a JSONL file (spike §2, docs/history/spikes/2026-12-05-obd-logging-location-dashboard.md):
 * a header, then samples, gaps, errors and an `end` line, one JSON object per line, each appended
 * on its own so a crash can only tear the last line. Files live in `<dataDir>/obd-logs/`.
 */

export const SESSION_FORMAT = "bimmer-bridge-obdlog";
export const SESSION_FORMAT_VERSION = 1;

export interface HeaderLine {
  type: "header";
  format: string;
  version: number;
  session: string;
  [k: string]: unknown;
}

/** One reading: `t` wall clock at the middle of the request, `m` monotonic ms since the start, `lat` the round trip in ms. */
export interface SampleLine {
  t: string;
  m: number;
  pid: string;
  v: number;
  lat: number;
  /** The module that answered (`18`), when it was not the engine (reply.ts, `ENGINE_MODULE`); an older file has none. */
  src?: string;
}

export interface GapLine {
  type: "gap";
  from: string;
  to: string;
  m0: number;
  m1: number;
  reason: string;
  attempts: number;
  /** When an open failed during the reconnect: the last failure's message (at most 160 characters). */
  lastError?: string;
}

export interface ErrorLine {
  type: "error";
  t: string;
  m: number;
  pid: string;
  status: string;
}

export interface EndLine {
  type: "end";
  t: string;
  m: number;
  reason: string;
  samples: number;
  gaps: number;
}

export type SessionLine = HeaderLine | SampleLine | GapLine | ErrorLine | EndLine;

/** A label as a file-name part: lower case `[a-z0-9-]`, no leading/trailing/double dashes, at most 40; `session` when nothing is left. */
export function slugLabel(label: string): string {
  const s = label
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40)
    .replace(/-+$/, "");
  return s === "" ? "session" : s;
}

/** `2026-12-05T0900` (UTC) for a session file name. */
function stamp(d: Date): string {
  return d.toISOString().slice(0, 16).replace(":", "");
}

export class SessionWriter {
  /** The file name, `YYYY-MM-DDTHHMM-<label>.jsonl` (`-2`, `-3`, … when that name is taken). */
  readonly name: string;
  /** The file's full path. */
  readonly path: string;
  private closed = false;

  private constructor(dir: string, name: string) {
    this.name = name;
    this.path = join(dir, name);
  }

  /** Creates the file (never overwriting one) and writes the header line. */
  static create(dir: string, label: string, header: object, now: Date): SessionWriter {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const base = `${stamp(now)}-${slugLabel(label)}`;
    for (let i = 1; ; i++) {
      const session = i === 1 ? base : `${base}-${i}`;
      const fixed = { type: "header", format: SESSION_FORMAT, version: SESSION_FORMAT_VERSION, session };
      // The fixed fields come first and the header cannot override them.
      const line = JSON.stringify(Object.assign({ ...fixed }, header, fixed));
      try {
        writeFileSync(join(dir, `${session}.jsonl`), `${line}\n`, { flag: "wx", mode: 0o600 });
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "EEXIST") continue;
        throw e;
      }
      return new SessionWriter(dir, `${session}.jsonl`);
    }
  }

  append(l: SessionLine): void {
    if (this.closed) throw new Error(`session file ${this.name} is closed`);
    appendFileSync(this.path, `${JSON.stringify(l)}\n`);
  }

  close(): void {
    this.closed = true;
  }
}
