import type { SnapshotRead } from "./snapshotStore.js";

/**
 * Keeps the VIN out of a report made to be passed on (ediabas_visit_report). It removes too much
 * rather than too little: anything shaped like a VIN goes, a 17-character part number included.
 */

export const VIN_REMOVED = "[VIN removed]";

/** Result fields that hold the VIN or its last seven: FG_NR, AIF_FG_NR, FGNR17, FAHRGESTELLNUMMER, VIN. */
const VIN_FIELD = /(^|_)(VIN|FG_?NR|FAHRGESTELL)[A-Z0-9]*(_|$)/i;
/** A VIN's characters: no I, O or Q. */
const VIN_17 = /(?<![A-Z0-9])[A-HJ-NPR-Z0-9]{17}(?![A-Z0-9])/gi;
/** A BMW VIN with other characters against it. */
const BMW_VIN = /WB[A-Z0-9][A-HJ-NPR-Z0-9]{14}/gi;
/** 17 or more hex bytes, together or with one separator between. */
const HEX_RUN = /(?<![0-9A-F])[0-9A-F]{2}(?:[ .:-]?[0-9A-F]{2}){16,}(?![0-9A-F])/gi;

const escapeRe = (t: string) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const hexBytes = (t: string) => [...t].map((c) => c.charCodeAt(0).toString(16).padStart(2, "0")).join("[ .:-]?");

/** The VINs (17 characters) and short VINs (7) stored under a VIN field name, upper case. */
export function vinsIn(reads: Iterable<SnapshotRead>): string[] {
  const out = new Set<string>();
  for (const r of reads)
    for (const set of r.sets)
      for (const [k, v] of Object.entries(set)) {
        if (!VIN_FIELD.test(k) || (typeof v !== "string" && typeof v !== "number")) continue;
        const t = String(v).trim().toUpperCase();
        if (/^([A-Z0-9]{7}|[A-Z0-9]{17})$/.test(t)) out.add(t);
      }
  return [...out];
}

/** `text` without `vins`, their last seven characters, anything shaped like a VIN, and any of them as hex bytes. */
export function maskVin(text: string, vins: readonly string[]): string {
  let t = text;
  for (const vin of vins) {
    const short = vin.slice(-7);
    if (vin.length > 7) t = t.replace(new RegExp(`${escapeRe(vin)}|${hexBytes(vin)}`, "gi"), VIN_REMOVED);
    t = t.replace(new RegExp(`(?<![A-Z0-9])${escapeRe(short)}(?![A-Z0-9])|${hexBytes(short)}`, "gi"), VIN_REMOVED);
  }
  t = t.replace(HEX_RUN, (run) => {
    const bytes = run.replace(/[^0-9A-F]/gi, "").match(/../g) ?? [];
    return new RegExp(BMW_VIN.source, "i").test(String.fromCharCode(...bytes.map((b) => parseInt(b, 16)))) ? VIN_REMOVED : run;
  });
  return t.replace(BMW_VIN, VIN_REMOVED).replace(VIN_17, (m) => (/[A-Z]/i.test(m) && /\d/.test(m) ? VIN_REMOVED : m));
}

/** `value` with every string in it, at any depth, through maskVin. */
export function maskDeep<T>(value: T, vins: readonly string[]): T {
  if (typeof value === "string") return maskVin(value, vins) as T;
  if (Array.isArray(value)) return value.map((v) => maskDeep(v as unknown, vins)) as T;
  if (typeof value === "object" && value !== null) return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, maskDeep(v as unknown, vins)])) as T;
  return value;
}
