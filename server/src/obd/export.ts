import { gapLengthMs, isEnd, isError, isGap, isSample, moduleOf, pidInfo, type Session } from "./summary.js";

/**
 * An OBD log as CSV for a spreadsheet (docs/history/specs/2026-12-21-obd-csv-series-design.md):
 * one row per line of the log, so every value keeps its own time. K-line asks one PID per
 * request: a column per PID would have to pair values with times they were not read at.
 */

const COLUMNS = ["time", "offset_s", "pid", "key", "name", "value", "unit", "note"];
/** Excel reads UTF-8 (the units' `°C`) only with a byte order mark. */
const BOM = "\uFEFF";

/** A text field: never read as a formula by a spreadsheet, quoted when it has to be. */
function field(s: string): string {
  const safe = /^[=+\-@\t\r]/.test(s) ? `'${s}` : s;
  return /[",\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

const seconds = (ms: unknown) => (typeof ms === "number" && Number.isFinite(ms) ? (ms / 1000).toFixed(3) : "");

/** The log's CSV, with how many readings and gaps it holds. A line with no usable value is a row with an empty one. */
export function sessionCsv(s: Session): { text: string; readings: number; gaps: number } {
  let readings = 0;
  let gaps = 0;
  const rows = [COLUMNS.join(",")];
  const row = (time: unknown, m: unknown, pid: string | null, value: string, note: string) => {
    const p = pid === null ? null : pidInfo(pid);
    rows.push([field(String(time ?? "")), seconds(m), field(p?.pid ?? ""), p?.key ?? "", field(p?.name ?? ""), value, p?.unit ?? "", field(note)].join(","));
  };
  for (const l of s.lines) {
    if (isSample(l)) {
      const ok = typeof l.v === "number" && Number.isFinite(l.v);
      if (ok) readings++;
      const module = moduleOf(l);
      row(l.t, l.m, String(l.pid), ok ? String(l.v) : "", [...(ok ? [] : ["no usable value"]), ...(module === null ? [] : [`module ${module}`])].join(", "));
    } else if (isGap(l)) {
      gaps++;
      row(l.from, l.m0, null, "", `gap ${Math.round(gapLengthMs(l) / 1000)} s: ${l.reason}`);
    } else if (isError(l)) row(l.t, l.m, String(l.pid), "", String(l.status));
    else if (isEnd(l)) row(l.t, l.m, null, "", `end: ${l.reason}`);
  }
  return { text: `${BOM}${rows.join("\n")}\n`, readings, gaps };
}
