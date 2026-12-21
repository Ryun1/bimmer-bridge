import type { JobResult } from "./apiTypes.js";
import type { StoredRead, ViewContext } from "./historyStore.js";
import { isNoStamp, mileageText, offsetFor } from "./mileage.js";
import { cleanName, fieldsInline, jobHeader, plural, storedTime, valueText, type ResultSet } from "./formatCommon.js";

/**
 * The battery view for the N62 DME's power-management jobs (docs/tools.md "Output"). The result
 * names come from the SGBD file (docs/history/research/2026-11-29-n62-tue-sgbd.md); no car result has been seen yet, so
 * every field not placed in a section goes on an `other:` line and nothing is dropped.
 */

const JOBS = new Set(["STATUS_SYSTEMCHECK_PM_INFO_1", "STATUS_SYSTEMCHECK_PM_INFO_2", "STATUS_IBS_MESSWERTE"]);
const BATTERY_ITEMS: [string, string][] = [["capacity", "STAT_BATTERIE_KAPAZITAET"], ["SOH", "STAT_SOH"], ["SOC_FIT", "STAT_SOC_FIT"], ["TEMP_SAISON", "STAT_TEMP_SAISON"], ["KALIBRIER_EVENT_CNT", "STAT_KALIBRIER_EVENT_CNT"]];
const SERIES: [string, string][] = [["Q_SOC", "STAT_Q_SOC"], ["LADUNGSZUSTAND", "STAT_LADUNGSZUSTAND"], ["STARTFAEHIGKEITSGRENZE", "STAT_STARTFAEHIGKEITSGRENZE"]];
/**
 * Each series' value on a day the DME holds no data for: every byte FF, so 255 times the field's
 * scale (seen on the E61's N62_TUE, 2026-12-20).
 */
const ALL_ONES: Record<string, number> = { STAT_Q_SOC: 1188.386139, STAT_LADUNGSZUSTAND: 99.6081, STAT_STARTFAEHIGKEITSGRENZE: 99.6081 };
const NO_VALUE = "no value";
const KEY_FIELDS = ["STAT_BATTERIE_KAPAZITAET_WERT", "STAT_BATTERIETAUSCH_LETZTER_WERT", "STAT_UBATT_IBS_WERT"];

export function isBatteryResult(r: JobResult): boolean {
  if (!JOBS.has(r.job.toUpperCase())) return false;
  if (r.jobStatus && r.jobStatus !== "OKAY") return false;
  return r.sets.some((s) => Object.keys(s).some((k) => KEY_FIELDS.includes(k.toUpperCase())));
}

// ---------------------------------------------------------------------------
// Closed-circuit current codes (the SGBD's STAT_RUHESTROM table, read 2026-11-29)
// ---------------------------------------------------------------------------

const BANDS = ["no violation", "80–200 mA", "200–1000 mA", "over 1000 mA"];
const CONSUMERS = ["no standing consumer", "lights", "auxiliary heater", "other consumer"];

/** The table's code of a closed-circuit current value (0–15, 255), or undefined when it is not one. */
function ruhestromCode(v: unknown): number | undefined {
  let n: number | undefined;
  if (typeof v === "number") n = Number.isInteger(v) ? v : undefined;
  else if (typeof v === "string") {
    const t = v.trim();
    if (/^(0x[0-9A-F]{1,2}|\d{1,3})$/i.test(t)) n = /^0x/i.test(t) ? parseInt(t.slice(2), 16) : parseInt(t, 10);
  }
  return n !== undefined && ((n >= 0 && n <= 15) || n === 255) ? n : undefined;
}

/** The decoded text of a closed-circuit current value, or the value as given when it is not a code the table has. */
export function ruhestromText(v: unknown): string {
  const n = ruhestromCode(v);
  if (n === undefined) return valueText(v);
  if (n === 255) return "status unknown";
  return `${BANDS[n & 3]}, ${CONSUMERS[n >> 2]}`;
}

/**
 * The leading code of a stored cycle value ("0 keine Ruhestromverletzung, …" → "0") and the text
 * after it, else the value, short. The DME stores each cycle as its code and German text.
 */
export function cycleCode(v: unknown): { code: string; text?: string } {
  if (typeof v === "number") return { code: valueText(v) };
  const m = typeof v === "string" ? /^\s*(\d{1,3})\b\s*(.*)$/.exec(v) : null;
  if (!m) return { code: valueText(v, 20) };
  const text = valueText(m[2]!, 80).trim();
  return text ? { code: m[1]!, text } : { code: m[1]! };
}

/** A cycle value decoded by its leading code when the table has that code, else as given. */
export function cycleText(v: unknown): string {
  const { code } = cycleCode(v);
  return ruhestromText(ruhestromCode(code) === undefined ? v : code);
}

// ---------------------------------------------------------------------------
// Fields
// ---------------------------------------------------------------------------

interface Entry {
  key: string;
  value: unknown;
  set: ResultSet;
  /** Where the field came from: a result set index, or -1 for the job's system results. */
  from: number;
  used: boolean;
}

class Fields {
  readonly entries: Entry[] = [];
  /** How a km pair prints: with the module's offset, when config.local.json has one for it. */
  private readonly km: (km: number) => string;
  constructor(r: JobResult, ctx?: ViewContext) {
    const offsets = ctx?.offsets ?? {};
    const ecu = offsetFor(offsets, r.variant ?? undefined, r.ecu)?.name;
    this.km = (km) => mileageText(km, ecu, offsets);
    if (r.systemResults) for (const [key, value] of Object.entries(r.systemResults)) this.entries.push({ key, value, set: r.systemResults, from: -1, used: false });
    r.sets.forEach((set, from) => {
      for (const [key, value] of Object.entries(set)) this.entries.push({ key, value, set, from, used: false });
    });
  }

  /** The `_EINH` of `e` (`X_WERT` → `X_EINH`, else `X` → `X_EINH`), marked used, as text; "" when none. */
  private unit(e: Entry): { text: string; km: boolean } {
    const base = e.key.toUpperCase().replace(/_WERT$/, "");
    const u = this.entries.find((x) => !x.used && x !== e && x.set === e.set && x.from === e.from && x.key.toUpperCase() === `${base}_EINH`);
    if (!u) return { text: "", km: false };
    u.used = true;
    const text = valueText(u.value, 20);
    return { text, km: text.trim().toLowerCase() === "km" };
  }

  /** The value of `e` with its unit; a km pair with a number goes through formatKm. Marks `e` used. */
  show(e: Entry, withUnit = true): { value: string; unit: string } {
    e.used = true;
    const u = this.unit(e);
    if (u.km && typeof e.value === "number" && Number.isFinite(e.value)) return { value: this.km(e.value), unit: "" };
    return { value: valueText(e.value), unit: withUnit ? u.text : "" };
  }

  /** `value unit` as one text. */
  text(e: Entry): string {
    const s = this.show(e);
    return s.unit ? `${s.value} ${s.unit}` : s.value;
  }

  /** The unused entry for `STAT_<name>_WERT` or `STAT_<name>`. */
  find(name: string): Entry | undefined {
    const want = [`${name}_WERT`, name];
    for (const w of want) {
      const e = this.entries.find((x) => !x.used && x.key.toUpperCase() === w);
      if (e) return e;
    }
    return undefined;
  }

  /** Unused non-`_EINH` entries whose key (upper case) matches `re`, in order. */
  matching(re: RegExp): Entry[] {
    return this.entries.filter((x) => !x.used && !/_EINH$/i.test(x.key) && re.test(x.key.toUpperCase()));
  }
}

function joinLabelled(f: Fields, items: [string, string][]): string[] {
  const out: string[] = [];
  for (const [label, name] of items) {
    const e = f.find(name);
    if (e) out.push(`${label} ${f.text(e)}`);
  }
  return out;
}

/** One day of a series: its text and unit, and the field's raw value (undefined for an absent day). */
interface Day {
  value: string;
  unit: string;
  raw: unknown;
}

/** Five-day series: `AKTUELL`, `VOR_1_TAG` … `VOR_5_TAG`; absent days are `–`, trailing ones dropped. */
function series(f: Fields, base: string): { values: Day[] } | undefined {
  const names = [`${base}_AKTUELL`, ...[1, 2, 3, 4, 5].map((i) => `${base}_VOR_${i}_TAG`)];
  const found = names.map((n) => f.find(n));
  if (found.every((e) => !e)) return undefined;
  let last = found.length - 1;
  while (!found[last]) last--;
  return { values: found.slice(0, last + 1).map((e) => (e ? { ...f.show(e), raw: e.value } : { value: "–", unit: "", raw: undefined })) };
}

/** The note under series whose days `idx` (ascending) print no value; none when there are none. */
function noValueNote(idx: number[]): string[] {
  if (!idx.length) return [];
  const names = idx.map((i) => (i === 0 ? "now" : `day -${i}`));
  return [`  ${NO_VALUE}: the DME's fields for that day are all ones (${names.join(", ")})`];
}

/**
 * The days on which the three series are all ones: at least two of them have a value for the day,
 * and every one that has holds its all-ones value. A single series at its top value is a reading.
 */
function allOnesDays(found: [string, { values: Day[] }][]): number[] {
  const n = Math.max(0, ...found.map(([, s]) => s.values.length));
  const out: number[] = [];
  for (let i = 0; i < n; i++) {
    const present = found.filter(([, s]) => s.values[i] !== undefined && s.values[i]!.raw !== undefined);
    if (present.length < 2) continue;
    if (present.every(([base, s]) => typeof s.values[i]!.raw === "number" && Math.abs((s.values[i]!.raw as number) - ALL_ONES[base]!) < 0.001)) out.push(i);
  }
  return out;
}

function seriesLine(label: string, s: { values: Day[] }): string {
  const units = [...new Set(s.values.map((v) => v.unit))];
  const shared = units.length === 1 && units[0] !== "" ? units[0]! : undefined;
  const body = s.values.map((v) => (shared || !v.unit || v.value === NO_VALUE ? v.value : `${v.value} ${v.unit}`)).join(", ");
  return `  ${label}${shared ? ` (${cleanName(shared)})` : ""}: ${body}`;
}

const ORDINALS: [string, string][] = [
  ["last", "LETZTER"],
  ["2nd", "ZWEITLETZTER"],
  ["3rd", "DRITTLETZTER"],
  ["4th", "VIERTLETZTER"],
];

function bandSuffix(key: string, prefix: string): string {
  const s = key.slice(prefix.length).replace(/_WERT$/i, "");
  return /^\d+_\d+$/.test(s) ? s.replace("_", "–") : cleanName(s);
}

function isZero(v: unknown): boolean {
  return v === 0 || (typeof v === "string" && /^(0x)?0+$/i.test(v.trim()));
}

/**
 * The fewest overlapping cycles that make a shift a fit; fewer could match by chance. With the 31
 * completed cycles (VOR_1 … VOR_31) compared, the most that can be counted is 31 - 8 = 23.
 */
const MIN_OVERLAP = 8;

/**
 * How many cycles the record moved between two reads (both newest first): the smallest k with
 * prev[0..n-k) == cur[k..n), the overlap n-k being at least MIN_OVERLAP. `ambiguous` when another k also
 * fits or the overlap is all one value (a repeating record); null when none fits.
 */
export function cyclesShift(prev: string[], cur: string[]): { shift: number; ambiguous: boolean } | null {
  if (prev.length !== cur.length || prev.length === 0) return null;
  const n = cur.length;
  const fits: number[] = [];
  for (let k = 0; k <= n - MIN_OVERLAP; k++) {
    let ok = true;
    for (let i = 0; i < n - k && ok; i++) ok = prev[i] === cur[k + i];
    if (ok) fits.push(k);
  }
  if (!fits.length) return null;
  const k = fits[0]!;
  return { shift: k, ambiguous: fits.length > 1 || cur.slice(k).every((v) => v === cur[k]) };
}

const CYCLE_KEY = /^STAT_RUHESTROM_(AKTUELL|VOR_\d+_ZYKL(US|EN))(_WERT)?$/;
const cycleNo = (k: string): number => (/AKTUELL/.test(k) ? 0 : Number(/VOR_(\d+)_/.exec(k)![1]));

/** The completed-cycle values (VOR_1 … VOR_31; not AKTUELL) of a result's sets, newest first, as given. */
export function completedCycleValues(sets: ResultSet[]): unknown[] {
  const found: [number, unknown][] = [];
  for (const set of sets) {
    for (const [k, v] of Object.entries(set)) {
      const key = k.toUpperCase();
      if (CYCLE_KEY.test(key) && cycleNo(key) > 0) found.push([cycleNo(key), v]);
    }
  }
  return found.sort((a, b) => a[0] - b[0]).map((x) => x[1]);
}

/**
 * The sleep cycles new since `prev`, aligned on the completed cycles only: AKTUELL may be the
 * cycle in progress and change without a cycle completing (it is printed, not compared).
 */
function cycleLine(prev: StoredRead, all: Entry[]): string {
  const at = storedTime(prev.at);
  const head = `Sleep cycles since the read of ${at}:`;
  const cur = all.filter((e) => cycleNo(e.key.toUpperCase()) > 0);
  if (!cur.length) return "Sleep cycles: not compared: this read has no completed-cycle values (VOR_1 … VOR_31).";
  const before = completedCycleValues(prev.sets);
  if (before.length !== cur.length) return `Sleep cycles: not compared: the earlier read (${at}) had ${plural(before.length, "completed-cycle value")}, this one ${cur.length}.`;
  return `${head} ${cycleShiftText(before, cur.map((e) => e.value))}`;
}

/**
 * The completed sleep cycles new in `cur` since `before` (both completed-cycle values, newest
 * first, the same count): the new values as given, newest first, with the count of overlapping
 * cycles; or why the count cannot be told (`text`, as cycleShiftText prints it).
 */
export function newCycles(before: unknown[], cur: unknown[]): { fresh: unknown[]; overlap: number } | { text: string } {
  const shift = cyclesShift(before.map((v) => valueText(v)), cur.map((v) => valueText(v)));
  if (!shift) return { text: `more than ${cur.length - MIN_OVERLAP} new cycles, or the record was reset` };
  if (shift.ambiguous) return { text: `${shift.shift} or more new cycles (the record repeats, so the count cannot be told)` };
  return { fresh: cur.slice(0, shift.shift), overlap: cur.length - shift.shift };
}

/** Each text with its count, largest first (the newest first among equal counts). */
export function cycleTotals(texts: string[]): [string, number][] {
  const counts = new Map<string, number>();
  for (const t of texts) counts.set(t, (counts.get(t) ?? 0) + 1);
  return [...counts.entries()].sort((a, b) => b[1] - a[1]);
}

/**
 * How many completed sleep cycles are new in `cur` since `before` (both completed-cycle values,
 * newest first, the same count): `0 new`; for N new, `N new (count exact: K cycles overlap)`, then
 * one numbered line per new cycle, newest first, then `totals:` (the lines after the first indented
 * two spaces; the caller indents them under its heading); or why the count cannot be told.
 */
export function cycleShiftText(before: unknown[], cur: unknown[]): string {
  const n = newCycles(before, cur);
  if ("text" in n) return n.text;
  if (!n.fresh.length) return "0 new";
  // Decoded only for printing: the shift above compares the values as stored.
  const decoded = n.fresh.map(cycleText);
  return [
    `${decoded.length} new (count exact: ${n.overlap} cycles overlap)`,
    ...decoded.map((t, i) => `  ${i + 1} ${t}`),
    `  totals: ${cycleTotals(decoded).map(([t, c]) => `${c}× ${t}`).join("; ")}`,
  ].join("\n");
}

/** The "now" fields of an earlier PM_INFO_2 read: the battery line and the AKTUELL of each series. */
function previousNow(r: JobResult, prev: StoredRead, ctx?: ViewContext): string | undefined {
  const f = new Fields({ ...r, systemResults: null, sets: prev.sets }, ctx);
  const parts = joinLabelled(f, BATTERY_ITEMS);
  for (const [label, base] of SERIES) {
    const e = f.find(`${base}_AKTUELL`);
    if (e) parts.push(`${label} ${f.text(e)}`);
  }
  return `Previous car read (${storedTime(prev.at)}): ${parts.length ? parts.join(", ") : "no comparable fields."}`;
}

export function formatBatteryResult(r: JobResult, ctx?: ViewContext): string {
  const f = new Fields(r, ctx);
  const out = [jobHeader(r)];
  // The header already says the job status is OKAY (isBatteryResult), so a JOB_STATUS=OKAY field is shown there.
  for (const e of f.entries) if (e.key.toUpperCase() === "JOB_STATUS" && typeof e.value === "string" && e.value.toUpperCase() === "OKAY") e.used = true;

  const battery = joinLabelled(f, BATTERY_ITEMS);
  if (battery.length) out.push(`Battery: ${battery.join(", ")}`);

  const now2 = r.job.toUpperCase().endsWith("PM_INFO_2") && ctx?.previous ? previousNow(r, ctx.previous, ctx) : undefined;
  const found = SERIES.flatMap(([label, base]) => {
    const s = series(f, base);
    return s ? [{ label, base, s }] : [];
  });
  const blankDays = allOnesDays(found.map(({ base, s }) => [base, s]));
  // The unit stays, so the shared-unit header prints as before; seriesLine prints no unit beside "no value".
  for (const { s } of found) for (const i of blankDays) if (s.values[i]?.raw !== undefined) s.values[i]!.value = NO_VALUE;
  if (found.length) out.push("Last 5 days (now, -1 … -5 days):", ...found.map(({ label, s }) => seriesLine(label, s)), ...noValueNote(blankDays));
  if (now2) out.push(now2);
  else if (!ctx?.previous && ctx?.notCompared && r.job.toUpperCase().endsWith("PM_INFO_2")) out.push(`Not compared with an earlier read: ${ctx.notCompared}`);

  const replaced = ORDINALS.flatMap(([label, name]) => {
    const e = f.find(`STAT_BATTERIETAUSCH_${name}`);
    return e ? [`${label} ${f.text(e)}`] : [];
  });
  if (replaced.length) out.push(`Battery replacements registered at: ${replaced.join("; ")}`);
  // The SGBD names a fifth registration, but at the car (E61, 2026-11-29) the DME kept four: this
  // field counted up between reads (3,770 then 3,780 km) and went to 0 at a registration, while
  // the new mileage pushed the oldest of the four out.
  const fifth = f.find("STAT_BATTERIETAUSCH_FUENFTLETZTER");
  if (fifth) out.push(`FUENFTLETZTER (the SGBD's "5th registration"; not a registration: it counts up and resets to 0 at one; meaning unknown): ${f.text(fifth)}`);

  const km = series(f, "STAT_KM_STAND");
  if (km) {
    const noStamp = km.values.flatMap((v, i) => (typeof v.raw === "number" && isNoStamp(v.raw) ? [i] : []));
    const text = km.values.map((v, i) => (noStamp.includes(i) ? NO_VALUE : v.unit ? `${v.value} ${v.unit}` : v.value));
    out.push("Mileage (now, -1 … -5 days):", `  ${text.join(", ")}`, ...noValueNote(noStamp));
  }

  const balance = joinLabelled(f, [
    ["balance", "STAT_BATTERIELADUNG_BILANZ"],
    ["total charge", "STAT_BATTERIELADUNG_GESAMT"],
    ["total discharge", "STAT_BATTERIEENTLADUNG_GESAMT"],
    ["discharge engine running", "STAT_BATTENTLADUNG_GESAMT_BEI_MOTOR_LAEUFT"],
  ]);
  if (balance.length) out.push(`Charge balance: ${balance.join(", ")}`);

  const bands = (prefix: string): string[] => f.matching(new RegExp(`^${prefix}`)).map((e) => `${bandSuffix(e.key.toUpperCase(), prefix)} ${f.text(e)}`);
  const hours = bands("STAT_ZEIT_IM_LADUNGSBEREICH_");
  if (hours.length) out.push(`Hours in charge bands (0–20 … 80–100 %): ${hours.join(", ")}`);
  const minutes = bands("STAT_ZEIT_IM_TEMPERATURBEREICH_");
  if (minutes.length) out.push(`Minutes in temperature bands: ${minutes.join(", ")}`);

  // Closed-circuit current: AKTUELL, VOR_1_ZYKLUS, VOR_2..31_ZYKLEN.
  const rest = f.matching(CYCLE_KEY);
  const cycles = rest.sort((a, b) => cycleNo(a.key.toUpperCase()) - cycleNo(b.key.toUpperCase()));
  if (cycles.length) {
    const modeEntry = f.find("STAT_RUHESTROMANALYSE_MODE");
    const mode = modeEntry ? f.text(modeEntry) : undefined;
    const raw = cycles.map((e) => {
      e.used = true;
      return e;
    });
    const hasNow = cycleNo(raw[0]!.key.toUpperCase()) === 0;
    const earlier = hasNow ? raw.slice(1) : raw;
    out.push(`Closed-circuit current, last 32 cycles${mode !== undefined ? ` (mode ${mode})` : ""}:`);
    if (hasNow) out.push(`  now: ${ruhestromText(raw[0]!.value)}`);
    if (earlier.length) {
      const counts = new Map<string, number>();
      for (const e of earlier) {
        const t = ruhestromText(e.value);
        counts.set(t, (counts.get(t) ?? 0) + 1);
      }
      const grouped = [...counts.entries()].sort((a, b) => b[1] - a[1]).map(([t, n]) => `${n}× ${t}`);
      out.push(`  ${plural(earlier.length, "earlier cycle")}: ${grouped.join("; ")}`);
    }
    out.push(`  sequence (now first): ${raw.map((e) => valueText(e.value)).join(" ")}`);
    out.push("  (decoded with the SGBD's STAT_RUHESTROM table)");
    if (ctx?.previous) out.push(cycleLine(ctx.previous, raw));
    else if (ctx?.notCompared) out.push(`Not compared with an earlier read: ${ctx.notCompared}`);
  } else if (r.job.toUpperCase().endsWith("PM_INFO_1")) {
    if (ctx?.previous) out.push("Not compared with an earlier read: this read has no closed-circuit cycle values");
    else if (ctx?.notCompared) out.push(`Not compared with an earlier read: ${ctx.notCompared}`);
  }

  const sensor = joinLabelled(f, [["TBATT", "STAT_TBATT_IBS"], ["UBATT", "STAT_UBATT_IBS"], ["IBATT", "STAT_IBATT_IBS"]]);
  if (sensor.length) out.push(`Battery sensor: ${sensor.join(", ")}`);

  const counters = f.matching(/FEHLERZAEHLER/);
  if (counters.length) {
    const nonZero: string[] = [];
    let zeros = 0;
    for (const e of counters) {
      if (isZero(e.value)) {
        e.used = true;
        f.show(e);
        zeros++;
      } else nonZero.push(`${cleanName(e.key.replace(/^STAT_/i, "").replace(/_WERT$/i, ""))} ${f.text(e)}`);
    }
    if (nonZero.length === 0) out.push(`Sensor error counters: all ${zeros} 0`);
    else out.push(`Sensor error counters: ${nonZero.join(", ")}${zeros ? `; ${zeros} others 0 (raw: true lists them)` : ""}`);
  }

  // Everything not placed above, in one line, with the generic view's distances.
  const left: string[] = [];
  for (const from of new Set(f.entries.filter((e) => !e.used).map((e) => e.from))) {
    const subset: ResultSet = {};
    for (const e of f.entries) if (!e.used && e.from === from) subset[e.key] = e.value;
    left.push(fieldsInline(subset));
  }
  if (left.length) out.push(`other: ${left.join(" ")}`);
  return out.join("\n");
}
