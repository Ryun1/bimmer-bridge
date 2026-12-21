import { chargeBetween, chargeText } from "./chargeAccounting.js";
import { completedCycleValues, cycleShiftText } from "./formatBattery.js";
import { formatKm, localTime, plural, storedTime, valueText, type ResultSet } from "./formatCommon.js";
import { faultCode, faultCodeOf, findKey, isFaultSet, listDetailNote } from "./formatEdiabas.js";
import { faultStatus, NOT_OCCURRED } from "./faultStatus.js";
import { addressNames, BLOCK3_CAPACITY, causerAddress, moduleGroup, parseBlock, rowKey, wrapLines, type Rec } from "./formatHistory.js";
import { isNoStamp, stampText, mileageText, offsetFor, type OdometerOffsets } from "./mileage.js";
import type { SessionSnapshot, SnapshotRead } from "./snapshotStore.js";
import { dateBlock3, whenText } from "./wakeDating.js";

/**
 * ediabas_changes: what changed between two stored car sessions (snapshotStore.ts). Reads only the
 * Mac's own files; nothing is sent to the car. Every comparison names the two reads it compares
 * (local times, earlier first), and says why when it cannot compare.
 */

/**
 * Sessions that started less than this before a session are part of the same read (a drain read
 * split by a pause): they are merged into it, and never used as the read before it.
 */
export const MIN_SESSION_GAP_MS = 6 * 3_600_000;

const local = (iso: string): string => localTime(new Date(iso));

/** A session's snapshot with the sessions of the same read merged in. */
export interface MergedSnapshot extends SessionSnapshot {
  /** The starts of the sessions merged, newest first (the session's own first); absent for one session. */
  merged?: string[];
}

/** `start` and the sessions that started less than MIN_SESSION_GAP_MS before it, newest first. `sessions` newest first. */
export function sameRead(sessions: { start: string }[], start: string): string[] {
  const ms = Date.parse(start);
  return sessions.filter((s) => s.start === start || (s.start < start && ms - Date.parse(s.start) < MIN_SESSION_GAP_MS)).map((s) => s.start);
}

/** One snapshot from several (the first's start): the newest read of each key wins. */
export function mergeSessions(snaps: SessionSnapshot[]): MergedSnapshot {
  const reads: Record<string, SnapshotRead> = {};
  for (const s of snaps) for (const [k, r] of Object.entries(s.reads)) if (!(k in reads) || Date.parse(r.at) > Date.parse(reads[k]!.at)) reads[k] = r;
  return snaps.length > 1 ? { start: snaps[0]!.start, reads, merged: snaps.map((s) => s.start) } : { start: snaps[0]!.start, reads };
}

/**
 * The session to show (`chosen`, else the newest) and the newest stored session that started at
 * least MIN_SESSION_GAP_MS before it, each with the sessions of its read (`sameRead`): `curRead`
 * and `prevRead`, newest first, the session itself first. `sessions` newest first, as
 * `SnapshotStore.sessions()` gives them.
 */
export function pickPair(sessions: { start: string }[], chosen?: string): { cur: string; prev: string; curRead: string[]; prevRead: string[] } | { error: string } {
  if (!sessions.length) return { error: "No car session is stored on this Mac yet: a session is stored when a read from a car module runs." };
  const i = chosen === undefined ? 0 : sessions.findIndex((s) => s.start === chosen.trim());
  if (i < 0) {
    const list = sessions.slice(0, 10).map((s) => `${s.start} (${local(s.start)})`);
    return { error: `No car session started at ${chosen}. Stored sessions, newest first: ${list.join(", ")}${sessions.length > 10 ? ", …" : ""}.` };
  }
  const cur = sessions[i]!.start;
  const older = sessions.slice(i + 1);
  if (!older.length) return { error: `Only one car session is stored${i === 0 ? "" : " before this one"} (${local(cur)}): there is nothing to compare it with.` };
  const curMs = Date.parse(cur);
  const j = older.findIndex((s) => curMs - Date.parse(s.start) >= MIN_SESSION_GAP_MS);
  if (j < 0) {
    return {
      error: `No car session started at least 6 h before the session of ${local(cur)} (${plural(older.length, "session")} less than 6 h before it, part of the same read).`,
    };
  }
  const prev = older[j]!.start;
  return { cur, prev, curRead: sameRead(sessions, cur), prevRead: sameRead(sessions, prev) };
}

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

/** The read of `job` (no args) from `sgbd`, by the requested name or the variant that answered. */
function findRead(s: SessionSnapshot, sgbd: string, job: string): SnapshotRead | undefined {
  return Object.values(s.reads).find((r) => r.args === "" && r.job.toUpperCase() === job && [r.ecu, r.variant].some((n) => n?.toUpperCase() === sgbd));
}

/** `<earlier read> → <later read>`, local times. */
const times = (prev: SnapshotRead, cur: SnapshotRead): string => `${storedTime(prev.at)} → ${storedTime(cur.at)}`;
const span = (prev: SnapshotRead, cur: SnapshotRead): string => `(${times(prev, cur)})`;

/** The pair, or the line that says which side lacks the read. */
function pairOf(prev: SnapshotRead | undefined, cur: SnapshotRead | undefined, name: string): { prev: SnapshotRead; cur: SnapshotRead } | string {
  if (prev && cur) return { prev, cur };
  const which = !prev && !cur ? "either" : !cur ? "this" : "the previous";
  return `  not compared: ${name} not read in ${which} session`;
}

/** The first number under `key` (any case) and its `_EINH` unit. */
function numberField(sets: ResultSet[], key: string): { value: number; unit: string } | undefined {
  for (const set of sets) {
    const k = findKey(set, key);
    const v = k === undefined ? undefined : set[k];
    if (typeof v !== "number" || !Number.isFinite(v)) continue;
    const u = findKey(set, key.replace(/_WERT$/, "_EINH"));
    return { value: v, unit: u !== undefined && typeof set[u] === "string" ? valueText(set[u], 20).trim() : "" };
  }
  return undefined;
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
export function entries(r: SnapshotRead): Entry[] {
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

/** The frequency of `e` from the session's detail read of its code, with that read; undefined when there is none. */
function detailFrequency(s: SessionSnapshot, list: SnapshotRead, detailJob: string, e: Entry): { value: unknown; read: SnapshotRead } | undefined {
  if (e.code === undefined) return undefined;
  const detail = s.reads[`${list.ecu.toUpperCase()}:${detailJob}:${e.code}`];
  const set = detail?.sets.find((x) => isFaultSet(x) && faultCodeOf(x) === e.code);
  const k = set ? findKey(set, "F_HFK") : undefined;
  return detail && set && k !== undefined ? { value: set[k], read: detail } : undefined;
}

/** The list-vs-detail note for `e` from the session's own list and detail reads, or "" (leading space). */
function stateNote(s: SessionSnapshot, list: SnapshotRead, detailJob: string, e: Entry): string {
  if (e.code === undefined) return "";
  const detail = s.reads[`${list.ecu.toUpperCase()}:${detailJob}:${e.code}`];
  const dset = detail?.sets.find((x) => isFaultSet(x) && faultCodeOf(x) === e.code);
  const lset = list.sets.find((x) => isFaultSet(x) && faultCodeOf(x) === e.code);
  const note = dset && lset ? listDetailNote(lset, dset) : null;
  return note ? ` ${note}` : "";
}

const freqText = (v: unknown): string => (v === -1 ? "not counted" : valueText(v, 20));

/** The last line of a section that lists a new entry whose state is NOT_OCCURRED. */
const NOT_OCCURRED_NOTE = `  "${NOT_OCCURRED}" is the module's own state for an entry in its list: the entry is new, but the module does not say the fault has happened.`;

/** Per ECU: new, gone, still (code and text), a still code's frequency when it changed. */
function memorySection(title: string, job: string, detailJob: string, cur: SessionSnapshot, prev: SessionSnapshot): string {
  const ecus = new Map<string, true>();
  for (const s of [cur, prev]) for (const r of Object.values(s.reads)) if (r.args === "" && r.job.toUpperCase() === job) ecus.set(r.ecu.toUpperCase(), true);
  if (!ecus.size) return `${title}\n  not compared: no ${job} read in either session`;
  const out = [title];
  let notOccurred = false;
  for (const ecu of [...ecus.keys()].sort()) {
    const pair = pairOf(prev.reads[`${ecu}:${job}`], cur.reads[`${ecu}:${job}`], `${ecu} ${job}`);
    if (typeof pair === "string") {
      out.push(pair);
      continue;
    }
    out.push(`  ${ecu} ${job} ${span(pair.prev, pair.cur)}:`);
    const before = entries(pair.prev);
    const now = entries(pair.cur);
    const lines: string[] = [];
    const state = (e: Entry): string => (e.presence ? ` (${e.presence})` : "");
    for (const e of now) {
      if (before.some((b) => b.id === e.id)) continue;
      const note = stateNote(cur, pair.cur, detailJob, e);
      // The module lists the entry but says it has not happened, and no detail read says otherwise: new in the list, not a new fault.
      if (e.presence === NOT_OCCURRED && note === "") {
        notOccurred = true;
        lines.push(`    new entry, ${NOT_OCCURRED}: ${e.id} ${e.text}`);
      } else lines.push(`    new: ${e.id} ${e.text}${state(e)}${note}`);
    }
    for (const b of before) if (!now.some((e) => e.id === b.id)) lines.push(`    gone: ${b.id} ${b.text}${state(b)}`);
    for (const e of now) {
      const b = before.find((x) => x.id === e.id);
      if (!b) continue;
      // From the detail reads when both sessions have one, else from the list reads.
      const dWas = detailFrequency(prev, pair.prev, detailJob, b);
      const dIs = detailFrequency(cur, pair.cur, detailJob, e);
      const fromDetail = dWas !== undefined && dIs !== undefined;
      const was = fromDetail ? dWas.value : b.freq;
      const is = fromDetail ? dIs.value : e.freq;
      let line = `    still: ${e.id} ${e.text}`;
      if (b.presence !== undefined && e.presence !== undefined && b.presence !== e.presence) line += `; ${b.presence} → ${e.presence}`;
      else if (e.presence !== undefined) line += ` (${e.presence})`;
      if (was !== undefined && is !== undefined && valueText(was) !== valueText(is)) {
        line += `; frequency ${freqText(was)} → ${freqText(is)}`;
        // A frequency from the detail reads names them.
        if (fromDetail) line += ` (${detailJob} ${times(dWas.read, dIs.read)})`;
      }
      lines.push(line + stateNote(cur, pair.cur, detailJob, e));
    }
    out.push(...(lines.length ? lines : ["    none stored in either read"]));
  }
  if (notOccurred) out.push(NOT_OCCURRED_NOTE);
  return out.join("\n");
}

// ---------------------------------------------------------------------------
// KGM wake-ups, sleep cycles, battery, mileage
// ---------------------------------------------------------------------------

const KGM = "KGM_60";
const BLOCK_1 = "STATUS_HISTORIENSPEICHER_LESEN_BLOCK_1";
const BLOCK_3 = "STATUS_HISTORIENSPEICHER_LESEN_BLOCK_3";

const asJob = (r: SnapshotRead) => ({ ecu: r.ecu, job: r.job, jobStatus: "OKAY", variant: r.variant, systemResults: null, sets: r.sets });

/** The records of the later read (`cur`, parsed) whose identity (rel. time, id, km) is not among the earlier read's. */
function newRecords(prev: Rec[], cur: Rec[]): Rec[] {
  const before = new Set(prev.map(rowKey));
  return cur.filter((r) => !before.has(rowKey(r)));
}

const recordsOf = (r: SnapshotRead): Rec[] => parseBlock(asJob(r)).records;

const counted = (counts: Map<string, number>): string => [...counts.entries()].sort((a, b) => b[1] - a[1]).map(([k, n]) => `${k} ${n}`).join(", ");

function wakeUpSection(cur: SessionSnapshot, prev: SessionSnapshot): string {
  const out = ["KGM wake-ups"];
  const p3 = pairOf(findRead(prev, KGM, BLOCK_3), findRead(cur, KGM, BLOCK_3), `${KGM} ${BLOCK_3}`);
  if (typeof p3 === "string") out.push(p3);
  else {
    const prevRecs = recordsOf(p3.prev);
    const curRecs = recordsOf(p3.cur);
    const isNew = new Set(newRecords(prevRecs, curRecs));
    // Times from the later read's newest row, checked against the earlier read (wakeDating.ts).
    const dating = dateBlock3(curRecs, Date.parse(p3.cur.at), { records: prevRecs, readAt: Date.parse(p3.prev.at) });
    const fresh = dating.rows.filter((d) => isNew.has(d.rec));
    const byModule = new Map<string, number>();
    for (const { rec } of fresh) byModule.set(moduleGroup(rec), (byModule.get(moduleGroup(rec)) ?? 0) + 1);
    out.push(`  Block 3 (${KGM}, ${times(p3.prev, p3.cur)}): ${fresh.length ? `${plural(fresh.length, "new row")}: ${counted(byModule)}` : "no new row"}`);
    if (fresh.length) {
      for (const d of fresh) out.push(`    ${whenText(d, dating.quality)}  ${moduleGroup(d.rec)}${d.why ? ` (not dated: ${d.why})` : ""}`);
      out.push(...wrapLines(prevRecs, curRecs, BLOCK3_CAPACITY).map((l) => `    ${l}`));
      out.push(`    ${dating.note}`);
    }
  }
  const p1 = pairOf(findRead(prev, KGM, BLOCK_1), findRead(cur, KGM, BLOCK_1), `${KGM} ${BLOCK_1}`);
  if (typeof p1 === "string") out.push(p1);
  else {
    const fresh = newRecords(recordsOf(p1.prev), recordsOf(p1.cur));
    const b3 = findRead(cur, KGM, BLOCK_3);
    const names = addressNames(b3 ? [asJob(b3)] : []);
    const byCauser = new Map<string, number>();
    for (const r of fresh) {
      const a = causerAddress(r);
      const label = a === undefined ? "(no address)" : `0x${a.toString(16).toUpperCase().padStart(2, "0")}${names.has(a) ? ` ${names.get(a)}` : ""}`;
      byCauser.set(label, (byCauser.get(label) ?? 0) + 1);
    }
    out.push(`  Block 1, caused by (${KGM}, ${times(p1.prev, p1.cur)}): ${fresh.length ? `${plural(fresh.length, "new record")}: ${counted(byCauser)}` : "no new record"}`);
  }
  return out.join("\n");
}

const DME = "N62_TUE";
const PM_INFO_1 = "STATUS_SYSTEMCHECK_PM_INFO_1";
const PM_INFO_2 = "STATUS_SYSTEMCHECK_PM_INFO_2";
const IBS = "STATUS_IBS_MESSWERTE";

function sleepSection(cur: SessionSnapshot, prev: SessionSnapshot): string {
  const name = `${DME} ${PM_INFO_1}`;
  const p = pairOf(findRead(prev, DME, PM_INFO_1), findRead(cur, DME, PM_INFO_1), name);
  if (typeof p === "string") return `Sleep cycles\n${p}`;
  const before = completedCycleValues(p.prev.sets);
  const now = completedCycleValues(p.cur.sets);
  let tail: string;
  if (!before.length || !now.length) tail = `not compared: the read of ${storedTime((before.length ? p.cur : p.prev).at)} has no completed-cycle values (VOR_1 … VOR_31)`;
  else if (before.length !== now.length) tail = `not compared: the earlier read had ${plural(before.length, "completed-cycle value")}, the later one ${now.length}`;
  else tail = cycleShiftText(before, now).replace(/\n/g, "\n  "); // the numbered cycles and totals under this line
  return `Sleep cycles\n  ${name} ${span(p.prev, p.cur)}: ${tail}`;
}

/** The DME's charge counters old → new, then the calculated engine-off average or why there is none. */
function chargeLines(cur: SessionSnapshot, prev: SessionSnapshot): string {
  const p = pairOf(findRead(prev, DME, PM_INFO_1), findRead(cur, DME, PM_INFO_1), `${DME} ${PM_INFO_1}`);
  if (typeof p === "string") return p;
  return [`  Charge counters, ${DME} ${PM_INFO_1} ${span(p.prev, p.cur)}:`, ...chargeText(chargeBetween(p.prev, p.cur))].join("\n");
}

/** `label, SGBD JOB (times): old → new unit (delta)`, or why not. */
function valueLine(label: string, sgbd: string, job: string, field: string, cur: SessionSnapshot, prev: SessionSnapshot): string {
  const p = pairOf(findRead(prev, sgbd, job), findRead(cur, sgbd, job), `${sgbd} ${job}`);
  if (typeof p === "string") return p;
  const head = `  ${label}, ${sgbd} ${job} ${span(p.prev, p.cur)}`;
  const a = numberField(p.prev.sets, field);
  const b = numberField(p.cur.sets, field);
  if (!a || !b) return `${head}: not compared: no ${field} in the read of ${storedTime((a ? p.cur : p.prev).at)}`;
  const unit = b.unit || a.unit;
  return `${head}: ${valueText(a.value)} → ${valueText(b.value)}${unit ? ` ${unit}` : ""} (${delta(b.value - a.value)})`;
}

/**
 * `label, SGBD JOB (times): old → new; driven …`, distances on the dash scale when the SGBD has an
 * offset. A module's reading without one (`moduleScale`) says it is on the module's own scale.
 */
function mileageLine(label: string, sgbd: string, job: string, field: string, cur: SessionSnapshot, prev: SessionSnapshot, offsets: OdometerOffsets, moduleScale = false): string {
  const p = pairOf(findRead(prev, sgbd, job), findRead(cur, sgbd, job), `${sgbd} ${job}`);
  if (typeof p === "string") return p;
  const head = `  ${label}, ${sgbd} ${job} ${span(p.prev, p.cur)}`;
  const a = numberField(p.prev.sets, field);
  const b = numberField(p.cur.sets, field);
  if (!a || !b) return `${head}: not compared: no ${field} in the read of ${storedTime((a ? p.cur : p.prev).at)}`;
  if (isNoStamp(a.value) || isNoStamp(b.value)) return `${head}: not compared: ${isNoStamp(a.value) ? stampText(a.value, sgbd, offsets) : stampText(b.value, sgbd, offsets)}`;
  const scale = moduleScale && !offsetFor(offsets, sgbd) ? " (module's own scale; no odometerOffsets entry)" : "";
  const driven = b.value < a.value ? "lower than the earlier read" : `driven ${formatKm(b.value - a.value)}`;
  return `${head}: ${mileageText(a.value, sgbd, offsets)} → ${mileageText(b.value, sgbd, offsets)}${scale}; ${driven}`;
}

/** `<time>`, or `the read of <first start> (N car sessions merged)` for a merged snapshot. */
function readName(s: MergedSnapshot): string {
  return s.merged && s.merged.length > 1 ? `the read of ${local(s.merged.at(-1)!)} (${s.merged.length} car sessions merged)` : local(s.start);
}

/**
 * What changed from session `prev` to session `cur` (either merged with the sessions of its read):
 * faults, info memory, KGM wake-ups, sleep cycles, battery and mileage.
 */
export function diffSessions(cur: MergedSnapshot, prev: MergedSnapshot, offsets: OdometerOffsets): string {
  const curName = cur.merged && cur.merged.length > 1 ? readName(cur) : `the car session of ${local(cur.start)}`;
  return [
    `Comparing ${curName} with ${readName(prev)}.`,
    memorySection("Faults", "FS_LESEN", "FS_LESEN_DETAIL", cur, prev),
    memorySection("Info memory", "IS_LESEN", "IS_LESEN_DETAIL", cur, prev),
    wakeUpSection(cur, prev),
    sleepSection(cur, prev),
    ["Battery", valueLine("SOC", DME, PM_INFO_2, "STAT_Q_SOC_AKTUELL_WERT", cur, prev), valueLine("IBS voltage", DME, IBS, "STAT_UBATT_IBS_WERT", cur, prev), chargeLines(cur, prev)].join("\n"),
    [
      "Mileage",
      mileageLine("Dash", "KOMB60", "STATUS_GWSZ_ANZEIGE", "STAT_GWSZ_ANZEIGE_WERT", cur, prev, offsets),
      mileageLine("DME", DME, PM_INFO_1, "STAT_KM_STAND_AKTUELL_WERT", cur, prev, offsets, true),
    ].join("\n"),
  ].join("\n\n");
}
