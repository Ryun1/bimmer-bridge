/**
 * ediabas_fault_text: fault (FORTTEXTE) and info (IORTTEXTE) location texts read from the SGBD
 * files, several modules in one call. A desk lookup: the agent in the VM or the engine on this
 * Mac reads the .prg, nothing is sent to the car.
 */

import type { FileTable } from "./apiTypes.js";
import type { EdiabasBackend } from "./backend.js";
import { BridgeError, cleanText, errorText, isGroupFile, toBridgeError } from "./errors.js";
import type { PolicyGuard } from "./policy.js";

/** At most this many .prg files are tried for a group or unknown name. */
const CANDIDATES_MAX = 3;

export interface FaultTextDeps {
  client: Pick<EdiabasBackend, "describeFileTable" | "listEcus">;
  policy: Pick<PolicyGuard, "checkShape">;
  /** The engine on this Mac read the files, not the agent in the VM: the section heads say so. */
  native?: boolean | undefined;
}

export interface FaultTextLookup {
  ecu: string;
  codes: string[];
  info?: boolean | undefined;
}

/** A fault code typed as hex, with or without 0x, any case: 1-4 hex digits. */
export function parseCode(s: string): number | null {
  const m = /^(?:0x)?([0-9a-f]{1,4})$/i.exec(s.trim());
  return m ? parseInt(m[1]!, 16) : null;
}

/** An ORT cell: `0x…` hex or plain decimal. */
export function ortNumber(cell: string): number | null {
  const t = cell.trim();
  if (/^0x[0-9a-f]+$/i.test(t)) return parseInt(t.slice(2), 16);
  if (/^[0-9]+$/.test(t)) return parseInt(t, 10);
  return null;
}

const hex4 = (n: number): string => n.toString(16).toUpperCase().padStart(4, "0");

/** ORT value to text, from a table read; 0xFFFF's default text is only found when asked for. */
function addRows(into: Map<number, string>, t: FileTable): void {
  const ort = t.columns.findIndex((c) => c.toUpperCase() === "ORT");
  const textCol = t.columns.findIndex((_, i) => i !== ort);
  if (ort < 0 || textCol < 0) return;
  for (const row of t.rows) {
    const n = ortNumber(row[ort] ?? "");
    if (n !== null && !into.has(n)) into.set(n, cleanText(row[textCol] ?? "", 300));
  }
}

function errorLine(e: unknown): string {
  const b = toBridgeError(e);
  return `  ${errorText(b.code, b.message)}`;
}

function isGroupOrUnknown(e: unknown): boolean {
  return e instanceof BridgeError && (e.code === "ecu_not_found" || isGroupFile(e));
}

type Table = "FORTTEXTE" | "IORTTEXTE";

const otherTable = (t: Table): Table => (t === "FORTTEXTE" ? "IORTTEXTE" : "FORTTEXTE");

/** Texts of `codes` from one table of one file; a code with a read error is in `failed`. Throws when the table itself cannot be read. */
async function readTexts(deps: FaultTextDeps, ecu: string, table: Table, codes: number[]): Promise<{ file: string; found: Map<number, string>; failed: Map<number, unknown> }> {
  const first = await deps.client.describeFileTable({ ecu, table });
  const found = new Map<number, string>();
  const failed = new Map<number, unknown>();
  addRows(found, first);
  if (first.truncated) {
    // The table was cut off: ask for each missing code on its own.
    for (const c of codes) {
      if (found.has(c)) continue;
      try {
        addRows(found, await deps.client.describeFileTable({ ecu, table, filter: hex4(c) }));
        // An ORT written in decimal never matches the hex filter: try the decimal form too.
        if (!found.has(c)) addRows(found, await deps.client.describeFileTable({ ecu, table, filter: String(c) }));
      } catch (e) {
        failed.set(c, e);
      }
    }
  }
  return { file: cleanText(first.file, 80), found, failed };
}

/** At most this many sibling SGBDs are tried for codes with no text. */
const SIBLINGS_MAX = 5;

/**
 * Where the codes with no text in the asked table may have one: the other table of the same file,
 * then the sibling .prg files (same name up to the first `_`). `siblings`: those tried, or null when
 * the Ecu folder could not be listed (nothing can then be said about other files).
 */
async function fallbacks(deps: FaultTextDeps, ecu: string, file: string, table: Table, missing: number[], found: Map<number, string>): Promise<{ tried: string[] | null; onlyFile: boolean; base: string }> {
  const put = (r: Map<number, string>, label: string): void => {
    for (const c of missing) {
      const t = r.get(c);
      if (t !== undefined && !found.has(c)) found.set(c, `${t} (${label})`);
    }
  };
  try {
    put((await readTexts(deps, ecu, otherTable(table), missing)).found, `from ${otherTable(table)}`);
  } catch {
    // The other table is absent or unreadable: nothing from it.
  }
  const stem = file.replace(/\.prg$/i, "");
  const base = stem.split("_")[0]!;
  let names: string[];
  let truncated = false;
  try {
    const listing = await deps.client.listEcus(base);
    truncated = listing.truncated;
    const list = listing.files.filter((f) => f.type.toLowerCase() === "prg").map((f) => f.name.replace(/\.prg$/i, ""));
    const own = list.some((n) => n.toUpperCase() === stem.toUpperCase());
    names = list.filter((n) => n.toUpperCase().startsWith(base.toUpperCase()) && n.toUpperCase() !== stem.toUpperCase());
    if ((!own || truncated) && names.length === 0) return { tried: null, onlyFile: false, base };
  } catch {
    return { tried: null, onlyFile: false, base };
  }
  const tried: string[] = [];
  for (const n of names.slice(0, SIBLINGS_MAX)) {
    try {
      deps.policy.checkShape(n);
    } catch {
      continue;
    }
    tried.push(`${n}.prg`);
    try {
      put((await readTexts(deps, n, table, missing)).found, `from ${n}.prg`);
    } catch {
      // This sibling has no such table: it was tried.
    }
  }
  return { tried, onlyFile: names.length === 0 && !truncated, base };
}

/** One module's section: header and a line per code, or the error in place of the lines. */
async function section(deps: FaultTextDeps, ecu: string, codes: number[], bad: string[], table: Table, label: string | null): Promise<{ lines: string[]; failure?: unknown }> {
  const badLines = bad.map((b) => `  ${cleanText(b, 20)}  (not a hex fault code: 1 to 4 hex digits, e.g. 944E or 0x944E)`);
  const where = deps.native === true ? "by the engine on this Mac" : "in the VM";
  const head = (file: string): string =>
    `${file}, ${table} (read from the SGBD file ${where}; nothing sent to the car${label ? `; ${label}` : ""}):`;
  if (codes.length === 0) return { lines: [`${cleanText(ecu, 80)}`, ...badLines] };
  let r: Awaited<ReturnType<typeof readTexts>>;
  try {
    r = await readTexts(deps, ecu, table, codes);
  } catch (e) {
    return { lines: [cleanText(ecu, 80), errorLine(e), ...badLines], failure: e };
  }
  const { file, found, failed } = r;
  const missing = codes.filter((c) => !found.has(c) && !failed.has(c));
  const fb = missing.length ? await fallbacks(deps, ecu, file, table, missing, found) : { tried: null, onlyFile: false, base: "" };
  const lines = [head(file)];
  for (const c of codes) {
    const text = found.get(c);
    if (text !== undefined) lines.push(`  ${hex4(c)}  ${text}`);
    else if (failed.has(c)) lines.push(`  ${hex4(c)}  ${errorLine(failed.get(c)).trim()}`);
    else if (fb.tried === null) lines.push(`  ${hex4(c)}  (no text in ${file})`);
    else if (fb.onlyFile) lines.push(`  ${hex4(c)}  (no text in ${file}; it is the only ${fb.base} SGBD in the Ecu folder)`);
    else lines.push(`  ${hex4(c)}  (no text in ${[file, ...fb.tried].join(", ")})`);
  }
  return { lines: [...lines, ...badLines] };
}

/** The .prg names containing `name`, at most CANDIDATES_MAX. */
async function candidates(deps: FaultTextDeps, name: string): Promise<string[]> {
  const list = await deps.client.listEcus(name);
  const up = name.toUpperCase();
  return list.files
    .filter((f) => f.type.toLowerCase() === "prg" && f.name.toUpperCase().includes(up))
    .map((f) => f.name.replace(/\.prg$/i, ""))
    .slice(0, CANDIDATES_MAX);
}

/**
 * Looks up the texts. Every ECU name must pass the policy's shape check before anything is
 * sent; a refusal throws. A per-ECU error prints in that ECU's place and the others still print.
 */
export async function lookupFaultTexts(deps: FaultTextDeps, lookups: FaultTextLookup[]): Promise<string> {
  for (const l of lookups) deps.policy.checkShape(l.ecu);
  const out: string[] = [];
  for (const l of lookups) {
    const table: Table = l.info ? "IORTTEXTE" : "FORTTEXTE";
    const codes: number[] = [];
    const bad: string[] = [];
    for (const raw of l.codes) {
      const n = parseCode(raw);
      if (n === null) bad.push(raw);
      else if (!codes.includes(n)) codes.push(n);
    }
    if (out.length) out.push("");
    const s = await section(deps, l.ecu, codes, bad, table, null);
    out.push(...s.lines);
    if (s.failure === undefined || !isGroupOrUnknown(s.failure)) continue;
    let names: string[];
    try {
      names = await candidates(deps, l.ecu);
    } catch (e) {
      out.push(errorLine(e));
      continue;
    }
    if (names.length === 0) {
      out.push(`  no .prg file found for ${cleanText(l.ecu, 80)}`);
      continue;
    }
    for (const name of names) {
      out.push("");
      try {
        deps.policy.checkShape(name);
      } catch (e) {
        out.push(cleanText(name, 80), errorLine(e));
        continue;
      }
      out.push(...(await section(deps, name, codes, [], table, `candidate for ${cleanText(l.ecu, 80)}; the car picks the variant`)).lines);
    }
  }
  return out.join("\n");
}
