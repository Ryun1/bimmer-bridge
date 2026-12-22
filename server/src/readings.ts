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
  /** The SGBD that stands for the module: the variant when the car named one, else the name asked. Upper case. Whether two reads are of one module: sameModule. */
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

// ---------------------------------------------------------------------------
// Which reads are of one module
// ---------------------------------------------------------------------------

/** What tells a module: the name a read was sent to, and the SGBD that stands for it. */
export type Named = Pick<Reading, "asked" | "module">;

/** The name alone, as a read sent to it: what a view that looks a module up by its SGBD or group has. */
const named = (who: string | Named): Named => (typeof who === "string" ? { asked: who.toUpperCase(), module: who.toUpperCase() } : who);

/** The group names each variant answered to, over the reads of one comparison. */
export type Groups = ReadonlyMap<string, ReadonlySet<string>>;

export function groupsIn(...reads: Iterable<Named>[]): Groups {
  const out = new Map<string, Set<string>>();
  for (const list of reads) for (const r of list) if (r.asked !== r.module) out.set(r.module, (out.get(r.module) ?? new Set()).add(r.asked));
  return out;
}

const joined = (a: Groups, b: Groups): Groups => {
  const out = new Map(a);
  for (const [variant, names] of b) out.set(variant, new Set([...(a.get(variant) ?? []), ...names]));
  return out;
};

/** Two group names answered as this variant: a left and a right module, say, on one SGBD. */
const twins = (groups: Groups, variant: string): boolean => (groups.get(variant)?.size ?? 0) > 1;

/**
 * The one rule for "of one module": sent to the same name, or answered by the same variant with at
 * least one of them sent to the variant's own name. Two group names are never one module, whatever
 * answered. It is not transitive: where the comparison (`groups`, from its reads) holds two group
 * names of the variant, its own name could be either, so a read sent to that is only of one module
 * with others sent to it.
 */
export function sameModule(a: Named, b: Named, groups: Groups): boolean {
  if (a.asked === b.asked) return true;
  return a.module === b.module && (a.asked === a.module || b.asked === b.module) && !twins(groups, a.module);
}

/** The newest read of each module in `reads`, in the order the modules first come. */
export function newestOfEach(reads: readonly Reading[], groups: Groups): Reading[] {
  const found: Reading[] = [];
  for (const r of [...reads].sort((a, b) => (after(a, b) ? -1 : after(b, a) ? 1 : 0))) if (!found.some((f) => sameModule(f, r, groups))) found.push(r);
  return [...new Set(reads.map((r) => found.find((f) => sameModule(f, r, groups))!))];
}

/** The module's name in a view: its SGBD, and the name asked where two groups share that. `clean`: applied to each name. */
export function moduleName(who: Named, groups: Groups, clean: (name: string) => string = (n) => n): string {
  return who.asked !== who.module && twins(groups, who.module) ? `${clean(who.module)} (asked as ${clean(who.asked)})` : clean(who.module);
}

// ---------------------------------------------------------------------------
// Visits
// ---------------------------------------------------------------------------

/** Car sessions that started less than this apart are one visit: a read split by a pause. */
export const VISIT_GAP_MS = 6 * 3_600_000;

/**
 * One visit to the car: a car session and those that started less than VISIT_GAP_MS before it.
 * A session whose file holds no usable read (empty, torn, unreadable) is not a session.
 */
export interface Visit {
  /** The start of its newest session. */
  start: string;
  /** The starts of the sessions it was read from, newest first. */
  sessions: string[];
  /**
   * The newest read of `job` with `args` (default none) of a module: of the one a read (`who`) is of,
   * or by a name. `groups`: of the whole comparison, default the visit's own.
   */
  latest(who: string | Named, job: string, args?: string, groups?: Groups): Reading | undefined;
  /** The visit's reads: the newest of each name asked, job and arguments. */
  readings(): Reading[];
  /** The group names its reads were sent to. */
  groups(): Groups;
}

/** An earlier read to compare with. */
export interface Earlier {
  reading: Reading;
  /** It is from a visit before the previous one, which lacks the read. */
  standIn: boolean;
  /** The group names of every visit looked at, the later one's included. */
  groups: Groups;
}

export interface Timeline {
  /** The stored car sessions, newest first: every one is loaded to tell. */
  readonly sessions: readonly { start: string }[];
  /** The newest visit; undefined when no session is stored. */
  readonly newestVisit: Visit | undefined;
  /** Whether a session file has this start, and whether it holds a usable read. */
  holds(start: string): "reads" | "nothing" | "no file";
  /** The starts of the files newer than every session, newest first: none holds a usable read. */
  readonly passedOver: string[];
  /** Newest first; with `upTo`, as they were at the session with that start. */
  visits(upTo?: string): Visit[];
  /** The visit that the stored session with this start ends. */
  visit(start: string): Visit;
  /** One car session alone. */
  session(start: string): Visit;
  /** The visits before `v`, newest first, each loaded when it is come to. */
  earlier(v: Pick<Visit, "start">): Iterable<Visit>;
  /** The visit before `v`. */
  previous(v: Pick<Visit, "start">): Visit | undefined;
  /**
   * The read to compare `v`'s with, of the module that `who` (a read, or a name) is of: the previous
   * visit's, else (`standIn`) the newest from a visit before that. `wanted`: reads it refuses do not count.
   */
  before(v: Pick<Visit, "start">, who: string | Named, job: string, args?: string, wanted?: (r: Reading) => boolean): Earlier | undefined;
  /**
   * The newest read that `wanted` takes of the module `who` is of, of every read stored: repeats
   * within a session count too. `as`: how a read is named for the rule, default as stored.
   */
  newest(who: Named, wanted: (r: Reading) => boolean, as?: (r: Reading) => Named): Reading | undefined;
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

/** Whether `r` names `name`: as the SGBD that answered, or as the name asked. For a list of names, not for comparing reads (sameModule). */
export const isFrom = (r: Named, name: string): boolean => r.module === name || r.asked === name;

/** The stored sessions as a timeline. A session is loaded when it is first asked for, once. */
export function timelineOf(store: ReadStore): Timeline {
  const files = store.sessions();
  const loaded = new Map<string, Reading[] | null>();
  const load = (start: string): Reading[] | null => {
    if (!loaded.has(start)) loaded.set(start, store.readings(start));
    return loaded.get(start)!;
  };
  /** The one place that says what a session is: a file with a usable read. */
  const held = (start: string): boolean => (load(start)?.length ?? 0) > 0;

  const gather = (starts: string[]): Reading[] => {
    const newest = new Map<string, Reading>();
    for (const start of starts) {
      for (const r of load(start)!) {
        const key = JSON.stringify([r.asked, r.job, r.args.toUpperCase()]);
        const had = newest.get(key);
        // Within a session the one stored last stands, whatever the clock did.
        if (!had || had.session === r.session || after(r, had)) newest.set(key, r);
      }
    }
    return [...newest.values()];
  };
  /** `starts`: files, newest first; the ones that are no session are left out. */
  const visitOf = (start: string, starts: string[]): Visit => {
    let sessions: string[] | undefined;
    let readings: Reading[] | undefined;
    let groups: Groups | undefined;
    const v: Visit = {
      start,
      get sessions() {
        return (sessions ??= starts.filter(held));
      },
      readings: () => (readings ??= gather(v.sessions)),
      groups: () => (groups ??= groupsIn(v.readings())),
      latest(who, job, args = "", within = v.groups()) {
        const of = named(who);
        return newestOf(v.readings().filter((r) => r.job === job && r.args === args && sameModule(r, of, within)));
      },
    };
    return v;
  };
  /** The visits of `list` (files, newest first), one after the other. */
  function* walk(list: readonly { start: string }[]): Generator<Visit> {
    for (let rest = list; rest.length; ) {
      const { start } = rest[0]!;
      if (!held(start)) {
        rest = rest.slice(1);
        continue;
      }
      const starts = sameVisit(rest, start);
      yield visitOf(start, starts);
      rest = rest.filter((s) => !starts.includes(s.start));
    }
  }
  /** `walk`, each visit made once however often it is gone through. */
  const kept = (list: readonly { start: string }[]): Iterable<Visit> => {
    const source = walk(list);
    const made: Visit[] = [];
    return {
      *[Symbol.iterator]() {
        for (let i = 0; ; i++) {
          if (i === made.length) {
            const next = source.next();
            if (next.done) return;
            made.push(next.value);
          }
          yield made[i]!;
        }
      },
    };
  };
  const first = (visits: Iterable<Visit>): Visit | undefined => {
    for (const v of visits) return v;
    return undefined;
  };

  const all = kept(files);
  const before = new Map<string, Iterable<Visit>>();
  const earlier = (v: Pick<Visit, "start">): Iterable<Visit> => {
    let found = before.get(v.start);
    if (!found) before.set(v.start, (found = kept(files.filter((s) => Date.parse(v.start) - Date.parse(s.start) >= VISIT_GAP_MS))));
    return found;
  };
  const visits = new Map<string, Visit>();
  const visit = (start: string): Visit => {
    let v = visits.get(start);
    if (!v) visits.set(start, (v = visitOf(start, sameVisit(files, start))));
    return v;
  };

  return {
    get sessions() {
      return files.filter((s) => held(s.start));
    },
    get newestVisit() {
      return first(all);
    },
    holds: (start) => (!files.some((s) => s.start === start) ? "no file" : held(start) ? "reads" : "nothing"),
    get passedOver() {
      const newest = files.findIndex((s) => held(s.start));
      return files.slice(0, newest < 0 ? files.length : newest).map((s) => s.start);
    },
    visits: (upTo) => [...(upTo === undefined ? all : walk(files.filter((s) => s.start <= upTo)))],
    visit,
    session: (start) => visitOf(start, [start]),
    earlier,
    previous: (v) => first(earlier(v)),
    before(v, who, job, args = "", wanted = () => true) {
      const of = named(who);
      let groups = joined(groupsIn([of]), visit(v.start).groups());
      let standIn = false;
      for (const w of earlier(v)) {
        groups = joined(groups, w.groups());
        const reading = w.latest(of, job, args, groups);
        if (reading && wanted(reading)) return { reading, standIn, groups };
        standIn = true;
      }
      return undefined;
    },
    newest(who, wanted, as = (r) => r) {
      let groups = groupsIn([who]);
      for (const v of all) {
        const reads = v.sessions.flatMap((s) => load(s)!);
        groups = joined(groups, groupsIn(reads.map(as)));
        const found = newestOf(reads.filter((r) => Number.isFinite(r.at) && wanted(r) && sameModule(as(r), who, groups)));
        if (found) return found;
      }
      return undefined;
    },
  };
}

/** The fault set of `code` in a list or detail read. */
export const faultSetOf = (r: Reading, code: number): ResultSet | undefined => r.sets.find((x) => isFaultSet(x) && faultCodeOf(x) === code);

/**
 * The visit's newest detail read (`detailJob`) of `code` for the fault or info list `list`, whatever
 * name of the module it was sent to: the one whose own set has the code (`set`), else the one
 * asked for it. `groups`: of the whole comparison, default the visit's own.
 */
export function detailOf(v: Pick<Visit, "readings" | "groups">, list: Reading, detailJob: string, code: number, groups: Groups = v.groups()): { read: Reading; set: ResultSet | undefined } | undefined {
  const details = v.readings().filter((r) => r.job === detailJob && sameModule(r, list, groups));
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
