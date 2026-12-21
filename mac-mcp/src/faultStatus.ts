import { valueText, type ResultSet } from "./formatCommon.js";

const findKey = (set: ResultSet, name: string): string | undefined => Object.keys(set).find((k) => k.toUpperCase() === name);

/**
 * A fault's state in the module's own words: FS_LESEN's F_VORHANDEN (present / stored),
 * F_READY (test conditions met), F_WARNUNG (warning lamp) and F_SYMPTOM, each a number and the
 * text the SGBD's FARTTEXTE table gives it. The numbers differ between SGBDs (in 926 SGBDs with a
 * FARTTEXTE table, 43 variants: 0x21 is "stored, not present" in most and "present and stored" in
 * others), so the state is read from the module's TEXT, never from the number. A text no rule
 * knows is shown as the module gave it.
 */

export interface FaultStatus {
  /** The parts shown, e.g. ["present now, stored (F_VORHANDEN 0x23)", "test conditions met (F_READY 0x10)"]. */
  parts: string[];
  /** The present/stored phrase alone (no number; the module's text in quotes when not translated), for comparisons; undefined when the set has none. */
  presence?: string;
  /** The keys the parts show. */
  used: string[];
}

const norm = (t: string): string => t.toLowerCase().replace(/\s+/g, " ").trim();

/**
 * True when `t` still holds a negation (`nicht`, `kein`) once the negated phrases a rule reads are
 * taken out: "nicht mehr vorhanden" or "aber nicht gespeichert" would otherwise be read as their
 * positive. Such a text is shown as the module gave it.
 */
function strayNegation(t: string, known: RegExp): boolean {
  return /\b(nicht|keine?)\b/.test(t.replace(known, " "));
}

const PRESENCE_NEGATIONS = /bisher nicht aufgetreten|momentan nicht vorhanden|\bnicht vorhanden|noch nicht gespeichert|nicht obd-entprellt|nicht entprellt/g;

/** The phrase for "bisher nicht aufgetreten": the module lists the entry but says it has not happened. */
export const NOT_OCCURRED = "has not occurred";

/** F_VORHANDEN_TEXT in English, or undefined when no rule knows it. */
export function presenceText(text: string): string | undefined {
  const t = norm(text);
  if (strayNegation(t, PRESENCE_NEGATIONS)) return undefined;
  if (/bisher nicht aufgetreten/.test(t)) return NOT_OCCURRED;
  const present = /nicht vorhanden/.test(t) ? false : /vorhanden/.test(t) ? true : undefined;
  let stored: string | undefined;
  if (/nicht obd-entprellt/.test(t)) stored = "not yet OBD-debounced";
  else if (/obd-entprellt/.test(t)) stored = "OBD-debounced";
  else if (/noch nicht gespeichert|nicht entprellt|entprellphase/.test(t)) stored = "not yet stored (debouncing)";
  else if (/gespeichert/.test(t)) stored = "stored";
  if (present === undefined && stored === undefined) return undefined;
  return [present === undefined ? undefined : present ? "present now" : "not present now", stored].filter(Boolean).join(", ");
}

/** F_READY_TEXT in English, or undefined. */
export function readyText(text: string): string | undefined {
  const t = norm(text);
  if (strayNegation(t, /noch nicht erf(?:ü|ue)llt/g)) return undefined;
  if (/testbedingung(en)? noch nicht erf(ü|ue)llt/.test(t)) return "test conditions not yet met";
  if (/testbedingung(en)? erf(ü|ue)llt/.test(t)) return "test conditions met";
  return undefined;
}

/** F_WARNUNG_TEXT in English, or undefined. */
export function lampText(text: string): string | undefined {
  const t = norm(text);
  if (strayNegation(t, /kein aufleuchten/g)) return undefined;
  if (/kein aufleuchten/.test(t)) return "would not light a warning lamp";
  if (/aufleuchten|mil ein|warnlampe ein|steuert mil/.test(t)) return "would light a warning lamp";
  return undefined;
}

const num = (v: unknown): string => (typeof v === "number" && Number.isInteger(v) && v >= 0 ? `0x${v.toString(16).toUpperCase().padStart(2, "0")}` : valueText(v, 20));

/** One field pair (`<base>_NR`, `<base>_TEXT`) as a part; translated when a rule knows the text. */
function part(set: ResultSet, base: string, word: string, used: string[], translate?: (t: string) => string | undefined): { text: string; phrase?: string; raw?: string } | undefined {
  const tk = findKey(set, `${base}_TEXT`);
  const nk = findKey(set, `${base}_NR`);
  if (tk === undefined && nk === undefined) return undefined;
  if (tk !== undefined) used.push(tk);
  if (nk !== undefined) used.push(nk);
  const nr = nk !== undefined ? `${base} ${num(set[nk])}` : base;
  const raw = tk !== undefined && typeof set[tk] === "string" ? (set[tk] as string) : undefined;
  const phrase = raw !== undefined && translate ? translate(raw) : undefined;
  if (phrase) return { text: `${phrase} (${nr})`, phrase };
  if (raw !== undefined) return { text: `${word}: "${valueText(raw, 120)}" (${nr}${translate ? ", the module's words, not translated" : ""})`, raw: `"${valueText(raw, 120)}"` };
  return { text: `${word}: ${nr}, no text` };
}

export function faultStatus(set: ResultSet): FaultStatus {
  const used: string[] = [];
  const parts: string[] = [];
  const presence = part(set, "F_VORHANDEN", "present/stored", used, presenceText);
  const ready = part(set, "F_READY", "test conditions", used, readyText);
  const lamp = part(set, "F_WARNUNG", "warning lamp", used, lampText);
  const symptom = part(set, "F_SYMPTOM", "symptom", used);
  if (presence) parts.push(presence.text);
  if (ready) parts.push(ready.text);
  if (lamp) parts.push(lamp.text);
  if (symptom) parts.push(symptom.text);
  const out: FaultStatus = { parts, used };
  if (presence) out.presence = presence.phrase ?? presence.raw ?? "no text";
  return out;
}

/** The note under a fault table that shows translated states. */
export const STATUS_NOTE = "Fault state (present/stored, test conditions, warning lamp) is translated from each module's own F_VORHANDEN/F_READY/F_WARNUNG texts, not from the numbers (they differ between modules); ediabas_job FS_LESEN on the module with raw: true shows the module's words.";
