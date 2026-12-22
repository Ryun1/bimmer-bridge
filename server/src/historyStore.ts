import type { Meaning } from "./valueMeanings.js";
import type { JobResult } from "./apiTypes.js";
import type { OdometerOffsets } from "./mileage.js";
import type { ResultSet } from "./formatCommon.js";
import type { CarEvent } from "./carLog.js";

/**
 * The history-type jobs, whose reads a view marks with what is new since an earlier one, and what
 * such a view is given. Which stored read is the earlier one: readings.ts.
 */

/** One stored read: when it was taken (ISO 8601) and its result sets. */
export interface StoredRead {
  at: string;
  sets: ResultSet[];
}

/** What a history job's view is given besides the result. */
export interface ViewContext {
  /** The read to compare with: the previous visit's, else the newest before it; for a live job the last one stored. */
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
  /** KGM blocks 1 and 3: the earlier read of block 3 that the counter is checked against, one for both tables. Default for block 3: `previous`. */
  block3Previous?: StoredRead;
  /** Why the counter is not checked, when there is an earlier read of block 3 but not one to check against. */
  block3NotChecked?: string;
  /** The car log's live events: a dated wake-up row names the fuses out at its time; none: nothing added. */
  carLog?: CarEvent[];
}

export const NOT_COMPARED_TRIMMED = "trimmed with results";
export const NOT_COMPARED_FIRST = "no read from an earlier visit stored";
export const NOT_COMPARED_NONE = "no earlier read stored";
export const NOT_COMPARED_UNSTORED = "the read could not be stored (see the server log)";
export const NOT_COMPARED_STATUS = "job status not reported as OKAY";
export const NOT_COMPARED_EMPTY = "no result sets returned";

/** The history-type jobs, by SGBD. */
const HISTORY_JOBS: Record<string, readonly string[]> = {
  KGM_60: ["STATUS_HISTORIENSPEICHER_LESEN_BLOCK_1", "STATUS_HISTORIENSPEICHER_LESEN_BLOCK_2", "STATUS_HISTORIENSPEICHER_LESEN_BLOCK_3"],
  N62_TUE: ["STATUS_SYSTEMCHECK_PM_INFO_1", "STATUS_SYSTEMCHECK_PM_INFO_2"],
  CAS: ["STATUS_ZVFH_RINGBUFFER"],
};

/**
 * Stored jobs that log as they happen (a press of the remote with the ignition on adds an entry):
 * compared with the last stored read, even from the same visit, and they may be watched.
 */
const LIVE_JOBS = new Set(["CAS:STATUS_ZVFH_RINGBUFFER"]);

/** True when `key` (from historyKey) is compared with the last stored read rather than an earlier visit's. */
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
