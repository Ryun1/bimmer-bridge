import { join } from "node:path";
import type { CarEvent } from "./carLog.js";
import { localTime } from "./formatCommon.js";
import type { OdometerOffsets } from "./mileage.js";
import { timelineOf, type Reading, type ReadStore, type Timeline, type Visit } from "./readings.js";
import { comparedBlock3, diffVisits, pickPair } from "./sessionDiff.js";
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
  /** Why there is no comparison, as ediabas_changes says it (sessions and their times); only without one. */
  why?: string;
  /** The start (ISO) of the visit compared with; undefined: none. */
  prevStart?: string;
  /** The earlier KGM_60 block-3 read `diff` is checked against, for the views of blocks 1 and 3. */
  block3Previous?: Reading;
}

const unreadable = (start: string): string => `The session file of ${start} could not be read or holds no reads`;

/** The visit of `session` (its start; default the newest), or `{ none }`: why there is none. */
export function storedVisit(tl: Timeline, session: string | undefined, offsets: OdometerOffsets, events: CarEvent[]): StoredVisit | { none: string } {
  const pair = pickPair(tl.sessions, session);
  // pickPair also errors for a real session with nothing to compare.
  const start = "cur" in pair ? pair.cur : tl.sessions.find((s) => s.start === (session ?? tl.sessions[0]?.start)?.trim())?.start;
  if (start === undefined) return { none: "error" in pair ? pair.error : "No car session is stored on this Mac yet." };
  const cur = tl.visit(start);
  if (!cur.readings().length) return { none: `${unreadable(start)}.` };
  if ("error" in pair) return { cur, diff: "No earlier visit is stored to compare with.", why: pair.error };
  if (!tl.visit(pair.prev).readings().length) return { cur, diff: "The visit before this one could not be read, so nothing is compared.", why: `${unreadable(pair.prev)}; nothing to compare.` };
  const block3Previous = comparedBlock3(tl, cur);
  return { cur, prevStart: pair.prev, diff: diffVisits(tl, cur, offsets, events), ...(block3Previous ? { block3Previous } : {}) };
}

/** What the trend shows of `visits` (newest first): the newest `last` that hold reads, oldest first, and what its first row compares with. */
export function trendInputs(visits: Visit[], last: number): { shown: Visit[] } & Pick<TrendOptions, "before" | "olderReads"> {
  const held = (v: Visit | undefined): v is Visit => v !== undefined && v.readings().length > 0;
  const before = visits[last];
  return { shown: visits.slice(0, last).filter(held).reverse(), before: held(before) ? before : undefined, olderReads: Math.max(0, visits.length - last) };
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
  const pair = pickPair(tl.sessions, chosen);
  if ("error" in pair) return pair.error;
  for (const start of [pair.cur, pair.prev]) if (!tl.visit(start).readings().length) return `${unreadable(start)}; nothing to compare.`;
  return diffVisits(tl, tl.visit(pair.cur), offsets, events);
}
