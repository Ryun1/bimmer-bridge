import { join } from "node:path";
import type { CarEvent } from "./carLog.js";
import { localTime } from "./formatCommon.js";
import type { OdometerOffsets } from "./mileage.js";
import { timelineOf, type Reading, type ReadStore, type Timeline, type Visit } from "./readings.js";
import { changesAsText, comparedBlock3, compareVisits, diffVisits, pickPair, type Changes } from "./sessionDiff.js";
import { readTrendSeed, TREND_SEED_FILE, trendRows, type TrendOptions, type TrendRows } from "./trend.js";
import { maskDeep, vinsIn } from "./vinMask.js";

/**
 * What the stored-session reports are made from: a visit, the one before it and what changed, and
 * the trend up to it. Reads the Mac's own files only.
 */

/**
 * The store for a report that is passed on: each session loaded once, and (unless `showVin`) the VIN
 * taken out of every stored value before a view can shorten it. `vins`: those found in any stored
 * read, not only the ones the report shows.
 */
export function visitStore(store: ReadStore, showVin: boolean): { store: ReadStore; vins: string[] } {
  const sessions = store.sessions();
  const loaded = new Map(sessions.map(({ start }) => [start, store.readings(start)]));
  const vins = vinsIn([...loaded.values()].flatMap((r) => r ?? []));
  // Cleaned when asked for: a report shows a few of the sessions.
  const readings = (start: string): Reading[] | null => {
    const r = loaded.get(start) ?? null;
    return showVin ? r : maskDeep(r, vins);
  };
  return { store: { sessions: () => sessions, readings }, vins };
}

/** A stored visit and its comparison with the one before. */
export interface StoredVisit {
  cur: Visit;
  /** The text of ediabas_changes, or why there is none, for a reader who does not know the bridge. */
  diff: string;
  /** `diff` as data; only with a comparison. */
  changes?: Changes;
  /** Why there is no comparison, as ediabas_changes says it (sessions and their times); only without one. */
  why?: string;
  /** The start (ISO) of the visit compared with; undefined: none. */
  prevStart?: string;
  /** The earlier block-3 read `diff` is checked against, for the views of blocks 1 and 3: of the module the read given is of. */
  block3Previous?: (r: Reading) => ReturnType<typeof comparedBlock3>;
}

/** One line on the session files newer than every session, or none: a read may be missing from what is shown. */
export function passedOverLine(tl: Timeline): string | null {
  const files = tl.passedOver.map((s) => localTime(new Date(s)));
  if (!files.length) return null;
  return `Passed over: the session file${files.length > 1 ? "s" : ""} of ${files.slice(0, 5).join(", ")}${files.length > 5 ? ` and ${files.length - 5} more` : ""} hold${files.length > 1 ? "" : "s"} no read that can be used.`;
}

/** `text` with passedOverLine under its first line, when the newest session is shown. */
export function withPassedOver(tl: Timeline, chosen: string | undefined, text: string): string {
  const line = chosen === undefined ? passedOverLine(tl) : null;
  if (line === null) return text;
  const [head, ...rest] = text.split("\n");
  return [head, line, ...rest].join("\n");
}

/** The visit of `session` (its start; default the newest), or `{ none }`: why there is none. */
export function storedVisit(tl: Timeline, session: string | undefined, offsets: OdometerOffsets, events: CarEvent[]): StoredVisit | { none: string } {
  const pair = pickPair(tl, session);
  if (!pair.cur) return { none: "error" in pair ? pair.error : "" };
  const { cur } = pair;
  if ("error" in pair) return { cur, diff: "No earlier visit is stored to compare with.", why: pair.error };
  const changes = compareVisits(tl, cur, offsets, events);
  return { cur, prevStart: pair.prev.start, diff: changesAsText(changes), changes, block3Previous: (r) => comparedBlock3(tl, cur, r) };
}

/** What the trend shows of `visits` (newest first): the newest `last`, oldest first. */
export function trendInputs(visits: Visit[], last: number): { shown: Visit[] } & Pick<TrendOptions, "olderReads"> {
  return { shown: visits.slice(0, last).reverse(), olderReads: Math.max(0, visits.length - last) };
}

/** The trend's rows up to and with the visit of `start`: at most `last` stored visits, and no hand-kept row after it. */
export function trendUpTo(tl: Timeline, dataDir: string, start: string, last: number, events: CarEvent[]): TrendRows {
  const { shown, ...inputs } = trendInputs(tl.visits(start), last);
  const day = localTime(new Date(start)).slice(0, 10);
  const seed = readTrendSeed(join(dataDir, TREND_SEED_FILE));
  return trendRows(tl, shown, seed && "rows" in seed ? { rows: seed.rows.filter((r) => r.date <= day) } : null, [], { ...inputs, carLog: events });
}

/**
 * ediabas_changes' text for the session starting at `chosen` (default the newest): its visit
 * compared with the previous one, with the car log and the older reads; or why there is nothing
 * to compare. ediabas_drain_read prints the same text when its read is complete.
 */
export function changesText(store: ReadStore, chosen: string | undefined, offsets: OdometerOffsets, events: CarEvent[]): string {
  const tl = timelineOf(store);
  const pair = pickPair(tl, chosen);
  return withPassedOver(tl, chosen, "error" in pair ? pair.error : diffVisits(tl, pair.cur, offsets, events));
}
