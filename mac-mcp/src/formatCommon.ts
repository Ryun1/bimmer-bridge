import type { JobResult } from "./agentClient.js";
import { cleanText } from "./errors.js";

/** Helpers shared by formatEdiabas.ts and the special views (formatBattery.ts), so neither imports the other. */

export type ResultSet = Record<string, unknown>;

const VALUE_MAX = 300;

function group(n: number): string {
  const s = String(Math.abs(Math.trunc(n))).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return n < 0 ? `-${s}` : s;
}

/** `100,000 mi (160,935 km)`. Miles are whole miles covered, as an odometer shows them. */
export function formatKm(km: number): string {
  return `${group(Math.floor(km / 1.609344))} mi (${group(Math.round(km))} km)`;
}

/** A result value as text: numbers as is, strings cleaned and capped, null as `null`. */
export function valueText(v: unknown, max = VALUE_MAX): string {
  if (v === null || v === undefined) return "null";
  if (typeof v === "number") return Number.isFinite(v) ? String(v) : "null";
  if (typeof v === "boolean") return String(v);
  if (typeof v === "string") return cleanText(v, max);
  return cleanText(JSON.stringify(v) ?? "null", max);
}

/** For a line of several key=value pairs: quote strings that contain spaces or are empty. */
export function inlineValue(v: unknown): string {
  const t = valueText(v);
  return typeof v === "string" && (t === "" || /\s|=/.test(t)) ? `"${t.replace(/"/g, "'")}"` : t;
}

export function cleanName(s: string, max = 64): string {
  return cleanText(s, max) || "?";
}

/**
 * Field names that hold a distance in km: a `KM` name token (not `KM_H`), or "kilometer".
 * Counts are not distances: an `ANZAHL` (count) token, or `KM` right after a number token
 * (`FAHRTEN_0_5_KM_1` is the count of trips of 0 to 5 km), is a count.
 */
export function isKmName(name: string): boolean {
  // km/h (KM_H, KM_PRO_H) and km per standard (KM_STD) are speeds or rates, not distances.
  if (/(^|_)KM_(H|PRO|STD)(_|$)/i.test(name)) return false;
  if (/(^|_)ANZAHL(_|$)/i.test(name) || /(^|_)\d+_KM(_|$)/i.test(name)) return false;
  return /(^|_)KM(_|$)/i.test(name) || /KILOMETER/i.test(name);
}

/** Keys of a set whose numeric value is a distance in km: by name, or `X_WERT` with `X_EINH` = km. */
export function kmKeys(set: ResultSet): Set<string> {
  const out = new Set<string>();
  for (const [k, v] of Object.entries(set)) {
    if (typeof v !== "number") continue;
    if (isKmName(k)) out.add(k);
    const m = /^(.*)_WERT$/i.exec(k);
    if (m) {
      const unitKey = Object.keys(set).find((u) => u.toUpperCase() === `${m[1]!.toUpperCase()}_EINH`);
      const unit = unitKey ? set[unitKey] : undefined;
      if (typeof unit === "string" && unit.trim().toLowerCase() === "km") out.add(k);
    }
  }
  return out;
}

/** One key=value per field, distances miles first. */
export function fieldLines(set: ResultSet, indent: string): string[] {
  const km = kmKeys(set);
  return Object.entries(set).map(([k, v]) => `${indent}${cleanName(k)}=${km.has(k) && typeof v === "number" ? formatKm(v) : valueText(v)}`);
}

/** All fields on one line. */
export function fieldsInline(set: ResultSet, keys: string[] = Object.keys(set)): string {
  const km = kmKeys(set);
  return keys.map((k) => `${cleanName(k)}=${km.has(k) && typeof set[k] === "number" ? formatKm(set[k] as number) : inlineValue(set[k])}`).join(" ");
}

const NOT_SUPPORTED_NOTE = "the module answered that it does not support this job: a negative response from the module, not a bridge, cable or policy fault";

/** `job status X` (or `not reported`); a module's "not supported" answer gets a note saying what it is. */
export function jobStatusText(status: string | null | undefined): string {
  if (!status) return "job status not reported";
  const text = valueText(status, 60);
  return /^ERROR_ECU_.*NOT_SUPPORTED/i.test(text) ? `job status ${text} (${NOT_SUPPORTED_NOTE})` : `job status ${text}`;
}

export function plural(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}

/** First line of a job view: `ECU JOB: job status …, variant …, N ms, N result sets`. */
export function jobHeader(r: JobResult): string {
  const facts = [
    jobStatusText(r.jobStatus),
    r.variant ? `variant ${valueText(r.variant, 64)}` : null,
    typeof r.durationMs === "number" ? `${Math.round(r.durationMs)} ms` : null,
    plural(r.sets.length, "result set"),
  ].filter(Boolean);
  return `${cleanName(r.ecu)} ${cleanName(r.job)}: ${facts.join(", ")}`;
}
