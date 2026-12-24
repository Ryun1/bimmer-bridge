import { lowVoltageWarning } from "./batteryGuard.js";
import type { AgentErrorInfo, AgentVerdict, BatchItem, DescribeFileJob, DescribeFileList, DescribeJob, DescribeList, EcuList, FileTable, JobResult, JobsResponse } from "./apiTypes.js";
import { cleanText, describeAgentError, ediabasErrorId, engineAnswerUnreadable, engineItemErrorText, errorText } from "./errors.js";
import { isNoStamp, stampText, offsetFor, type OdometerOffsets } from "./mileage.js";
import type { ViewContext } from "./historyStore.js";
import { cleanName, fieldLines, kmKeys, fieldsInline, formatKm, jobHeader, jobStatusText, plural, valueText, type ResultSet } from "./formatCommon.js";
import { formatBatteryResult, isBatteryResult } from "./formatBattery.js";
import { formatHistoryResult, isHistoryResult } from "./formatHistory.js";
import { formatRingBufferResult, isRingBufferResult } from "./formatRingBuffer.js";
import { sendsText } from "./formatSends.js";
import { faultStatus, STATUS_NOTE } from "./faultStatus.js";
import type { Verdict } from "./policy.js";
import { meaningText, type Meaning } from "./valueMeanings.js";

/**
 * Text for the EDIABAS tools (docs/tools.md "Output"). Everything from the VM is cleaned and
 * length-capped. Field names differ between SGBDs, so fault fields are mapped only when
 * present and every field that is not shown under a mapped label is passed through as
 * key=value: a wrong assumption about a name can never hide data.
 */


// ---------------------------------------------------------------------------
// Values and distances
// ---------------------------------------------------------------------------

/**
 * Error text for a per-item error: the text this server already gave it (`text`), else the known
 * message, else code and the agent's message.
 */
export function itemErrorText(err: AgentErrorInfo | null | undefined): string {
  if (!err) {
    // Neither a result nor an error: the call counts it as this error (carCall.ts runJobs), so it says so.
    const lost = engineAnswerUnreadable("jobs");
    return errorText(lost.code, lost.message);
  }
  const code = cleanText(err.code, 64).replace(/[^A-Za-z0-9_.-]/g, "_") || "error";
  if (err.text !== undefined) return errorText(code, err.text);
  // Only the native engine sends it, and here it is one item of a batch: never "the same call again".
  if (code === "variant_changed") return errorText(code, engineItemErrorText(code, err.message, err.details));
  return errorText(code, describeAgentError(code, err.message, err.details, true) ?? cleanText(err.message || "(no message)"));
}

/** A module listed in config.local.json `expectedSilent`: it is meant to give no answer. */
export interface SilentEcu {
  ecu: string;
  reason: string;
  /** From the car log (a fuse out), not the settings: the module is still tried, never skipped. */
  carLog?: true;
}

/**
 * EDIABAS's name for a job's `ediabas_error` ("IFH-0009"), or null: another code, or results that
 * were not read (`resultsUnread`). `err.details` may be absent (a thrown job error keeps only its
 * message), so the EDIABAS number is also read from "EDIABAS reported error N".
 */
function jobErrorId(err: AgentErrorInfo | null | undefined): string | null {
  if (!err || err.code !== "ediabas_error") return null;
  const d = (err.details ?? {}) as { errorCode?: unknown; errorText?: unknown; resultsUnread?: unknown };
  if (d.resultsUnread === true) return null;
  const n = typeof d.errorCode === "number" ? d.errorCode : Number(/\bEDIABAS reported error (\d+)/.exec(err.message)?.[1] ?? NaN);
  const text = typeof d.errorText === "string" ? d.errorText : err.message;
  return ediabasErrorId(Number.isFinite(n) ? n : null, text);
}

/** True when `err` is EDIABAS's "no answer from the module" (IFH-0009). */
export function isNoAnswerError(err: AgentErrorInfo | null | undefined): boolean {
  return jobErrorId(err) === "IFH-0009";
}

/** True when the module's SGBD has no such job: EDIABAS's SYS-0008 (JOB NOT FOUND), or `job_not_found`. */
export function isNoSuchJobError(err: AgentErrorInfo | null | undefined): boolean {
  return err?.code === "job_not_found" || jobErrorId(err) === "SYS-0008";
}

/**
 * The line for a listed module that gave no answer (IFH-0009), or null: any other error, or an
 * unlisted module, prints as usual.
 */
export function silentText(ecu: string, err: AgentErrorInfo | null | undefined, silent: readonly SilentEcu[]): string | null {
  const entry = silent.find((s) => s.ecu.toUpperCase() === ecu.toUpperCase());
  if (!entry || !isNoAnswerError(err)) return null;
  // A car-log reason names its source: "F51 out since 2026-12-16 (car log)".
  if (entry.carLog) return `not answering, as expected: ${cleanText(entry.reason, 200)}`;
  return `not answering, as expected: ${cleanText(entry.reason, 200)} (expectedSilent in the settings file)`;
}

// ---------------------------------------------------------------------------
// Fault tables
// ---------------------------------------------------------------------------

/** A fault code as the tables print it (`0x2DED`), or the value as given. */
export function faultCode(v: unknown): string {
  if (typeof v === "number" && Number.isInteger(v) && v >= 0) return `0x${v.toString(16).toUpperCase().padStart(4, "0")}`;
  return valueText(v, 40);
}

export function findKey(set: ResultSet, name: string): string | undefined {
  return Object.keys(set).find((k) => k.toUpperCase() === name);
}

export function isFaultSet(set: ResultSet): boolean {
  return findKey(set, "F_ORT_NR") !== undefined || findKey(set, "F_ORT_TEXT") !== undefined;
}

/** The F_ORT_NR of a fault set when it is a non-negative integer. */
export function faultCodeOf(set: ResultSet): number | undefined {
  const key = findKey(set, "F_ORT_NR");
  const v = key === undefined ? undefined : set[key];
  return typeof v === "number" && Number.isInteger(v) && v >= 0 ? v : undefined;
}

/** The fault codes of an FS_LESEN item that ran with job status OKAY, in order, each once. */
export function detailCodes(item: BatchItem | { error: string }): number[] {
  if (!("ok" in item) || !item.ok || !item.result || item.result.jobStatus !== "OKAY") return [];
  const codes: number[] = [];
  for (const set of item.result.sets) {
    const c = isFaultSet(set) ? faultCodeOf(set) : undefined;
    if (c !== undefined && !codes.includes(c)) codes.push(c);
  }
  return codes;
}

/** How a module's own km reading prints (formatKm, or mileageText with an odometer offset). */
export type KmFormat = (km: number) => string;

/** SGBDs whose module odometer counts in 8 km steps (seen on the E61 DME and KGM). */
export const KM_STEP_8: ReadonlySet<string> = new Set(["N62_TUE", "KGM_60"]);

/**
 * The lines printed under a fault row for its FS_LESEN_DETAIL outcome. An SGBD may return
 * several environment sets, each with its own mileage: every one from the first fault set
 * onward is shown, numbered when there is more than one. `when`: what to say of the read's time.
 */
export function detailLines(outcome: BatchItem | { error: string }, ecu?: string, fmt: KmFormat = formatKm, when?: string): string[] {
  const head = `     detail${when ? ` (${when})` : ""}:`;
  if (!("ok" in outcome)) return [`${head} error: ${outcome.error}`];
  if (!outcome.ok || !outcome.result) return [`${head} error: ${itemErrorText(outcome.error)}`];
  const sets = outcome.result.sets;
  const start = sets.findIndex(isFaultSet);
  const first = start < 0 ? undefined : sets[start];
  if (!first) return [`${head} no fault set returned (${jobStatusText(outcome.result.jobStatus)})`];
  // The first fault set always prints; a later set prints when it carries
  // any field beyond its job status, so no field is dropped.
  const envs = sets.slice(start).filter((set, i) => i === 0 || Object.keys(set).some((k) => k.toUpperCase() !== "JOB_STATUS" && !k.toUpperCase().startsWith("_TEL_")));
  if (envs.length <= 1) return [head, ...faultRow(first, 1, ecu, fmt).slice(1).map((l) => `  ${l}`)];
  const out = [head];
  envs.forEach((set, i) => {
    out.push(`       set ${i + 1} of ${envs.length}:`);
    out.push(...faultRow(set, 1, ecu, fmt).slice(1).map((l) => `    ${l}`));
  });
  return out;
}

/** One fault row. Mapped fields are consumed only when they are shown. */
export function faultRow(set: ResultSet, n: number, ecu?: string, fmt: KmFormat = formatKm): string[] {
  const stamp = (km: number): string => (isNoStamp(km) ? stampText(km, ecu, {}) : fmt(km));
  const used = new Set<string>();
  const take = (name: string): { key: string; value: unknown } | undefined => {
    const key = findKey(set, name);
    if (key === undefined) return undefined;
    used.add(key);
    return { key, value: set[key] };
  };

  const code = take("F_ORT_NR");
  const text = take("F_ORT_TEXT");
  let textShown = text ? valueText(text.value) : "(no text)";
  // An SGBD with no text for a fault location says so itself, in German.
  if (ecu && text && typeof text.value === "string" && text.value.trim().toLowerCase() === "unbekannter fehlerort") {
    textShown += ` (no text in ${cleanName(ecu)}.prg)`;
  }
  const head = `  ${n}. ${code ? faultCode(code.value) : "(no code)"}  ${textShown}`;

  const details: string[] = [];
  // Present/stored, test conditions, warning lamp, symptom: from the module's own texts (faultStatus.ts).
  const status = faultStatus(set);
  for (const k of status.used) used.add(k);
  details.push(...status.parts);
  const freq = take("F_HFK");
  if (freq) details.push(freq.value === -1 ? "frequency: not counted" : `frequency: ${valueText(freq.value)}`);
  // Each module stamps its own odometer, which need not match the dash: on the E61 the DME and
  // the PGS read about 4,800 mi above it (at the car, 2026-11-29).
  const km = findKey(set, "F_UW_KM");
  if (km !== undefined && typeof set[km] === "number") {
    used.add(km);
    const step = ecu && KM_STEP_8.has(ecu.toUpperCase()) ? ", 8 km steps" : "";
    details.push(`logged at (module odometer${step}): ${stamp(set[km] as number)}`);
  }

  // Logged conditions F_UWi_TEXT / _WERT / _EINH (one SGBD spells it F_Uwi_WERT).
  const conds = new Map<number, { text?: string; wert?: string; einh?: string }>();
  for (const k of Object.keys(set)) {
    const m = /^F_UW(\d+)_(TEXT|WERT|EINH)$/i.exec(k);
    if (!m) continue;
    const i = Number(m[1]);
    const part = m[2]!.toUpperCase();
    const c = conds.get(i) ?? {};
    if (part === "TEXT") c.text = k;
    else if (part === "WERT") c.wert = k;
    else c.einh = k;
    conds.set(i, c);
  }
  const condTexts: string[] = [];
  for (const i of [...conds.keys()].sort((a, b) => a - b)) {
    const c = conds.get(i)!;
    if (c.text === undefined || c.wert === undefined) continue; // incomplete: leave to pass-through
    used.add(c.text);
    used.add(c.wert);
    const unit = c.einh !== undefined ? valueText(set[c.einh], 20) : "";
    if (c.einh !== undefined) used.add(c.einh);
    const value = unit.toLowerCase() === "km" && typeof set[c.wert] === "number" ? stamp(set[c.wert] as number) : `${valueText(set[c.wert], 60)}${unit ? ` ${unit}` : ""}`;
    condTexts.push(`${valueText(set[c.text], 80)} = ${value}`);
  }

  const lines = [head];
  if (details.length) lines.push(`     ${details.join(" | ")}`);
  if (condTexts.length) lines.push(`     conditions: ${condTexts.join("; ")}`);
  const rest = Object.keys(set).filter((k) => !used.has(k));
  if (rest.length) lines.push(`     other: ${fieldsInline(set, rest)}`);
  return lines;
}

const hexByte = (s: string | undefined): string | undefined => (s !== undefined && /^[0-9A-F]{2}$/i.test(s) ? s.toUpperCase() : undefined);

/** The status byte a list entry carries: the last byte of F_HEX_CODE (`944D00` is `00`). */
function listStatusByte(set: ResultSet): string | undefined {
  const k = findKey(set, "F_HEX_CODE");
  const v = k === undefined ? undefined : set[k];
  return typeof v === "string" && /^[0-9A-F]{6}$/i.test(v.trim()) ? hexByte(v.trim().slice(4, 6)) : undefined;
}

/** The status byte a detail carries: the third byte of F_HEX_CODE (`944D211A…` is `21`). */
function detailStatusByte(set: ResultSet): string | undefined {
  const k = findKey(set, "F_HEX_CODE");
  const v = k === undefined ? undefined : set[k];
  return typeof v === "string" && /^[0-9A-F]{6,}$/i.test(v.trim()) ? hexByte(v.trim().slice(4, 6)) : undefined;
}

/**
 * When the list entry and the detail of one code state different present/stored states: the note
 * for the list line. Neither is called wrong. Null when they agree or either has no state.
 */
export function listDetailNote(list: ResultSet, detail: ResultSet): string | null {
  const a = faultStatus(list).presence;
  const b = faultStatus(detail).presence;
  if (a === undefined || b === undefined || a === b) return null;
  const sl = listStatusByte(list);
  const sd = detailStatusByte(detail);
  const bytes = sl !== undefined && sd !== undefined ? `; the module sent status ${sl} in the list and ${sd} in the detail` : "";
  return `(the detail read says: ${b}${bytes})`;
}

/** The fault table for one job result (FS_LESEN or IS_LESEN). `detailSetFor`: the stored detail set of a code, for the list-vs-detail note. */
export function formatFaultTable(result: JobResult, label: string, detailFor?: (code: number) => string[] | undefined, ecu?: string, fmt: KmFormat = formatKm, detailSetFor?: (code: number) => ResultSet | undefined): string[] {
  const sets = result.sets;
  const faults = sets.filter(isFaultSet);
  const status = result.jobStatus ? valueText(result.jobStatus, 60) : null;
  const statusText = jobStatusText(result.jobStatus);
  const ok = status === "OKAY";
  const lines: string[] = [];
  if (faults.length === 0) {
    lines.push(ok ? `  ${label}: no faults stored.` : `  ${label}: no fault entries returned (${statusText}).`);
  } else {
    lines.push(`  ${label}: ${plural(faults.length, "entry", "entries")}${ok ? "" : ` (job status ${status ?? "not reported"})`}`);
  }
  let n = 0;
  sets.forEach((set, i) => {
    if (isFaultSet(set)) {
      const row = faultRow(set, ++n, ecu, fmt);
      const code = faultCodeOf(set);
      const dset = detailSetFor && code !== undefined ? detailSetFor(code) : undefined;
      const note = dset ? listDetailNote(set, dset) : null;
      if (note) row[0] += ` ${note}`;
      lines.push(...row);
      if (detailFor && code !== undefined) lines.push(...(detailFor(code) ?? []));
      return;
    }
    // A set without a fault location: show anything beyond its job status.
    const extra = Object.keys(set).filter((k) => k.toUpperCase() !== "JOB_STATUS");
    if (extra.length) lines.push(`  (set ${i + 1}) ${fieldsInline(set, extra)}`);
  });
  return lines;
}

/** The most FS_LESEN_DETAIL and IS_LESEN_DETAIL items together one ediabas_read_faults call sends (re-exported by faults.ts). */
export const MAX_DETAILS = 20;

export interface FaultReport {
  ecu: string;
  /** FS_LESEN item, or an error that stands in the ECU's place. */
  faults: BatchItem | { error: string };
  info?: BatchItem | { error: string } | undefined;
  /** FS_LESEN_DETAIL outcomes by fault code (details: true). */
  details?: { code: number; outcome: BatchItem | { error: string } }[] | undefined;
  /** Fault codes over the detail cap. */
  notDetailed?: number[] | undefined;
  /** IS_LESEN_DETAIL outcomes by info code (details: true with info memory). */
  infoDetails?: { code: number; outcome: BatchItem | { error: string } }[] | undefined;
  /** Info codes over the detail cap. */
  infoNotDetailed?: number[] | undefined;
}

/** Did this item read (a job result came back)? */
function readOk(item: BatchItem | { error: string }): boolean {
  return "ok" in item && item.ok && item.result !== null && item.result !== undefined;
}

/**
 * `infoAfterFaults`: this is the info memory item, and the same ECU's fault memory read
 * succeeded (see below).
 */
function itemSection(item: BatchItem | { error: string }, label: string, ecu: string, infoAfterFaults = false, details?: FaultReport["details"], silent: readonly SilentEcu[] = [], offsets: OdometerOffsets = {}, dashKm?: number): string[] {
  if ("ok" in item) {
    if (item.ok && item.result) {
      // The variant names the file that holds the texts (D_MOTOR answers as N62_TUE).
      const sgbd = item.result.variant ? valueText(item.result.variant, 64) : ecu;
      // The offset of the variant that answered, else of the ECU asked.
      const offsetEcu = offsetFor(offsets, item.result.variant ?? undefined, ecu)?.name ?? sgbd;
      const fmt: KmFormat = (km) => stampText(km, offsetEcu, offsets, dashKm);
      const detailFor = details && ((code: number) => {
        const d = details.find((x) => x.code === code);
        return d && detailLines(d.outcome, sgbd, fmt);
      });
      const detailSetFor = details && ((code: number): ResultSet | undefined => {
        const o = details.find((x) => x.code === code)?.outcome;
        return o && "ok" in o && o.ok && o.result ? o.result.sets.find((x) => isFaultSet(x) && faultCodeOf(x) === code) : undefined;
      });
      return formatFaultTable(item.result, label, detailFor, sgbd, fmt, detailSetFor);
    }
    // Not every module has an info memory; its SGBD then has no IS_LESEN, which EDIABAS reports as an
    // ordinary job error. The agent does not tell the two apart, so say what may be the case, but
    // only when FS_LESEN of the same ECU just read: then the ECU and cable demonstrably work and a
    // missing job is the likely cause. Otherwise (the ECU silent, the cable, results unread: the job
    // ran) the error takes the normal path, as a fault memory error does.
    const quiet = item.ok ? null : silentText(ecu, item.error, silent);
    if (quiet) return [`  ${label}: ${quiet}`];
    const resultsUnread = (item.error?.details as { resultsUnread?: unknown } | null | undefined)?.resultsUnread === true;
    if (infoAfterFaults && item.error?.code === "ediabas_error" && !resultsUnread) {
      return [
        `  ${label}: not read ([ediabas_error] ${cleanText(item.error.message || "no details", 200)}). Many modules have no info memory (no IS_LESEN job); ediabas_describe ${cleanName(ecu)} shows whether this one has it.`,
      ];
    }
    return [`  ${label}: error: ${itemErrorText(item.error)}`];
  }
  return [`  ${label}: error: ${item.error}`];
}

/** True for a fault-table line that shows a state from F_VORHANDEN/F_READY/F_WARNUNG (faultStatus.ts). */
export function hasStatusPart(line: string): boolean {
  return /\(F_(VORHANDEN|READY|WARNUNG)[ ,)]/.test(line);
}

export function formatFaultReport(reports: FaultReport[], includeInfo: boolean, silent: readonly SilentEcu[] = [], opts: { offsets?: OdometerOffsets | undefined; dashKm?: number | undefined } = {}): string {
  const offsets = opts.offsets ?? {};
  const jobs = includeInfo ? "FS_LESEN and IS_LESEN" : "FS_LESEN";
  const out = [`Fault memory for ${plural(reports.length, "ECU")} (${jobs}):`];
  for (const r of reports) {
    const variant = "ok" in r.faults && r.faults.result?.variant ? valueText(r.faults.result.variant, 64) : null;
    out.push("");
    out.push(`${cleanName(r.ecu)}${variant && variant !== r.ecu.toUpperCase() ? ` (variant ${variant})` : ""}`);
    out.push(...itemSection(r.faults, "Fault memory", r.ecu, false, r.details, silent, offsets, opts.dashKm));
    if (r.notDetailed?.length) out.push(`  Not detailed (over ${MAX_DETAILS} in one call): ${r.notDetailed.map(faultCode).join(", ")}`);
    if (includeInfo && r.info) out.push(...itemSection(r.info, "Info memory", r.ecu, readOk(r.faults), r.infoDetails, silent, offsets, opts.dashKm));
    if (r.infoNotDetailed?.length) out.push(`  Info not detailed (over ${MAX_DETAILS} in one call): ${r.infoNotDetailed.map(faultCode).join(", ")}`);
  }
  if (out.some(hasStatusPart)) out.push("", STATUS_NOTE);
  if (reports.some((r) => r.details?.length || r.infoDetails?.length)) {
    const ex = reports.flatMap((r) => [...(r.details ?? []), ...(r.infoDetails ?? [])])[0]!.code;
    out.push("", `F_CODE was sent as the decimal of the code (${ex} for ${faultCode(ex)}); if an SGBD wants it in hex, the detail says so as an error.`);
  }
  return out.join("\n");
}

// ---------------------------------------------------------------------------
// Job results
// ---------------------------------------------------------------------------

export { formatKm, isKmName, jobStatusText, valueText } from "./formatCommon.js";

const SLOT = /^(.*?)(\d{1,2})(_.*)?$/;
const MIN_SLOTS = 10;

/** The note beside a value: `(= text; SGBD)` or `(not in the SGBD's list)`; "" when the SGBD gives none. */
function meaningNote(meanings: Map<string, Meaning>, key: string, v: unknown): string {
  const m = meanings.get(key.toUpperCase());
  const t = m ? meaningText(m, v) : null;
  return t === null ? "" : ` (${cleanText(t, 200)})`;
}

/** A gloss with the slot number made a plain "n" (so slot 1 and slot 2 read alike). */
function slotGloss(m: Meaning | undefined, num: string): string {
  if (!m?.gloss) return "";
  return m.gloss.replace(new RegExp(`(?<![0-9])0*${Number(num)}(?![0-9])`, "g"), "n");
}

/**
 * A set's field lines with the SGBD's value meanings. Ten or more numbered siblings of one shape
 * (KEY1…KEY10, FBD01_UBAT_STAT_CNTR…FBD10_…) that have a meaning become one table (slot, then each
 * field), the gloss once in the header. Raw values are never replaced.
 */
export function meaningLines(set: ResultSet, meanings: Map<string, Meaning>): string[] {
  const km = kmKeys(set);
  const shapes = new Map<string, { prefix: string; suffix: string; slots: Map<string, string> }>();
  for (const k of Object.keys(set)) {
    const m = SLOT.exec(k);
    if (!m || km.has(k)) continue;
    const sh = shapes.get(`${m[1]}\u0000${m[3] ?? ""}`) ?? { prefix: m[1]!, suffix: m[3] ?? "", slots: new Map() };
    sh.slots.set(m[2]!, k);
    shapes.set(`${m[1]}\u0000${m[3] ?? ""}`, sh);
  }
  // Shapes of one prefix over the same slots share a table.
  type Shape = { prefix: string; suffix: string; slots: Map<string, string> };
  const tables = new Map<string, Shape[]>();
  for (const sh of shapes.values()) {
    if (sh.slots.size < MIN_SLOTS || ![...sh.slots.values()].some((k) => meanings.has(k.toUpperCase()))) continue;
    const id = `${sh.prefix}\u0000${[...sh.slots.keys()].join(",")}`;
    tables.set(id, [...(tables.get(id) ?? []), sh]);
  }
  const grouped = new Set<string>();
  const first = new Map<string, string[]>();
  for (const shs of tables.values()) {
    const slots = [...shs[0]!.slots.keys()];
    const out = [`  ${shs[0]!.prefix}${slots[0]}…${shs[0]!.prefix}${slots.at(-1)}:`];
    // A lone field with no suffix (KEY1…KEY10): the gloss goes on the heading line.
    const lone = shs.length === 1 && shs[0]!.suffix === "";
    const heads = shs.map((sh) => sh.suffix.replace(/^_/, "") || sh.prefix);
    const cells: string[][] = [];
    for (const [i, sh] of shs.entries()) {
      const names = slots.map((n) => sh.slots.get(n)!);
      names.forEach((k) => grouped.add(k));
      const glosses = [...new Set(names.map((k, j) => slotGloss(meanings.get(k.toUpperCase()), slots[j]!)).filter(Boolean))];
      if (glosses.length === 1) {
        if (lone) out[0] += ` ${cleanText(glosses[0]!, 120)}`;
        else out.push(`    ${heads[i]}: ${cleanText(glosses[0]!, 120)}`);
      }
      cells.push(names.map((k) => `${valueText(set[k])}${meaningNote(meanings, k, set[k])}`));
    }
    const w0 = Math.max(4, ...slots.map((n) => n.length));
    const widths = heads.map((h, i) => Math.max(h.length, ...cells[i]!.map((c) => c.length)));
    out.push(`    ${"slot".padEnd(w0)}  ${heads.map((h, i) => h.padEnd(widths[i]!)).join("  ")}`.trimEnd());
    slots.forEach((n, j) => out.push(`    ${n.padEnd(w0)}  ${cells.map((c, i) => c[j]!.padEnd(widths[i]!)).join("  ")}`.trimEnd()));
    first.set(shs[0]!.slots.values().next().value!, out);
    for (const sh of shs) for (const k of sh.slots.values()) if (!first.has(k)) first.set(k, []);
  }
  const lines: string[] = [];
  for (const [k, v] of Object.entries(set)) {
    const g = first.get(k);
    if (g) {
      lines.push(...g);
      continue;
    }
    if (grouped.has(k)) continue;
    lines.push(...fieldLines({ [k]: v }, "  ").map((l) => l + (km.has(k) ? "" : meaningNote(meanings, k, v))));
  }
  return lines;
}

const isFunctionalIdent = (r: JobResult): boolean => r.job.toUpperCase() === "IDENT_FUNKTIONAL" && r.sets.some((s) => "ECU_SGBD" in s);
const isFunctionalFaults = (r: JobResult): boolean => r.job.toUpperCase() === "FS_LESEN_FUNKTIONAL" && r.sets.some((s) => "F_ANZ" in s);

/** Whether `formatJobResult` has a view of its own for `r`; only the plain view shows the SGBD's value meanings. */
export const hasOwnView = (r: JobResult): boolean => [isFunctionalIdent, isFunctionalFaults, isBatteryResult, isHistoryResult, isRingBufferResult].some((is) => is(r));

/** `ctx`: the stored read to compare with and the rest of the batch, for the history views (historyStore.ts). */
export function formatJobResult(r: JobResult, ctx?: ViewContext): string {
  if (isFunctionalIdent(r)) return formatFunctionalIdent(r);
  if (isFunctionalFaults(r)) return formatFunctionalFaults(r);
  if (isBatteryResult(r)) return formatBatteryResult(r, ctx);
  if (isHistoryResult(r)) return formatHistoryResult(r, ctx);
  if (isRingBufferResult(r)) return formatRingBufferResult(r, ctx);
  const out = [jobHeader(r)];
  if (r.systemResults && Object.keys(r.systemResults).length) out.push(`System results: ${fieldsInline(r.systemResults)}`);
  r.sets.forEach((set, i) => {
    out.push(`Set ${i + 1}:`);
    const lines = ctx?.meanings?.size ? meaningLines(set, ctx.meanings) : fieldLines(set, "  ");
    out.push(...(lines.length ? lines : ["  (empty)"]));
  });
  // A history job that fell to this view (an error status, no sets, a trimmed read, fields the views do not know) still says it was not compared.
  if (ctx?.previous) out.push("Not compared with an earlier read: the result does not have the fields the view compares");
  else if (ctx?.notCompared) out.push(`Not compared with an earlier read: ${ctx.notCompared}`);
  return out.join("\n");
}

// ---------------------------------------------------------------------------
// Whole-car jobs (E60 group SGBD: one result set per module)
// ---------------------------------------------------------------------------

/**
 * The raw status byte a whole-car read gives for one code. It is not decoded: modules code their
 * fault states differently (faultStatus.ts), and E60.PRG does not describe the byte, so
 * present/stored comes only from the module's own FS_LESEN.
 */
export function statusByte(fArt: unknown): string {
  if (typeof fArt !== "number" || !Number.isInteger(fArt) || fArt < 0) return `(status byte ${valueText(fArt, 20)})`;
  return `(status byte 0x${fArt.toString(16).toUpperCase().padStart(2, "0")})`;
}

function moduleLabel(set: ResultSet): string {
  const name = typeof set.ECU_GROBNAME === "string" && set.ECU_GROBNAME ? cleanName(set.ECU_GROBNAME) : "(unnamed module)";
  const adr = set.ECU_ADR;
  return `${name} (${typeof adr === "string" || typeof adr === "number" ? `address 0x${valueText(adr, 8)}` : "address unknown"})`;
}

/** The summary set that ends a whole-car result: only JOB_STATUS=OKAY (the recordings print "(set 45) JOB_STATUS=OKAY"). */
function isTrailingSummary(set: Record<string, unknown>, keys: string[]): boolean {
  return keys.length === 1 && keys[0] === "JOB_STATUS" && typeof set.JOB_STATUS === "string" && set.JOB_STATUS.toUpperCase() === "OKAY";
}

export function formatFunctionalFaults(r: JobResult): string {
  const faulted: string[] = [];
  const unread: string[] = [];
  const clean: string[] = [];
  const other: string[] = [];
  let codes = 0;
  r.sets.forEach((set, i) => {
    const status = set.JOB_STATUS;
    if (typeof status === "string" && status.toUpperCase() !== "OKAY") {
      unread.push(`  ${moduleLabel(set)}: ${jobStatusText(status)}`);
    } else if (typeof set.F_ANZ === "number" && Number.isInteger(set.F_ANZ) && set.F_ANZ >= 0) {
      if (set.F_ANZ === 0) {
        clean.push(typeof set.ECU_GROBNAME === "string" ? cleanName(set.ECU_GROBNAME) : moduleLabel(set));
        return;
      }
      const n = Math.min(set.F_ANZ, 99);
      const items: string[] = [];
      for (let k = 1; k <= n; k++) {
        if (!(`F_ORT${k}_NR` in set)) continue;
        items.push(`${faultCode(set[`F_ORT${k}_NR`])} ${statusByte(set[`F_ART${k}_NR`])}`);
      }
      codes += items.length;
      faulted.push(`  ${moduleLabel(set)}: ${items.join("; ")}`);
    } else {
      const keys = Object.keys(set).filter((k) => !k.startsWith("_TEL_"));
      if (isTrailingSummary(set, keys)) return;
      other.push(`  (set ${i + 1}) ${fieldsInline(set, keys)}`);
    }
  });
  const out = [jobHeader(r)];
  if (r.systemResults && Object.keys(r.systemResults).length) out.push(`System results: ${fieldsInline(r.systemResults)}`);
  out.push(`${plural(faulted.length, "module")} with faults (${plural(codes, "code")}), ${clean.length} without, ${unread.length} could not be read.`);
  out.push(...faulted, ...unread);
  if (clean.length) out.push(`Without faults: ${clean.join(", ")}`);
  out.push(...other);
  out.push(
    "This whole-car read does not say whether a fault is present now or stored, or whether its test conditions were met: the status byte is not decoded (modules code it differently). ediabas_read_faults on the module gives both from the module's own fields. raw: true shows every field.",
  );
  return out.join("\n");
}

export function formatFunctionalIdent(r: JobResult): string {
  const modules: string[] = [];
  const failed: string[] = [];
  const other: string[] = [];
  let answered = 0;
  let did_not = 0;
  r.sets.forEach((set, i) => {
    const status = set.JOB_STATUS;
    if (typeof status === "string" && status.toUpperCase() !== "OKAY") {
      if ("ECU_GROBNAME" in set) did_not++;
      failed.push(`  ${moduleLabel(set)}: ${jobStatusText(status)}`);
    } else if ("ECU_SGBD" in set) {
      answered++;
      const f = (k: string, label: string) => (k in set && set[k] != null ? [`${label}${valueText(set[k], 80)}`] : []);
      const parts = [...f("ECU_SGBD", ""), ...f("ECU_GRUPPE", "group "), ...f("ECU_NAME", ""), ...f("ID_BMW_NR", "BMW no. "), ...f("ID_DATUM", "date ")];
      modules.push(`  ${moduleLabel(set)}: ${parts.join(", ")}`);
    } else {
      const keys = Object.keys(set).filter((k) => !k.startsWith("_TEL_"));
      if (isTrailingSummary(set, keys)) return;
      other.push(`  (set ${i + 1}) ${fieldsInline(set, keys)}`);
    }
  });
  const out = [jobHeader(r)];
  if (r.systemResults && Object.keys(r.systemResults).length) out.push(`System results: ${fieldsInline(r.systemResults)}`);
  out.push(`${plural(answered, "module")} answered, ${did_not} did not.`);
  out.push(...modules, ...failed, ...other);
  out.push("raw: true shows every field (hardware and software numbers, coding index).");
  return out.join("\n");
}

/** Deep copy with every string cleaned, for `raw: true`. */
function cleanDeep(v: unknown): unknown {
  if (typeof v === "string") return cleanText(v, 2000);
  if (Array.isArray(v)) return v.map(cleanDeep);
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [cleanText(k, 64), cleanDeep(x)]));
  return v;
}

export function formatJobRaw(r: JobResult): string {
  return JSON.stringify(cleanDeep(r), null, 2);
}

// ---------------------------------------------------------------------------
// Describe
// ---------------------------------------------------------------------------

const RUNNABLE_REVIEW = new Set(["not_required", "passed", "reviewed"]);

/** What the pre-flight says of a job's code (base64): why the telegram gate refuses it, or null when it does not say so. */
export type WouldRefuse = (code: string | null | undefined) => string | null;

/** Combine the agent's verdict with the Mac's own, then the pre-flight's (`refused`): a job is runnable only if none refuses it. */
function verdictText(agent: AgentVerdict, mac: Verdict | null, refused: string | null = null): { runnable: boolean; text: string } {
  if (mac && !mac.allowed) return { runnable: false, text: `not allowed (Mac policy rule ${mac.rule}${mac.reason ? `: ${cleanText(mac.reason, 300)}` : ""})` };
  if (!agent.allowed) return { runnable: false, text: `not allowed (${cleanText(agent.rule, 60)})` };
  if (refused !== null) return { runnable: false, text: `would be refused before sending: ${cleanText(refused, 200)}` };
  const review = cleanText(agent.review, 30);
  if (RUNNABLE_REVIEW.has(review)) return { runnable: true, text: "runnable" };
  if (review === "needs_review") return { runnable: false, text: "needs review (its description suggests more than a read; the user decides)" };
  if (review === "not_checked") return { runnable: false, text: "description not screened" };
  return { runnable: false, text: `not runnable (review ${review || "unknown"})` };
}

/** `refused`: the pre-flight's word on each job, in the list's order (the file's jobs only: the engine's own describe gives no code). */
export function formatDescribeList(d: DescribeList, filter: string | undefined, mac: (job: string) => Verdict | null, refused: (string | null)[] = []): string {
  const n = d.jobs.length;
  const verdicts = d.jobs.map((j, i) => verdictText(j.verdict, mac(j.name), refused[i]));
  const runnable = verdicts.filter((v) => v.runnable).length;
  const variant = d.variant && d.variant.toUpperCase() !== d.ecu.toUpperCase() ? ` (variant ${valueText(d.variant, 64)})` : "";
  const out = [
    `${cleanName(d.ecu)}${variant}: ${plural(n, "job")}${filter ? ` matching "${cleanText(filter, 64)}"` : ""}, ${runnable} runnable through the bridge.`,
  ];
  const cut = cutOffText(d);
  if (cut) out.push(cut);
  d.jobs.forEach((j, i) => {
    const comment = j.comment ? ` — ${cleanText(j.comment, 160)}` : "";
    out.push(`${cleanName(j.name)} [${verdicts[i]!.text}]${comment}`);
  });
  return out.join("\n");
}

/** Why some descriptions were not read, when the engine says it stopped early. */
function cutOffText(d: DescribeList): string | null {
  const reason = d.commentsCutOff;
  if (!reason) return null;
  const unread = d.jobs.filter((j) => j.verdict.review === "not_checked").length;
  const what = unread > 0 ? `${plural(unread, "job")} not screened` : "some descriptions not read";
  switch (reason) {
    case "time_limit":
      return (
        `(${what}: the engine's time limit ran out. With no module answering, each description read waits out the SGBD's start-up. ` +
        "Asking again goes on from where it stopped: the engine keeps what it read.)"
      );
    case "ediabas_stuck":
      // The .NET reference engine sends it, then exits 3; nativeClient.ts latches the bridge on that exit.
      return (
        `(${what}: an EDIABAS job did not stop, so the engine stopped after this answer and this Mac latches the bridge: every job is refused until the user clears the latch. ` +
        "Do not retry; run bridge_health, which says how it is cleared, and tell the user.)"
      );
    default:
      return `(${what}: ${cleanText(reason, 40)}.)`;
  }
}

function paramLines(ps: DescribeJob["arguments"]): string[] {
  return ps.map((p) => `  ${cleanName(p.name)}${p.type ? ` (${cleanText(p.type, 30)})` : ""}${p.comment ? ` — ${cleanText(p.comment, 200)}` : ""}`);
}

/**
 * The description hash, and for a job that needs review the reviewedJobs entry that pins it in
 * ediabasd's config: `engineConfig`, the path the server starts the engine with (--config), when it has one.
 */
function hashLines(d: DescribeJob, engineConfig: string | undefined): string[] {
  const review = cleanText(d.verdict.review, 30);
  // Only the shape the engine's config accepts: anything else would make a line that approves nothing.
  const hash = d.descriptionHash && /^[0-9a-f]{12}$/.test(d.descriptionHash) ? d.descriptionHash : "";
  if (review === "not_required" || !hash) return [];
  const out = [`Description hash: ${hash}`];
  if (review === "needs_review") {
    const entry = `${cleanName(d.ecu)}:${cleanName(d.job)}@${hash}`;
    out.push(
      `To approve this job as it is described now, the user adds "${entry}" to reviewedJobs in ediabasd's config on this Mac ` +
        `(bridge_health shows the Ecu folder; the config is ${engineConfig ?? "the file ediabasdConfig names, else $XDG_CONFIG_HOME/bimmer-bridge/config.json when XDG_CONFIG_HOME is an absolute path, else ~/.config/bimmer-bridge/config.json"}). No restart needed.`,
    );
  }
  return out;
}

/** A job ediabasd on this Mac described; the approval line names its config. */
export function formatDescribeJob(d: DescribeJob, mac: Verdict | null, engineConfig?: string, refused: string | null = null): string {
  const v = verdictText(d.verdict, mac, refused);
  const variant = d.variant && d.variant.toUpperCase() !== d.ecu.toUpperCase() ? ` (variant ${valueText(d.variant, 64)})` : "";
  const out = [`${cleanName(d.ecu)}${variant} ${cleanName(d.job)}: ${v.text}`];
  out.push(`Description: ${d.comment ? cleanText(d.comment, 600) : "(none)"}`);
  out.push(...hashLines(d, engineConfig));
  out.push(d.arguments.length ? "Arguments:" : "Arguments: none");
  out.push(...paramLines(d.arguments));
  out.push(d.results.length ? "Results:" : "Results: none listed");
  out.push(...paramLines(d.results));
  return out.join("\n");
}

// ---------------------------------------------------------------------------
// Describe from the file (ediabasd on this Mac)
// ---------------------------------------------------------------------------

/** The first line of every answer read from the SGBD file: ediabasd on this Mac read it, and nothing was sent. */
function fileSourceLine(file: string): string {
  return `(read from the SGBD file ${cleanText(file, 80)} by the engine on this Mac; nothing was sent to the car)`;
}

const MAX_TABLE_NAMES = 80;

const SENDS_NOTE = "(sends: from each job's code by the bridge's analyser; shown only, it decides nothing, and a clean result is not a proof)";

export function formatDescribeFileList(d: DescribeFileList, filter: string | undefined, mac: (job: string) => Verdict | null, wouldRefuse: WouldRefuse = () => null): string {
  const [head, ...rest] = formatDescribeList(d, filter, mac, d.jobs.map((j) => wouldRefuse(j.code))).split("\n");
  const info = ["ECU", "REVISION", "ECUCOMMENT"]
    .map((k) => (d.info[k] ? `${k} ${cleanText(d.info[k]!, 120)}` : null))
    .filter((x) => x !== null);
  const out = [head!, fileSourceLine(d.file), SENDS_NOTE];
  if (info.length) out.push(`File: ${info.join("; ")}`);
  // The last d.jobs.length lines are the job lines, in order; each gets its sends underneath.
  const split = rest.length - d.jobs.length;
  out.push(...rest.slice(0, split));
  rest.slice(split).forEach((line, i) => {
    const s = sendsText(d.jobs[i]!.code);
    out.push(line, `    ${s.flagged ? "! " : ""}${s.text}${s.flagged ? ": more than a read" : ""}`);
  });
  if (!filter && d.tables.length) {
    const shown = d.tables.slice(0, MAX_TABLE_NAMES).map((t) => cleanName(t));
    const more = d.tables.length > shown.length ? ` (and ${d.tables.length - shown.length} more)` : "";
    out.push(`Tables (read one with table): ${shown.join(", ")}${more}`);
  }
  return out.join("\n");
}

export function formatDescribeFileJob(d: DescribeFileJob, mac: Verdict | null, engineConfig?: string, wouldRefuse: WouldRefuse = () => null): string {
  const [head, desc, ...rest] = formatDescribeJob(d, mac, engineConfig, wouldRefuse(d.code)).split("\n");
  const s = sendsText(d.code);
  const what = s.text.replace(/^sends:? /, "");
  const line = `Sends: ${s.flagged ? "! " : ""}${what}${s.flagged ? ": more than a read" : ""} ${SENDS_NOTE.replace("each job's", "the job's")}`;
  return [head!, fileSourceLine(d.file), desc!, line, ...rest].join("\n");
}

const TABLE_CELL = 120;

export function formatFileTable(t: FileTable, filter: string | undefined): string {
  const which = filter ? `${plural(t.matched, "row")} of ${t.rowCount} matching "${cleanText(filter, 64)}"` : plural(t.rowCount, "row");
  const out = [`${cleanName(t.ecu)} table ${cleanName(t.table)}: ${which}.`, fileSourceLine(t.file)];
  out.push(t.columns.map((c) => cleanText(c, 40)).join(" | "));
  for (const r of t.rows) out.push(r.map((c) => cleanText(c, TABLE_CELL)).join(" | "));
  if (t.truncated) out.push(`(only the first ${t.rows.length} rows shown; narrow it with filter)`);
  return out.join("\n");
}

// ---------------------------------------------------------------------------
// Vehicle status and ECU list
// ---------------------------------------------------------------------------

function readingText(item: BatchItem, ecu?: string, silent: readonly SilentEcu[] = []): string {
  if (!item.ok && ecu) {
    const quiet = silentText(ecu, item.error, silent);
    if (quiet) return quiet;
  }
  if (!item.ok || !item.result) return `error: ${itemErrorText(item.error)}`;
  const r = item.result;
  const parts = [jobStatusText(r.jobStatus)];
  for (const set of r.sets) {
    const keys = Object.keys(set).filter((k) => k.toUpperCase() !== "JOB_STATUS");
    if (keys.length) parts.push(fieldsInline(set, keys));
  }
  return parts.join("; ");
}

/**
 * The items ediabas_vehicle_status sends as one /ediabas/jobs batch (D10): ignition, battery,
 * each voltage source in order, then the cable's KL30 and KL15. formatVehicle reads by this order.
 */
export function vehicleBatch(sources: { ecu: string; job: string }[]): { ecu: string; job: string }[] {
  return [
    { ecu: "UTILITY", job: "STATUS_ZUENDUNG" },
    { ecu: "UTILITY", job: "STATUS_UBATT" },
    ...sources.map((s) => ({ ecu: s.ecu, job: s.job })),
    { ecu: "TMODE", job: "LESE_SPANNUNG_KL30" },
    { ecu: "TMODE", job: "LESE_SPANNUNG_KL15" },
  ];
}

const IGNITION_NOTE =
  "Ignition: with the ignition on at the car (2026-11-23) STAT_ZUENDUNG was 1 and the cable's KL15 E02E0000; with no car connected (desk, 2026-11-22) 0 and 00000000. Ignition off with the cable in the car has not been recorded yet.";
const CABLE_NOTE =
  "Battery: STAT_UBATT and the cable's KL30 read the same with and without the car (STAT_UBATT=1, KL30 E02E0000), so they show only that the cable is powered. Only a module reading (a voltage source) shows the car's supply voltage.";

/** `r` answers `vehicleBatch(sources)`, one item per item sent. */
export function formatVehicle(r: Pick<JobsResponse, "items">, sources: { ecu: string; job: string }[], silent: readonly SilentEcu[] = [], warnBelowVolts?: number, settingsName = "config.local.json"): string {
  const it = r.items;
  const n = sources.length;
  const warning = lowVoltageWarning(it.flatMap((x) => (x.ok && x.result ? [x.result] : [])), warnBelowVolts);
  const out = [...(warning ? [warning] : []), "Vehicle status (result fields as returned):"];
  out.push(`Ignition (UTILITY STATUS_ZUENDUNG): ${readingText(it[0]!)}`);
  out.push(`Cable supply (UTILITY STATUS_UBATT; from the cable, not a battery reading): ${readingText(it[1]!)}`);
  sources.forEach((s, i) => out.push(`Voltage (${cleanName(s.ecu)} ${cleanName(s.job)}): ${readingText(it[2 + i]!, s.ecu, silent)}`));
  if (n === 0) out.push(`Voltage sources: none configured (voltageSources in ${settingsName} on the Mac).`);
  out.push(`Cable KL30 (TMODE LESE_SPANNUNG_KL30; from the cable, not a battery reading): ${readingText(it[2 + n]!)}`);
  out.push(`Cable KL15 (TMODE LESE_SPANNUNG_KL15): ${readingText(it[3 + n]!)}`);
  out.push(IGNITION_NOTE);
  out.push(CABLE_NOTE);
  return out.join("\n");
}

/** The most ECU names one listing prints. */
const ECU_NAMES_MAX = 500;

export function formatEcus(e: EcuList, filter: string | undefined): string {
  const where = e.ecuPath ? ` in ${cleanText(e.ecuPath, 200)}` : "";
  const match = filter ? ` matching "${cleanText(filter, 64)}"` : "";
  if (e.files.length === 0) return `No SGBD or group files${match}${where}.`;
  const by = (type: string) => e.files.filter((f) => f.type.toLowerCase() === type).map((f) => cleanName(f.name));
  const prg = by("prg");
  const grp = by("grp");
  const other = e.files.filter((f) => !["prg", "grp"].includes(f.type.toLowerCase())).map((f) => `${cleanName(f.name)} (${cleanText(f.type, 10)})`);
  const out = [`${plural(e.files.length, "file")}${match}${where}${e.truncated ? ` (truncated: ${e.count > e.files.length ? `${e.count} matched; ` : ""}narrow the filter)` : ""}:`];
  let left = ECU_NAMES_MAX;
  const line = (label: string, names: string[]) => {
    const shown = names.slice(0, left);
    left -= shown.length;
    if (shown.length) out.push(`${label}: ${shown.join(", ")}`);
  };
  line("Groups (grp)", grp);
  line("SGBDs (prg)", prg);
  line("Other", other);
  const more = grp.length + prg.length + other.length - ECU_NAMES_MAX;
  if (more > 0) out.push(`${more} more; use filter to narrow the list.`);
  return out.join("\n");
}
