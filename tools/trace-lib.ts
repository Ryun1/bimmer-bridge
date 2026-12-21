/**
 * For tools/trace-diff.ts and tools/trace-opcodes.ts: reads EdiabasLib's job trace at IfhTrace 3
 * (pure functions). Before each instruction it writes `>XXXXXXXX: mnemonic arg0, arg1` (the
 * instruction's address, then GetOpText), after it `<XXXXXXXX: …` with the next address and the
 * arguments as they are now (EdiabasNet.cs, the OpFunc call in the job loop); every other line
 * (Date, executeJob, SetError, …) is not an instruction.
 */

export interface TraceStep {
  /** 1-based line number in the file. */
  line: number;
  phase: ">" | "<";
  address: string;
  /** What follows "XXXXXXXX: ". */
  text: string;
}

const STEP = /^([<>])([0-9A-F]{8}): (.*)$/;

/** The instruction lines of a trace, in order. A BOM and CRLF line ends are allowed. */
export function parseTrace(text: string): TraceStep[] {
  const steps: TraceStep[] = [];
  const lines = text.replace(/^﻿/, "").split("\n");
  for (let i = 0; i < lines.length; i++) {
    const m = STEP.exec((lines[i] as string).replace(/\r$/, ""));
    if (m) steps.push({ line: i + 1, phase: m[1] as ">" | "<", address: m[2] as string, text: m[3] as string });
  }
  return steps;
}

const sameStep = (a: TraceStep, b: TraceStep) => a.phase === b.phase && a.address === b.address && a.text === b.text;

/**
 * The first index where the steps differ by phase, address or text (not line number), with each
 * side's step there; a side that has ended has none there. Null when the traces are the same.
 */
export function firstDivergence(a: TraceStep[], b: TraceStep[]): { index: number; a?: TraceStep; b?: TraceStep } | null {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    if (!sameStep(a[i] as TraceStep, b[i] as TraceStep)) return { index: i, a: a[i], b: b[i] };
  }
  if (a.length === b.length) return null;
  return { index: n, a: a[n], b: b[n] };
}

/** How often each mnemonic ran: the ">" steps, the mnemonic being the text's first word; in the
 * order first seen. */
export function opcodeCounts(steps: TraceStep[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const s of steps) {
    if (s.phase !== ">") continue;
    const mnemonic = s.text.split(" ", 1)[0] as string;
    counts.set(mnemonic, (counts.get(mnemonic) ?? 0) + 1);
  }
  return counts;
}

/** The implemented opcodes of the table that never ran, in table order. */
export function neverExecuted(counts: Map<string, number>, table: { mnemonic: string; implemented: boolean }[]): string[] {
  return table.filter((op) => op.implemented && !counts.has(op.mnemonic)).map((op) => op.mnemonic);
}
