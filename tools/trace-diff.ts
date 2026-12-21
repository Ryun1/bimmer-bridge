#!/usr/bin/env node
/**
 * Finds the first instruction two EdiabasLib-format job traces (IfhTrace 3) disagree on, as when
 * the .NET engine and the Zig interpreter run the same job (trace-lib.ts). Steps are the `>` and
 * `<` lines; they compare by phase, address and text, so a register that holds another value
 * after an instruction is found at that instruction. A trace that is a prefix of the other
 * differs at its end.
 *
 *   node tools/trace-diff.ts A.trc B.trc [--context N]
 *
 * On a difference it prints the N (default 5) steps before it, from A, then the differing step
 * of each side, each as FILE:LINE and the line as the trace has it. Exit 0 when the traces are
 * the same, 1 when they differ, 2 on a usage error or when a file cannot be read or holds no
 * instruction.
 */
import { readFileSync } from "node:fs";
import { firstDivergence, parseTrace, type TraceStep } from "./trace-lib.ts";

const USAGE = "usage: trace-diff.ts A.trc B.trc [--context N]";

function parseArgs(argv: string[]): { files: [string, string]; context: number } {
  const files: string[] = [];
  let context = 5;
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i] as string;
    if (k === "--context") {
      const x = argv[++i];
      const n = x === undefined ? Number.NaN : Number.parseInt(x, 10);
      if (!(n >= 0) || String(n) !== x) throw new Error(`--context needs a whole number, not ${x ?? "nothing"}`);
      context = n;
    } else if (k.startsWith("--")) throw new Error(`unknown argument ${k}`);
    else files.push(k);
  }
  if (files.length !== 2) throw new Error(USAGE);
  return { files: [files[0] as string, files[1] as string], context };
}

function load(file: string): TraceStep[] {
  const steps = parseTrace(readFileSync(file, "utf8"));
  if (steps.length === 0) throw new Error(`${file}: no instruction line (>XXXXXXXX: …); is it a trace written at IfhTrace 3?`);
  return steps;
}

const shown = (file: string, s: TraceStep) => `${file}:${s.line}  ${s.phase}${s.address}: ${s.text}`;

function main(): number {
  let a: TraceStep[];
  let b: TraceStep[];
  let args: ReturnType<typeof parseArgs>;
  try {
    args = parseArgs(process.argv.slice(2));
    a = load(args.files[0]);
    b = load(args.files[1]);
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    return 2;
  }
  const [fa, fb] = args.files;
  const d = firstDivergence(a, b);
  if (d === null) {
    console.log(`same: ${a.length} steps`);
    return 0;
  }
  console.log(`first difference at step ${d.index + 1} (A has ${a.length} steps, B ${b.length})`);
  for (const s of a.slice(Math.max(0, d.index - args.context), d.index)) console.log(`  ${shown(fa, s)}`);
  console.log(`A ${d.a ? shown(fa, d.a) : `${fa}: end of trace`}`);
  console.log(`B ${d.b ? shown(fb, d.b) : `${fb}: end of trace`}`);
  return 1;
}

process.exitCode = main();
