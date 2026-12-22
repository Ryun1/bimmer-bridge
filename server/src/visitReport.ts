import type { JobResult } from "./apiTypes.js";
import { faultStatus, NOT_OCCURRED } from "./faultStatus.js";
import { cleanName, localTime, storedTime, valueText, type ResultSet } from "./formatCommon.js";
import { detailLines, faultCode, faultCodeOf, faultRow, findKey, isFaultSet, listDetailNote, type KmFormat } from "./formatEdiabas.js";
import { mileageText, offsetFor, type OdometerOffsets } from "./mileage.js";
import { readBefore, type MergedSnapshot } from "./sessionDiff.js";
import { saveNew } from "./sessionReport.js";
import type { SnapshotRead } from "./snapshotStore.js";
import type { TrendRows } from "./trend.js";
import { maskDeep, vinsIn } from "./vinMask.js";

/**
 * ediabas_visit_report's content as plain data (docs/history/specs/2026-12-22-visit-report-design.md):
 * a visit to the car for a reader with neither Claude nor the bridge. visitReportHtml.ts draws it.
 * Readings only: no verdict and no advice.
 */

export interface VisitFault {
  code: string;
  text: string;
  /** The module's state for it (faultStatus.ts), when it gives one. */
  state?: string;
  /** The module's detail read of the visit, earlier or later than the list, gives another state. */
  detailDiffers?: true;
  /** Present at the read, as the module says. */
  now: boolean;
  lines: string[];
  /** The fields with no meaning known here, as the module gives them. */
  raw: string[];
}

export interface VisitMemory {
  modules: { name: string; readAt: string; faults: VisitFault[] }[];
  /** The modules that answered with nothing stored. */
  empty: string[];
}

export interface VisitLog {
  label: string;
  started: string;
  length: string;
  ended: boolean;
  columns: { name: string; unit: string }[];
  /** `sec` from the log's start by the wall clock; `gap`: a break, no line across it. */
  points: { sec: number; gap: boolean; values: (number | null)[] }[];
}

export interface VisitReport {
  title: string;
  facts: [string, string][];
  faults: VisitMemory;
  info: VisitMemory | null;
  changes: { since: string | null; intro: string; sections: { title: string; lines: string[] }[] };
  carLog: string[] | null;
  trend: { head: string[]; rows: string[][]; notes: string[] } | null;
  /** Null: no OBD reader is set. A string: why the logs could not be read. */
  obdLogs: VisitLog[] | string | null;
  otherReads: number;
  made: string;
}

export interface VisitInputs {
  cur: MergedSnapshot;
  /** The text of ediabas_changes, or why there is none. */
  diff: string;
  /** The start (ISO) of the session compared with. */
  prev?: string | undefined;
  offsets: OdometerOffsets;
  /** Up to and with this visit, oldest first. */
  trend: TrendRows;
  obdLogs: VisitLog[] | string | null;
  /** The VINs of the stored reads (visitStore). Without `showVin` the inputs are masked already; the report is once more. */
  vins: readonly string[];
  showVin: boolean;
  now: Date;
}

/** Without the raw telegrams: bytes no reader of the report can use, and the VIN can be among them. */
const noTelegrams = (set: ResultSet): ResultSet => Object.fromEntries(Object.entries(set).filter(([k]) => !k.toUpperCase().startsWith("_TEL_")));
/** `present now, stored (F_VORHANDEN 0x23)` without the field it comes from. */
const noFieldNames = (t: string): string => t.replace(/ \(F_[A-Z]+(?: 0x[0-9A-F]+)?\)/g, "");
const up = (s: string) => s.toUpperCase();

function memory(cur: MergedSnapshot, job: string, detailJob: string, offsets: OdometerOffsets): VisitMemory | null {
  // One module can be read by its own name and through its group: its newest read counts.
  const newest = new Map<string, SnapshotRead>();
  for (const r of Object.values(cur.reads)) {
    if (up(r.job) !== job || r.args !== "") continue;
    const had = newest.get(up(r.variant ?? r.ecu));
    if (!had || Date.parse(r.at) > Date.parse(had.at)) newest.set(up(r.variant ?? r.ecu), r);
  }
  const reads = [...newest.values()];
  if (reads.length === 0) return null;
  const out: VisitMemory = { modules: [], empty: [] };
  for (const r of reads) {
    const sgbd = r.variant ?? r.ecu;
    const name = cleanName(sgbd);
    const offsetEcu = offsetFor(offsets, r.variant ?? undefined, r.ecu)?.name ?? sgbd;
    const fmt: KmFormat = (km) => mileageText(km, offsetEcu, offsets);
    // Each code once, as ediabas_changes lists them.
    const seen = new Set<string>();
    const once = (f: VisitFault) => {
      const id = f.code === "(no code)" ? `${f.code} ${f.text}` : f.code;
      return !seen.has(id) && seen.add(id);
    };
    const faults = r.sets.filter(isFaultSet).map((full): VisitFault => {
      const set = noTelegrams(full);
      const code = faultCodeOf(set);
      const codeKey = findKey(set, "F_ORT_NR");
      const textKey = findKey(set, "F_ORT_TEXT");
      // Under the name of the list's read, else under another name of the module (its group).
      const detail =
        code === undefined
          ? undefined
          : (cur.reads[`${up(r.ecu)}:${detailJob}:${code}`] ?? Object.values(cur.reads).find((d) => up(d.job) === detailJob && d.args === String(code) && up(d.variant ?? d.ecu) === up(sgbd)));
      const detailSet = detail?.sets.find((x) => isFaultSet(x) && faultCodeOf(x) === code);
      const state = faultStatus(set).presence;
      // A detail read before the list can be of an earlier state: said, and not held against it.
      const older = detail !== undefined && readBefore(detail, r);
      const note = detailSet ? listDetailNote(set, detailSet) : null;
      const result = (d: SnapshotRead): JobResult => ({ ecu: d.ecu, job: d.job, variant: d.variant, jobStatus: "OKAY", sets: d.sets.map(noTelegrams) });
      const all = [
        ...faultRow(set, 1, sgbd, fmt).slice(1),
        ...(note && !older ? [note] : []),
        ...(detail && older ? [`its detail was read ${storedTime(detail.at)}, before this list${note && detailSet ? `, and says: ${faultStatus(detailSet).presence}` : ""}`] : []),
        ...(detail ? detailLines({ ok: true, result: result(detail) }, sgbd, fmt) : []),
      ].map((l) => noFieldNames(l.trim()));
      // The state stands beside the text already.
      if (state !== undefined && all[0]?.startsWith(state)) all[0] = all[0].slice(state.length).replace(/^ \| /, "");
      return {
        code: codeKey === undefined ? "(no code)" : faultCode(set[codeKey]),
        text: textKey === undefined ? "(no text)" : valueText(set[textKey]),
        ...(state === undefined ? {} : { state }),
        ...(note ? { detailDiffers: true as const } : {}),
        now: state !== undefined && state.startsWith("present now"),
        lines: all.filter((l) => l !== "" && !l.startsWith("other: ")),
        raw: all.filter((l) => l.startsWith("other: ")).map((l) => l.slice("other: ".length)),
      };
    }).filter(once);
    if (faults.length > 0) out.modules.push({ name, readAt: storedTime(r.at), faults });
    else out.empty.push(name);
  }
  return out;
}

/** A fault section of ediabas_changes: the new, gone and changed entries per module; the rest as counts. */
function briefMemory(lines: string[]): string[] {
  const out: string[] = [];
  const empty: string[] = [];
  let unchanged = 0;
  let head: string | null = null;
  for (const l of lines) {
    const module = /^ {2}(\S+) [FI]S_LESEN \((.+?) → .*:$/.exec(l);
    if (module) {
      // A module the visit before did not read is compared with an older read: the reader has to know which.
      head = `  ${module[1]}${/\(not read in the session of /.test(l) ? ` (not read at the visit before; compared with ${module[2]})` : ""}`;
    } else if (l === "    none stored in either read" && head !== null) {
      empty.push(head.trim());
    } else if (/^ {4}still: /.test(l) && !l.includes(" → ")) {
      unchanged++;
    } else {
      if (/^ {4}/.test(l) && head !== null) {
        out.push(head);
        head = null;
      }
      out.push(l);
    }
  }
  if (out.length === 0) out.push("  no entry is new, gone or changed");
  if (unchanged > 0) out.push(`  unchanged: ${unchanged} ${unchanged === 1 ? "entry" : "entries"}, listed above`);
  if (empty.length > 0) out.push(`  nothing stored at either visit: ${empty.join(", ")}`);
  return out;
}

const CAR_LOG = "Car log";

/** The text of ediabas_changes as its sections, shortened; the car log apart. */
export function visitChanges(diff: string): { intro: string; sections: { title: string; lines: string[] }[]; carLog: string[] | null } {
  const [intro = "", ...blocks] = diff.split("\n\n");
  const sections: { title: string; lines: string[] }[] = [];
  const skipped: string[] = [];
  let carLog: string[] | null = null;
  for (const b of blocks) {
    const [title = "", ...lines] = b.split("\n");
    // An event's id ("[e7]") is for car_log_remove only.
    if (title === CAR_LOG) carLog = lines.map((l) => l.replace(/ {2}\[e\d+\]$/, ""));
    else if (lines.length > 0 && lines.every((l) => l.startsWith("  not compared: ") && !/^ {2}not compared: \S+ [FI]S_LESEN /.test(l))) skipped.push(title);
    else sections.push({ title, lines: /^(Faults|Info memory)$/.test(title) ? briefMemory(lines) : lines });
  }
  if (skipped.length > 0) sections.push({ title: "Not compared", lines: [`  not read at one of the visits, or at both: ${skipped.join(", ")}`] });
  return { intro, sections, carLog };
}

/** The trend's columns a reader of the report can use, each with what it is. */
const TREND_COLUMNS: [column: string, shown: string, note: string][] = [
  ["Date", "Date", ""],
  ["Dash mi", "Dash (mi)", ""],
  ["Q SOC (Ah)", "Charge", "Charge: the battery charge the engine computer calculates."],
  ["SOC % (hand)", "Charge (%)", "Charge (%): written down by hand."],
  ["SOC fit", "SOC fit", "SOC fit: a state-of-charge figure of the engine computer (STAT_SOC_FIT)."],
  ["Off-drain mA (calc)", "Drain (mA)", "Drain (mA): the average current with the engine off since the row before that has one, calculated from the engine computer's counters, not measured."],
  ["IBS V", "Battery sensor", "Battery sensor: the voltage at the battery sensor at the read, with whatever was switched on then; not a resting voltage."],
  ["Resting V", "Resting", "Resting: measured by hand."],
  ["Notes", "Notes", ""],
];
const EMPTY_CELL = /^(–|\?|)$/;

function trendPart(t: TrendRows): VisitReport["trend"] {
  const columns = TREND_COLUMNS.map(([name, shown, note]) => ({ i: t.head.indexOf(name), name, shown, note })).filter((c) => c.i >= 0 && t.rows.some((r) => !EMPTY_CELL.test(r.cells[c.i] ?? "")));
  if (!columns.some((c) => !["Date", "Dash mi", "Notes"].includes(c.name))) return null;
  const hand = t.rows.some((r) => r.hand);
  return {
    head: columns.map((c) => c.shown),
    rows: t.rows.map((r) => columns.map((c) => (c.name === "Date" && r.hand ? `${r.cells[c.i]} (by hand)` : (r.cells[c.i] ?? "")))),
    notes: [...columns.map((c) => c.note).filter((n) => n !== ""), "–: not read.", ...(t.rows.some((r) => columns.some((c) => r.cells[c.i] === "?")) ? ["?: no earlier read to calculate it from."] : []), ...(hand ? ["(by hand): a row the owner wrote down, not a read of the bridge."] : [])],
  };
}

/** `26 entries in 15 modules: 9 present at the read, …`; the entries whose state says something else are the rest. */
function faultFigures(m: VisitMemory | null): string {
  if (m === null) return "not read at this visit";
  const all = m.modules.flatMap((x) => x.faults);
  if (all.length === 0) return "none";
  const listed = all.filter((f) => f.state === NOT_OCCURRED);
  const not = listed.filter((f) => !f.detailDiffers).length;
  const unknown = all.filter((f) => f.state === undefined).length;
  return [
    `${plural(all.length, "entry", "entries")} in ${plural(m.modules.length, "module", "modules")}: ${all.filter((f) => f.now).length} present at the read`,
    ...(not > 0 ? [`${not} the module lists as not having occurred`] : []),
    ...(listed.length > not ? [`${listed.length - not} listed so though the detail read says otherwise`] : []),
    ...(unknown > 0 ? [`${unknown} with no state given`] : []),
  ].join(", ");
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

export function buildVisitReport(i: VisitInputs): VisitReport {
  const { cur } = i;
  const reads = Object.values(cur.reads);
  const read = memory(cur, "FS_LESEN", "FS_LESEN_DETAIL", i.offsets);
  const faults = read ?? { modules: [], empty: [] };
  const info = memory(cur, "IS_LESEN", "IS_LESEN_DETAIL", i.offsets);
  const { intro, sections, carLog } = visitChanges(i.diff);

  const times = reads.map((r) => Date.parse(r.at)).filter(Number.isFinite);
  const span = times.length === 0 ? storedTime(cur.start) : `${localTime(new Date(Math.min(...times))).slice(0, 16)} to ${localTime(new Date(Math.max(...times))).slice(0, 16)}`;
  const facts: [string, string][] = [["Read", span]];
  if (i.showVin) {
    // This visit's own; another visit's only when the store knows no second one (it could be another car's).
    const own = vinsIn(reads);
    const all = i.vins.filter((v) => v.length === 17);
    facts.push(["VIN", own.find((v) => v.length === 17) ?? (all.length === 1 ? all[0]! : (own[0] ?? "not in this visit's reads"))]);
  }
  const row = i.trend.rows.filter((r) => !r.hand).at(-1);
  for (const [column, label, unit] of [["Dash mi", "Dash", " mi"], ["IBS V", "Battery sensor", ""]] as const) {
    const v = row?.cells[i.trend.head.indexOf(column)] ?? "";
    if (/^\d/.test(v)) facts.push([label, `${v}${unit}`]);
  }
  facts.push(["Modules read for faults", String(faults.modules.length + faults.empty.length)]);
  facts.push(["Faults stored", faultFigures(read)]);

  const report: VisitReport = {
    title: `Visit to the car, ${storedTime(cur.start).slice(0, 16)}`,
    facts,
    faults,
    info,
    changes: { since: i.prev === undefined ? null : storedTime(i.prev).slice(0, 16), intro, sections },
    carLog,
    trend: trendPart(i.trend),
    obdLogs: i.obdLogs,
    otherReads: reads.filter((r) => !/^[FI]S_LESEN(_DETAIL)?$/i.test(r.job)).length,
    made: localTime(i.now).slice(0, 16),
  };
  return i.showVin ? report : maskDeep(report, i.vins);
}

/** Writes the file to `dir` as `bridge-visit-YYYY-MM-DD-HHmm.html` (`start` in local time), never over a file. Returns the path. */
export function saveVisitReport(dir: string, start: string, html: string): string {
  const t = localTime(new Date(start));
  return saveNew(dir, `bridge-visit-${t.slice(0, 10)}-${t.slice(11, 16).replace(":", "")}`, "html", html);
}

/** The tool's answer after the path: what the file holds, and what to check before it is passed on. */
export function visitReportNote(r: VisitReport, showVin: boolean): string {
  const logs = typeof r.obdLogs === "string" ? r.obdLogs : r.obdLogs === null ? "no OBD reader is set" : r.obdLogs.length === 0 ? "none that day" : String(r.obdLogs.length);
  return [
    `${r.title}. One file, readable offline in any browser.`,
    ...r.facts.filter(([k]) => k !== "VIN").map(([k, v]) => `- ${k}: ${v}`),
    `- Changes: ${r.changes.since === null ? r.changes.intro : `since ${r.changes.since}`}`,
    `- Car log: ${r.carLog === null ? "nothing to show" : "in the file"}`,
    `- Battery and voltage: ${r.trend === null ? "no values stored" : plural(r.trend.rows.length, "row", "rows")}`,
    `- OBD logs: ${logs}`,
    "",
    showVin
      ? "The file shows the VIN if a stored read held it: check that before it is passed on."
      : "The VIN and anything shaped like one were taken out. Names, number plates or anything else typed into car log notes, hand-kept rows and log labels are shown as written: read the file through before passing it on.",
  ].join("\n");
}
