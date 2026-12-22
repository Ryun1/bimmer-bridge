// Stored car sessions for the tests of the views, without files. Synthetic reads only.
import { readingOf, timelineOf, type Reading, type ReadStore, type Timeline, type Visit } from "../src/readings.js";
import type { SessionSnapshot, SnapshotRead } from "../src/snapshotStore.js";

/** A stored read; `at` ISO 8601. */
export function read(ecu: string, job: string, sets: Record<string, unknown>[], at: string, args = "", variant: string | null = null): SnapshotRead {
  return { ecu, job, args, at, variant, sets };
}

export function snap(start: string, reads: SnapshotRead[]): SessionSnapshot {
  return { start, reads: Object.fromEntries(reads.map((r) => [r.args ? `${r.ecu}:${r.job}:${r.args}` : `${r.ecu}:${r.job}`, r])) };
}

export const reading = (session: string, r: SnapshotRead): Reading => readingOf(session, { ...r, asked: r.ecu, variant: r.variant ?? null });

/** The sessions as a store gives them; a session is any list of reads, so a job can be read twice in one. */
export function storeOf(sessions: { start: string; reads: SnapshotRead[] | Record<string, SnapshotRead> }[]): ReadStore {
  const by = new Map(sessions.map((s) => [s.start, Object.values(s.reads).map((r) => reading(s.start, r))]));
  return {
    sessions: () => [...by.keys()].sort().reverse().map((start) => ({ start })),
    readings: (start) => (by.get(start)?.length ? by.get(start)! : null),
  };
}

export const timeline = (...sessions: Parameters<typeof storeOf>[0]): Timeline => timelineOf(storeOf(sessions));

/** One session alone, as a visit. A session with no read is one too. */
export const visit = (s: SessionSnapshot): Visit => timeline(s).session(s.start);
