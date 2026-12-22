import type { SnapshotRead } from "./snapshotStore.js";

/**
 * Keeps the VIN out of a report made to be passed on (ediabas_visit_report). It removes too much
 * rather than too little: anything shaped like a VIN goes, a 17-character part number included.
 * Run it on the stored values, before a view shortens them: half a VIN is not recognised.
 */

export const VIN_REMOVED = "[VIN removed]";

/** Result fields that hold the VIN or its last seven: FG_NR, AIF_FG_NR, FGNR17, FAHRGESTELLNUMMER, FAHRZEUG_IDENT_NR, VIN, FIN. */
const VIN_FIELD = /(^|_)(FIN|(VIN|FG_?NR|FAHRGESTELL|FAHRZEUG_?IDENT)[A-Z0-9]*)(_|$)/i;
/** A VIN's characters: no I, O or Q. */
const CH = "[A-HJ-NPR-Z0-9]";
const VIN_17 = new RegExp(`(?<![A-Z0-9])${CH}{17}(?![A-Z0-9])`, "gi");
/** A BMW VIN, with other characters against it or not. */
const BMW_VIN = new RegExp(`WB${CH}{15}`, "gi");
/** What may stand between two bytes written in hex. */
const SEP = "[\\s.,:;_-]{0,2}(?:0x)?";
/** A BMW VIN as hex bytes of its characters. */
const BMW_HEX = new RegExp(`(?:57|77)${SEP}(?:42|62)(?:${SEP}(?:3[0-9]|[46][1-8A-E]|[57][02-9A])){15}`, "gi");

const hexOf = (c: string) => c.charCodeAt(0).toString(16);
/** `t` in hex, either case of a letter. */
const hexBytes = (t: string) => [...t].map((c) => (/[A-Z]/i.test(c) ? `(?:${hexOf(c.toUpperCase())}|${hexOf(c.toLowerCase())})` : hexOf(c))).join(SEP);
const hasDigit = (t: string) => /\d/.test(t);
const fromHex = (t: string) => String.fromCharCode(...(t.replace(/0x/gi, "").replace(/[^0-9A-F]/gi, "").match(/../g) ?? []).map((b) => parseInt(b, 16)));

/** The VINs (17 characters) and short VINs (7) in stored reads: any BMW VIN, and what a VIN field holds. Upper case. */
export function vinsIn(reads: Iterable<SnapshotRead>): string[] {
  const out = new Set<string>();
  const add = (t: string) => {
    // Not a word ("GUELTIG") or a filler ("0000000").
    if (hasDigit(t) && !/^(.)\1*$/.test(t)) out.add(t.toUpperCase());
  };
  for (const r of reads)
    for (const set of r.sets)
      for (const [k, v] of Object.entries(set)) {
        if (typeof v !== "string" && typeof v !== "number") continue;
        const t = String(v).trim();
        for (const m of t.match(BMW_VIN) ?? []) add(m);
        for (const m of t.match(BMW_HEX) ?? []) add(fromHex(m));
        if (!VIN_FIELD.test(k)) continue;
        const long = new RegExp(`${CH}{17}`, "i").exec(t);
        if (long) add(long[0]);
        else if (/^[A-Z0-9]{7}$/i.test(t)) add(t);
      }
  return [...out];
}

/** One pattern per list of VINs: a store holds tens of thousands of strings. */
const known = new WeakMap<readonly string[], RegExp | null>();
function knownPattern(vins: readonly string[]): RegExp | null {
  let re = known.get(vins);
  if (re === undefined) {
    const parts = new Set<string>();
    for (const vin of vins) if (vin.length > 7) parts.add([...vin].join("[\\s.-]?")).add(hexBytes(vin));
    for (const vin of vins) {
      const short = vin.slice(-7);
      // Seven digits with a dot or a space among them are a number ("123.4567").
      parts.add(`(?<![A-Z0-9])${/[A-Z]/i.test(short) ? [...short].join("[\\s.-]?") : short}(?![A-Z0-9])`).add(hexBytes(short));
    }
    re = parts.size === 0 ? null : new RegExp([...parts].join("|"), "gi");
    known.set(vins, re);
  }
  return re;
}

/** `text` without `vins`, their last seven characters, anything shaped like a VIN, and any of them as hex bytes. */
export function maskVin(text: string, vins: readonly string[]): string {
  if (text.length < 7) return text;
  const re = knownPattern(vins);
  const t = re === null ? text : text.replace(re, VIN_REMOVED);
  if (t.length < 17) return t;
  const shaped = (m: string) => (hasDigit(m) && /[A-Z]/i.test(m) ? VIN_REMOVED : m);
  return t.replace(BMW_HEX, (m) => (hasDigit(fromHex(m)) ? VIN_REMOVED : m)).replace(BMW_VIN, shaped).replace(VIN_17, shaped);
}

/** `value` with every string in it, at any depth, through maskVin. */
export function maskDeep<T>(value: T, vins: readonly string[]): T {
  if (typeof value === "string") return maskVin(value, vins) as T;
  if (Array.isArray(value)) return value.map((v) => maskDeep(v as unknown, vins)) as T;
  if (typeof value === "object" && value !== null) return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, maskDeep(v as unknown, vins)])) as T;
  return value;
}
