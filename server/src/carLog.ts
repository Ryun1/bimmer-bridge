import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { dirname } from "node:path";
import { cleanText, configError, invalidArguments } from "./errors.js";
import { localTime, storedTime } from "./formatCommon.js";

/**
 * The car log: dated events the owner records (a fuse out or in, locked, a drive), one JSON list in
 * `<dataDir>/car-log.json`, written whole through a temporary file and a rename, and only while the
 * file is still the one the change was made from (a second server process may write it). Nothing here
 * sends anything to the car. A removed event stays in the file and is used nowhere. The functions
 * below the store derive state (which fuses are out at a time) from the live events.
 */

export const CAR_LOG_FILE = "car-log.json";
export const CAR_LOG_MAX = 2000;
export const CAR_EVENT_KINDS = ["fuse_out", "fuse_in", "locked", "unlocked", "drive", "battery_registered", "faults_cleared", "charger_on", "charger_off", "note"] as const;
export type CarEventKind = (typeof CAR_EVENT_KINDS)[number];

export interface CarEvent {
  /** `e<n>`, n one more than the highest ever used in the file. */
  id: string;
  /** ISO 8601 UTC to the second; for a `day` event the date itself, `YYYY-MM-DD`. */
  at: string;
  /** Only the date was given. */
  day: boolean;
  kind: CarEventKind;
  /** The fuse (`F36`), for the fuse kinds only. */
  item?: string;
  /** The SGBDs the fuse powers, for `fuse_out` only. */
  modules?: string[];
  note?: string;
  /** When it was recorded (ISO 8601 UTC). */
  added: string;
  /** When car_log_remove marked it removed (ISO 8601 UTC). */
  removed?: string;
}

export interface NewCarEvent {
  kind: CarEventKind;
  at?: string;
  item?: string;
  modules?: string[];
  note?: string;
}

const FUSE_KINDS: ReadonlySet<string> = new Set(["fuse_out", "fuse_in"]);
const ITEM = /^F\d{1,3}$/i;
const MODULE = /^[A-Za-z0-9_]{1,64}$/;
const MODULES_MAX = 8;
const NOTE_MAX = 200;
const AHEAD_MS = 5 * 60_000;
const ID = /^e(\d+)$/;
/** How often a change is made again when another process wrote the file meanwhile. */
const WRITE_ATTEMPTS = 5;

const p2 = (n: number) => String(n).padStart(2, "0");
/** ISO 8601 UTC to the second. */
const isoSecond = (ms: number) => new Date(ms).toISOString().replace(/\.\d+Z$/, "Z");
/** The local calendar date of `ms`, `YYYY-MM-DD`. */
const localDate = (ms: number) => localTime(new Date(ms)).slice(0, 10);

/** A real calendar date (no 2026-02-30); month and day 1-based. */
function realDate(y: number, m: number, d: number): boolean {
  const t = new Date(Date.UTC(y, m - 1, d));
  return t.getUTCFullYear() === y && t.getUTCMonth() === m - 1 && t.getUTCDate() === d;
}

/** `YYYY-MM-DD` that is a real calendar date. */
function isDate(v: unknown): v is string {
  const m = typeof v === "string" ? /^(\d{4})-(\d{2})-(\d{2})$/.exec(v) : null;
  return m !== null && realDate(Number(m[1]), Number(m[2]), Number(m[3]));
}

/** An ISO 8601 instant (a date with a time), as the file stores `at`, `added` and `removed`. */
function isInstant(v: unknown): v is string {
  return typeof v === "string" && /^\d{4}-\d{2}-\d{2}T/.test(v) && Number.isFinite(Date.parse(v));
}

const WHEN_HINT = "Give an ISO 8601 time with a zone (2026-12-16T12:46:00Z), a local time (2026-12-16 12:46) or a date (2026-12-16).";

/**
 * `at` as given by a tool: ISO 8601 with a zone, `YYYY-MM-DD HH:MM` local, or `YYYY-MM-DD`;
 * undefined = now. A local time that does not exist at a clock change (it does not come back the
 * same when formatted in local time) is refused; an ambiguous one (clocks go back) takes the first.
 * More than 5 minutes after `now` is refused; a date is refused only when it is after today.
 * Throws invalidArguments.
 */
export function parseWhen(text: string | undefined, now: number): { at: string; day: boolean } {
  const s = (text ?? "").trim();
  if (s === "") return { at: isoSecond(now), day: false };
  const shown = cleanText(s, 40);
  let ms: number;
  let m: RegExpExecArray | null;
  if ((m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s))) {
    const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
    if (!realDate(y, mo, d)) throw invalidArguments(`"${shown}" is not a date. ${WHEN_HINT}`);
    if (s > localDate(now)) throw invalidArguments(`${shown} is ahead of today (${localDate(now)}); the car log records what was done.`);
    // Stored as the date itself, so it cannot move if the Mac's time zone changes later.
    return { at: s, day: true };
  } else if ((m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})$/.exec(s))) {
    const [y, mo, d, h, mi] = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4]), Number(m[5])];
    if (!realDate(y, mo, d) || h > 23 || mi > 59) throw invalidArguments(`"${shown}" is not a date and time. ${WHEN_HINT}`);
    ms = new Date(y, mo - 1, d, h, mi).getTime();
    if (localTime(new Date(ms)).slice(0, 16) !== `${m[1]}-${m[2]}-${m[3]} ${m[4]}:${m[5]}`) {
      throw invalidArguments(`${shown} does not exist in this Mac's time zone (the clocks changed then). Give the time with its zone, e.g. ${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:00Z.`);
    }
  } else if ((m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,9})?)?(Z|[+-]\d{2}:?\d{2})$/i.exec(s))) {
    const [y, mo, d, h, mi, sec] = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6] ?? 0)];
    ms = Date.parse(s.toUpperCase());
    if (!realDate(y, mo, d) || h > 23 || mi > 59 || sec > 59 || !Number.isFinite(ms)) throw invalidArguments(`"${shown}" is not a date and time. ${WHEN_HINT}`);
  } else {
    throw invalidArguments(`"${shown}" is not a time the car log takes. ${WHEN_HINT}`);
  }
  if (ms > now + AHEAD_MS) throw invalidArguments(`${shown} is more than 5 minutes ahead of now (${localTime(new Date(now)).slice(0, 16)}); the car log records what was done.`);
  return { at: isoSecond(ms), day: false };
}

/**
 * The event's time in ms. A `day` event is 12:00 local of its date, or the time it was added when
 * that is earlier (an event cannot happen after it is recorded), but never before the local start
 * of its date (an `added` before it, from a time-zone change or a hand edit, would place it before
 * its printed date).
 */
export function eventTime(e: CarEvent): number {
  if (!e.day) return Date.parse(e.at);
  const [y, m, d] = e.at.split("-").map(Number) as [number, number, number];
  const start = new Date(y, m - 1, d, 0, 0).getTime();
  const noon = new Date(y, m - 1, d, 12, 0).getTime();
  const added = Date.parse(e.added);
  return Number.isFinite(added) ? Math.max(start, Math.min(noon, added)) : noon;
}

/** `2026-12-16 12:46`, or `2026-12-16 (time not given)` for a day event. */
function whenText(e: CarEvent): string {
  return e.day ? `${e.at} (time not given)` : localTime(new Date(eventTime(e))).slice(0, 16);
}

/** As whenText, without the "(time not given)": the `reason` of unpowered. */
function sinceText(e: CarEvent): string {
  return e.day ? e.at : whenText(e);
}

/** Why a stored entry is not an event; null when it is one. */
function entryProblem(v: unknown): string | null {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return "not an object";
  const e = v as Record<string, unknown>;
  if (typeof e.id !== "string" || !ID.test(e.id)) return "id is not e<number>";
  if (typeof e.day !== "boolean") return "day is not true or false";
  if (e.day ? !isDate(e.at) : !isInstant(e.at)) return e.day ? "at is not a date (YYYY-MM-DD), as day: true needs" : "at is not an ISO 8601 time";
  if (typeof e.kind !== "string" || !(CAR_EVENT_KINDS as readonly string[]).includes(e.kind)) return "kind is not one of the car log's kinds";
  if (FUSE_KINDS.has(e.kind) ? typeof e.item !== "string" || !ITEM.test(e.item) : e.item !== undefined) return "item is missing or not a fuse (F36)";
  if (e.modules !== undefined && (e.kind !== "fuse_out" || !Array.isArray(e.modules) || e.modules.length > MODULES_MAX || !e.modules.every((x) => typeof x === "string" && MODULE.test(x)))) return "modules are not SGBD names";
  if (e.note !== undefined && typeof e.note !== "string") return "note is not text";
  if (!isInstant(e.added)) return "added is not an ISO 8601 time";
  if (e.removed !== undefined && !isInstant(e.removed)) return "removed is not an ISO 8601 time";
  return null;
}

/** `text`: the file as read; null when it is missing. */
type Loaded = { ok: true; events: CarEvent[]; text: string | null } | { ok: false; problem: string };

export class CarLogStore {
  private readonly path: string;
  private readonly now: () => number;
  private readonly log: (m: string) => void;
  private lastLogged: string | null = null;

  constructor(path: string, now: () => number = Date.now, log: (m: string) => void = () => {}) {
    this.path = path;
    this.now = now;
    this.log = log;
  }

  /** Live (not removed) events, oldest first by eventTime; [] when the file is missing or unusable (logged once). */
  events(): CarEvent[] {
    const r = this.load();
    if (!r.ok) {
      if (this.lastLogged !== r.problem) this.log(`warning: ${r.problem}; the car log is used as empty until it is fixed.`);
      this.lastLogged = r.problem;
      return [];
    }
    this.lastLogged = null;
    return live(r.events);
  }

  /** Why the file is unusable (it names the file); null when it is missing or fine. */
  problem(): string | null {
    const r = this.load();
    return r.ok ? null : r.problem;
  }

  /** Appends; throws invalidArguments for a bad event, configError when the file exists but is unusable or full. */
  add(n: NewCarEvent): CarEvent {
    const now = this.now();
    const e = this.build(n, now);
    return this.change((all) => {
      if (all.length >= CAR_LOG_MAX) throw configError(`${this.path} holds ${CAR_LOG_MAX} events, the most it takes. Move it aside (the bridge starts a new one) and add the event again.`);
      const next = all.reduce((max, x) => Math.max(max, Number(ID.exec(x.id)![1])), 0) + 1;
      const event: CarEvent = { id: `e${next}`, ...e };
      return { events: [...all, event], event };
    });
  }

  /** Marks removed; throws invalidArguments for an unknown or already removed id. */
  remove(id: string): CarEvent {
    const want = id.trim().toLowerCase();
    const shown = cleanText(id, 20);
    return this.change((all) => {
      const old = all.find((x) => x.id === want);
      if (!old) throw invalidArguments(`There is no car log event ${shown}. car_log_list shows the ids.`);
      if (old.removed !== undefined) throw invalidArguments(`Car log event ${shown} is already removed (${storedTime(old.removed)}).`);
      const event: CarEvent = { ...old, removed: isoSecond(this.now()) };
      return { events: all.map((x) => (x === old ? event : x)), event };
    });
  }

  private build(n: NewCarEvent, now: number): Omit<CarEvent, "id"> {
    if (!(CAR_EVENT_KINDS as readonly string[]).includes(n.kind)) throw invalidArguments(`kind must be one of ${CAR_EVENT_KINDS.join(", ")}.`);
    const fuse = FUSE_KINDS.has(n.kind);
    const item = n.item?.trim();
    if (fuse && !item) throw invalidArguments(`${n.kind} needs item: the fuse, e.g. F36.`);
    if (!fuse && item) throw invalidArguments(`item is only for fuse_out and fuse_in, not ${n.kind}.`);
    if (item && !ITEM.test(item)) throw invalidArguments(`item "${cleanText(item, 20)}" is not a fuse: F and 1 to 3 digits, e.g. F36.`);
    const modules = n.modules ?? [];
    if (modules.length && n.kind !== "fuse_out") throw invalidArguments(`modules are only for fuse_out (the SGBDs the fuse powers), not ${n.kind}.`);
    if (modules.length > MODULES_MAX) throw invalidArguments(`modules takes at most ${MODULES_MAX} names.`);
    const bad = modules.find((x) => !MODULE.test(x));
    if (bad !== undefined) throw invalidArguments(`modules: "${cleanText(bad, 70)}" is not an SGBD name (1 to 64 letters, digits or _).`);
    const note = n.note?.trim() ?? "";
    if (note.length > NOTE_MAX) throw invalidArguments(`note is ${note.length} characters; at most ${NOTE_MAX}.`);
    if (n.kind === "note" && note === "") throw invalidArguments("A note event needs note: the text.");
    const { at, day } = parseWhen(n.at, now);
    return {
      at,
      day,
      kind: n.kind,
      ...(item ? { item: item.toUpperCase() } : {}),
      ...(modules.length ? { modules: modules.map((x) => x.toUpperCase()) } : {}),
      ...(note ? { note: cleanText(note, NOTE_MAX) } : {}),
      added: isoSecond(now),
    };
  }

  /**
   * Makes `edit`'s change to every event in the file (removed ones included; none when missing) and
   * returns its event. When another process wrote the file meanwhile, the change is made again on
   * what it wrote; after WRITE_ATTEMPTS it throws configError, as it does when the file is unusable.
   */
  private change(edit: (all: CarEvent[]) => { events: CarEvent[]; event: CarEvent }): CarEvent {
    for (let i = 0; i < WRITE_ATTEMPTS; i++) {
      const r = this.load();
      if (!r.ok) throw configError(`${r.problem}. Nothing was written. Fix the file by hand or move it aside (the bridge then starts a new one).`);
      const { events, event } = edit(r.events);
      if (this.write(events, r.text)) return event;
    }
    throw configError(`The car log could not be written to ${this.path}: another program kept changing it (another bridge server?). Nothing was recorded. Try again.`);
  }

  private load(): Loaded {
    let text: string | null;
    try {
      text = this.readText();
    } catch (e) {
      return { ok: false, problem: `${this.path} cannot be read (${cleanText((e as Error).message, 200)})` };
    }
    if (text === null) return { ok: true, events: [], text };
    let data: unknown;
    try {
      data = JSON.parse(text);
    } catch {
      return { ok: false, problem: `${this.path} is not valid JSON` };
    }
    if (!Array.isArray(data)) return { ok: false, problem: `${this.path} is not a list of events` };
    const ids = new Set<string>();
    for (const [i, v] of data.entries()) {
      const problem = entryProblem(v);
      if (problem) return { ok: false, problem: `${this.path} entry ${i}: ${problem}` };
      const id = (v as CarEvent).id;
      if (ids.has(id)) return { ok: false, problem: `${this.path} entry ${i}: id ${id} is used twice` };
      ids.add(id);
    }
    return { ok: true, events: data as CarEvent[], text };
  }

  /** The file's text; null when it is missing. Throws any other read error. */
  private readText(): string | null {
    try {
      return readFileSync(this.path, "utf8");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw e;
    }
  }

  /** Replaces the file; false, with nothing replaced, when it no longer reads `was`. */
  private write(events: CarEvent[], was: string | null): boolean {
    try {
      mkdirSync(dirname(this.path), { recursive: true });
      // Per write, so two server processes never rename each other's half-written file.
      const tmp = `${this.path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
      try {
        writeFileSync(tmp, JSON.stringify(events, null, 2) + "\n", "utf8");
        // Last thing before the rename: what another process wrote since the read would be lost.
        if (this.readText() !== was) {
          rmSync(tmp, { force: true });
          return false;
        }
        renameSync(tmp, this.path);
        return true;
      } catch (e) {
        try {
          rmSync(tmp, { force: true });
        } catch {
          // Best effort: the error that matters is the write's.
        }
        throw e;
      }
    } catch (e) {
      throw configError(`The car log could not be written to ${this.path} (${cleanText((e as Error).message, 200)}). Nothing was recorded.`);
    }
  }
}

/** Not removed, oldest first by eventTime (then by id number). */
function live(events: CarEvent[]): CarEvent[] {
  const idNo = (e: CarEvent) => Number(ID.exec(e.id)?.[1] ?? 0);
  return events.filter((e) => e.removed === undefined).sort((a, b) => eventTime(a) - eventTime(b) || idNo(a) - idNo(b));
}

const fuseNo = (item: string) => Number(item.slice(1));

/** Each fuse out at `t` (its latest live fuse event up to `t` is a fuse_out), by fuse number; modules from its last fuse_out that named them. */
export function fusesOut(events: CarEvent[], t: number): { item: string; since: CarEvent; modules: string[] }[] {
  const latest = new Map<string, CarEvent>();
  const modules = new Map<string, string[]>();
  for (const e of live(events)) {
    if (!FUSE_KINDS.has(e.kind) || e.item === undefined || eventTime(e) > t) continue;
    const item = e.item.toUpperCase();
    latest.set(item, e);
    if (e.kind === "fuse_out" && e.modules?.length) modules.set(item, e.modules);
  }
  return [...latest.entries()]
    .filter(([, e]) => e.kind === "fuse_out")
    .sort(([a], [b]) => fuseNo(a) - fuseNo(b) || a.localeCompare(b))
    .map(([item, since]) => ({ item, since, modules: [...(modules.get(item) ?? [])].sort() }));
}

/** The modules a fuse out at `t` unpowers: `{ ecu, reason }`, reason `F51 out since 2026-12-16 (car log)`. */
export function unpowered(events: CarEvent[], t: number): { ecu: string; reason: string }[] {
  return fusesOut(events, t).flatMap((f) => f.modules.map((ecu) => ({ ecu, reason: `${f.item} out since ${sinceText(f.since)} (car log)` })));
}

/** Live events with from < eventTime <= to, oldest first. */
export function eventsBetween(events: CarEvent[], from: number, to: number): CarEvent[] {
  return live(events).filter((e) => eventTime(e) > from && eventTime(e) <= to);
}

const KIND_WORDS: Record<CarEventKind, string> = {
  fuse_out: "fuse out",
  fuse_in: "fuse in",
  locked: "locked",
  unlocked: "unlocked",
  drive: "drive",
  battery_registered: "battery registered",
  faults_cleared: "faults cleared",
  charger_on: "charger on",
  charger_off: "charger off",
  note: "note",
};

/** `2026-12-16 12:46  fuse out F36 (PGS_65_2); drain test  [e7]`; a day event prints `2026-12-16 (time not given)`. */
export function eventLine(e: CarEvent): string {
  const what = [KIND_WORDS[e.kind] ?? cleanText(e.kind, 30), e.item, e.modules?.length ? `(${e.modules.join(", ")})` : undefined].filter(Boolean).join(" ");
  const note = e.note ? (e.kind === "note" ? `: ${cleanText(e.note, NOTE_MAX)}` : `; ${cleanText(e.note, NOTE_MAX)}`) : "";
  return `${whenText(e)}  ${what}${note}  [${e.id}]`;
}

/** `F36 since 2026-12-16 12:46 (PGS_65_2)`, or `F51 since 2026-12-16 (time not given) (DWA_E65)`. */
export function fuseOutText(f: { item: string; since: CarEvent; modules: string[] }): string {
  return `${f.item} since ${whenText(f.since)}${f.modules.length ? ` (${f.modules.join(", ")})` : ""}`;
}

/** `Out now: F36 since 2026-12-16 12:46 (PGS_65_2); F51 since 2026-12-16 (time not given) (DWA_E65).` or `No fuse is logged as out.` */
export function openLine(events: CarEvent[], t: number): string {
  const out = fusesOut(events, t);
  if (!out.length) return "No fuse is logged as out.";
  return `Out now: ${out.map(fuseOutText).join("; ")}.`;
}

export interface BridgeSpan {
  from: string;
  to: string;
  what: "cable session" | "reader log";
}

/** `2026-12-16 13:00–13:10  bridge: cable session` (the end in full when it is another day). */
function spanLine(s: BridgeSpan): string {
  const from = storedTime(s.from).slice(0, 16);
  const to = storedTime(s.to).slice(0, 16);
  return `${from}–${to.slice(0, 10) === from.slice(0, 10) ? to.slice(11) : to}  bridge: ${s.what}`;
}

/**
 * car_log_list's text: the newest `last` events (from `since`, a local date, when given), oldest
 * first, with the bridge's own spans since the oldest shown between them, then what is open now.
 */
export function carLogList(events: CarEvent[], spans: BridgeSpan[], opts: { last: number; since?: string }, now: number): string {
  let from = -Infinity;
  if (opts.since !== undefined) {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(opts.since.trim());
    if (!m || !realDate(Number(m[1]), Number(m[2]), Number(m[3]))) throw invalidArguments(`since "${cleanText(opts.since, 40)}" is not a date (YYYY-MM-DD).`);
    from = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])).getTime();
  }
  const all = live(events);
  const window = all.filter((e) => eventTime(e) >= from);
  const shown = window.slice(-Math.max(1, opts.last));
  if (!shown.length) {
    const empty = all.length ? `No car log event since ${opts.since}.` : "The car log is empty. car_log_add records what was done to the car (a fuse out or in, locked, a drive).";
    return `${empty}\n\n${openLine(all, now)}`;
  }
  const start = Math.max(from, eventTime(shown[0]!));
  const rows: { t: number; line: string }[] = shown.map((e) => ({ t: eventTime(e), line: eventLine(e) }));
  for (const s of spans) {
    const a = Date.parse(s.from);
    const b = Date.parse(s.to);
    if (!Number.isFinite(a) || !Number.isFinite(b) || b < start) continue;
    rows.push({ t: a, line: spanLine(s) });
  }
  // Stable: an event and a span at the same time keep events first.
  rows.sort((x, y) => x.t - y.t);
  const count = shown.length === all.length ? `${all.length} event${all.length === 1 ? "" : "s"}` : `${shown.length} of ${all.length} events`;
  const head = `Car log: ${count}, oldest first, with the bridge's own cable sessions and reader logs since the first shown (marked bridge). Times are this Mac's.`;
  return [head, "", ...rows.map((r) => r.line), "", openLine(all, now)].join("\n");
}
