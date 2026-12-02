import type { JobResult } from "./agentClient.js";
import { formatKm, group, miles } from "./formatCommon.js";

/** Module odometer minus dash, in km, by upper-case SGBD name (config.local.json `odometerOffsets`). */
export type OdometerOffsets = Record<string, { km: number; note?: string }>;

/** The offset for the first name that has one (names tried in order, any case). */
export function offsetFor(offsets: OdometerOffsets, ...names: (string | undefined)[]): { name: string; km: number } | undefined {
  for (const n of names) {
    if (!n) continue;
    const o = offsets[n.toUpperCase()];
    if (o) return { name: n.toUpperCase(), km: o.km };
  }
  return undefined;
}

/**
 * A mileage read from a module, dash scale first. Without an offset for `ecu` it is `formatKm(km)`;
 * with one, `dash 122,355 mi (196,909 km); module 127,151 mi (offset 7,718 km from config.local.json)`.
 * `km` is the module's own reading.
 */
export function mileageText(km: number, ecu: string | undefined, offsets: OdometerOffsets): string {
  const o = offsetFor(offsets, ecu);
  if (!o) return formatKm(km);
  return `dash ${formatKm(km - o.km)}; module ${miles(km)} (offset ${group(o.km)} km from config.local.json)`;
}

/** The number a result set holds under `key` (any case), when it is finite. */
function numberIn(r: JobResult, key: string): number | undefined {
  for (const set of r.sets) {
    for (const [k, v] of Object.entries(set)) if (k.toUpperCase() === key && typeof v === "number" && Number.isFinite(v)) return v;
  }
  return undefined;
}

const is = (r: JobResult, sgbd: string, job: string): boolean => r.job.toUpperCase() === job && [r.ecu, r.variant].some((n) => n?.toUpperCase() === sgbd);

/**
 * The DME minus the dash as measured in one batch: `KOMB60 STATUS_GWSZ_ANZEIGE` (dash) and
 * `N62_TUE STATUS_SYSTEMCHECK_PM_INFO_1` (the DME's current mileage, read as the battery view reads it).
 * Reported only; never applied.
 */
export function measuredOffsetLine(batch: JobResult[], offsets: OdometerOffsets): string | null {
  const dash = batch.map((r) => (is(r, "KOMB60", "STATUS_GWSZ_ANZEIGE") ? numberIn(r, "STAT_GWSZ_ANZEIGE_WERT") : undefined)).find((v) => v !== undefined);
  const dme = batch.map((r) => (is(r, "N62_TUE", "STATUS_SYSTEMCHECK_PM_INFO_1") ? numberIn(r, "STAT_KM_STAND_AKTUELL_WERT") : undefined)).find((v) => v !== undefined);
  if (dash === undefined || dme === undefined) return null;
  const configured = offsetFor(offsets, "N62_TUE");
  return `Measured DME − dash in this read: ${group(dme - dash)} km${configured ? ` (configured ${group(configured.km)} km)` : ""}.`;
}
