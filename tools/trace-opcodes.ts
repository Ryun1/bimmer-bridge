#!/usr/bin/env node
/**
 * Counts the opcodes a set of EdiabasLib-format job traces (IfhTrace 3) executed, and lists the
 * implemented opcodes of the table (policy/cases/golden/opcodes.json) that never ran (trace-lib.ts). A
 * mnemonic that ran but is not in the table is listed too: it means a trace line was read wrong
 * or the table is incomplete.
 *
 *   node tools/trace-opcodes.ts --table policy/cases/golden/opcodes.json [--json] TRACE...
 *
 * Text: one line per mnemonic with its count, most frequent first; then the implemented opcodes
 * never executed, in table order; then any mnemonic not in the table. --json: one object,
 *   { traces: number of files, steps: instructions executed (">" lines),
 *     counts: { mnemonic: times executed }, most frequent first, distinct: number of mnemonics,
 *     neverExecuted: [implemented mnemonics never executed, in table order],
 *     notInTable: [mnemonics executed that the table does not have] }.
 * A trace with no instruction (a job that failed before its first) counts as a trace. Exit 0;
 * 2 on a usage error, a file that cannot be read, a table that is not a list of
 * { mnemonic, implemented }, or when no trace holds any instruction.
 */
import { readFileSync } from "node:fs";
import { neverExecuted, opcodeCounts, parseTrace } from "./trace-lib.ts";

const USAGE = "usage: trace-opcodes.ts --table policy/cases/golden/opcodes.json [--json] TRACE...";

interface Args {
  table: string;
  json: boolean;
  traces: string[];
}

function parseArgs(argv: string[]): Args {
  const traces: string[] = [];
  let table: string | undefined;
  let json = false;
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i] as string;
    if (k === "--table") {
      table = argv[++i];
      if (table === undefined) throw new Error("--table needs a value");
    } else if (k === "--json") json = true;
    else if (k.startsWith("--")) throw new Error(`unknown argument ${k}`);
    else traces.push(k);
  }
  if (table === undefined || traces.length === 0) throw new Error(USAGE);
  return { table, json, traces };
}

type Table = { mnemonic: string; implemented: boolean }[];

function readTable(file: string): Table {
  const t: unknown = JSON.parse(readFileSync(file, "utf8"));
  const ok = Array.isArray(t) && t.every((op) => typeof op?.mnemonic === "string" && typeof op?.implemented === "boolean");
  if (!ok) throw new Error(`${file}: not a list of { mnemonic, implemented }`);
  return t as Table;
}

function main(): number {
  let args: Args;
  let table: Table;
  const counts = new Map<string, number>();
  let steps = 0;
  try {
    args = parseArgs(process.argv.slice(2));
    table = readTable(args.table);
    for (const file of args.traces) {
      for (const [m, n] of opcodeCounts(parseTrace(readFileSync(file, "utf8")))) {
        counts.set(m, (counts.get(m) ?? 0) + n);
        steps += n;
      }
    }
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    return 2;
  }
  if (steps === 0) {
    console.error("no trace holds an instruction line (>XXXXXXXX: …); were they written at IfhTrace 3?");
    return 2;
  }
  const sorted = [...counts].sort((x, y) => y[1] - x[1] || (x[0] < y[0] ? -1 : 1));
  const known = new Set(table.map((op) => op.mnemonic));
  const never = neverExecuted(counts, table);
  const notInTable = sorted.map(([m]) => m).filter((m) => !known.has(m));
  if (args.json) {
    const out = { traces: args.traces.length, steps, counts: Object.fromEntries(sorted), distinct: counts.size, neverExecuted: never, notInTable };
    console.log(JSON.stringify(out, null, 2));
    return 0;
  }
  console.log(`${args.traces.length} traces, ${steps} instructions, ${counts.size} distinct opcodes`);
  for (const [m, n] of sorted) console.log(`  ${m.padEnd(10)} ${n}`);
  const implemented = table.filter((op) => op.implemented).length;
  console.log(`implemented opcodes never executed (${never.length} of ${implemented}):`);
  for (const m of never) console.log(`  ${m}`);
  if (notInTable.length > 0) console.log(`executed but not in the table: ${notInTable.join(", ")}`);
  return 0;
}

process.exitCode = main();
