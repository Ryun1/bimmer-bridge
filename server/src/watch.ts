/**
 * ediabas_watch: one status job run again and again for a short while, printing only what
 * changed. The only tool that sends repeatedly to the car, so it is bounded: at most
 * WATCH_MAX_SECONDS and WATCH_MAX_RUNS, one run at a time, and the first error or non-OKAY
 * job status ends it.
 */
import type { JobResult } from "./apiTypes.js";
import { StoppedAtWrite, type AtWrite } from "./backend.js";
import { errorText, toBridgeError } from "./errors.js";
import { cleanName, formatKm, inlineValue, kmKeys, plural, type ResultSet } from "./formatCommon.js";
import { formatJobResult } from "./formatEdiabas.js";

export const WATCH_MAX_SECONDS = 45;
export const WATCH_MAX_RUNS = 45;
/** Each run's job timeout, so a slow last run cannot hold the call long past WATCH_MAX_SECONDS. */
export const WATCH_RUN_TIMEOUT_SECONDS = 10;

export interface WatchDeps {
  /** One run of the job, the watch's time (`atWrite`) asked as it is written; throws on any error, or StoppedAtWrite. */
  runOnce: (atWrite: AtWrite) => Promise<JobResult>;
  sleep: (ms: number) => Promise<void>;
  /** The clock (ms). */
  now: () => number;
  /** The view of the first read; default formatJobResult. */
  format?: (r: JobResult) => string;
  /** True once the MCP client has cancelled the call: no further run is started (one running finishes). Default never. */
  cancelled?: () => boolean;
}

export interface WatchResult {
  lines: string[];
  /** Runs started, the failed one included. */
  runs: number;
  /** The stop line when an error or a non-OKAY job status ended the watch; null when it ran to the end. */
  stopped: string | null;
  /** The code of the error that ended the watch; null when none did. */
  errorCode: string | null;
}

/** `+mm:ss` since the watch started. */
function stamp(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  const two = (n: number) => String(n).padStart(2, "0");
  return `+${two(Math.floor(s / 60))}:${two(s % 60)}`;
}

/** A field's value as a change line shows it: distances miles first; `(none)` when the set lacks it. */
function shown(set: ResultSet, key: string): string {
  if (!(key in set)) return "(none)";
  const v = set[key];
  return typeof v === "number" && kmKeys(set).has(key) ? formatKm(v) : inlineValue(v);
}

/** `FIELD old → new` for every field that differs (sets matched by index); empty when nothing did. */
function changes(prev: JobResult, cur: JobResult): string[] {
  const out: string[] = [];
  if (prev.jobStatus !== cur.jobStatus) out.push(`job status ${inlineValue(prev.jobStatus)} → ${inlineValue(cur.jobStatus)}`);
  if (prev.sets.length !== cur.sets.length) out.push(`result sets ${prev.sets.length} → ${cur.sets.length}`);
  const n = Math.max(prev.sets.length, cur.sets.length);
  for (let i = 0; i < n; i++) {
    const a = prev.sets[i] ?? {};
    const b = cur.sets[i] ?? {};
    for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
      // Compared whole, not as printed: a printed value is capped.
      if (key in a === key in b && JSON.stringify(a[key]) === JSON.stringify(b[key])) continue;
      out.push(`${n > 1 ? `set ${i + 1} ` : ""}${cleanName(key)} ${shown(a, key)} → ${shown(b, key)}`);
    }
  }
  return out;
}

/** The stop line for the client's cancel, one text however it was seen: "nothing more" only after a run. */
function cancelledAt(ms: number, runs: number): string {
  return `Stopped at ${stamp(ms)}: the client cancelled this call; nothing ${runs > 0 ? "more " : ""}was sent.`;
}

/** The stop line of a watch whose first run was still waiting when its time was up: nothing was sent. */
function waitedOut(ms: number): string {
  return `Stopped at ${stamp(ms)}: the watch's time was up while its first run waited behind another request; nothing was sent.`;
}

/**
 * Runs the job at t = 0, interval, 2·interval … (run start to run start; a run that takes longer
 * than the interval is followed at once, never overlapped) while t < duration and fewer than
 * WATCH_MAX_RUNS have run. The duration is judged again as a run is written: one that waited behind
 * another tool's request until the time was up is not sent. The first read prints whole; later reads print only their changes,
 * stamped `+mm:ss`, unchanged reads collapsed. The first error ends the watch with a stop line;
 * an error on the first run is thrown, as there is nothing to show. A read whose job status is
 * not OKAY is shown, then ends the watch with a stop line naming the status.
 */
export async function watchJob(deps: WatchDeps, o: { intervalSeconds: number; durationSeconds: number }): Promise<WatchResult> {
  const intervalMs = Math.min(Math.max(o.intervalSeconds, 1), 10) * 1000;
  const durationMs = Math.min(Math.max(o.durationSeconds, 1), WATCH_MAX_SECONDS) * 1000;
  const format = deps.format ?? ((r: JobResult) => formatJobResult(r));
  const t0 = deps.now();
  const lines: string[] = [];
  let runs = 0;
  let prev: JobResult | null = null;
  let quiet = 0;
  let stopped: string | null = null;
  let errorCode: string | null = null;
  let next = t0;
  const flush = () => {
    if (quiet) lines.push(`(${plural(quiet, "read")} without change)`);
    quiet = 0;
  };
  while (runs < WATCH_MAX_RUNS && next - t0 < durationMs) {
    const wait = next - deps.now();
    if (wait > 0) await deps.sleep(wait);
    const start = deps.now();
    if (start - t0 >= durationMs) break;
    // Before every run, the first included; never during one.
    if (deps.cancelled?.() === true) {
      flush();
      stopped = cancelledAt(start - t0, runs);
      lines.push(stopped);
      break;
    }
    runs++;
    next = start + intervalMs;
    let r: JobResult;
    try {
      r = await deps.runOnce((): ReturnType<AtWrite> => (deps.now() - t0 >= durationMs ? { stop: "the watch's time was up" } : {}));
    } catch (e) {
      if (e instanceof StoppedAtWrite) {
        runs--;
        flush();
        if (prev === null) {
          stopped = waitedOut(deps.now() - t0);
          lines.push(stopped);
        }
        break;
      }
      // The client cancelled while this run's request waited to be written (NativeClient
      // beforeJobWrite): the run did not happen, the same stop as the check above.
      if (toBridgeError(e).code === "cancelled") {
        runs--;
        flush();
        stopped = cancelledAt(start - t0, runs);
        lines.push(stopped);
        break;
      }
      if (prev === null) throw e;
      const err = toBridgeError(e);
      errorCode = err.code;
      flush();
      stopped = `Stopped at ${stamp(start - t0)}: ${errorText(err.code, err.message)}`;
      lines.push(stopped);
      break;
    }
    if (prev === null) lines.push(format(r));
    else {
      const changed = changes(prev, r);
      if (changed.length === 0) quiet++;
      else {
        flush();
        lines.push(...changed.map((c) => `${stamp(start - t0)} ${c}`));
      }
    }
    prev = r;
    // A job that did not end OKAY (the module refused or failed it) ends the watch after its read is shown.
    if (r.jobStatus != null && r.jobStatus !== "OKAY") {
      flush();
      stopped = `Stopped at ${stamp(start - t0)}: job status ${inlineValue(r.jobStatus)}`;
      lines.push(stopped);
      break;
    }
  }
  flush();
  lines.push(`Ran ${plural(runs, "time")} in ${Math.round((deps.now() - t0) / 1000)} s.`);
  return { lines, runs, stopped, errorCode };
}
