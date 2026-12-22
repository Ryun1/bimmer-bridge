import type { JobResult } from "./apiTypes.js";
import { cleanText } from "./errors.js";

/** Helpers shared by formatEdiabas.ts and the special views (formatBattery.ts), so neither imports the other. */

export type ResultSet = Record<string, unknown>;

const VALUE_MAX = 300;

/** `2026-11-22 09:05:07` in this Mac's time zone. */
export function localTime(d: Date): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

/** A stored ISO 8601 time as localTime; text that is not a time is shown cleaned, as given. */
export function storedTime(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? cleanText(iso, 40) : localTime(d);
}

export function group(n: number): string {
  const s = String(Math.abs(Math.trunc(n))).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return n < 0 ? `-${s}` : s;
}

/** `100,000 mi (160,935 km)`. Miles are whole miles covered, as an odometer shows them. */
export function formatKm(km: number): string {
  return `${miles(km)} (${group(Math.round(km))} km)`;
}

/** `100,000 mi`: whole miles covered. */
export function miles(km: number): string {
  return `${group(Math.floor(km / 1.609344))} mi`;
}

/**
 * A text result that holds bytes rather than text (CAS `C_FA_LESEN` `FAHRZEUGAUFTRAG`): at least
 * two control characters (tab and line breaks aside), and at least a tenth of it. A single stray
 * escape is cleaned as before; umlauts and `°C` are text.
 */
export function looksBinary(s: string): boolean {
  const chars = [...s];
  // eslint-disable-next-line no-control-regex
  const odd = chars.filter((c) => /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f�]/.test(c)).length;
  return odd >= 2 && odd / chars.length >= 0.1;
}

/**
 * Windows-1252's characters for bytes 0x80-0x9F (the agent decodes text results as 1252). Also
 * the job policy's byte-argument rule (policy.ts); tested against policy/cases/win1252-cases.json.
 */
export const CP1252_HIGH = "€\u0081‚ƒ„…†‡ˆ‰Š‹Œ\u008dŽ\u008f\u0090‘’“”•–—˜™š›œ\u009džŸ";

/** The Windows-1252 bytes of a text result, as hex; a character 1252 has no byte for is `??`. */
export function charHex(s: string): string {
  return [...s]
    .map((c) => {
      const n = c.codePointAt(0)!;
      const i = CP1252_HIGH.indexOf(c);
      const b = i >= 0 ? 0x80 + i : n <= 0xff ? n : -1;
      return b < 0 ? "??" : b.toString(16).toUpperCase().padStart(2, "0");
    })
    .join(" ");
}

/** A result value as text: numbers as is, strings cleaned and capped (bytes as hex), null as `null`. */
export function valueText(v: unknown, max = VALUE_MAX): string {
  if (v === null || v === undefined) return "null";
  if (typeof v === "number") return Number.isFinite(v) ? String(v) : "null";
  if (typeof v === "boolean") return String(v);
  // The agent's text ends at the first zero byte, so this may be only the start of the value.
  if (typeof v === "string" && looksBinary(v)) return cleanText(`(not text; hex, up to the first 00 byte) ${charHex(v)}`, max);
  if (typeof v === "string") return cleanText(v, max);
  return cleanText(JSON.stringify(v) ?? "null", max);
}

/** The first finite number under `key` (upper case; the field in any case) and its `_EINH` unit. */
export function numberField(sets: readonly ResultSet[], key: string): { value: number; unit: string } | undefined {
  const field = (set: ResultSet, name: string): unknown => Object.entries(set).find(([k]) => k.toUpperCase() === name)?.[1];
  for (const set of sets) {
    const v = field(set, key);
    if (typeof v !== "number" || !Number.isFinite(v)) continue;
    const unit = field(set, key.replace(/_WERT$/, "_EINH"));
    return { value: v, unit: typeof unit === "string" ? valueText(unit, 20).trim() : "" };
  }
  return undefined;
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

/** A plain JSON object: not null, not a list. */
export const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** The stores' log line for stored entries they do not recognise (a newer server's, or a hand edit). */
export function keptEntriesWarning(path: string, names: string[]): string {
  const shown = names.slice(0, 5).map((n) => cleanName(n, 120)).join(", ");
  return `warning: ${path} holds ${plural(names.length, "entry", "entries")} this server does not recognise (${shown}${names.length > 5 ? ", …" : ""}): kept in the file, not used.`;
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
