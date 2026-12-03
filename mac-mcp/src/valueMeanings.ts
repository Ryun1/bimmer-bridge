/**
 * Value meanings from an SGBD's result descriptions ("Gültige Werte: 0=freigeschaltet,1=gesperrt").
 * Nothing is invented: only meanings literally in the SGBD text, or in a table it names.
 */
export type Meaning = { table?: Map<number, string>; tableRef?: string; gloss: string };

const VALUES = /(?:Gültige\s+Werte|Werte|Valid\s+values)\s*:/i;
const END = /Einheit\s*:|Unit\s*:/i;
const NO_TABLE = /Bereich|Analogeingang/i;
const PAIR = /(?<![\w.])(\d+)\s*=\s*(.+?)(?=\s*[,;]|\s+\d+\s*=|$)/g;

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
  const table = new Map<number, string>();
  for (const m of vals.matchAll(PAIR)) {
    const label = m[2]!.trim();
    if (label) table.set(Number(m[1]), label);
  }
  if (table.size > 0) out.table = table;
  return out;
}

export function meaningText(m: Meaning, v: unknown): string | null {
  if (!m.table) return null;
  const n = typeof v === "number" ? v : typeof v === "string" && /^\d+$/.test(v.trim()) ? Number(v) : NaN;
  const t = Number.isInteger(n) ? m.table.get(n) : undefined;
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
