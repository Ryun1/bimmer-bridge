import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cleanName, localTime, storedTime, type ResultSet } from "./formatCommon.js";
import { detailLines, formatFaultTable, formatJobResult, hasOwnView, hasStatusPart, type KmFormat } from "./formatEdiabas.js";
import type { Meaning } from "./valueMeanings.js";
import { STATUS_NOTE } from "./faultStatus.js";
import { mileageText, offsetFor, type OdometerOffsets } from "./mileage.js";
import { asResult, asStoredRead, detailOf, earlierFor, isFrom, readingIn, takenAt, type Reading, type Visit } from "./readings.js";
import { readBefore } from "./sessionDiff.js";
import type { StoredVisit } from "./sessionReportInputs.js";
import type { CarEvent } from "./carLog.js";
import type { ViewContext } from "./historyStore.js";

/**
 * ediabas_session_report: one stored visit to the car (readings.ts) as markdown, optionally saved
 * to the captures folder. Reads only the Mac's own files; nothing is sent to the car. Every view
 * is the one the live tools print, built from the stored sets.
 */

const KGM = "KGM_60";
const BLOCK_1 = "STATUS_HISTORIENSPEICHER_LESEN_BLOCK_1";
const BLOCK_3 = "STATUS_HISTORIENSPEICHER_LESEN_BLOCK_3";

/**
 * The KGM block views' context, as a live call gives it: block 3 is checked against the comparison's
 * earlier block-3 read (`previous`); block 1 is dated from the visit's own block 3 (`batch`) and
 * the time of that read (`block3ReadAt`: the two can be hours apart in one visit), with the same
 * check (`block3Previous`). Nothing for any other read.
 */
function blockContext(v: Visit, r: Reading, earlierBlock3: StoredVisit["block3Previous"]): Pick<ViewContext, "previous" | "batch" | "block3ReadAt" | "block3Previous" | "block3NotChecked"> {
  if (r.args !== "" || !isFrom(r, KGM)) return {};
  if (r.job !== BLOCK_1 && r.job !== BLOCK_3) return {};
  const before = earlierBlock3?.(r);
  const previous = before && "reading" in before ? asStoredRead(before.reading) : undefined;
  const not = before && "replaced" in before ? { block3NotChecked: before.why } : {};
  if (r.job === BLOCK_3) return previous ? { previous } : not;
  const block3 = readingIn(v.latest(r, BLOCK_3));
  // Another SGBD's block 3 dates nothing of this one's.
  const own = block3 && "reading" in earlierFor(r, block3) ? block3 : undefined;
  return { ...not, ...(own ? { batch: [asResult(own)], block3ReadAt: own.at } : {}), ...(previous ? { block3Previous: previous } : {}) };
}

/** A fenced block whose fence is longer than any run of backticks inside. */
function fenced(text: string): string[] {
  const longest = Math.max(0, ...(text.match(/`+/g) ?? []).map((m) => m.length));
  const fence = "`".repeat(Math.max(3, longest + 1));
  return [fence, text, fence];
}

/** Reads of `job` with no arguments, in the order they are stored. */
const withJob = (v: Visit, job: string): Reading[] => v.readings().filter((r) => r.job === job && r.args === "");

/**
 * `### <ECU>`, when the table was read, and the fault table in a fenced block with each code's stored
 * detail under its row. A detail read before the table says so and is not held against it.
 */
function memorySection(v: Visit, r: Reading, label: string, detailJob: string, offsets: OdometerOffsets): string[] {
  const sgbd = r.variant ?? r.asked;
  const offsetEcu = offsetFor(offsets, r.variant ?? undefined, r.asked)?.name ?? sgbd;
  const fmt: KmFormat = (km) => mileageText(km, offsetEcu, offsets);
  const detailFor = (code: number): string[] | undefined => {
    const d = detailOf(v, r, detailJob, code)?.read;
    return d && detailLines({ ok: true, result: asResult(d) }, sgbd, fmt, readBefore(d, r) ? `read ${takenAt(d)}, before this table` : undefined);
  };
  const detailSetFor = (code: number): ResultSet | undefined => {
    const d = detailOf(v, r, detailJob, code);
    return d && !readBefore(d.read, r) ? d.set : undefined;
  };
  return [`### ${cleanName(r.asked)}${r.variant && r.variant !== r.asked ? ` (variant ${cleanName(r.variant)})` : ""}`, "", `Read ${takenAt(r)}.`, "", ...fenced(formatFaultTable(asResult(r), label, detailFor, sgbd, fmt, detailSetFor).join("\n")), ""];
}

/**
 * Whether a description or table that is not cached can cost `r` a value's meaning: its view shows
 * meanings and it has a number, in the RESULT named `result` when the missing table is that one's.
 */
export function missesMeaning(r: Reading, result?: string): boolean {
  const isNumber = (v: unknown): boolean => typeof v === "number" || (typeof v === "string" && /^\d+$/.test(v.trim()));
  return !hasOwnView(asResult(r)) && r.sets.some((s) => Object.entries(s).some(([k, v]) => (result === undefined || k.toUpperCase() === result.toUpperCase()) && isNumber(v)));
}

/** The reads named in the line on missing meanings; the rest are counted. */
const MISSING_NAMED = 5;

/**
 * The visit as markdown. `diff` is the text of
 * ediabas_changes, or the reason there is none; it comes first, so a report cut to the text budget
 * keeps it. `prev` the start (ISO) of the visit it compares with, for the heading. `block3Previous`: gives, for
 * a read of the KGM, the earlier block-3 read the comparison checked block 3 against (sessionDiff comparedBlock3),
 * so the Readings date blocks 1 and 3 with the same check as the Changes. `obdLogs`: the lines of
 * the day's OBD logs (obd/daySection.ts); empty, no section. `leftOut`: the reads (`<ECU> <JOB>`)
 * whose value meanings may be missing, since the report uses only what is cached.
 */
export function sessionMarkdown(
  cur: Visit,
  diff: string | null,
  offsets: OdometerOffsets = {},
  prev?: string,
  meanings?: ReadonlyMap<string, Map<string, Meaning>>,
  carLog: CarEvent[] = [],
  block3Previous?: StoredVisit["block3Previous"],
  obdLogs: string[] = [],
  leftOut: string[] = [],
): string {
  const out = [`# Bridge session ${storedTime(cur.start)}`, ""];
  if (cur.sessions.length > 1) {
    const others = cur.sessions.slice(1).reverse().map(storedTime).join(", ");
    out.push(`One read with the car sessions of ${others} (started less than 6 h before it): the newest read of each job is shown.`, "");
  }
  out.push(prev ? `## Changes since ${localTime(new Date(prev))}` : "## Changes", "", diff ?? "No comparison is available for this session.", "");
  const tables = out.length;
  const section = (title: string, reads: Reading[], label: string, detailJob: string, none: string) => {
    out.push(`## ${title}`, "");
    if (!reads.length) out.push(none, "");
    for (const r of reads) out.push(...memorySection(cur, r, label, detailJob, offsets));
  };
  section("Faults", withJob(cur, "FS_LESEN"), "Fault memory", "FS_LESEN_DETAIL", "No fault memory was read in this session.");
  section("Info memory", withJob(cur, "IS_LESEN"), "Info memory", "IS_LESEN_DETAIL", "No info memory was read in this session.");
  if (out.slice(tables).some((block) => block.split("\n").some(hasStatusPart))) out.push(STATUS_NOTE, "");

  out.push("## Readings", "");
  if (leftOut.length) {
    const more = leftOut.length - MISSING_NAMED;
    out.push(`Value meanings may be missing for ${leftOut.slice(0, MISSING_NAMED).map((n) => cleanName(n, 200)).join(", ")}${more > 0 ? ` and ${more} more` : ""}: this server has not read the SGBD's description or table for them, and this report asks the engine nothing. A live read of the job with ediabas_job (without raw) fetches them.`, "");
  }
  const others = cur.readings().filter((r) => !(r.args === "" && (r.job === "FS_LESEN" || r.job === "IS_LESEN")) && !/^[FI]S_LESEN_DETAIL$/.test(r.job));
  if (!others.length) out.push("No other reads in this session.", "");
  for (const r of others) {
    out.push(
      `### ${cleanName(r.asked)} ${cleanName(r.job)}${r.args ? ` ${cleanName(r.args, 200)}` : ""}`,
      "",
      ...fenced(formatJobResult(asResult(r), { offsets, ...(Number.isFinite(r.at) ? { readAt: r.at } : {}), ...blockContext(cur, r, block3Previous), ...(carLog.length ? { carLog } : {}), ...(meanings?.get(`${r.asked}:${r.job}`) ? { meanings: meanings.get(`${r.asked}:${r.job}`)! } : {}) })),
      "",
    );
  }

  if (obdLogs.length > 0) out.push("## OBD logs", "", ...obdLogs, "");
  return out.join("\n");
}

const pad = (n: number): string => String(n).padStart(2, "0");

/**
 * Writes the report to `dir` as `<prefix>-YYYY-MM-DD-HHmm.md` (`start` in local time; prefix
 * `bridge-session`), then `-2`, `-3` … when the name is taken; an existing file is never
 * overwritten. Creates the folder. Returns the path.
 */
export function saveReport(dir: string, start: Date, text: string, prefix = "bridge-session"): string {
  return saveNew(dir, `${prefix}-${start.getFullYear()}-${pad(start.getMonth() + 1)}-${pad(start.getDate())}-${pad(start.getHours())}${pad(start.getMinutes())}`, "md", text);
}

/** Writes `text` to a new file `<base>.<ext>` in `dir` (created if need be), then `-2`, `-3` … when the name is taken. Returns the path. */
export function saveNew(dir: string, base: string, ext: string, text: string): string {
  mkdirSync(dir, { recursive: true });
  for (let n = 1; n < 10_000; n++) {
    const path = join(dir, n === 1 ? `${base}.${ext}` : `${base}-${n}.${ext}`);
    try {
      writeFileSync(path, text, { encoding: "utf8", flag: "wx" });
      return path;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    }
  }
  throw new Error(`could not find a free file name for ${base} in ${dir}`);
}
