import { join } from "node:path";
import type { CarEvent } from "./carLog.js";
import { localTime } from "./formatCommon.js";
import type { OdometerOffsets } from "./mileage.js";
import { diffSessions, mergeSessions, pickPair, sameRead, type MergedSnapshot } from "./sessionDiff.js";
import type { SessionSnapshot, SnapshotRead, SnapshotStore } from "./snapshotStore.js";
import { readTrendSeed, TREND_SEED_FILE, trendRows, type TrendRows } from "./trend.js";

/**
 * What the stored-session reports are made from: a session with those of its read, the one before
 * it and what changed, and the trend up to it. Reads the Mac's own files only.
 */

/**
 * The snapshot of a read: its first session (the one asked for) merged with the others of `starts`
 * (`sameRead`); a session file that cannot be read is left out. Null when the first cannot be read.
 */
export function loadRead(store: SnapshotStore, starts: string[]): MergedSnapshot | null {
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
export function earlierReads(store: SnapshotStore, sessions: { start: string }[], read: string[]): (key: string) => SnapshotRead | undefined {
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

/** A stored visit: the session with those of its read, and its comparison with the one before. */
export interface StoredVisit {
  cur: MergedSnapshot;
  /** The text of ediabas_changes, or why there is none. */
  diff: string;
  /** The start (ISO) of the session compared with; undefined: none. */
  prevStart?: string;
  /** The snapshot compared with. */
  prev?: MergedSnapshot;
}

/** The visit of `session` (its start; default the newest), or `{ none }`: why there is none. */
export function storedVisit(store: SnapshotStore, session: string | undefined, offsets: OdometerOffsets, events: CarEvent[]): StoredVisit | { none: string } {
  const sessions = store.sessions();
  const pair = pickPair(sessions, session);
  // pickPair also errors for a real session with nothing to compare.
  const start = "cur" in pair ? pair.cur : sessions.find((s) => s.start === (session ?? sessions[0]?.start)?.trim())?.start;
  if (start === undefined) return { none: "error" in pair ? pair.error : "No car session is stored on this Mac yet." };
  const cur = loadRead(store, sameRead(sessions, start));
  if (!cur) return { none: `The session file of ${start} could not be read or holds no reads.` };
  if ("error" in pair) return { cur, diff: "No earlier visit is stored to compare with." };
  const prev = loadRead(store, pair.prevRead);
  if (!prev) return { cur, diff: "The visit before this one could not be read, so nothing is compared." };
  return { cur, prev, prevStart: pair.prev, diff: diffSessions(cur, prev, offsets, { carLog: events, earlier: earlierReads(store, sessions, pair.prevRead) }) };
}

/** The trend's rows up to and with the read of `start`: at most `last` stored reads, and no hand-kept row after it. */
export function trendUpTo(store: SnapshotStore, dataDir: string, start: string, last: number, events: CarEvent[]): { trend: TrendRows; reads: MergedSnapshot[] } {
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
  const trend = trendRows(reads, seed && "rows" in seed ? { rows: seed.rows.filter((r) => r.date <= day) } : null, [], {
    before: loaded[last] ?? undefined,
    olderReads: Math.max(0, groups.length - last),
    earlier: oldest ? earlierReads(store, sessions, oldest) : undefined,
    carLog: events,
  });
  return { trend, reads };
}
