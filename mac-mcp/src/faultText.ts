/**
 * ediabas_fault_text: fault (FORTTEXTE) and info (IORTTEXTE) location texts read from the SGBD
 * files, several modules in one call. A desk lookup: the agent reads the .prg, nothing is sent
 * to the car.
 */

import type { AgentClient, FileTable } from "./agentClient.js";
import { BridgeError, cleanText, errorText, toBridgeError } from "./errors.js";
import type { PolicyGuard } from "./policy.js";

/** At most this many .prg files are tried for a group or unknown name. */
const CANDIDATES_MAX = 3;

export interface FaultTextDeps {
  client: Pick<AgentClient, "describeFileTable" | "listEcus">;
  policy: Pick<PolicyGuard, "checkShape">;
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
  if (!(e instanceof BridgeError)) return false;
  if (e.code === "ecu_not_found") return true;
  const d = e.details;
  return e.code === "sgbd_unreadable" && typeof d === "object" && d !== null && (d as { reason?: unknown }).reason === "group_file";
}

type Table = "FORTTEXTE" | "IORTTEXTE";

/** One module's section: header and a line per code, or the error in place of the lines. */
async function section(deps: FaultTextDeps, ecu: string, codes: number[], bad: string[], table: Table, label: string | null): Promise<{ lines: string[]; failure?: unknown }> {
  const badLines = bad.map((b) => `  ${cleanText(b, 20)}  (not a hex fault code: 1 to 4 hex digits, e.g. 944E or 0x944E)`);
  const head = (file: string): string =>
    `${file}, ${table} (read from the SGBD file in the VM; nothing sent to the car${label ? `; ${label}` : ""}):`;
  if (codes.length === 0) return { lines: [`${cleanText(ecu, 80)}`, ...badLines] };
  let first: FileTable;
  try {
    first = await deps.client.describeFileTable({ ecu, table });
  } catch (e) {
    return { lines: [cleanText(ecu, 80), errorLine(e), ...badLines], failure: e };
  }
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
  const file = cleanText(first.file, 80);
  const lines = [head(file)];
  for (const c of codes) {
    const text = found.get(c);
    if (text !== undefined) lines.push(`  ${hex4(c)}  ${text}`);
    else if (failed.has(c)) lines.push(`  ${hex4(c)}  ${errorLine(failed.get(c)).trim()}`);
    else lines.push(`  ${hex4(c)}  (no text in ${file})`);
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
