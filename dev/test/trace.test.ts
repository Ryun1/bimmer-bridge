import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { firstDivergence, neverExecuted, opcodeCounts, parseTrace, type TraceStep } from "../trace-lib.ts";

const DEV = new URL("..", import.meta.url).pathname;

const step = (phase: ">" | "<", address: string, text: string, line = 0): TraceStep => ({ line, phase, address, text });

/** before and after lines of n instructions, `move S1, #0x0<i>` at 0x10 * i. */
const trace = (texts: string[]): string =>
  texts.map((t, i) => `>${(i * 16).toString(16).toUpperCase().padStart(8, "0")}: ${t}\n<${(i * 16 + 6).toString(16).toUpperCase().padStart(8, "0")}: ${t}\n`).join("");

describe("parseTrace", () => {
  it("reads only instruction lines, with or without a BOM and CRLF", () => {
    const text = "﻿Date: x\r\n>00000A10: move S1, #0x05\r\n<00000A16: move S1, #0x05\r\nexecuteJob ok\r\n";
    const steps = parseTrace(text);
    expect(steps).toHaveLength(2);
    expect(steps[0]).toEqual({ line: 2, phase: ">", address: "00000A10", text: "move S1, #0x05" });
    expect(steps[1]).toEqual({ line: 3, phase: "<", address: "00000A16", text: "move S1, #0x05" });
    expect(parseTrace(text.replace(/^﻿/, "").replace(/\r\n/g, "\n"))).toEqual(steps);
    // a real line of an IfhTrace 3 trace (coverage run, cmd_test1.prg)
    expect(parseTrace('executeInitJob ok\n>000000DB: shmget S0: { }, #"ID"\n')).toEqual([
      { line: 2, phase: ">", address: "000000DB", text: 'shmget S0: { }, #"ID"' },
    ]);
  });
});

describe("firstDivergence", () => {
  it("two equal traces have no divergence", () => {
    const t = parseTrace(trace(["move S1, #0x05", "clear S1", "eoj"]));
    expect(firstDivergence(t, parseTrace(trace(["move S1, #0x05", "clear S1", "eoj"])))).toBeNull();
  });

  it("names the first step that differs, by register text", () => {
    const a = parseTrace(trace(["move S1, #0x05", "move B0, #0x01", "eoj"]));
    const b = parseTrace(trace(["move S1, #0x05", "move B1, #0x01", "eoj"]));
    const d = firstDivergence(a, b);
    expect(d).toEqual({ index: 2, a: a[2], b: b[2] });
  });

  it("does not compare line numbers", () => {
    const a = [step(">", "00000000", "eoj", 1)];
    expect(firstDivergence(a, [step(">", "00000000", "eoj", 7)])).toBeNull();
    expect(firstDivergence(a, [step("<", "00000000", "eoj", 1)])).toEqual({ index: 0, a: a[0], b: step("<", "00000000", "eoj", 1) });
    expect(firstDivergence(a, [step(">", "00000001", "eoj", 1)])?.index).toBe(0);
  });

  it("a trace that is a prefix of the other diverges at its end", () => {
    const a = parseTrace(trace(["move S1, #0x05", "eoj"]));
    const b = parseTrace(trace(["move S1, #0x05"]));
    expect(firstDivergence(a, b)).toEqual({ index: 2, a: a[2], b: undefined });
    expect(firstDivergence(b, a)).toEqual({ index: 2, a: undefined, b: a[2] });
  });
});

describe("opcodeCounts and neverExecuted", () => {
  it("counts opcodes from the before lines only", () => {
    const counts = opcodeCounts(parseTrace(trace(["move S1, #0x05", "move B0, #0x01", "eoj"])));
    expect([...counts]).toEqual([
      ["move", 2],
      ["eoj", 1],
    ]);
    expect(opcodeCounts([step("<", "00000000", "clear S1")]).size).toBe(0);
  });

  it("lists implemented opcodes that never ran, not the unimplemented ones", () => {
    const table = [
      { mnemonic: "move", implemented: true },
      { mnemonic: "clear", implemented: true },
      { mnemonic: "ergy", implemented: false },
      { mnemonic: "eoj", implemented: true },
    ];
    expect(neverExecuted(new Map([["move", 3]]), table)).toEqual(["clear", "eoj"]);
  });
});

describe("the CLIs", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "trace-test-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  const write = (name: string, text: string) => {
    const p = join(dir, name);
    writeFileSync(p, text);
    return p;
  };
  const run = (tool: string, args: string[]) => spawnSync(process.execPath, [join(DEV, tool), ...args], { encoding: "utf8" });

  it("trace-diff exits 2 when a file holds no instruction", () => {
    const good = write("good.trc", trace(["eoj"]));
    const empty = write("empty.trc", "");
    const text = write("text.trc", "Date: x\nexecuteJob ok\n");
    for (const bad of [empty, text]) {
      const r = run("trace-diff.ts", [good, bad]);
      expect(r.status).toBe(2);
      expect(r.stderr).toContain(bad);
      expect(run("trace-diff.ts", [bad, good]).status).toBe(2);
    }
    expect(run("trace-diff.ts", [good, join(dir, "missing.trc")]).status).toBe(2);
    expect(run("trace-diff.ts", [good]).status).toBe(2);
  });

  it("trace-diff exits 0 on two equal traces", () => {
    const a = write("a.trc", trace(["move S1, #0x05", "eoj"]));
    const b = write("b.trc", `Date: y\r\n${trace(["move S1, #0x05", "eoj"])}`);
    const r = run("trace-diff.ts", [a, b]);
    expect(r.status).toBe(0);
  });

  it("trace-diff exits 1 and prints both steps with line numbers", () => {
    const a = write("a.trc", trace(["move S1, #0x05", "move B0, #0x01", "clear S1", "eoj"]));
    const b = write("b.trc", `Date: y\n${trace(["move S1, #0x05", "move B0, #0x01", "clear S2", "eoj"])}`);
    const r = run("trace-diff.ts", [a, b, "--context", "2"]);
    expect(r.status).toBe(1);
    const lines = r.stdout.split("\n");
    // the two steps before the differing one, from A, then the differing step of each side
    expect(r.stdout).toContain(">00000010: move B0, #0x01");
    expect(r.stdout).toContain("<00000016: move B0, #0x01");
    expect(r.stdout).not.toContain("move S1");
    expect(lines.some((l) => l.includes(`${a}:5`) && l.includes(">00000020: clear S1"))).toBe(true);
    expect(lines.some((l) => l.includes(`${b}:6`) && l.includes(">00000020: clear S2"))).toBe(true);
  });

  it("trace-diff names the end of the shorter trace", () => {
    const a = write("a.trc", trace(["move S1, #0x05", "eoj"]));
    const b = write("b.trc", trace(["move S1, #0x05"]));
    const r = run("trace-diff.ts", [a, b]);
    expect(r.status).toBe(1);
    expect(r.stdout).toContain(">00000010: eoj");
    expect(r.stdout).toMatch(/end of trace/);
  });

  it("trace-opcodes prints counts and the implemented opcodes never executed, and --json one object", () => {
    const table = write(
      "opcodes.json",
      JSON.stringify([
        { code: "00", mnemonic: "move", implemented: true },
        { code: "01", mnemonic: "clear", implemented: true },
        { code: "02", mnemonic: "ergy", implemented: false },
        { code: "1D", mnemonic: "eoj", implemented: true },
      ]),
    );
    const t1 = write("1.trc", trace(["move S1, #0x05", "eoj"]));
    const t2 = write("2.trc", trace(["move B0, #0x01", "eoj"]));
    const r = run("trace-opcodes.ts", ["--table", table, t1, t2]);
    expect(r.status).toBe(0);
    expect(r.stdout).toMatch(/move\s+2/);
    expect(r.stdout).toMatch(/eoj\s+2/);
    expect(r.stdout).toMatch(/never executed.*\n\s*clear\s*$/m);

    const j = run("trace-opcodes.ts", ["--table", table, "--json", t1, t2]);
    expect(j.status).toBe(0);
    expect(JSON.parse(j.stdout)).toEqual({
      traces: 2,
      steps: 4,
      counts: { move: 2, eoj: 2 },
      distinct: 2,
      neverExecuted: ["clear"],
      notInTable: [],
    });
  });

  it("trace-opcodes reports a mnemonic that is not in the table", () => {
    const table = write("opcodes.json", JSON.stringify([{ code: "1D", mnemonic: "eoj", implemented: true }]));
    const t = write("1.trc", trace(["bogus S1", "eoj"]));
    const j = run("trace-opcodes.ts", ["--table", table, "--json", t]);
    expect(j.status).toBe(0);
    expect((JSON.parse(j.stdout) as { notInTable: string[] }).notInTable).toEqual(["bogus"]);
    expect(run("trace-opcodes.ts", ["--table", table, t]).stdout).toMatch(/not in the table.*bogus/s);
  });

  it("trace-opcodes counts a trace with no instruction (a job that failed to start), but exits 2 when none has one", () => {
    const table = write("opcodes.json", JSON.stringify([{ code: "1D", mnemonic: "eoj", implemented: true }]));
    const good = write("1.trc", trace(["eoj"]));
    const empty = write("e.trc", "executeJob('cmd_test1.prg'): 'MISSING' ''\nSetError: EDIABAS_SYS_0008\n");
    const j = run("trace-opcodes.ts", ["--table", table, "--json", good, empty]);
    expect(j.status).toBe(0);
    expect(JSON.parse(j.stdout)).toMatchObject({ traces: 2, steps: 1, counts: { eoj: 1 } });
    expect(run("trace-opcodes.ts", ["--table", table, empty]).status).toBe(2);
    expect(run("trace-opcodes.ts", ["--table", table, join(dir, "missing.trc")]).status).toBe(2);
    expect(run("trace-opcodes.ts", [good]).status).toBe(2);
    expect(run("trace-opcodes.ts", ["--table", table]).status).toBe(2);
    expect(run("trace-opcodes.ts", ["--table", write("bad.json", "{}"), good]).status).toBe(2);
  });
});
