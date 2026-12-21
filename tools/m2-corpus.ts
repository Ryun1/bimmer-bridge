#!/usr/bin/env node
/**
 * M2's recordings as one job and one recording per session (corpus e, plan 4 task 11). Talks to
 * nothing; writes only new files under --out.
 *
 *   node tools/m2-corpus.ts build --trip NAME --recordings DIR --jobs FILE.json [--repeat N] --out DIR
 *
 * Splits every *.jsonl of --recordings (but names starting with ".", such as macOS's "._" files)
 * into sessions (a session starts at each "open" event:
 * telegrams-lib.ts splitSessions), in file-name order then session order, and pairs session k
 * with job k of --jobs (an array of { "ecu", "job" }, as tools/sessions/session-*.json), the list taken
 * --repeat times over (default 1). It writes OUT/sessions/<trip>-<kk>.jsonl, kk from 01, and
 * OUT/jobs-<trip>.json, a `coverage run` job list of one run per session (run <trip>-<kk>, sgbd
 * the job's ecu, jobs its one job), so that `coverage run --replay-dir OUT/sessions` and
 * `ediabasd-run run` replay each run's own session. It prints counts only: sessions per file,
 * then the totals.
 *
 * It writes nothing unless the sessions and jobs are the same number, and never overwrites: if an
 * output exists or an input cannot be read, it writes nothing and exits 1 (2 on a usage error, or
 * on a *.jsonl or a --jobs that is not a regular file, as a folder or a FIFO: telegrams-lib.ts
 * readRegularFile).
 * The job list is written last: a folder with OUT/jobs-<trip>.json holds the trip's whole build.
 * If a write fails (OUT is a file, no permission, a full disk), it says so in one line, writes no
 * job list, removes the session files it wrote (and names any it could not) and the folders it
 * made, if empty, and exits 1.
 * The outputs stay outside the repo: a C_FA_LESEN reply holds the VIN.
 */
import { existsSync, mkdirSync, readdirSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { NotARegularFile, readRegularFile, recordingLines, splitSessions } from "./telegrams-lib.ts";

const USAGE = "usage: m2-corpus.ts build --trip NAME --recordings DIR --jobs FILE.json [--repeat N] --out DIR";

export interface Job {
  ecu: string;
  job: string;
}

export interface PairedRun {
  /** kk: the session's number from 01, two digits at least. */
  run: string;
  ecu: string;
  job: string;
  lines: string[];
}

/**
 * Session k with job k of jobs taken repeat times over. Throws, pairing nothing, unless the
 * sessions and the repeated jobs are the same number and there is at least one session.
 */
export function pairSessions(sessions: string[][], jobs: Job[], repeat: number): PairedRun[] {
  if (!Number.isInteger(repeat) || repeat < 1) throw new Error(`repeat must be a whole number from 1, not ${repeat}`);
  const total = jobs.length * repeat;
  if (sessions.length !== total) {
    const times = repeat === 1 ? "" : ` (${jobs.length} jobs, ${repeat} times)`;
    throw new Error(`${sessions.length} sessions but ${total} jobs${times}: they do not pair`);
  }
  if (sessions.length === 0) throw new Error("no session to pair");
  return sessions.map((lines, k) => {
    const { ecu, job } = jobs[k % jobs.length]!;
    return { run: String(k + 1).padStart(2, "0"), ecu, job, lines };
  });
}

function readJobs(path: string): Job[] {
  const doc: unknown = JSON.parse(readRegularFile(path, "utf8"));
  const ok = (j: unknown): j is Job =>
    typeof j === "object" && j !== null && typeof (j as Job).ecu === "string" && typeof (j as Job).job === "string";
  if (!Array.isArray(doc) || !doc.every(ok)) throw new Error(`${path}: not an array of { "ecu", "job" }`);
  return doc.map(({ ecu, job }) => ({ ecu, job }));
}

interface BuildArgs {
  trip: string;
  recordings: string;
  jobs: string;
  repeat: number;
  out: string;
}

function build({ trip, recordings, jobs: jobsPath, repeat, out }: BuildArgs): number {
  let runs: PairedRun[];
  let files: string[];
  try {
    files = readdirSync(recordings).filter((f) => f.endsWith(".jsonl") && !f.startsWith(".")).sort();
    const sessions = files.flatMap((f) => {
      const own = splitSessions(recordingLines(readRegularFile(join(recordings, f), "utf8")));
      console.log(`  ${f}: ${own.length} sessions`);
      return own;
    });
    runs = pairSessions(sessions, readJobs(jobsPath), repeat);
  } catch (e) {
    if (e instanceof NotARegularFile) {
      console.error(`m2-corpus: ${e.path}: ${e.message}: nothing written`);
      return 2;
    }
    console.error(`m2-corpus: ${trip}: ${e instanceof Error ? e.message : String(e)}: nothing written`);
    return 1;
  }
  const sessionsDir = join(out, "sessions");
  const listPath = join(out, `jobs-${trip}.json`);
  const sessionPath = (r: PairedRun) => join(sessionsDir, `${trip}-${r.run}.jsonl`);
  // Every refusal before the first write.
  for (const p of [listPath, ...runs.map(sessionPath)]) {
    if (existsSync(p)) {
      console.error(`m2-corpus: ${p} exists: nothing written`);
      return 1;
    }
  }
  const written: string[] = [];
  // The first folder this build made (mkdirSync's answer), if any: a failed build removes the
  // folders it made, from OUT/sessions up to that one, when they are empty.
  let made: string | undefined;
  try {
    made = mkdirSync(sessionsDir, { recursive: true });
    for (const r of runs) {
      try {
        writeFileSync(sessionPath(r), r.lines.join("\n") + "\n", { flag: "wx" });
      } catch (e) {
        // A write that failed after creating the file (a full disk) leaves part of it: ours to
        // remove. EEXIST: another process made it after the check above; not ours.
        if ((e as NodeJS.ErrnoException).code !== "EEXIST" && existsSync(sessionPath(r))) written.push(sessionPath(r));
        throw e;
      }
      written.push(sessionPath(r));
    }
    const list = { runs: runs.map((r) => ({ run: `${trip}-${r.run}`, sgbd: r.ecu, jobs: [r.job] })) };
    // Last: the job list marks a whole build.
    writeFileSync(listPath, JSON.stringify(list, null, 1) + "\n", { flag: "wx" });
  } catch (e) {
    const left = written.filter((p) => {
      try {
        rmSync(p);
        return false;
      } catch {
        return true;
      }
    });
    if (made !== undefined) {
      const top = resolve(made);
      for (let d = resolve(sessionsDir); ; d = dirname(d)) {
        try {
          rmdirSync(d);
        } catch {
          break; // not empty (a file left), or gone: what is above it stays
        }
        if (d === top || dirname(d) === d) break;
      }
    }
    const message = e instanceof Error ? e.message : String(e);
    console.error(`m2-corpus: ${trip}: ${message}: the build is incomplete: no job list was written; ${left.length} session files left${left.length > 0 ? `: ${left.join(", ")}` : ""}`);
    return 1;
  }
  console.log(`${trip}: ${runs.length} sessions in ${files.length} files, ${runs.length} jobs: wrote ${listPath} and ${runs.length} recordings to ${sessionsDir}`);
  return 0;
}

/** The value of each --name of names, once each, with nothing else on the line; null if not so. */
function options(args: string[], names: string[]): Map<string, string> | null {
  const found = new Map<string, string>();
  for (let i = 0; i < args.length; i += 2) {
    const name = args[i]!;
    const value = args[i + 1];
    if (!names.includes(name) || found.has(name) || value === undefined || value.startsWith("--")) return null;
    found.set(name, value);
  }
  return found;
}

export function main(argv: string[]): number {
  const [cmd, ...rest] = argv;
  const o = cmd === "build" ? options(rest, ["--trip", "--recordings", "--jobs", "--repeat", "--out"]) : null;
  const trip = o?.get("--trip");
  const recordings = o?.get("--recordings");
  const jobs = o?.get("--jobs");
  const out = o?.get("--out");
  const repeatText = o?.get("--repeat") ?? "1";
  // The trip names files: a plain name only.
  const tripOk = trip !== undefined && /^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(trip);
  if (tripOk && recordings !== undefined && jobs !== undefined && out !== undefined && /^[1-9]\d*$/.test(repeatText)) {
    return build({ trip, recordings, jobs, repeat: Number(repeatText), out });
  }
  console.error(USAGE);
  return 2;
}

if (import.meta.main) process.exitCode = main(process.argv.slice(2));
