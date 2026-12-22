import { join } from "node:path";
import { cleanText } from "../errors.js";
import { storedTime } from "../formatCommon.js";
import type { VisitLog } from "../visitReport.js";
import { logsOfDays } from "./daySection.js";
import { chartSeries } from "./series.js";
import { clock, readSession } from "./summary.js";

/** Drawn when the log holds them: coolant, engine speed, port voltage. */
const PREFER = ["05", "0C", "ATRV"];
const CHARTS = 3;
const MAX_LOGS = 10;

/**
 * The OBD logs of a visit's day for ediabas_visit_report, oldest first, the newest MAX_LOGS of them.
 * Reads the logs folder only. A string: why they could not be read. A log that cannot be read is
 * listed with nothing to draw. `mask` goes over a label before it is shortened.
 */
export function visitLogs(dir: string, starts: string[], mask: (t: string) => string = (t) => t): VisitLog[] | string {
  try {
    return logsOfDays(dir, starts).slice(-MAX_LOGS).map((l) => {
      const log: VisitLog = { label: cleanText(mask(l.label), 60), started: storedTime(l.started), length: clock(l.lengthSec * 1000), ended: l.ended, columns: [], points: [] };
      try {
        const { columns, points } = chartSeries(readSession(join(dir, `${l.name}.jsonl`)), PREFER, CHARTS);
        const first = points[0];
        if (first === undefined) return log;
        // By the wall clock: the monotonic one stands still while the Mac sleeps.
        const sec = (p: { t: number }) => (p.t - first.t + first.m) / 1000;
        const length = clock(Math.max(l.lengthSec, ...points.slice(-1).map(sec)) * 1000);
        return { ...log, length, columns: columns.map((c) => ({ name: c.name.charAt(0).toUpperCase() + c.name.slice(1), unit: c.unit })), points: points.map((p) => ({ sec: sec(p), gap: p.gap, values: p.values })) };
      } catch {
        return log;
      }
    });
  } catch (e) {
    return `The OBD logs could not be read (${cleanText((e as NodeJS.ErrnoException).code ?? "error", 20)}).`;
  }
}
