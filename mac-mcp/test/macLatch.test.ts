import { afterEach, describe, expect, it } from "vitest";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MacLatch, latchText, latchWhy, latchedRefusal, memoryLatchWarning, noPersistentLatchRefusal, requestLostLatchedSentence, LATCH_PROBE_BYTES, type LatchInfo, type MacLatchEvent } from "../src/macLatch.js";

/** policy/cases/golden/mac-latch.json (hand-written, S2): what the Mac writes, and what both engines say for it. */
interface Case {
  name: string;
  given: LatchInfo;
  text: string;
  message: string;
}
const golden = JSON.parse(readFileSync(new URL("../../policy/cases/golden/mac-latch.json", import.meta.url), "utf8")) as { cases: Case[] };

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

describe("the Mac's latch texts (S3)", () => {
  const UNLATCH = "ediabasd --config /c.json unlatch";
  const at = "2026-12-09T10:00:00Z";

  it("latchWhy words each latch as S3 says", () => {
    const l = (what: string, reason: string, o: Partial<LatchInfo> = {}) => ({ at, what, reason, ...o });
    expect(latchWhy(l("send", "service", { ecu: "NVE_65", job: "IDENT" }))).toBe("the frame gate refused a send (service) during NVE_65 IDENT");
    expect(latchWhy(l("line", "adapter", { ecu: "NVE_65", job: null }))).toBe("the frame gate refused a line (adapter)");
    expect(latchWhy(l("send", "not_recorded", { ecu: "NVE_65", job: "IDENT" }))).toBe(
      "the cable layer could not record a send, so it refused it (not_recorded) during NVE_65 IDENT",
    );
    expect(latchWhy(l("mac", "frame_refused"))).toBe("the engine's frame gate refused a telegram");
    expect(latchWhy(l("mac", "stuck_exit"))).toBe("the engine did not stop a job and exited");
    expect(latchWhy(l("mac", "request_lost"))).toBe("the engine stopped answering during a job");
    expect(latchWhy(l("mac", "no_record"))).toBe("the engine did not say what it sent for a job");
    expect(latchWhy(l("mac_check", "service", { concept: "010F", frame: "83 12 F1 14 FF FF 98" }))).toBe(
      "this Mac's own telegram check refused a frame the engine sent (83 12 F1 14 FF FF 98, concept 010F, service)",
    );
    expect(latchWhy(l("latch", "latch_file_unreadable"))).toBe("the latch file cannot be read");
    expect(latchWhy(l("other", "why\nnot"))).toBe("other (why not)");
  });

  it("latchedRefusal: the engine's latch, then the memory-only latch, then a written latch the engine no longer reads; null when none", () => {
    const dir = tempDir();
    const latch = latchAt(at);
    expect(latchedRefusal(null, latch, UNLATCH)).toBeNull();
    expect(latchedRefusal({ at, what: "mac", reason: "stuck_exit" }, latch, UNLATCH)).toBe(
      `The bridge is latched since ${at}: the engine did not stop a job and exited. Every job is refused until the owner runs "${UNLATCH}" in a terminal. ` +
        "Nothing was sent. Do not retry. Tell the user; only they can clear it. bridge_health shows the latch. Do not run it yourself.",
    );
    latch.set({ what: "mac", reason: "request_lost", ecu: null, job: null });
    expect(latchedRefusal(null, latch, UNLATCH)).toBe(
      `The bridge is latched since ${at}: the engine stopped answering during a job. The Mac could not write the latch (the engine reported no latch file), ` +
        "so it holds it until the MCP server restarts (restart Claude); the user should check the engine's state folder first. " +
        "Nothing was sent. Do not retry. Tell the user; only they can clear it. bridge_health shows the latch. Do not run it yourself.",
    );
    expect(latchedRefusal(null, latch, UNLATCH)).not.toContain(UNLATCH);
    void dir;
  });

  it("a written latch at a path the engine no longer reports holds while its file is there", () => {
    const dir = tempDir();
    const first = join(dir, "a", "latch.json");
    const latch = latchAt(at);
    latch.observe({ latchPath: first, latch: null });
    latch.set({ what: "mac", reason: "frame_refused", ecu: "NVE_65", job: "IDENT" });
    // Same path, the engine reports it: its own latch answers, not this.
    expect(latch.writtenElsewhere()).toBeNull();
    latch.observe({ latchPath: join(dir, "b", "latch.json"), latch: null });
    expect(latch.writtenElsewhere()?.path).toBe(first);
    expect(latchedRefusal(null, latch, UNLATCH)).toContain(`This Mac wrote that latch to ${first}, which is no longer the engine's latch file`);
    rmSync(first);
    expect(latch.writtenElsewhere()).toBeNull();
    expect(latchedRefusal(null, latch, UNLATCH)).toBeNull();
  });

  it("requestLostLatchedSentence and memoryLatchWarning: the unlatch form, or the memory form", () => {
    const dir = tempDir();
    const latch = latchAt(at);
    latch.observe({ latchPath: join(dir, "latch.json"), latch: null });
    expect(memoryLatchWarning(latch)).toBeNull();
    latch.set({ what: "mac", reason: "stuck_exit", ecu: null, job: null });
    expect(requestLostLatchedSentence(latch, UNLATCH)).toBe(`This Mac has latched the bridge: every job is refused until the owner runs "${UNLATCH}" in a terminal.`);

    const mem = latchAt(at);
    mem.set({ what: "mac", reason: "stuck_exit", ecu: null, job: null });
    expect(requestLostLatchedSentence(mem, UNLATCH)).toBe(
      "This Mac has latched the bridge. The Mac could not write the latch (the engine reported no latch file), " +
        "so it holds it until the MCP server restarts (restart Claude); the user should check the engine's state folder first.",
    );
    expect(memoryLatchWarning(mem)).toBe("WARNING: this Mac holds a latch in memory (the engine did not stop a job and exited); every job is refused until the MCP server restarts.");
  });

  it("noPersistentLatchRefusal: no path refuses; a missing folder is made 0700; a writable one passes", () => {
    expect(noPersistentLatchRefusal(null, "/c.json")).toMatch(/^The engine keeps its refusal latch only in memory/);
    expect(noPersistentLatchRefusal(undefined, "/c.json")).toMatch(/^The engine keeps its refusal latch only in memory/);
    const dir = tempDir();
    expect(noPersistentLatchRefusal(join(dir, "latch.json"), "/c.json")).toBeNull();
    const deep = join(dir, "x", "y");
    expect(noPersistentLatchRefusal(join(deep, "latch.json"), "/c.json")).toBeNull();
    expect(statSync(deep).mode & 0o777).toBe(0o700);
    expect(readdirSync(dir).sort()).toEqual(["x"]);
    expect(readdirSync(deep)).toEqual([]);
  });

  it("noPersistentLatchRefusal: a trial file the folder cannot hold refuses, and is removed", () => {
    const dir = tempDir();
    const made: string[] = [];
    const removed: string[] = [];
    const full = {
      mkdirSync: mkdirSync,
      writeFileSync(path: string, data: string, options: { flag: string; mode: number }): void {
        expect(data.length).toBe(LATCH_PROBE_BYTES);
        expect(options).toEqual({ flag: "wx", mode: 0o600 });
        writeFileSync(path, "", options);
        made.push(path);
        throw Object.assign(new Error("no space"), { code: "ENOSPC" });
      },
      unlinkSync(path: string): void {
        unlinkSync(path);
        removed.push(path);
      },
    };
    expect(noPersistentLatchRefusal(join(dir, "latch.json"), "/c.json", full)).toMatch(/cannot be written \(ENOSPC\)/);
    expect(removed).toEqual(made);
    expect(readdirSync(dir)).toEqual([]);
  });

  it("noPersistentLatchRefusal: a folder this user may read but not write refuses", () => {
    if (process.getuid?.() === 0) return;
    const dir = tempDir();
    chmodSync(dir, 0o500);
    try {
      expect(noPersistentLatchRefusal(join(dir, "latch.json"), "/c.json")).toMatch(/cannot be written \(EACCES\)/);
    } finally {
      chmodSync(dir, 0o700);
    }
    expect(readdirSync(dir)).toEqual([]);
  });
});
