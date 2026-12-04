/** A low-voltage warning for reads that carry the battery voltage (there is no charger at the car). */
import type { JobResult } from "./agentClient.js";
import { cleanName } from "./formatCommon.js";

/** Result fields that hold the battery voltage in volts. */
export const VOLT_FIELDS = ["STAT_BORDNETZSPANNUNG_WERT", "STAT_UBATT_IBS_WERT"];

function volts(v: unknown): number | null {
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  if (typeof v === "string" && /^\s*-?\d+(\.\d+)?\s*$/.test(v)) return Number(v);
  return null;
}

/** The lowest battery voltage among `results` when it is under `warnBelowVolts`; null otherwise. */
export function lowVoltageWarning(results: JobResult[], warnBelowVolts: number | undefined): string | null {
  if (warnBelowVolts === undefined) return null;
  let low: { v: number; name: string } | null = null;
  for (const r of results) {
    for (const set of r.sets) {
      for (const [field, value] of Object.entries(set)) {
        if (!VOLT_FIELDS.includes(field.toUpperCase())) continue;
        const v = volts(value);
        if (v !== null && v < warnBelowVolts && (low === null || v < low.v)) low = { v, name: `${cleanName(r.variant || r.ecu)} ${cleanName(r.job)}` };
      }
    }
  }
  return low && `WARNING: battery ${low.v} V (${low.name}) is below ${warnBelowVolts} V: keep this read short; there is no charger at the car.`;
}
