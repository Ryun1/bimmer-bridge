import { localTime } from "./formatCommon.js";
import { kmOf, relOf, rowKey, type Rec } from "./formatHistory.js";

/**
 * Clock times for KGM_60's wake-up rows (design 2026-12-21 §4, §7). The cluster stamps each row
 * with its own seconds counter ("Rel. time"), and no allowed job reads the counter's current
 * value; but block 3's newest row is the wake-up the read itself caused, so a row's time is the
 * read's time minus the counter difference: `readAt − (rel₁ − relᵢ)`. The counter restarts, so a
 * row older than a restart is not dated. Pure functions: the views call them and print.
 */

/** The largest difference between the counter's and the clock's advance for the times to be "about". */
export const ANCHOR_TOLERANCE_MS = 15 * 60_000;
/**
 * Reads less than this apart do not check each other: with the car awake over both, both share one
 * wrong anchor and still agree to the minute.
 */
export const MIN_ANCHOR_SPAN_MS = 6 * 3_600_000;
/** Rows less than this apart are one wake-up. */
export const WAKE_CLUSTER_GAP_MS = 60 * 60_000;

export interface DatedRow {
  rec: Rec;
  /** ms, or null when not dated. */
  at: number | null;
  /** Why not dated. */
  why?: "restart" | "no counter" | "mileage below the dated rows" | "no mileage";
}

export interface Dating {
  rows: DatedRow[];
  quality: "checked" | "upper-bound";
  /** One line for the view: the check and its result, or why there is none. */
  note: string;
  /**
   * The check's clause alone (`checked against the read of …: 2 min apart over 16.1 days`, or why
   * not), for a view that dates other rows from the same anchor; absent when the anchor is not dated.
   */
  check?: string;
}

const UPPER = 'times are upper bounds ("no later than")';

/** The note's head, before the check's clause; `anchor` names the row the counter is anchored on. */
export const anchorHead = (anchor = "the newest row"): string => `Times: the cluster's counter, anchored on ${anchor} as this read's own wake-up`;

/** `; times are upper bounds ("no later than")` for an upper-bound dating, else nothing. */
export const upperText = (quality: Dating["quality"]): string => (quality === "checked" ? "" : `; ${UPPER}`);


/** `2026-12-16 07:37`, local time. */
const minute = (ms: number): string => localTime(new Date(ms)).slice(0, 16);

/** Why the anchor cannot be trusted as "about", or the check's result when it can. */
function checkAnchor(records: Rec[], rel1: number, readAt: number, check?: { records: Rec[]; readAt: number } | string): { ok: boolean; text: string } {
  if (!check) return { ok: false, text: "not checked: no earlier read to check the counter against" };
  if (typeof check === "string") return { ok: false, text: `not checked: ${check}` };
  if (!Number.isFinite(check.readAt)) return { ok: false, text: "not checked: the earlier read's time is not known" };
  const then = minute(check.readAt);
  const relThen = check.records[0] ? relOf(check.records[0]) : undefined;
  if (relThen === undefined) return { ok: false, text: `not checked: the newest row of the read of ${then} has no counter` };
  const clockS = (readAt - check.readAt) / 1000;
  if (clockS <= 0) return { ok: false, text: `not checked: the read of ${then} is not earlier than this one` };
  const relS = rel1 - relThen;
  if (relS < 0) return { ok: false, text: `the counter is lower than at the read of ${then}: it restarted in between` };
  if (rowKey(records[0]!) === rowKey(check.records[0]!)) return { ok: false, text: `not checked: the newest row is the one the read of ${then} had, so this read added none` };
  if (clockS * 1000 < MIN_ANCHOR_SPAN_MS) return { ok: false, text: `not checked: the read of ${then} is less than 6 h before this one` };
  const off = Math.abs(relS - clockS);
  const apart = `${Math.round(off / 60)} min apart over ${(clockS / 86_400).toFixed(1)} days`;
  if (off * 1000 > ANCHOR_TOLERANCE_MS) return { ok: false, text: `the check against the read of ${then} failed: ${apart} (more than ${ANCHOR_TOLERANCE_MS / 60_000} min)` };
  return { ok: true, text: `checked against the read of ${then}: ${apart}` };
}

/** `records` newest first, as parseBlock gives block 3. `check`: an earlier read's block 3 and its time, or why there is none to check against. */
export function dateBlock3(records: Rec[], readAt: number, check?: { records: Rec[]; readAt: number } | string): Dating {
  if (!records.length) return { rows: [], quality: "upper-bound", note: "Times: no row to date." };
  if (!Number.isFinite(readAt)) {
    return { rows: records.map((rec) => ({ rec, at: null })), quality: "upper-bound", note: "Times: not dated: the read's time is not known." };
  }
  const rel1 = relOf(records[0]!);
  if (rel1 === undefined) {
    return {
      rows: records.map((rec) => ({ rec, at: null, why: "no counter" })),
      quality: "upper-bound",
      note: "Times: not dated: the newest row, the anchor, has no counter.",
    };
  }
  let last = rel1;
  let restartAt: string | undefined;
  let noCounter = false;
  const rows = records.map((rec): DatedRow => {
    if (restartAt !== undefined) return { rec, at: null, why: "restart" };
    const rel = relOf(rec);
    if (rel === undefined) {
      noCounter = true;
      return { rec, at: null, why: "no counter" };
    }
    // Going older, a counter higher than the newer row's: the counter restarted after this row.
    if (rel > last) {
      restartAt = rec.label;
      return { rec, at: null, why: "restart" };
    }
    last = rel;
    return { rec, at: readAt - (rel1 - rel) * 1000 };
  });
  const c = checkAnchor(records, rel1, readAt, check);
  const quality = c.ok ? "checked" : "upper-bound";
  let note = `${anchorHead()}; ${c.text}${upperText(quality)}.`;
  if (restartAt !== undefined) note += ` Rows from row ${restartAt} on are older than a counter restart and are not dated.`;
  if (noCounter) note += " Rows without a counter (0xFF…) are not dated.";
  return { rows, quality, note, check: c.text };
}

/** Block 1 rows from block 3's anchor: dated only when the row's km is at or above the oldest dated block-3 row's. */
export function dateBlock1(records: Rec[], block3: Dating): DatedRow[] {
  const anchor = block3.rows[0];
  const rel1 = anchor && anchor.at !== null ? relOf(anchor.rec) : undefined;
  if (!anchor || anchor.at === null || rel1 === undefined) return records.map((rec) => ({ rec, at: null, why: "no counter" }));
  const kms = block3.rows.flatMap((r) => (r.at !== null ? [kmOf(r.rec)] : [])).filter((k): k is number => k !== undefined);
  const floor = kms.length ? Math.min(...kms) : undefined;
  return records.map((rec): DatedRow => {
    const rel = relOf(rec);
    if (rel === undefined) return { rec, at: null, why: "no counter" };
    const km = kmOf(rec);
    if (km === undefined) return { rec, at: null, why: "no mileage" };
    // Older rows may predate a restart.
    if (floor === undefined || km < floor) return { rec, at: null, why: "mileage below the dated rows" };
    if (rel > rel1) return { rec, at: null, why: "restart" };
    return { rec, at: anchor.at! - (rel1 - rel) * 1000 };
  });
}

/** `about 2026-12-16 07:37`, `no later than 2026-12-16 07:37`, or `–`. */
export function whenText(row: DatedRow, quality: Dating["quality"]): string {
  if (row.at === null || !Number.isFinite(row.at)) return "–";
  return `${quality === "checked" ? "about" : "no later than"} ${minute(row.at)}`;
}

/** The sleeps (gaps between wake-ups; rows under WAKE_CLUSTER_GAP_MS apart are one wake-up) that end after `since`, newest first. */
export function sleepsSince(rows: DatedRow[], since: number): { from: number; to: number }[] {
  const times = rows.flatMap((r) => (r.at !== null && Number.isFinite(r.at) ? [r.at] : [])).sort((a, b) => b - a);
  /** Wake-ups newest first: `start` the oldest row's time, `end` the newest's. */
  const wakes: { start: number; end: number }[] = [];
  for (const t of times) {
    const w = wakes[wakes.length - 1];
    if (w && w.start - t < WAKE_CLUSTER_GAP_MS) w.start = t;
    else wakes.push({ start: t, end: t });
  }
  const sleeps: { from: number; to: number }[] = [];
  for (let i = 0; i + 1 < wakes.length; i++) sleeps.push({ from: wakes[i + 1]!.end, to: wakes[i]!.start });
  return sleeps.filter((s) => s.to > since);
}
