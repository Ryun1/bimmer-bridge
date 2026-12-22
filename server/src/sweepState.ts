import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { dirname } from "node:path";
import type { ExpectedModule } from "./faTrc.js";
import type { OrderSource } from "./vehicleOrder.js";

/**
 * The whole-car sweep's state file and the decision to resume it or start a new one. Like the
 * snapshot store it never throws on file errors: it logs a warning and returns false / null.
 */

export type Outcome = "read" | "silent" | "error" | "skipped" | "no_job";

/** A census sweep's IDENT read of one module (its ID_* values are the entry's `fields`). */
export interface IdentMark {
  outcome: "read" | "silent" | "no_job" | "error";
  code?: string;
  /** The IDENT result's variant, whenever the job ran and gave a result (a read, or a job status other than OKAY); absent in a file from before it. */
  variant?: string;
}

export interface SweepState {
  /** When the sweep started (ISO 8601); the resume window runs from here. */
  startedAt: string;
  list: ExpectedModule[];
  /** Car sessions the sweep has run in. */
  sessions: string[];
  /**
   * Per ECU (upper case): what happened when it was read (the census keeps the IDENT fields).
   * `tries` is 2 once the module had its second try (after a first try with no answer); absent before.
   * `ident`: a sweep with the census (`census`) asked the module for IDENT; its ID_* values are `fields`.
   */
  done: Record<string, { at: string; outcome: Outcome; code?: string; variant?: string | null; faults?: string[]; fields?: Record<string, string>; tries?: number; ident?: IdentMark }>;
  stopped?: { at: string; reason: string; final: boolean };
  /** ECUs that were silent in the sweep this one replaced. */
  previousSilent: string[];
  /** Where the vehicle order behind `list` came from at the start; null with none. A file from before this field reads as null. */
  orderSource?: OrderSource | null;
  /** A sweep that also reads each module's IDENT in the same pass (fixed when it starts); absent: it does not. */
  census?: boolean;
}

/** A stopped, non-final sweep is resumed for this long after it started. */
export const RESUME_WINDOW_MS = 12 * 3_600_000;

const listUnreadableNote = (noun: string) => `the vehicle order could not be read; the ${noun}'s own list is used`;

// A file from before the VM backend was removed may say "vm": as any other unknown value, it reads as null.
const ORDER_SOURCES: readonly OrderSource[] = ["car", "file"];

/** How a note names an order's source. */
function sourceName(s: OrderSource | null): string {
  switch (s) {
    case "car": return "the order read from the car";
    case "file": return "the copied fa.trc";
    case null: return "not recorded";
  }
}

/** A resume whose order now comes from another source: its own list is kept (comparing lists from two sources would refuse it). */
function sourceChangedNote(noun: string, was: OrderSource | null, now: OrderSource | null): string {
  return `the vehicle order's source changed since the ${noun} started (then: ${sourceName(was)}; now: ${sourceName(now)}); the ${noun}'s own list is used`;
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function isState(v: unknown): v is SweepState {
  if (!isObject(v)) return false;
  if (typeof v.startedAt !== "string" || !Array.isArray(v.list) || !isObject(v.done)) return false;
  const listOk = v.list.every((m) => isObject(m) && typeof m.ecu === "string" && Array.isArray(m.why) && m.why.every((w) => typeof w === "string"));
  const doneOk = Object.values(v.done).every((d) => isObject(d) && typeof d.outcome === "string");
  const stoppedOk = v.stopped === undefined || (isObject(v.stopped) && typeof v.stopped.final === "boolean");
  return listOk && doneOk && stoppedOk;
}

export class SweepStore {
  private readonly path: string;
  private readonly log: (m: string) => void;

  constructor(path: string, log: (m: string) => void = () => {}) {
    this.path = path;
    this.log = log;
  }

  /** The stored sweep; null when the file is missing, not valid JSON or not a sweep. */
  load(): SweepState | null {
    let text: string;
    try {
      text = readFileSync(this.path, "utf8");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") this.log(`warning: could not read ${this.path} (${(e as Error).message})`);
      return null;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      this.log(`warning: ${this.path} is not valid JSON; the sweep starts afresh.`);
      return null;
    }
    if (!isState(parsed)) {
      this.log(`warning: ${this.path} is not a sweep state; the sweep starts afresh.`);
      return null;
    }
    const s = parsed as SweepState;
    const out: SweepState = { ...s, sessions: Array.isArray(s.sessions) ? s.sessions : [], previousSilent: Array.isArray(s.previousSilent) ? s.previousSilent : [] };
    // Any value other than a known source (or null) reads as null: the source is not known.
    if (s.orderSource !== undefined && s.orderSource !== null && !ORDER_SOURCES.includes(s.orderSource)) out.orderSource = null;
    // Only true or false says whether the sweep reads the census; anything else reads as absent.
    if (s.census !== undefined && typeof s.census !== "boolean") delete out.census;
    return out;
  }

  /** Writes the state (temp file, then rename); true when written. */
  save(s: SweepState): boolean {
    try {
      mkdirSync(dirname(this.path), { recursive: true });
      // Per write, so two server processes never rename each other's half-written file.
      const tmp = `${this.path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
      writeFileSync(tmp, JSON.stringify(s, null, 2) + "\n", "utf8");
      renameSync(tmp, this.path);
      return true;
    } catch (e) {
      this.log(`warning: could not save the sweep to ${this.path} (${(e as Error).message}); it cannot be resumed.`);
      return false;
    }
  }
}

export type Decision =
  | { kind: "resume"; state: SweepState; note?: string }
  | { kind: "new"; state: SweepState }
  | { kind: "differs"; added: string[]; removed: string[] }
  /** The stored sweep stopped for good (not done): only restart: true starts another. */
  | { kind: "final"; state: SweepState };

/** True when `stored` is resumed rather than replaced: not final, started under 12 h ago, no restart. */
export function isResumable(stored: SweepState | null, now: number, restart: boolean): boolean {
  return stored !== null && !restart && stored.stopped?.final !== true && now - Date.parse(stored.startedAt) < RESUME_WINDOW_MS;
}

/** True when `stored` stopped for good (not done) and only restart: true starts another. */
export function isFinalStop(stored: SweepState | null, restart: boolean): boolean {
  return stored !== null && !restart && stored.stopped?.final === true && stored.stopped.reason !== "done";
}

/**
 * Resume the stored sweep, start a new one, report that the expected list changed, or (a final
 * stop that is not "done", without restart) refuse to go on. `list` is null when the vehicle order
 * could not be read; a resumable sweep then keeps its own list, and with none `decide` throws (the caller
 * builds a list from the always-list first). `source` is where the order behind `list` came from
 * (null with none): a new sweep keeps it, and a resume compares lists only when it is the stored one.
 * `noun` names the run in the notes (LoopWords.noun).
 */
export function decide(stored: SweepState | null, list: ExpectedModule[] | null, now: number, restart: boolean, source: OrderSource | null = null, noun = "sweep"): Decision {
  if (isFinalStop(stored, restart)) return { kind: "final", state: stored! };
  if (stored !== null && isResumable(stored, now, restart)) {
    if (list === null) return { kind: "resume", state: stored, note: listUnreadableNote(noun) };
    const was = stored.orderSource ?? null;
    if (was !== source) return { kind: "resume", state: stored, note: sourceChangedNote(noun, was, source) };
    const have = new Set(stored.list.map((m) => m.ecu.toUpperCase()));
    const want = new Set(list.map((m) => m.ecu.toUpperCase()));
    const added = list.map((m) => m.ecu).filter((e) => !have.has(e.toUpperCase()));
    const removed = stored.list.map((m) => m.ecu).filter((e) => !want.has(e.toUpperCase()));
    if (added.length || removed.length) return { kind: "differs", added, removed };
    return { kind: "resume", state: stored };
  }
  if (list === null) throw new Error("decide: no list to start a sweep with");
  return { kind: "new", state: { startedAt: new Date(now).toISOString(), list, sessions: [], done: {}, previousSilent: silentIn(stored), orderSource: source } };
}

/** The ECUs that were silent in `stored`: they go last in the run that replaces it. */
function silentIn(stored: SweepState | null): string[] {
  return Object.entries(stored?.done ?? {})
    .filter(([, d]) => d.outcome === "silent")
    .map(([ecu]) => ecu);
}

/**
 * A fresh run that stopped for good before its list was made (a final-class failure of the
 * vehicle order read that comes first): no module, no session, and `stopped` final with `reason`,
 * so the next call is refused until restart: true, as after its first voltage read.
 */
export function stoppedBeforeStart(stored: SweepState | null, now: number, reason: string): SweepState {
  const at = new Date(now).toISOString();
  return { startedAt: at, list: [], sessions: [], done: {}, previousSilent: silentIn(stored), orderSource: null, stopped: { at, reason, final: true } };
}
