import { afterEach, describe, expect, it } from "vitest";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MacLatch, latchText, type LatchInfo, type MacLatchEvent } from "../src/macLatch.js";

/** dev/golden/mac-latch.json (hand-written, S2): what the Mac writes, and what both engines say for it. */
interface Case {
  name: string;
  given: LatchInfo;
  text: string;
  message: string;
}
const golden = JSON.parse(readFileSync(new URL("../../dev/golden/mac-latch.json", import.meta.url), "utf8")) as { cases: Case[] };

function bytesOf(hex: string): Uint8Array {
  return Uint8Array.from(hex === "" ? [] : hex.split(" ").map((h) => parseInt(h, 16)));
}

/** The event that gives the case's latch. */
function eventOf(g: LatchInfo): MacLatchEvent {
  if (g.what === "mac_check") {
    return { what: "mac_check", reason: g.reason, ecu: g.ecu, job: g.job, concept: parseInt(g.concept!, 16), frame: bytesOf(g.frame) };
  }
  return { what: "mac", reason: g.reason as "stuck_exit", ecu: g.ecu, job: g.job };
}

const dirs: string[] = [];
function tempDir(): string {
  const d = mkdtempSync(join(tmpdir(), "mac-latch-"));
  dirs.push(d);
  return d;
}
afterEach(() => {
  for (const d of dirs.splice(0)) {
    chmodSync(d, 0o700);
    for (const e of readdirSync(d, { recursive: true, withFileTypes: true })) if (e.isDirectory()) chmodSync(join(e.parentPath, e.name), 0o700);
    rmSync(d, { recursive: true, force: true });
  }
});

function latchAt(atIso: string, logs: string[] = []): MacLatch {
  return new MacLatch({ now: () => Date.parse(atIso), log: (m) => logs.push(m) });
}

/** The names in `dir`, the dot-files (a temp file) included. */
function names(dir: string): string[] {
  return readdirSync(dir).sort();
}

describe("MacLatch", () => {
  it("latchText is each golden case's text, byte for byte", () => {
    expect(golden.cases).toHaveLength(3);
    for (const c of golden.cases) expect(latchText(c.given), c.name).toBe(c.text);
  });

  it("set writes each golden case's text at the observed latchPath, mode 0600, in a folder it makes 0700, and leaves no temp file", () => {
    for (const c of golden.cases) {
      const state = join(tempDir(), "a", "state");
      const path = join(state, "latch.json");
      const latch = latchAt(c.given.at);
      latch.observe({ latchPath: path, latch: null });
      latch.set(eventOf(c.given));
      expect(readFileSync(path, "utf8"), c.name).toBe(c.text);
      expect(statSync(path).mode & 0o777).toBe(0o600);
      expect(statSync(state).mode & 0o777).toBe(0o700);
      expect(names(state)).toEqual(["latch.json"]);
      expect(latch.memoryOnly()).toBeNull();
    }
  });

  it("a frame longer than 64 bytes is written as its first 64, with its whole length", () => {
    const path = join(tempDir(), "latch.json");
    const latch = latchAt("2026-12-09T10:00:00.789Z");
    latch.observe({ latchPath: path, latch: null });
    latch.set({ what: "mac_check", reason: "malformed", ecu: null, job: null, concept: 0x6, frame: new Uint8Array(70).fill(0xab) });
    const info = JSON.parse(readFileSync(path, "utf8")) as LatchInfo;
    expect(info.at).toBe("2026-12-09T10:00:00Z");
    expect(info.concept).toBe("0006");
    expect(info.frame).toBe(Array(64).fill("AB").join(" "));
    expect(info.frameLength).toBe(70);
  });

  it("a second set does not replace the first latch", () => {
    const [first, second] = golden.cases;
    const dir = tempDir();
    const path = join(dir, "latch.json");
    const latch = latchAt(first!.given.at);
    latch.observe({ latchPath: path, latch: null });
    latch.set(eventOf(first!.given));
    latch.set(eventOf(second!.given));
    expect(readFileSync(path, "utf8")).toBe(first!.text);
    expect(names(dir)).toEqual(["latch.json"]);
    expect(latch.memoryOnly()).toBeNull();
  });

  it("an engine's latch already there is not replaced", () => {
    const dir = tempDir();
    const path = join(dir, "latch.json");
    const engines = '{\n  "at": "2026-11-30T21:05:09Z"\n}';
    writeFileSync(path, engines);
    const latch = latchAt(golden.cases[0]!.given.at);
    latch.observe({ latchPath: path, latch: { at: "2026-11-30T21:05:09Z" } });
    latch.set(eventOf(golden.cases[0]!.given));
    expect(readFileSync(path, "utf8")).toBe(engines);
    expect(names(dir)).toEqual(["latch.json"]);
    expect(latch.memoryOnly()).toBeNull();
  });

  it("a dangling symlink at the path is no latch to the engines, so the latch is kept in memory", () => {
    const dir = tempDir();
    const path = join(dir, "latch.json");
    symlinkSync("missing", path);
    const c = golden.cases[0]!;
    const latch = latchAt(c.given.at);
    latch.observe({ latchPath: path, latch: null });
    latch.set(eventOf(c.given));
    expect(latch.memoryOnly()).toEqual({ info: c.given, path, error: "EEXIST" });
    expect(names(dir)).toEqual(["latch.json"]); // the link alone: nothing replaced, no temp left
  });

  it("a temp name already taken is not removed: the Mac deletes only what it made", () => {
    const dir = tempDir();
    const path = join(dir, "latch.json");
    const removed: string[] = [];
    const c = golden.cases[0]!;
    const latch = new MacLatch({
      now: () => Date.parse(c.given.at),
      log: () => {},
      fs: {
        mkdirSync,
        statSync,
        linkSync: () => {},
        unlinkSync: (p) => void removed.push(p),
        writeFileSync: () => {
          throw Object.assign(new Error("EEXIST: file already exists"), { code: "EEXIST" });
        },
      },
    });
    latch.observe({ latchPath: path, latch: null });
    latch.set(eventOf(c.given));
    expect(removed).toEqual([]);
    expect(latch.memoryOnly()).toEqual({ info: c.given, path, error: "EEXIST" });
  });

  it("a folder it cannot write keeps the latch in memory, naming the path and the error", () => {
    if (process.getuid?.() === 0) return; // root writes any folder
    const dir = tempDir();
    const path = join(dir, "latch.json");
    chmodSync(dir, 0o500);
    const logs: string[] = [];
    const c = golden.cases[0]!;
    const latch = latchAt(c.given.at, logs);
    latch.observe({ latchPath: path, latch: null });
    latch.set(eventOf(c.given));
    chmodSync(dir, 0o700);
    expect(names(dir)).toEqual([]);
    expect(latch.memoryOnly()).toEqual({ info: c.given, path, error: "EACCES" });
    expect(logs.join("\n")).toContain(path);

    // The first refusal is the one kept.
    latch.set(eventOf(golden.cases[1]!.given));
    expect(latch.memoryOnly()!.info).toEqual(c.given);
  });

  it("with no latchPath observed yet, or a null one, the latch is kept in memory", () => {
    const c = golden.cases[1]!;
    const none = latchAt(c.given.at);
    none.set(eventOf(c.given));
    expect(none.memoryOnly()).toEqual({ info: c.given, path: null, error: "no latch file" });

    const nullPath = latchAt(c.given.at);
    nullPath.observe({ latchPath: null, latch: null });
    nullPath.set(eventOf(c.given));
    expect(nullPath.memoryOnly()).toEqual({ info: c.given, path: null, error: "no latch file" });
  });

  it("observe with no latch never clears a latch held only in memory (it holds until the server restarts)", () => {
    const c = golden.cases[0]!;
    const latch = latchAt(c.given.at);
    latch.set(eventOf(c.given));
    const path = join(tempDir(), "latch.json");
    latch.observe({ latchPath: path, latch: null });
    latch.observe({ latchPath: path, latch: null });
    expect(latch.memoryOnly()).toEqual({ info: c.given, path: null, error: "no latch file" });
    // Nor is a later refusal written over it: the first is kept.
    latch.set(eventOf(golden.cases[1]!.given));
    expect(latch.memoryOnly()!.info).toEqual(c.given);
    expect(names(join(path, ".."))).toEqual([]);
  });

  it("observe with no latch at the path it wrote forgets the latch it wrote (the owner ran unlatch)", () => {
    const [first, second] = golden.cases;
    const dir = tempDir();
    const path = join(dir, "latch.json");
    const logs: string[] = [];
    const latch = latchAt(first!.given.at, logs);
    latch.observe({ latchPath: path, latch: null });
    latch.set(eventOf(first!.given));
    expect(logs.filter((l) => l.includes("cleared"))).toEqual([]);

    // The engine still reports it: nothing is forgotten.
    latch.observe({ latchPath: path, latch: first!.given });
    expect(logs.filter((l) => l.includes("cleared"))).toEqual([]);

    // Unlatched (the file removed): the record goes, once, and no memory latch is left.
    rmSync(path);
    latch.observe({ latchPath: path, latch: null });
    latch.observe({ latchPath: path, latch: null });
    expect(logs.filter((l) => l.includes("cleared"))).toHaveLength(1);
    expect(latch.memoryOnly()).toBeNull();

    // A later refusal is written again.
    latch.set(eventOf(second!.given));
    expect(readFileSync(path, "utf8")).toBe(latchText({ ...second!.given, at: first!.given.at }));
    expect(names(dir)).toEqual(["latch.json"]);
  });

  it("a failed link removes its temp file and keeps the latch in memory", () => {
    const dir = tempDir();
    const path = join(dir, "latch.json");
    const c = golden.cases[2]!;
    const latch = new MacLatch({
      now: () => Date.parse(c.given.at),
      log: () => {},
      fs: {
        mkdirSync,
        writeFileSync,
        unlinkSync,
        statSync,
        linkSync: () => {
          throw Object.assign(new Error("EIO: i/o error"), { code: "EIO" });
        },
      },
    });
    latch.observe({ latchPath: path, latch: null });
    latch.set(eventOf(c.given));
    expect(names(dir)).toEqual([]);
    expect(latch.memoryOnly()).toEqual({ info: c.given, path, error: "EIO" });
  });
});
