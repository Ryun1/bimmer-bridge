import type { JobResult } from "./apiTypes.js";
import { localTime, type ResultSet } from "./formatCommon.js";
import { faultCodeOf, isFaultSet } from "./formatEdiabas.js";
import type { StoredRead } from "./historyStore.js";

/**
 * The one model behind every view of stored reads: what a module answered and when (`Reading`),
 * the car sessions that make up one visit to the car (`Visit`), and the visits in order
 * (`Timeline`), which alone says what "the earlier read" is. Reads the store only; nothing is sent
 * to the car.
 */

/** One stored read: only full reads with job status OKAY are stored. */
export interface Reading {
  /** When it was taken (ms since the epoch); NaN when the stored time is not one. */
  at: number;
  /** The start of its car session, `YYYY-MM-DDTHH:mm:ssZ`. */
  session: string;
  /** The name the job was sent to, upper case: an SGBD or a group. */
  asked: string;
  /** The SGBD that answered, as the engine named it; null when it did not. */
  variant: string | null;
  /** The module: the variant when the car named one, else the name asked. Upper case. */
  module: string;
  /** Upper case. */
  job: string;
  args: string;
  sets: ResultSet[];
}

/** A stored read as a Reading. */
export function readingOf(session: string, r: { at: string; asked: string; variant: string | null; job: string; args: string; sets: ResultSet[] }): Reading {
  const asked = r.asked.toUpperCase();
  const variant = r.variant || null;
  return { at: Date.parse(r.at), session, asked, variant, module: variant?.toUpperCase() ?? asked, job: r.job.toUpperCase(), args: r.args, sets: r.sets };
}

/** What a timeline is made from: the stored car sessions. */
export interface ReadStore {
  /** Newest first. */
  sessions(): { start: string }[];
  /** Every read of the session with this start, in the order they were stored; null when it holds none or cannot be read. */
  readings(start: string): Reading[] | null;
}

/** Car sessions that started less than this apart are one visit: a read split by a pause. */
export const VISIT_GAP_MS = 6 * 3_600_000;

/** One visit to the car: a car session and those that started less than VISIT_GAP_MS before it. */
export interface Visit {
  /** The start of its newest session. */
  start: string;
  /** The starts of the sessions it was read from, newest first; one whose file holds no read is left out. */
  sessions: string[];
  /** The newest read of `job` with `args` (default none) of a module, by its own name or the name asked. */
  latest(module: string, job: string, args?: string): Reading | undefined;
  /**
   * The visit's reads: the newest of each name asked, job and arguments. None when the newest
   * session holds no read, so that a view says so instead of showing an older session as the visit.
   */
  readings(): Reading[];
}

export interface Timeline {
  /** The stored car sessions, newest first. */
  sessions: readonly { start: string }[];
  /** Newest first; with `upTo`, as they were at the session with that start. */
  visits(upTo?: string): Visit[];
  /** The visit that the stored session with this start ends. */
  visit(start: string): Visit;
  /** One car session alone. */
  session(start: string): Visit;
  /** The visits before `v`, newest first: the first is the previous one. */
  earlier(v: Pick<Visit, "start">): Visit[];
  /**
   * The read to compare `v`'s with: the previous visit's, else (`standIn`) the newest from a visit
   * before that. `wanted`: reads it refuses do not count.
   */
  before(v: Pick<Visit, "start">, module: string, job: string, args?: string, wanted?: (r: Reading) => boolean): { reading: Reading; standIn: boolean } | undefined;
  /** The newest read that `wanted` takes, of every read stored: repeats within a session count too. */
  newest(wanted: (r: Reading) => boolean): Reading | undefined;
}

/** `start` and the sessions that started less than VISIT_GAP_MS before it. `sessions` and the answer newest first. */
export function sameVisit(sessions: readonly { start: string }[], start: string): string[] {
  const ms = Date.parse(start);
  return sessions.filter((s) => s.start === start || (s.start < start && ms - Date.parse(s.start) < VISIT_GAP_MS)).map((s) => s.start);
}

/** Taken after `b`; a read whose time is not known is before any other. */
const after = (a: Reading, b: Reading): boolean => a.at > b.at || (Number.isNaN(b.at) && !Number.isNaN(a.at));

/** The newest of `readings`; of two with one time, the first. */
export function newestOf(readings: Iterable<Reading>): Reading | undefined {
  let found: Reading | undefined;
  for (const r of readings) if (!found || after(r, found)) found = r;
  return found;
}

/** Whether `r` came from the module `name`: its own name, or the name asked. */
export const isFrom = (r: Reading, name: string): boolean => r.module === name || r.asked === name;

/** The stored sessions as a timeline. A session is loaded when it is first asked for, once. */
export function timelineOf(store: ReadStore): Timeline {
  const sessions = store.sessions();
  const loaded = new Map<string, Reading[] | null>();
  const load = (start: string): Reading[] | null => {
    if (!loaded.has(start)) loaded.set(start, store.readings(start));
    return loaded.get(start)!;
  };

  const gather = (starts: string[]): { sessions: string[]; readings: Reading[] } => {
    if (!load(starts[0]!)) return { sessions: [], readings: [] };
    const held = starts.filter((s) => load(s) !== null);
    const newest = new Map<string, Reading>();
    for (const start of held) {
      for (const r of load(start)!) {
        const key = JSON.stringify([r.asked, r.job, r.args.toUpperCase()]);
        const had = newest.get(key);
        // Within a session the one stored last stands, whatever the clock did.
        if (!had || had.session === r.session || after(r, had)) newest.set(key, r);
      }
    }
    return { sessions: held, readings: [...newest.values()] };
  };
  const visitOf = (starts: string[]): Visit => {
    let made: ReturnType<typeof gather> | undefined;
    const get = () => (made ??= gather(starts));
    return {
      start: starts[0]!,
      get sessions() {
        return get().sessions;
      },
      readings: () => get().readings,
      latest: (module, job, args = "") => newestOf(get().readings.filter((r) => r.job === job && r.args === args && isFrom(r, module.toUpperCase()))),
    };
  };
  const grouped = (list: { start: string }[]): Visit[] => {
    const out: Visit[] = [];
    for (let rest = list; rest.length; ) {
      const starts = sameVisit(rest, rest[0]!.start);
      out.push(visitOf(starts));
      rest = rest.filter((s) => !starts.includes(s.start));
    }
    return out;
  };

  const before = new Map<string, Visit[]>();
  const earlier = (v: Pick<Visit, "start">): Visit[] => {
    let found = before.get(v.start);
    if (!found) before.set(v.start, (found = grouped(sessions.filter((s) => Date.parse(v.start) - Date.parse(s.start) >= VISIT_GAP_MS))));
    return found;
  };

  return {
    sessions,
    visits: (upTo) => grouped(upTo === undefined ? sessions : sessions.filter((s) => s.start <= upTo)),
    visit: (start) => visitOf(sameVisit(sessions, start)),
    session: (start) => visitOf([start]),
    earlier,
    before(v, module, job, args = "", wanted = () => true) {
      for (const [i, w] of earlier(v).entries()) {
        const reading = w.latest(module, job, args);
        if (reading && wanted(reading)) return { reading, standIn: i > 0 };
      }
      return undefined;
    },
    newest(wanted) {
      for (let rest = sessions; rest.length; ) {
        const starts = sameVisit(rest, rest[0]!.start);
        const found = newestOf(starts.flatMap((s) => load(s) ?? []).filter((r) => Number.isFinite(r.at) && wanted(r)));
        if (found) return found;
        rest = rest.filter((s) => !starts.includes(s.start));
      }
      return undefined;
    },
  };
}

/** The same module: by the variant that answered, or by the name asked when one of the two has no variant. */
const sameModule = (a: Reading, b: Reading): boolean => a.module === b.module || (a.asked === b.asked && (a.variant === null || b.variant === null));

/** The fault set of `code` in a list or detail read. */
export const faultSetOf = (r: Reading, code: number): ResultSet | undefined => r.sets.find((x) => isFaultSet(x) && faultCodeOf(x) === code);

/**
 * The visit's newest detail read (`detailJob`) of `code` for the fault or info list `list`, whatever
 * name of the module it was sent to: the one whose own set has the code (`set`), else the one
 * asked for it.
 */
export function detailOf(v: Pick<Visit, "readings">, list: Reading, detailJob: string, code: number): { read: Reading; set: ResultSet | undefined } | undefined {
  const details = v.readings().filter((r) => r.job === detailJob && sameModule(r, list));
  const read = newestOf(details.filter((r) => faultSetOf(r, code) !== undefined)) ?? newestOf(details.filter((r) => r.args === String(code)));
  return read && { read, set: faultSetOf(read, code) };
}

/** The reading as the job result the formatters take. */
export const asResult = (r: Reading): JobResult => ({ ecu: r.asked, job: r.job, variant: r.variant, jobStatus: "OKAY", sets: r.sets });

const NO_TIME = "(time not known)";

/** When it was taken, in the Mac's local time. */
export const takenAt = (r: Pick<Reading, "at">): string => (Number.isFinite(r.at) ? localTime(new Date(r.at)) : NO_TIME);

/** The reading as the earlier read a view compares with. */
export const asStoredRead = (r: Reading): StoredRead => ({ at: Number.isFinite(r.at) ? new Date(r.at).toISOString() : NO_TIME, sets: r.sets });
