import { formatKm, valueText, type ResultSet } from "./formatCommon.js";
import { findKey } from "./formatEdiabas.js";
import type { SnapshotRead } from "./snapshotStore.js";

/**
 * The charge counters of two stored `N62_TUE STATUS_SYSTEMCHECK_PM_INFO_1` reads and the average
 * discharge with the engine off between them (docs/history/specs/2026-12-21-car-log-drain-design.md
 * §6). The counters are the DME's (Ah, docs/history/research/2026-11-29-n62-tue-sgbd.md); the subtraction and the division are
 * the bridge's, so the average is printed as `calculated`. Pure: the views call it and print.
 */

/** Reads less than this apart give no average. */
export const MIN_CHARGE_SPAN_MS = 6 * 3_600_000;

export interface ChargeDelta {
  /** `    total discharge: 25.632 → 111.266 Ah (+85.634)` and so on, one per counter read in both. */
  lines: string[];
  /** Engine-off discharge in Ah and the average in mA; undefined with `why` when it cannot be calculated. */
  off?: { ah: number; hours: number; mA: number };
  why?: string;
}

const COUNTERS = [
  ["total charge", "STAT_BATTERIELADUNG_GESAMT_WERT"],
  ["total discharge", "STAT_BATTERIEENTLADUNG_GESAMT_WERT"],
  ["discharge with the engine running", "STAT_BATTENTLADUNG_GESAMT_BEI_MOTOR_LAEUFT_WERT"],
] as const;

/** The mileage of the newest battery registration, on the DME's own scale: a registration resets the counters. */
const LAST_REGISTRATION = "STAT_BATTERIETAUSCH_LETZTER_WERT";

/** The first finite number under `key` (any case) and its `_EINH` unit. */
function counter(sets: ResultSet[], key: string): { value: number; unit: string } | undefined {
  for (const set of sets) {
    const k = findKey(set, key);
    const v = k === undefined ? undefined : set[k];
    if (typeof v !== "number" || !Number.isFinite(v)) continue;
    const u = findKey(set, key.replace(/_WERT$/, "_EINH"));
    return { value: v, unit: u !== undefined && typeof set[u] === "string" ? valueText(set[u], 20).trim() : "" };
  }
  return undefined;
}

/** A number without float noise (3 decimals at most). */
const num = (n: number): string => String(Math.round(n * 1000) / 1000);
const signed = (n: number): string => (Math.round(n * 1000) / 1000 > 0 ? `+${num(n)}` : num(n));

/** `prev` and `cur` are the stored N62_TUE STATUS_SYSTEMCHECK_PM_INFO_1 reads. */
export function chargeBetween(prev: SnapshotRead, cur: SnapshotRead): ChargeDelta {
  const lines: string[] = [];
  const deltas: number[] = [];
  let why: string | undefined;
  // A lower counter does not show every reset: soon after an earlier registration the counters are
  // small and can have passed their old values before the later read.
  const regA = counter(prev.sets, LAST_REGISTRATION)?.value;
  const regB = counter(cur.sets, LAST_REGISTRATION)?.value;
  if (regA !== undefined && regB !== undefined && regA !== regB) {
    why = `not calculated: a battery was registered between the reads, which resets the counters (the DME's last registration, on its own scale: ${formatKm(regA)}, then ${formatKm(regB)})`;
  } else if ((regA === undefined) !== (regB === undefined)) {
    why = `not calculated: the last battery registration was not read in the ${regA === undefined ? "earlier" : "later"} read`;
  }
  for (const [label, key] of COUNTERS) {
    const a = counter(prev.sets, key);
    const b = counter(cur.sets, key);
    if (!a || !b) {
      why ??= `not calculated: ${label} was not read in the ${a ? "later" : "earlier"} read`;
      continue;
    }
    // The SGBD gives these counters in Ah; the module's own unit is printed when it gives one.
    const unit = b.unit || a.unit || "Ah";
    lines.push(`    ${label}: ${num(a.value)} → ${num(b.value)} ${unit} (${signed(b.value - a.value)})`);
    deltas.push(b.value - a.value);
  }
  if (!why) {
    const lower = COUNTERS.find((_, i) => deltas[i]! < 0);
    if (lower) why = `not calculated: ${lower[0]} is lower than in the earlier read (a battery registration resets the counters)`;
  }
  const ms = Date.parse(cur.at) - Date.parse(prev.at);
  if (!why && !(ms >= MIN_CHARGE_SPAN_MS)) why = "not calculated: the reads are less than 6 h apart";
  if (!why && deltas[2]! > deltas[1]!) why = "not calculated: discharge with the engine running grew more than total discharge";
  if (why) return { lines, why };
  const ah = deltas[1]! - deltas[2]!;
  const hours = ms / 3_600_000;
  return { lines, off: { ah, hours, mA: Math.round((ah / hours) * 1000) } };
}

/** `calculated: discharge with the engine off 82.434 Ah over 386.3 h between the reads = 213 mA on average (…)`. */
export function chargeText(d: ChargeDelta): string[] {
  if (!d.off) return [...d.lines, `    ${d.why ?? "not calculated"}`];
  return [
    ...d.lines,
    `    calculated: discharge with the engine off ${num(d.off.ah)} Ah over ${d.off.hours.toFixed(1)} h between the reads = ${d.off.mA} mA on average (the hours include any time the engine ran; counters from the DME, the division is the bridge's)`,
  ];
}
