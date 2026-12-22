import type { Preflight } from "./preflight.js";

/**
 * Value meanings from an SGBD's result descriptions ("Gültige Werte: 0=freigeschaltet,1=gesperrt").
 * Nothing is invented: only meanings literally in the SGBD text, or in a table it names.
 */
export type Meaning = { table?: Map<number, string>; tableRef?: string; gloss: string };

const VALUES = /\b(?:Gültige\s+Werte|Werte|Valid\s+values)\s*:/i;
const END = /Einheit\s*:|Unit\s*:/i;
const NO_TABLE = /Bereich|Analogeingang/i;
const PAIR_START = /(\d+)\s*=/g;
const SECTION = /(?:^|\s)[^\s=,;]+:(?=\s|$)/;

/** Pair starts: at the start or after whitespace, `,` or `;`; never after `/` or `-`, nor in a "1,2=" value list. */
function pairStarts(vals: string): { at: number; end: number; n: number }[] {
  const out: { at: number; end: number; n: number }[] = [];
  for (const m of vals.matchAll(PAIR_START)) {
    const at = m.index;
    const prev = at === 0 ? "" : vals[at - 1]!;
    if (prev !== "" && !/[\s,;]/.test(prev)) continue;
    const before = vals.slice(0, at).trimEnd();
    const last = before.slice(-1);
    if (last === "/" || last === "-") continue;
    if (last === "," && /(?:^|[\s;,])\d+\s*,$/.test(before)) continue;
    out.push({ at, end: at + m[0].length, n: Number(m[1]) });
  }
  return out;
}

function parsePairs(vals: string): Map<number, string> {
  const table = new Map<number, string>();
  const dup = new Set<number>();
  const starts = pairStarts(vals);
  // Text with a ":" before the first pair is a structured (e.g. per-bit) list: no table.
  if (starts.length > 0 && vals.slice(0, starts[0]!.at).includes(":")) return table;
  for (let i = 0; i < starts.length; i++) {
    const s = starts[i]!;
    let label = vals.slice(s.end, starts[i + 1]?.at ?? vals.length);
    const sec = SECTION.exec(label);
    if (sec) label = label.slice(0, sec.index);
    label = label.replace(/[\s,;]+$/, "").trim();
    if (label.includes("=")) return new Map(); // an "=" inside a label (e.g. "00=OFF/01=ON"): not a plain list
    if (label && !dup.has(s.n)) {
      if (table.has(s.n)) {
        table.delete(s.n);
        dup.add(s.n);
      } else table.set(s.n, label);
    }
    if (sec) break;
  }
  return table;
}

export function parseMeaning(comment: string): Meaning {
  const text = comment.replace(/\s+/g, " ").trim();
  const d = /Beschreibung\s*:/i.exec(text);
  let gloss = d ? text.slice(d.index + d[0].length) : text;
  const dl = /Datenl(?:ä|ae|a)nge/i.exec(gloss);
  if (dl) gloss = gloss.slice(0, dl.index);
  const out: Meaning = { gloss: gloss.trim().slice(0, 80).trim() };

  const v = VALUES.exec(text);
  if (!v) return out;
  let vals = text.slice(v.index + v[0].length);
  const e = END.exec(vals);
  if (e) vals = vals.slice(0, e.index);
  vals = vals.trim();

  const ref = /\btable\s+([A-Za-z0-9_]+)/i.exec(vals);
  if (ref) {
    out.tableRef = ref[1]!;
    return out;
  }
  if (NO_TABLE.test(vals)) return out;
  const table = parsePairs(vals);
  if (table.size > 0) out.table = table;
  return out;
}

export function meaningText(m: Meaning, v: unknown): string | null {
  if (!m.table) return null;
  const n = typeof v === "number" ? v : typeof v === "string" && /^\d+$/.test(v.trim()) ? Number(v) : NaN;
  if (!Number.isInteger(n)) return null;
  const t = m.table.get(n);
  return t === undefined ? "not in the SGBD's list" : `= ${t}; SGBD`;
}

const toNumber = (s: string): number | null => {
  const t = s.trim();
  if (/^\d+$/.test(t)) return Number(t);
  if (/^0x[0-9a-f]+$/i.test(t)) return parseInt(t, 16);
  return null;
};

export async function resolveTables(
  m: Meaning,
  readTable: (name: string) => Promise<{ columns: string[]; rows: string[][] } | null>,
): Promise<Meaning> {
  if (m.table || !m.tableRef) return m;
  const t = await readTable(m.tableRef);
  if (!t) return m;
  const table = new Map<number, string>();
  let numCol = -1;
  for (let c = 0; c < t.columns.length && numCol < 0; c++) {
    if (t.rows.length > 0 && t.rows.every((r) => toNumber(r[c] ?? "") !== null)) numCol = c;
  }
  if (numCol < 0) return m;
  let textCol = t.columns.findIndex((c) => /^TEXT$|_TEXT$/i.test(c));
  if (textCol < 0) textCol = numCol + 1;
  for (const r of t.rows) {
    const n = toNumber(r[numCol] ?? "");
    const s = r[textCol]?.trim();
    if (n !== null && s) table.set(n, s);
  }
  return table.size > 0 ? { ...m, table } : m;
}

type ReadTable = (name: string) => Promise<{ columns: string[]; rows: string[][] } | null>;

/**
 * The meanings of a job's results, by RESULT name, from the SGBD descriptions the pre-flight holds.
 * Never throws and never waits on anything but the agent's file reads: any failure (agent
 * unreachable, no results, a group name) gives an empty map, and the output is then as without
 * meanings. `cachedOnly` reads nothing for the results (a stored session's report);
 * `readTable` must then read nothing either. `notCached` is told what that left out: the job's
 * description (no name), or the table of the RESULT named.
 */
export async function meaningsFor(p: Pick<Preflight, "check" | "peek">, ecu: string, job: string, readTable: ReadTable, cachedOnly = false, notCached?: (result?: string) => void): Promise<Map<string, Meaning>> {
  const out = new Map<string, Meaning>();
  try {
    const v = cachedOnly ? p.peek(ecu, job) : await p.check(ecu, job);
    if (cachedOnly && !v) notCached?.();
    for (const r of v?.results ?? []) {
      if (!r.name || !r.comment) continue;
      const read: ReadTable = async (name) => {
        const t = await readTable(name);
        if (cachedOnly && !t) notCached?.(r.name);
        return t;
      };
      const m = await resolveTables(parseMeaning(r.comment), read).catch(() => parseMeaning(r.comment));
      out.set(r.name.toUpperCase(), m);
    }
  } catch {
    return new Map();
  }
  return out;
}
