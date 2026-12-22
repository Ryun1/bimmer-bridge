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

/** Per variant, the group names that reads of a comparison were sent to, and whether they are told apart. */
export type Groups = ReadonlyMap<string, { names: ReadonlySet<string>; apart: boolean }>;

/**
 * The group names in one visit's reads. Two of one variant are told apart (a left and a right module
 * on one SGBD, say) when the visit holds the same job with the same arguments sent to both: nobody
 * reads one module twice over by two names. Otherwise they are two names of one module.
 */
function groupsIn(visit: Iterable<Pick<Reading, "asked" | "module" | "job" | "args">>): Groups {
  const out = new Map<string, { names: Set<string>; apart: boolean }>();
  const sentTo = new Map<string, string>();
  for (const r of visit) {
    if (r.asked === r.module) continue;
    const g = out.get(r.module) ?? { names: new Set<string>(), apart: false };
    out.set(r.module, g);
    g.names.add(r.asked);
    const key = JSON.stringify([r.module, r.job, r.args.toUpperCase()]);
    const other = sentTo.get(key);
    if (other === undefined) sentTo.set(key, r.asked);
    else if (other !== r.asked) g.apart = true;
  }
  return out;
}

const joined = (a: Groups, b: Groups): Groups => {
  const out = new Map(a);
  for (const [variant, g] of b) {
    const had = a.get(variant);
    out.set(variant, had ? { names: new Set([...had.names, ...g.names]), apart: had.apart || g.apart } : g);
  }
  return out;
};

/** The group names of a comparison that looks at these visits. */
export const groupsOf = (visits: Iterable<Pick<Visit, "groups">>): Groups => [...visits].reduce<Groups>((all, v) => joined(all, v.groups()), new Map());

/**
 * The one rule for "of one module": one variant is one module, by whatever names it was asked, and so
 * is one name asked, whatever answered (the module was replaced). Only where the variant's group
 * names are told apart (`groups`: of the whole comparison) are its reads of one module by the name
 * asked alone; one sent to the variant's own name, which could be either, stands alone.
 */
export function sameModule(a: Named, b: Named, groups: Groups): boolean {
  return a.asked === b.asked || (a.module === b.module && groups.get(a.module)?.apart !== true);
}

/** Who a read is from: the name asked, and the SGBD that answered (null: the engine did not say). */
export type Answered = Pick<Reading, "asked" | "module" | "variant">;

declare const sameSgbd: unique symbol;
/**
 * An earlier read answered by the SGBD that answered the later one: the only kind a difference, a
 * rate or a distance may be worked out from. Only `earlierFor` makes one.
 */
export type EarlierRead = Reading & { readonly [sameSgbd]: true };

/** The module's earlier read when another SGBD answered it: the module was replaced, and nothing is worked out between the two. */
export interface Replaced {
  replaced: Reading;
  /** `the earlier read was answered by ME9_OLD`. */
  why: string;
}

/**
 * `earlier` as a read to work out differences from for the later read `cur`, or why it is not one. A
 * read whose SGBD the engine did not name counts as the same one's: the name asked is all there is.
 */
export function earlierFor(cur: Pick<Reading, "variant">, earlier: Reading): { reading: EarlierRead } | Replaced {
  if (cur.variant && earlier.variant && cur.variant.toUpperCase() !== earlier.variant.toUpperCase()) return { replaced: earlier, why: `the earlier read was answered by ${earlier.variant.toUpperCase()}` };
  return { reading: earlier as EarlierRead };
}

/** The answer to a look-up by a variant's own name when its reads are of modules told apart. */
export interface ToldApart {
  variant: string;
  /** The group names, sorted. */
  names: string[];
  /** `SAME was read as D_A and D_B, which are told apart`: for a view that looks up a name of its own. */
  what: string;
  /** `what`, and what to do about it: where the user gave the name. */
  why: string;
}

/** What a look-up finds: a read, why the name does not say which module, or nothing: not read. */
export type Found = Reading | ToldApart | undefined;
export const isReading = (f: Found): f is Reading => f !== undefined && "sets" in f;
/** The read alone, where the reason has no place. */
export const readingIn = (f: Found): Reading | undefined => (isReading(f) ? f : undefined);

/** A name alone, as a read sent to it: of the variant that answered to it, when it is a group's. */
export function nameIn(name: string, groups: Groups): Named {
  const [variant] = [...groups].find(([, g]) => g.names.has(name)) ?? [name];
  return { asked: name, module: variant };
}

/** Why `variant` alone does not name a module, or undefined when it does. */
export function toldApart(variant: string, groups: Groups): ToldApart | undefined {
  const g = groups.get(variant);
  if (!g?.apart) return undefined;
  const names = [...g.names].sort();
  const what = `${variant} was read as ${names.slice(0, -1).join(", ")} and ${names.at(-1)}, which are told apart`;
  return { variant, names, what, why: `${what}: name one of them` };
}

/** The newest of `reads` that is of the module `of`; none, but some of its variant's modules told apart: why. */
function find(of: Named, reads: Reading[], groups: Groups, as: (r: Reading) => Named = (r) => r): Found {
  const found = newestOf(reads.filter((r) => sameModule(as(r), of, groups)));
  if (found || of.asked !== of.module || !reads.some((r) => as(r).module === of.module)) return found;
  return toldApart(of.module, groups);
}

/** The newest read of each module in `reads`, in the order the modules first come. */
export function newestOfEach(reads: readonly Reading[], groups: Groups): Reading[] {
  const found: Reading[] = [];
  for (const r of [...reads].sort((a, b) => (after(a, b) ? -1 : after(b, a) ? 1 : 0))) if (!found.some((f) => sameModule(f, r, groups))) found.push(r);
  return [...new Set(reads.map((r) => found.find((f) => sameModule(f, r, groups))!))];
}

/** The module's name in a view: its SGBD, and the name asked where the SGBD's group names are told apart. `clean`: applied to each name. */
export function moduleName(who: Named, groups: Groups, clean: (name: string) => string = (n) => n): string {
  return who.asked !== who.module && groups.get(who.module)?.apart ? `${clean(who.module)} (asked as ${clean(who.asked)})` : clean(who.module);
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
  latest(who: string | Named, job: string, args?: string, groups?: Groups): Found;
  /** The visit's reads: the newest of each name asked, job and arguments. */
  readings(): Reading[];
  /** The group names its reads were sent to. */
  groups(): Groups;
}

/** Where the timeline found the earlier read. */
export interface FoundAt {
  /** It is from a visit before the previous one, which lacks the read. */
  standIn: boolean;
  /** The group names of every visit looked at, the later one's included. */
  groups: Groups;
}

/** An earlier read to compare with. */
export type Earlier = { reading: EarlierRead } & FoundAt;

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
   * The read to compare `who`, a read of `v`, with: the previous visit's of its module, else
   * (`standIn`) the newest from a visit before that. When another SGBD answered that one it comes as
   * Replaced: no read from before it stands in. Or why the name does not say which module.
   * `wanted`: reads it refuses do not count. `groups`: of the whole comparison, when it looks at more
   * than `v` and the visits come to here.
   */
  before(v: Pick<Visit, "start">, who: Answered, job: string, o?: { args?: string; wanted?: (r: Reading) => boolean; groups?: Groups }): Earlier | (Replaced & FoundAt) | ToldApart | undefined;
  /**
   * The newest read that `wanted` takes of the module `who`, a later read, is of, of every read
   * stored: repeats within a session count too. `as`: how a read is named for the rule, default as stored.
   */
  newest(who: Answered, wanted: (r: Reading) => boolean, as?: (r: Reading) => Named): { reading: EarlierRead } | Replaced | ToldApart | undefined;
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
        return find(named(who), v.readings().filter((r) => r.job === job && r.args === args), within);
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
    before(v, who, job, { args = "", wanted = () => true, groups: within } = {}) {
      let groups = joined(within ?? new Map(), visit(v.start).groups());
      let standIn = false;
      let why: ToldApart | undefined;
      for (const w of earlier(v)) {
        groups = joined(groups, w.groups());
        const found = w.latest(who, job, args, groups);
        if (isReading(found) && wanted(found)) return { ...earlierFor(who, found), standIn, groups };
        if (found && !isReading(found)) why = found;
        standIn = true;
      }
      return why;
    },
    newest(who, wanted, as = (r) => r) {
      let groups: Groups = new Map();
      let why: ToldApart | undefined;
      for (const v of all) {
        const reads = v.sessions.flatMap((s) => load(s)!);
        groups = joined(groups, groupsIn(reads.map((r) => ({ ...as(r), job: r.job, args: r.args }))));
        const found = find(who, reads.filter((r) => Number.isFinite(r.at) && wanted(r)), groups, as);
        if (isReading(found)) return earlierFor(who, found);
        why = found ?? why;
      }
      return why;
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
  const details = v.readings().filter((r) => r.job === detailJob && sameModule(r, list, groups) && "reading" in earlierFor(list, r));
  const read = newestOf(details.filter((r) => faultSetOf(r, code) !== undefined)) ?? newestOf(details.filter((r) => r.args === String(code)));
  return read && { read, set: faultSetOf(read, code) };
}

/** The reading as the job result the formatters take. */
export const asResult = (r: Reading): JobResult => ({ ecu: r.asked, job: r.job, variant: r.variant, jobStatus: "OKAY", sets: r.sets });

const NO_TIME = "(time not known)";

/** When it was taken, in the Mac's local time. */
export const takenAt = (r: Pick<Reading, "at">): string => (Number.isFinite(r.at) ? localTime(new Date(r.at)) : NO_TIME);

/** The names two compared reads were sent to, when they are two groups of one variant: `asked as D_MOTOR, the earlier read as D_0012`; else null. */
export function namesNote(cur: Named, earlier: Named): string | null {
  if (cur.asked === earlier.asked || cur.asked === cur.module || earlier.asked === earlier.module) return null;
  return `asked as ${cur.asked}, the earlier read as ${earlier.asked}`;
}

/** The reading as the earlier read a view compares with. */
export const asStoredRead = (r: EarlierRead): StoredRead => ({ at: Number.isFinite(r.at) ? new Date(r.at).toISOString() : NO_TIME, sets: r.sets });
