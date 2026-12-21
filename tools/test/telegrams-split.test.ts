// telegrams split: one file per session of a libkline recording (kline/src/recording.zig; an
// "open" event starts a session). Synthetic recordings in libkline's format; no car data.
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { recordingLines, splitSessions } from "../telegrams-lib.ts";
import { main } from "../telegrams.ts";

const open = (t: number) => `{"t_us":${t},"op":"open","path":"replay","v":2}`;
const purge = (t: number) => `{"t_us":${t},"op":"purge"}`;
const close = (t: number) => `{"t_us":${t},"op":"close"}`;
const send = (t: number, hex: string) => `{"t_us":${t},"op":"send","hex":"${hex}"}`;
const file = (lines: string[]) => lines.join("\n") + "\n";

describe("splitSessions", () => {
  it("splitSessions: three opens are three sessions, each starting at its open", () => {
    const a = [open(0), send(1, "8212F11A80A0"), close(2)];
    const b = [open(0), purge(1), close(2)];
    const c = [open(0), close(1)];
    expect(splitSessions([...a, ...b, ...c])).toEqual([a, b, c]);
  });

  it("splitSessions: a file with one open is one session, unchanged", () => {
    const one = [open(0), purge(1), send(2, "8212F11A80A0"), close(3)];
    expect(splitSessions(one)).toEqual([one]);
  });

  it("splitSessions: a line that is not JSON stays in its session", () => {
    const lines = [open(0), "not json", "", close(1), open(0), '{"t_us":1,"op":', close(2)];
    expect(splitSessions(lines)).toEqual([lines.slice(0, 4), lines.slice(4)]);
  });

  it("lines before the first open go with the first session; no open is one session; no lines, none", () => {
    expect(splitSessions([purge(0), open(1), close(2), open(0)])).toEqual([[purge(0), open(1), close(2)], [open(0)]]);
    expect(splitSessions([purge(0), close(1)])).toEqual([[purge(0), close(1)]]);
    expect(splitSessions([])).toEqual([]);
    // An "op" that only looks like open is not one.
    expect(splitSessions([open(0), '{"t_us":1,"op":"opened"}', '"open"'])).toHaveLength(1);
  });

  it("recordingLines drops only the piece after the last newline", () => {
    expect(recordingLines("")).toEqual([]);
    expect(recordingLines("a\nb\n")).toEqual(["a", "b"]);
    expect(recordingLines("a\n\nb")).toEqual(["a", "", "b"]);
  });
});

describe("split", () => {
  let dir: string;
  let log: string[];
  let err: string[];
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "telegrams-split-"));
    log = [];
    err = [];
    vi.spyOn(console, "log").mockImplementation((m: string) => void log.push(m));
    vi.spyOn(console, "error").mockImplementation((m: string) => void err.push(m));
  });
  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(dir, { recursive: true, force: true });
  });

  const input = (name: string, text: string) => {
    const p = join(dir, name);
    writeFileSync(p, text);
    return p;
  };

  it("split writes <stem>-s<N>.jsonl and reports the count", () => {
    const s1 = [open(0), send(1, "8212F11A80A0"), close(2)];
    const s2 = [open(0), purge(1), close(2)];
    const s3 = [open(0), close(1)];
    const many = input("kline-20261204T101500Z-42.jsonl", file([...s1, ...s2, ...s3]));
    const single = input("single.jsonl", file(s2));
    const noOpen = input("no-open.jsonl", file([purge(0), close(1)]));
    const empty = input("empty.jsonl", "");
    const out = join(dir, "out");

    expect(main(["split", many, single, noOpen, empty, "--out", out])).toBe(0);
    expect(log).toEqual([`${many}: 3 sessions`, `${single}: 1 sessions`, `${noOpen}: 1 sessions`, `${empty}: 0 sessions`]);
    expect(readdirSync(out).sort()).toEqual([
      "kline-20261204T101500Z-42-s1.jsonl",
      "kline-20261204T101500Z-42-s2.jsonl",
      "kline-20261204T101500Z-42-s3.jsonl",
      "no-open-s1.jsonl",
      "single-s1.jsonl",
    ]);
    expect(readFileSync(join(out, "kline-20261204T101500Z-42-s2.jsonl"), "utf8")).toBe(file(s2));
    expect(readFileSync(join(out, "single-s1.jsonl"), "utf8")).toBe(file(s2));
    // The inputs are never changed.
    expect(readFileSync(many, "utf8")).toBe(file([...s1, ...s2, ...s3]));
    expect(readFileSync(empty, "utf8")).toBe("");
  });

  it("an output that exists, or two inputs with one stem, writes nothing and exits 1", () => {
    const out = join(dir, "out");
    mkdirSync(out);
    writeFileSync(join(out, "a-s2.jsonl"), "kept\n");
    const a = input("a.jsonl", file([open(0), open(1)]));
    expect(main(["split", a, "--out", out])).toBe(1);
    expect(err.join("\n")).toContain("a-s2.jsonl exists: nothing written");
    expect(readdirSync(out)).toEqual(["a-s2.jsonl"]);
    expect(readFileSync(join(out, "a-s2.jsonl"), "utf8")).toBe("kept\n");

    mkdirSync(join(dir, "other"));
    const b = join(dir, "other", "b.jsonl");
    writeFileSync(b, file([open(0)]));
    expect(main(["split", input("b.jsonl", file([open(0)])), b, "--out", join(dir, "out2")])).toBe(1);
    expect(err.join("\n")).toContain("would both write b-s<N>.jsonl");
  });

  it("CRLF lines round-trip; a last line with no newline gains one; a missing input writes nothing", () => {
    const crlf = input("crlf.jsonl", `${open(0)}\r\n${close(1)}\r\n${open(0)}\r\n`);
    const noNewline = input("tail.jsonl", `${open(0)}\n${close(1)}`);
    const out = join(dir, "out");
    expect(main(["split", crlf, noNewline, "--out", out])).toBe(0);
    expect(readFileSync(join(out, "crlf-s1.jsonl"), "utf8")).toBe(`${open(0)}\r\n${close(1)}\r\n`);
    expect(readFileSync(join(out, "crlf-s2.jsonl"), "utf8")).toBe(`${open(0)}\r\n`);
    expect(readFileSync(join(out, "tail-s1.jsonl"), "utf8")).toBe(`${open(0)}\n${close(1)}\n`);

    expect(main(["split", input("x.jsonl", file([open(0)])), join(dir, "missing.jsonl"), "--out", join(dir, "out3")])).toBe(1);
    expect(err.join("\n")).toContain("missing.jsonl");
    expect(readdirSync(dir)).not.toContain("out3");
  });

  it("a write that fails is one plain error line and exit 1; what was written is removed", () => {
    // Final review C, Minor 3: --out names a file, so the folder cannot be made.
    const a = input("a.jsonl", file([open(0), open(1)]));
    const notADir = input("not-a-dir", "x\n");
    expect(main(["split", a, "--out", notADir])).toBe(1);
    expect(err).toHaveLength(1);
    expect(err[0]).toMatch(/^telegrams: .*: nothing written$/);
    expect(readFileSync(notADir, "utf8")).toBe("x\n");
    expect(readdirSync(dir).sort()).toEqual(["a.jsonl", "not-a-dir"]);
  });

  it("split without --out DIR or without a file is a usage error", () => {
    const a = input("a.jsonl", file([open(0)]));
    for (const argv of [["split", a], ["split", "--out", join(dir, "o")], ["split", a, "--out"], ["split", a, "--out", "--out"]]) {
      expect(main(argv)).toBe(2);
    }
    expect(readdirSync(dir)).toEqual(["a.jsonl"]);
  });
});
