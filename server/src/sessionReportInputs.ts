import { join } from "node:path";
import type { CarEvent } from "./carLog.js";
import { localTime } from "./formatCommon.js";
import type { OdometerOffsets } from "./mileage.js";
import { comparedBlock3, diffSessions, mergeSessions, pickPair, sameRead, type MergedSnapshot } from "./sessionDiff.js";
import type { SessionSnapshot, SnapshotRead, SnapshotStore } from "./snapshotStore.js";
import { readTrendSeed, TREND_SEED_FILE, trendRows, type TrendRows } from "./trend.js";
import { maskDeep, vinsIn } from "./vinMask.js";

/**
 * What the stored-session reports are made from: a session with those of its read, the one before
 * it and what changed, and the trend up to it. Reads the Mac's own files only.
 */

/**
 * The snapshot of a read: its first session (the one asked for) merged with the others of `starts`
 * (`sameRead`); a session file that cannot be read is left out. Null when the first cannot be read.
 */
export function loadRead(store: Sessions, starts: string[]): MergedSnapshot | null {
  const first = store.load(starts[0]!);
  if (!first) return null;
  return mergeSessions([first, ...starts.slice(1).flatMap((st) => store.load(st) ?? [])]);
}

/**
 * The newest stored read of a key (`ECU:JOB[:ARGS]`, as SessionSnapshot.reads is keyed) from the
 * sessions that started before every session of `read`, newest first: ediabas_changes and the
 * trend compare with it when the previous read lacks the job. A session is loaded only when a key
 * is asked for, once; one that cannot be read is skipped.
 */
export function earlierReads(store: Sessions, sessions: { start: string }[], read: string[]): (key: string) => SnapshotRead | undefined {
  const first = Math.min(...read.map((s) => Date.parse(s)).filter(Number.isFinite));
  const older = sessions.filter((s) => Date.parse(s.start) < first);
  const loaded = new Map<string, SessionSnapshot | null>();
  return (key) => {
    for (const s of older) {
      if (!loaded.has(s.start)) loaded.set(s.start, store.load(s.start));
      const r = loaded.get(s.start)?.reads[key];
      if (r) return r;
    }
    return undefined;
  };
}

/** What the reports ask of the snapshot store. */
type Sessions = Pick<SnapshotStore, "sessions" | "load">;

/**
 * The store for a report that is passed on: each session loaded once, and (unless `showVin`) the VIN
 * taken out of every stored value before a view can shorten it. `vins`: those found in any stored
 * session, not only the ones the report shows.
 */
export function visitStore(store: Sessions, showVin: boolean): { store: Sessions; vins: string[] } {
  const loaded = new Map<string, SessionSnapshot>();
  for (const { start } of store.sessions()) {
    const s = store.load(start);
    if (!s) continue;
    loaded.set(start, s);
  }
  const vins = vinsIn([...loaded.values()].flatMap((s) => Object.values(s.reads)));
  // Cleaned when asked for: a report shows a few of the sessions.
  const clean = new Map<string, SessionSnapshot>();
  const load = (start: string): SessionSnapshot | null => {
    const s = clean.get(start) ?? loaded.get(start);
    if (s === undefined) return null;
    if (!clean.has(start)) clean.set(start, showVin ? s : maskDeep(s, vins));
    return clean.get(start)!;
  };
  return { store: { sessions: () => store.sessions(), load }, vins };
}

/** A stored visit: the session with those of its read, and its comparison with the one before. */
export interface StoredVisit {
  cur: MergedSnapshot;
  /** The text of ediabas_changes, or why there is none, for a reader who does not know the bridge. */
  diff: string;
  /** Why there is no comparison, as ediabas_changes says it (sessions and their times); only without one. */
  why?: string;
  /** The start (ISO) of the session compared with; undefined: none. */
  prevStart?: string;
  /** The snapshot compared with. */
  prev?: MergedSnapshot;
  /** The earlier KGM_60 block-3 read `diff` is checked against, for the views of blocks 1 and 3. */
  block3Previous?: SnapshotRead;
}

/** The visit of `session` (its start; default the newest), or `{ none }`: why there is none. */
export function storedVisit(store: Sessions, session: string | undefined, offsets: OdometerOffsets, events: CarEvent[]): StoredVisit | { none: string } {
  const sessions = store.sessions();
  const pair = pickPair(sessions, session);
  // pickPair also errors for a real session with nothing to compare.
  const start = "cur" in pair ? pair.cur : sessions.find((s) => s.start === (session ?? sessions[0]?.start)?.trim())?.start;
  if (start === undefined) return { none: "error" in pair ? pair.error : "No car session is stored on this Mac yet." };
  const cur = loadRead(store, sameRead(sessions, start));
  if (!cur) return { none: `The session file of ${start} could not be read or holds no reads.` };
  if ("error" in pair) return { cur, diff: "No earlier visit is stored to compare with.", why: pair.error };
  const prev = loadRead(store, pair.prevRead);
  if (!prev) return { cur, diff: "The visit before this one could not be read, so nothing is compared.", why: `The session file of ${pair.prev} could not be read or holds no reads; nothing to compare.` };
  const earlier = earlierReads(store, sessions, pair.prevRead);
  const block3Previous = comparedBlock3(cur, prev, earlier);
  return { cur, prev, prevStart: pair.prev, diff: diffSessions(cur, prev, offsets, { carLog: events, earlier }), ...(block3Previous ? { block3Previous } : {}) };
}

/** The trend's rows up to and with the read of `start`: at most `last` stored reads, and no hand-kept row after it. */
export function trendUpTo(store: Sessions, dataDir: string, start: string, last: number, events: CarEvent[]): TrendRows {
  const sessions = store.sessions().filter((s) => s.start <= start);
  const groups: string[][] = [];
  for (let rest = sessions; rest.length; ) {
    const read = sameRead(rest, rest[0]!.start);
    groups.push(read);
    rest = rest.filter((x) => !read.includes(x.start));
  }
  // One more than shown: the oldest shown row compares with the read before it.
  const loaded = groups.slice(0, last + 1).map((g) => loadRead(store, g));
  const reads = loaded.slice(0, last).filter((x): x is MergedSnapshot => x !== null).reverse();
  const oldest = groups[Math.min(last, groups.length - 1)];
  const day = localTime(new Date(start)).slice(0, 10);
  const seed = readTrendSeed(join(dataDir, TREND_SEED_FILE));
  return trendRows(reads, seed && "rows" in seed ? { rows: seed.rows.filter((r) => r.date <= day) } : null, [], {
    before: loaded[last] ?? undefined,
    olderReads: Math.max(0, groups.length - last),
    earlier: oldest ? earlierReads(store, sessions, oldest) : undefined,
    carLog: events,
  });
}

/** The stored sessions with these starts; one that cannot be read is left out. */
export const loadSessions = (store: Sessions, starts: string[]): SessionSnapshot[] => starts.flatMap((st) => store.load(st) ?? []);

/**
 * ediabas_changes' text for the session starting at `chosen` (default the newest): its read
 * compared with the previous one, with the car log and the older reads; or why there is nothing
 * to compare. ediabas_drain_read prints the same text when its read is complete.
 */
export function changesText(store: Sessions, chosen: string | undefined, offsets: OdometerOffsets, events: CarEvent[]): string {
  const sessions = store.sessions();
  const pair = pickPair(sessions, chosen);
  if ("error" in pair) return pair.error;
  const cur = loadRead(store, pair.curRead);
  const prev = loadRead(store, pair.prevRead);
  if (!cur || !prev) return `The session file of ${!cur ? pair.cur : pair.prev} could not be read or holds no reads; nothing to compare.`;
  return diffSessions(cur, prev, offsets, { carLog: events, earlier: earlierReads(store, sessions, pair.prevRead) });
}
