import type { CarEvent } from "./carLog.js";
import { carLogSection, outNote, pairLines, unpoweredNote } from "./carLogViews.js";
import { chargeBetween, chargeText } from "./chargeAccounting.js";
import { completedCycleValues, cycleShiftText, newCycles } from "./formatBattery.js";
import { formatKm, localTime, numberField, plural, valueText } from "./formatCommon.js";
import { faultCode, faultCodeOf, findKey, isFaultSet, listDetailNote } from "./formatEdiabas.js";
import { faultStatus, NOT_OCCURRED } from "./faultStatus.js";
import { addressNames, BLOCK3_CAPACITY, causerAddress, moduleGroup, parseBlock, rowKey, wrapLines, type Rec } from "./formatHistory.js";
import { isNoStamp, stampText, mileageText, offsetFor, type OdometerOffsets } from "./mileage.js";
import { asResult, detailOf, earlierFor, faultSetOf, groupsOf, isFrom, isReading, moduleName, namesNote, newestOfEach, readingIn, sameModule, takenAt, VISIT_GAP_MS, type EarlierRead, type Groups, type Named, type Reading, type Replaced, type Timeline, type Visit } from "./readings.js";
import { dateBlock3, sleepsSince, whenText } from "./wakeDating.js";

/**
 * ediabas_changes: what changed between two stored visits to the car (readings.ts). Reads only the
 * Mac's own files; nothing is sent to the car. Every comparison names the two reads it compares
 * (local times, earlier first), and says why when it cannot compare.
 */

const local = (iso: string): string => localTime(new Date(iso));

/** Why a session file is no session. */
export const noRead = (start: string): string => `The session file of ${start} holds no read that can be used: it is empty, cut off or unreadable (see the server log).`;

/**
 * The visit to show (of the session `chosen`, else the newest) and the one before it, as the timeline
 * has them, or in words why there is none. `cur` stands beside the error when only the earlier
 * visit is missing.
 */
export function pickPair(tl: Timeline, chosen?: string): { cur: Visit; prev: Visit } | { cur?: Visit; error: string } {
  const start = chosen?.trim();
  const newest = tl.newestVisit;
  if (!newest) return { error: "No car session is stored on this Mac yet: a session is stored when a read from a car module runs." };
  if (start !== undefined && tl.holds(start) !== "reads") {
    if (tl.holds(start) === "nothing") return { error: noRead(start) };
    const list = tl.sessions.slice(0, 10).map((s) => `${s.start} (${local(s.start)})`);
    return { error: `No car session started at ${chosen}. Stored sessions, newest first: ${list.join(", ")}${tl.sessions.length > 10 ? ", …" : ""}.` };
  }
  const cur = start === undefined ? newest : tl.visit(start);
  const prev = tl.previous(cur);
  if (prev) return { cur, prev };
  const older = tl.sessions.filter((s) => s.start < cur.start).length;
  if (!older) return { cur, error: `Only one car session is stored${cur.start === newest.start ? "" : " before this one"} (${local(cur.start)}): there is nothing to compare it with.` };
  return { cur, error: `No car session started at least 6 h before the session of ${local(cur.start)} (${plural(older, "session")} less than 6 h before it, part of the same read).` };
}

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

/** Two visits to compare. */
interface Compared {
  tl: Timeline;
  cur: Visit;
  prev: Visit;
  /** The group names of both visits: which names are one module (readings.ts sameModule). */
  groups: Groups;
  /** The "not compared" lines written for want of a read, not for another reason. */
  notRead: Set<string>;
}

/** One section of the comparison. */
export interface Section {
  title: string;
  lines: string[];
  /** Every line says that a side lacks the read. */
  notRead?: boolean;
  /** The fault and the info memory's lines as data. */
  memory?: MemoryChanges;
}

/** What changed between two visits, as its sections. */
export interface Changes {
  intro: string;
  /** The Car log section's text; null without a car log. */
  carLog: string | null;
  sections: Section[];
}

/** Two reads of one module. */
interface Two {
  cur: Reading;
  /** `<earlier read> → <later read>`, local times. */
  times: string;
  /** The earlier read is from a visit before the previous one, which lacks the read. */
  standIn: boolean;
  /** The group names of every visit looked at for the earlier read. */
  groups: Groups;
  /** What the line that names the reads adds of them, each a few words: other names asked. */
  notes: string[];
}

/** Two reads one SGBD answered: they can be subtracted. */
interface Pair extends Two {
  prev: EarlierRead;
}

/** Another SGBD answered the earlier read: the codes and the counters are not the same module's. */
type Swapped = Two & Replaced;

/** Why there is no pair: a side lacks the read, or the name does not say which module. */
type NoPair = { missing: "either" | "this" | "the previous" } | { why: string };

/** `<earlier read> → <later read>`, local times. */
const times = (prev: Reading, cur: Reading): string => `${takenAt(prev)} → ${takenAt(cur)}`;
const inBrackets = (notes: string[]): string => notes.map((n) => ` (${n})`).join("");

/** What follows the two times: for a stand-in the visit that lacks the read, then the notes. */
function pairNote(c: Compared, p: Two): string {
  return inBrackets([...(p.standIn ? [`not read in the session of ${local(c.prev.sessions.at(-1) ?? c.prev.start).slice(0, 16)}`] : []), ...p.notes]);
}
const span = (c: Compared, p: Two): string => `(${p.times})${pairNote(c, p)}`;

/** The later visit's read of a module's job (`who`: a read of the module, or its name) and the one it is compared with, or why there is none. */
function pairOf(c: Compared, who: string | Named, job: string): Pair | Swapped | NoPair {
  const cur = c.cur.latest(who, job, "", c.groups);
  if (!cur) return { missing: c.prev.latest(who, job, "", c.groups) ? "this" : "either" };
  // Nobody gives ediabas_changes a name, so not what to do about it.
  if (!isReading(cur)) return { why: cur.what };
  const before = c.tl.before(c.cur, cur, job, { groups: c.groups });
  if (!before) return { missing: "the previous" };
  if ("what" in before) return { why: before.what };
  const { standIn, groups } = before;
  const two = (prev: Reading): Two => {
    const names = namesNote(cur, prev);
    return { cur, times: times(prev, cur), standIn, groups, notes: names ? [names] : [] };
  };
  if ("replaced" in before) return { ...two(before.replaced), replaced: before.replaced, why: before.why };
  return { ...two(before.reading), prev: before.reading };
}

function notCompared(c: Compared, module: string, job: string, no: NoPair): string {
  if ("why" in no) return `  not compared: ${module} ${job}: ${no.why}`;
  const line = `  not compared: ${module} ${job} not read in ${no.missing} session`;
  c.notRead.add(line);
  return line;
}

/** pairOf when the two can be subtracted, or the line that says why not. `label`: before the names, when several lines are of one read. */
function pairOrLine(c: Compared, module: string, job: string, label = ""): Pair | string {
  const p = pairOf(c, module, job);
  if ("prev" in p) return p;
  return "replaced" in p ? `  ${label}${module} ${job} ${span(c, p)}: not compared: ${p.why}` : notCompared(c, module, job, p);
}

/** A signed difference without float noise: `+0.2`, `-7.5`, `0`. */
function delta(n: number): string {
  const r = Math.round(n * 1000) / 1000;
  return r > 0 ? `+${r}` : String(r);
}

// ---------------------------------------------------------------------------
// Fault and info memory
// ---------------------------------------------------------------------------

/** One fault of a stored FS_LESEN/IS_LESEN read. */
export interface Entry {
  id: string;
  text: string;
  code: number | undefined;
  freq: unknown;
  /** Present/stored in the module's own words, translated (faultStatus.ts); undefined when the set has none. */
  presence: string | undefined;
}

/** The faults of a stored list read, each code once. */
export function entries(r: Reading): Entry[] {
  const out: Entry[] = [];
  for (const set of r.sets) {
    if (!isFaultSet(set)) continue;
    const codeKey = findKey(set, "F_ORT_NR");
    const textKey = findKey(set, "F_ORT_TEXT");
    const freqKey = findKey(set, "F_HFK");
    const text = textKey !== undefined ? valueText(set[textKey]) : "(no text)";
    const id = codeKey !== undefined ? faultCode(set[codeKey]) : `(no code) ${text}`;
    if (out.some((e) => e.id === id)) continue;
    out.push({ id, text, code: faultCodeOf(set), freq: freqKey === undefined ? undefined : set[freqKey], presence: faultStatus(set).presence });
  }
  return out;
}

/** A detail read and the frequency its set gives; undefined when there is none. */
function frequencyIn(d: ReturnType<typeof detailOf>): { value: unknown; read: Reading } | undefined {
  const k = d?.set ? findKey(d.set, "F_HFK") : undefined;
  return d?.set && k !== undefined ? { value: d.set[k], read: d.read } : undefined;
}

/**
 * The detail read that goes with the earlier list of `p`: the previous visit's, and only for a list
 * that stands in, the newest from a visit before that.
 */
function detailBefore(c: Compared, p: Pair, detailJob: string, code: number): ReturnType<typeof detailOf> {
  for (const v of p.standIn ? c.tl.earlier(c.cur) : [c.prev]) {
    const d = detailOf(v, p.prev, detailJob, code, p.groups);
    if (d) return d;
  }
  return undefined;
}

/**
 * Whether `detail` was read before `list`: a module whose state changed in between does not
 * contradict itself, so the two are not compared.
 */
export const readBefore = (detail: Reading, list: Reading): boolean => detail.at < list.at;

/**
 * What the visit's own detail read of `e` says that its list read does not, or "" (leading space).
 * A detail read before the list is no disagreement: its state is given with its time.
 */
function stateNote(c: Compared, list: Reading, detailJob: string, e: Entry): string {
  if (e.code === undefined) return "";
  const detail = detailOf(c.cur, list, detailJob, e.code, c.groups);
  const lset = faultSetOf(list, e.code);
  if (!detail?.set || !lset) return "";
  const note = listDetailNote(lset, detail.set);
  if (note && readBefore(detail.read, list)) return ` (a detail read at ${takenAt(detail.read)}, before this list, says: ${faultStatus(detail.set).presence})`;
  return note ? ` ${note}` : "";
}

export const freqText = (v: unknown): string => (v === -1 ? "not counted" : valueText(v, 20));

/** The last line of a section that lists a new entry whose state is NOT_OCCURRED. */
const NOT_OCCURRED_NOTE = `  "${NOT_OCCURRED}" is the module's own state for an entry in its list: the entry is new, but the module does not say the fault has happened.`;

/** What changed in one module's fault or info memory. */
export interface ModuleChange {
  /** The module and what to know of the two reads: for a heading. */
  name: string;
  notes: string[];
  /** When the earlier read was taken, when the previous visit lacks it. */
  standIn?: string;
  /** Neither read holds an entry. */
  empty: boolean;
  /** One line each; `unchanged`: there before, and nothing of it differs. */
  entries: { text: string; unchanged: boolean }[];
}

/** The fault or the info memory of every module: what changed, or the line why it is not compared. */
export interface MemoryChanges {
  modules: (ModuleChange | string)[];
  /** The line that explains a state, when an entry has it. */
  note?: string;
}

/**
 * Per module: new, gone, still (code and text), a still code's frequency when it changed.
 * `unpowered`: what the car log says of a module (its names) that one side did not read.
 */
function memorySection(title: string, job: string, detailJob: string, c: Compared, unpowered: (names: string[], side: "this" | "the previous") => string): Section {
  const lists = (v: Visit) => v.readings().filter((r) => r.args === "" && r.job === job);
  const now = lists(c.cur);
  const then = lists(c.prev);
  // Each module of the later visit, then those only the previous one has.
  const modules = [...newestOfEach(now, c.groups), ...newestOfEach(then.filter((p) => !now.some((r) => sameModule(r, p, c.groups))), c.groups)].map((r) => ({ r, name: moduleName(r, c.groups) }));
  const memory: MemoryChanges = { modules: [] };
  const lines: string[] = [];
  const skip = (line: string) => {
    memory.modules.push(line);
    lines.push(line);
  };
  if (!modules.length) skip(`  not compared: no ${job} read in either session`);
  for (const { r, name } of modules.sort((a, b) => (a.name < b.name ? -1 : 1))) {
    const pair = pairOf(c, r, job);
    if (!("cur" in pair)) {
      const names = new Set([r.module, ...[...now, ...then].filter((x) => sameModule(x, r, c.groups)).map((x) => x.asked)]);
      skip(notCompared(c, name, job, pair) + ("missing" in pair && pair.missing !== "either" ? unpowered([...names], pair.missing) : ""));
      continue;
    }
    const earlier = "replaced" in pair ? pair.replaced : pair.prev;
    const notes = "replaced" in pair ? [...pair.notes, pair.why] : pair.notes;
    const { entries: found, notOccurred } = memoryEntries(c, pair, detailJob);
    if (notOccurred) memory.note = NOT_OCCURRED_NOTE;
    // An older read that stands in can be what tells the names apart.
    const named = moduleName(pair.cur, pair.groups);
    memory.modules.push({ name: named, notes, ...(pair.standIn ? { standIn: takenAt(earlier) } : {}), empty: !found.length, entries: found });
    lines.push(`  ${named} ${job} ${span(c, { ...pair, notes })}:`, ...(found.length ? found.map((e) => `    ${e.text}`) : ["    none stored in either read"]));
  }
  if (memory.note) lines.push(memory.note);
  return { title, lines, memory };
}

/** The entries of the two list reads: new, gone, then those in both. `notOccurred`: one is new only in the list. */
function memoryEntries(c: Compared, pair: Pair | Swapped, detailJob: string): { entries: ModuleChange["entries"]; notOccurred: boolean } {
  const before = entries("replaced" in pair ? pair.replaced : pair.prev);
  const after = entries(pair.cur);
  const out: ModuleChange["entries"] = [];
  const add = (text: string, unchanged = false) => void out.push({ text, unchanged });
  let notOccurred = false;
  const state = (e: Entry): string => (e.presence ? ` (${e.presence})` : "");
  for (const e of after) {
    if (before.some((b) => b.id === e.id)) continue;
    const note = stateNote(c, pair.cur, detailJob, e);
    // The module lists the entry but says it has not happened, and no detail read of the session, earlier or later, says otherwise: new in the list, not a new fault.
    if (e.presence === NOT_OCCURRED && note === "") {
      notOccurred = true;
      add(`new entry, ${NOT_OCCURRED}: ${e.id} ${e.text}`);
    } else add(`new: ${e.id} ${e.text}${state(e)}${note}`);
  }
  for (const b of before) if (!after.some((e) => e.id === b.id)) add(`gone: ${b.id} ${b.text}${state(b)}`);
  for (const e of after) {
    const b = before.find((x) => x.id === e.id);
    if (!b) continue;
    // One number in two SGBDs can be two faults: nothing of the two entries is compared.
    if ("replaced" in pair) {
      add(`same code in both SGBDs: ${e.id} ${e.text}${state(e)}${stateNote(c, pair.cur, detailJob, e)}`);
      continue;
    }
    // From the detail reads when both visits have one, else from the list reads.
    const dWas = b.code === undefined ? undefined : frequencyIn(detailBefore(c, pair, detailJob, b.code));
    const dIs = e.code === undefined ? undefined : frequencyIn(detailOf(c.cur, pair.cur, detailJob, e.code, c.groups));
    const fromDetail = dWas !== undefined && dIs !== undefined && "reading" in earlierFor(dIs.read, dWas.read);
    const was = fromDetail ? dWas.value : b.freq;
    const is = fromDetail ? dIs.value : e.freq;
    let line = `still: ${e.id} ${e.text}`;
    let unchanged = true;
    if (b.presence !== undefined && e.presence !== undefined && b.presence !== e.presence) {
      line += `; ${b.presence} → ${e.presence}`;
      unchanged = false;
    } else if (e.presence !== undefined) line += ` (${e.presence})`;
    if (was !== undefined && is !== undefined && valueText(was) !== valueText(is)) {
      line += `; frequency ${freqText(was)} → ${freqText(is)}`;
      unchanged = false;
      // A frequency from the detail reads names them.
      if (fromDetail) line += ` (${detailJob} ${times(dWas.read, dIs.read)})`;
    }
    add(line + stateNote(c, pair.cur, detailJob, e), unchanged);
  }
  return { entries: out, notOccurred };
}

// ---------------------------------------------------------------------------
// KGM wake-ups, sleep cycles, battery, mileage
// ---------------------------------------------------------------------------

const KGM = "KGM_60";
const BLOCK_1 = "STATUS_HISTORIENSPEICHER_LESEN_BLOCK_1";
const BLOCK_3 = "STATUS_HISTORIENSPEICHER_LESEN_BLOCK_3";

/** The records of the later read (`cur`, parsed) whose identity (rel. time, id, km) is not among the earlier read's. */
function newRecords(prev: Rec[], cur: Rec[]): Rec[] {
  const before = new Set(prev.map(rowKey));
  return cur.filter((r) => !before.has(rowKey(r)));
}

const recordsOf = (r: Reading): Rec[] => parseBlock(asResult(r)).records;

const counted = (counts: Map<string, number>): string => [...counts.entries()].sort((a, b) => b[1] - a[1]).map(([k, n]) => `${k} ${n}`).join(", ");

function wakeUpLines(c: Compared, log: CarEvent[]): string[] {
  const out: string[] = [];
  const p3 = pairOrLine(c, KGM, BLOCK_3);
  if (typeof p3 === "string") out.push(p3);
  else {
    const prevRecs = recordsOf(p3.prev);
    const curRecs = recordsOf(p3.cur);
    const isNew = new Set(newRecords(prevRecs, curRecs));
    // Times from the later read's newest row, checked against the earlier read (wakeDating.ts).
    const dating = dateBlock3(curRecs, p3.cur.at, { records: prevRecs, readAt: p3.prev.at });
    const fresh = dating.rows.filter((d) => isNew.has(d.rec));
    const byModule = new Map<string, number>();
    for (const { rec } of fresh) byModule.set(moduleGroup(rec), (byModule.get(moduleGroup(rec)) ?? 0) + 1);
    out.push(`  Block 3 (${KGM}, ${p3.times})${pairNote(c, p3)}: ${fresh.length ? `${plural(fresh.length, "new row")}: ${counted(byModule)}` : "no new row"}`);
    if (fresh.length) {
      for (const d of fresh) out.push(`    ${whenText(d, dating.quality)}  ${moduleGroup(d.rec)}${d.why ? ` (not dated: ${d.why})` : d.at !== null ? outNote(log, d.at) : ""}`);
      out.push(...wrapLines(prevRecs, curRecs, BLOCK3_CAPACITY).map((l) => `    ${l}`));
      out.push(`    ${dating.note}`);
    }
  }
  const p1 = pairOrLine(c, KGM, BLOCK_1);
  if (typeof p1 === "string") out.push(p1);
  else {
    const fresh = newRecords(recordsOf(p1.prev), recordsOf(p1.cur));
    const b3 = readingIn(c.cur.latest(p1.cur, BLOCK_3, "", c.groups));
    const names = addressNames(b3 ? [asResult(b3)] : []);
    const byCauser = new Map<string, number>();
    for (const r of fresh) {
      const a = causerAddress(r);
      const label = a === undefined ? "(no address)" : `0x${a.toString(16).toUpperCase().padStart(2, "0")}${names.has(a) ? ` ${names.get(a)}` : ""}`;
      byCauser.set(label, (byCauser.get(label) ?? 0) + 1);
    }
    out.push(`  Block 1, caused by (${KGM}, ${p1.times})${pairNote(c, p1)}: ${fresh.length ? `${plural(fresh.length, "new record")}: ${counted(byCauser)}` : "no new record"}`);
  }
  return out;
}

const DME = "N62_TUE";
const PM_INFO_1 = "STATUS_SYSTEMCHECK_PM_INFO_1";
const PM_INFO_2 = "STATUS_SYSTEMCHECK_PM_INFO_2";
const IBS = "STATUS_IBS_MESSWERTE";

function sleepLines(c: Compared, log: CarEvent[]): string[] {
  const p = pairOrLine(c, DME, PM_INFO_1);
  if (typeof p === "string") return [p];
  const before = completedCycleValues(p.prev.sets);
  const now = completedCycleValues(p.cur.sets);
  let tail: string;
  if (!before.length || !now.length) tail = `not compared: the read of ${takenAt(before.length ? p.cur : p.prev)} has no completed-cycle values (VOR_1 … VOR_31)`;
  else if (before.length !== now.length) tail = `not compared: the earlier read had ${plural(before.length, "completed-cycle value")}, the later one ${now.length}`;
  else tail = cycleShiftText(before, now).replace(/\n/g, "\n  "); // the numbered cycles and totals under this line
  const windows = before.length && before.length === now.length ? sleepWindows(c, p, before, now, log) : [];
  return [`  ${DME} ${PM_INFO_1} ${span(c, p)}: ${tail}`, ...windows];
}

/**
 * The new cycles paired in order with the sleeps between dated wake-up rows (an estimate), when
 * block 3 was read on both sides, did not wrap and the counts agree; else one line why not.
 * Nothing when block 3 is missing on a side or no cycle is new.
 */
function sleepWindows(c: Compared, p: Pair, before: unknown[], now: unknown[], log: CarEvent[]): string[] {
  const n = newCycles(before, now);
  if ("text" in n || !n.fresh.length) return [];
  const p3 = pairOf(c, KGM, BLOCK_3);
  if (!("prev" in p3)) return [];
  const not = (why: string) => [`  not paired with wake-ups: ${why}`];
  // The wake-up rows must cover the same span as the cycles.
  const apart = (a: Reading, b: Reading) => Math.abs(a.at - b.at) >= VISIT_GAP_MS;
  if (apart(p3.prev, p.prev) || apart(p3.cur, p.cur)) return not(`block 3 and ${PM_INFO_1} come from different reads`);
  const prevRecs = recordsOf(p3.prev);
  const curRecs = recordsOf(p3.cur);
  if (wrapLines(prevRecs, curRecs, BLOCK3_CAPACITY).length) return not("block 3 wrapped since the earlier read (rows are missing)");
  const since = p3.prev.at;
  const dating = dateBlock3(curRecs, p3.cur.at, { records: prevRecs, readAt: since });
  if (!dating.rows.some((r) => r.at !== null)) return not(`${plural(n.fresh.length, "new cycle")}; ${dating.note.replace(/^Times: /, "")}`);
  const sleeps = sleepsSince(dating.rows, since);
  if (sleeps.length !== n.fresh.length) return not(`${plural(n.fresh.length, "new cycle")}, ${plural(sleeps.length, "sleep")} between dated wake-ups`);
  return pairLines(n.fresh, sleeps, dating.quality, log);
}

/** The DME's charge counters old → new, then the calculated engine-off average or why there is none. */
function chargeLines(c: Compared): string {
  const p = pairOrLine(c, DME, PM_INFO_1, "Charge counters, ");
  if (typeof p === "string") return p;
  return [`  Charge counters, ${DME} ${PM_INFO_1} ${span(c, p)}:`, ...chargeText(chargeBetween(p.prev, p.cur))].join("\n");
}

/** `label, SGBD JOB (times): old → new unit (delta)`, or why not. Of a replaced module both states, each with its SGBD, and no difference. */
function valueLine(label: string, sgbd: string, job: string, field: string, c: Compared): string {
  const found = pairOf(c, sgbd, job);
  if ("replaced" in found) {
    const state = (r: Reading) => {
      const f = numberField(r.sets, field);
      return `${f ? `${valueText(Math.round(f.value * 1000) / 1000)}${f.unit ? ` ${f.unit}` : ""}` : `no ${field}`} (${r.module})`;
    };
    return `  ${label}, ${sgbd} ${job} ${span(c, found)}: ${state(found.replaced)}, then ${state(found.cur)}; not compared: ${found.why}`;
  }
  const p = pairOrLine(c, sgbd, job);
  if (typeof p === "string") return p;
  const head = `  ${label}, ${sgbd} ${job} ${span(c, p)}`;
  const a = numberField(p.prev.sets, field);
  const b = numberField(p.cur.sets, field);
  if (!a || !b) return `${head}: not compared: no ${field} in the read of ${takenAt(a ? p.cur : p.prev)}`;
  const unit = b.unit || a.unit;
  const shown = (n: number) => valueText(Math.round(n * 1000) / 1000);
  return `${head}: ${shown(a.value)} → ${shown(b.value)}${unit ? ` ${unit}` : ""} (${delta(b.value - a.value)})`;
}

/**
 * `label, SGBD JOB (times): old → new; driven …`, distances on the dash scale when the SGBD has an
 * offset. A module's reading without one (`moduleScale`) says it is on the module's own scale.
 */
function mileageLine(label: string, sgbd: string, job: string, field: string, c: Compared, offsets: OdometerOffsets, moduleScale = false): string {
  const p = pairOrLine(c, sgbd, job, `${label}, `);
  if (typeof p === "string") return p;
  const head = `  ${label}, ${sgbd} ${job} ${span(c, p)}`;
  const a = numberField(p.prev.sets, field);
  const b = numberField(p.cur.sets, field);
  if (!a || !b) return `${head}: not compared: no ${field} in the read of ${takenAt(a ? p.cur : p.prev)}`;
  if (isNoStamp(a.value) || isNoStamp(b.value)) return `${head}: not compared: ${isNoStamp(a.value) ? stampText(a.value, sgbd, offsets) : stampText(b.value, sgbd, offsets)}`;
  const scale = moduleScale && !offsetFor(offsets, sgbd) ? " (module's own scale; no odometerOffsets entry)" : "";
  const driven = b.value < a.value ? "lower than the earlier read" : `driven ${formatKm(b.value - a.value)}`;
  return `${head}: ${mileageText(a.value, sgbd, offsets)} → ${mileageText(b.value, sgbd, offsets)}${scale}; ${driven}`;
}

/** `<time>`, or `the read of <first start> (N car sessions merged)` for a visit of several sessions. */
function readName(v: Visit): string {
  return v.sessions.length > 1 ? `the read of ${local(v.sessions.at(-1)!)} (${v.sessions.length} car sessions merged)` : local(v.start);
}

/**
 * The earlier block-3 read compareVisits checks the KGM's block 3 against, for the module `r` is of;
 * undefined when there is none, Replaced when another SGBD answered it. The session report asks it for its block views, so one document
 * gives one quality for one counter.
 */
export function comparedBlock3(tl: Timeline, cur: Visit, r: Reading): { reading: EarlierRead } | Replaced | undefined {
  const before = tl.before(cur, r, BLOCK_3);
  return before && !("what" in before) ? before : undefined;
}

/** The read times (ms) of the readings, finite only. */
const readTimes = (reads: Reading[]): number[] => reads.map((r) => r.at).filter(Number.isFinite);

/**
 * The earlier read of each read of the later visit that the report's sections compare: a fault or
 * info list (no arguments) or one of their details, KGM_60 blocks 1 and 3, N62_TUE PM_INFO_1,
 * PM_INFO_2 and STATUS_IBS_MESSWERTE, or the dash mileage. Only these set the Car log section's
 * start: a one-off job read is compared by no line.
 */
function comparedWith(c: Compared): Reading[] {
  const sections: [module: string, jobs: string[]][] = [[KGM, [BLOCK_1, BLOCK_3]], [DME, [PM_INFO_1, PM_INFO_2, IBS]], ["KOMB60", ["STATUS_GWSZ_ANZEIGE"]]];
  return c.cur.readings().flatMap((r) => {
    const list = /^([FI]S_LESEN)_DETAIL$/.exec(r.job)?.[1];
    if (list === undefined && (r.args !== "" || !(r.job === "FS_LESEN" || r.job === "IS_LESEN" || sections.some(([m, jobs]) => isFrom(r, m) && jobs.includes(r.job))))) return [];
    const before = c.tl.before(c.cur, r, r.job, { args: r.args, groups: c.groups });
    if (!before || "what" in before) return [];
    // Of a replaced module only the lists are compared, by code.
    if ("replaced" in before) return r.job === "FS_LESEN" || r.job === "IS_LESEN" ? [before.replaced] : [];
    if (list !== undefined) {
      const p = pairOf(c, r, list);
      // The lists are of two SGBDs: compared by code, no detail with them.
      if ("replaced" in p) return [];
      // A detail read stands in only beside its list's stand-in (detailBefore).
      if (before.standIn && (!("cur" in p) || !p.standIn)) return [];
    }
    return [before.reading];
  });
}

/**
 * What changed from the visit before `cur` to `cur`: faults, info memory, KGM wake-ups, sleep
 * cycles, battery and mileage. A read the previous visit lacks is compared with the newest earlier
 * one, and its line says so. With `log`, the car log's live events, a Car log section and the fuses
 * out at the dated rows. Throws when there is no visit before `cur`: pickPair says so in words.
 */
export function compareVisits(tl: Timeline, cur: Visit, offsets: OdometerOffsets, log: CarEvent[] = []): Changes {
  const prev = tl.previous(cur);
  if (!prev) throw new Error("no visit before this one");
  const c: Compared = { tl, cur, prev, groups: groupsOf([cur, prev]), notRead: new Set() };
  const curName = cur.sessions.length > 1 ? readName(cur) : `the car session of ${local(cur.start)}`;
  // From the earliest read any line compared with to the later visit's latest read; when no line
  // compares any, from the previous visit's own reads.
  const paired = readTimes(comparedWith(c));
  const from = paired.length ? Math.min(...paired) : Math.min(Date.parse(prev.start), ...readTimes(prev.readings()));
  const curTimes = readTimes(cur.readings());
  const to = curTimes.length ? Math.max(...curTimes) : Date.parse(cur.start);
  // A module not read in the previous visit is checked at that visit's own latest read, not at a stand-in's.
  const prevTimes = readTimes(prev.readings());
  const prevAt = prevTimes.length ? Math.max(...prevTimes) : Date.parse(prev.start);
  const unpowered = (names: string[], side: "this" | "the previous"): string => {
    for (const n of log.length ? names : []) {
      const note = unpoweredNote(log, n, side === "this" ? to : prevAt);
      if (note) return note;
    }
    return "";
  };
  const block = (title: string, ...parts: string[]): Section => {
    const lines = parts.flatMap((p) => p.split("\n"));
    return { title, lines, notRead: lines.every((l) => c.notRead.has(l)) };
  };
  return {
    intro: `Comparing ${curName} with ${readName(prev)}.`,
    carLog: log.length ? carLogSection(log, from, to, (ecu) => cur.readings().some((r) => isFrom(r, ecu.toUpperCase()))) : null,
    sections: [
      memorySection("Faults", "FS_LESEN", "FS_LESEN_DETAIL", c, unpowered),
      memorySection("Info memory", "IS_LESEN", "IS_LESEN_DETAIL", c, unpowered),
      block("KGM wake-ups", ...wakeUpLines(c, log)),
      block("Sleep cycles", ...sleepLines(c, log)),
      block("Battery", valueLine("SOC", DME, PM_INFO_2, "STAT_Q_SOC_AKTUELL_WERT", c), valueLine("IBS voltage", DME, IBS, "STAT_UBATT_IBS_WERT", c), chargeLines(c)),
      block("Mileage", mileageLine("Dash", "KOMB60", "STATUS_GWSZ_ANZEIGE", "STAT_GWSZ_ANZEIGE_WERT", c, offsets), mileageLine("DME", DME, PM_INFO_1, "STAT_KM_STAND_AKTUELL_WERT", c, offsets, true)),
    ],
  };
}

/** compareVisits as ediabas_changes prints it. */
export function changesAsText(d: Changes): string {
  return [d.intro, ...(d.carLog === null ? [] : [d.carLog]), ...d.sections.map((s) => [s.title, ...s.lines].join("\n"))].join("\n\n");
}

export const diffVisits = (...args: Parameters<typeof compareVisits>): string => changesAsText(compareVisits(...args));
