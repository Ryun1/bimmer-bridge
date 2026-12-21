import { mkdtempSync, readdirSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { RESUME_WINDOW_MS, SweepStore, decide, isResumable, type SweepState } from "../src/sweepState.js";

const NOW = Date.parse("2026-12-02T12:00:00Z");
const mod = (ecu: string) => ({ ecu, why: [] as string[] });
const stored = (over: Partial<SweepState> = {}): SweepState => ({
  startedAt: new Date(NOW - 3_600_000).toISOString(),
  list: [mod("DME"), mod("EGS")],
  sessions: ["s1"],
  done: { DME: { at: "x", outcome: "read" }, EGS: { at: "x", outcome: "silent" } },
  previousSilent: [],
  ...over,
});

describe("decide", () => {
  it("starts new when nothing is stored", () => {
    const d = decide(null, [mod("DME")], NOW, false);
    expect(d.kind).toBe("new");
    if (d.kind !== "new") return;
    expect(d.state).toEqual({ startedAt: new Date(NOW).toISOString(), list: [mod("DME")], sessions: [], done: {}, previousSilent: [], orderSource: null });
  });
  it("resumes within 12 h with the same list", () => {
    const s = stored();
    const d = decide(s, [mod("egs"), mod("dme")], NOW, false);
    expect(d).toEqual({ kind: "resume", state: s });
  });
  it("starts new after 12 h, carrying previousSilent", () => {
    const d = decide(stored({ startedAt: new Date(NOW - RESUME_WINDOW_MS - 1).toISOString() }), [mod("DME")], NOW, false);
    expect(d.kind === "new" && d.state.previousSilent).toEqual(["EGS"]);
    expect(d.kind === "new" && d.state.done).toEqual({});
  });
  it("starts new when the stored sweep is done", () => {
    const d = decide(stored({ stopped: { at: "x", reason: "done", final: true } }), [mod("DME")], NOW, false);
    expect(d.kind === "new" && d.state.previousSilent).toEqual(["EGS"]);
  });
  it("a final stop (not done) is not resumed or replaced without restart, at any age and with no list", () => {
    const s = stored({ stopped: { at: "x", reason: "job_timeout", final: true } });
    expect(decide(s, [mod("DME"), mod("EGS")], NOW, false)).toEqual({ kind: "final", state: s });
    expect(decide(s, [mod("X")], NOW, false)).toEqual({ kind: "final", state: s });
    expect(decide(s, null, NOW, false)).toEqual({ kind: "final", state: s });
    const old = stored({ startedAt: new Date(NOW - RESUME_WINDOW_MS - 1).toISOString(), stopped: { at: "x", reason: "cable_in_use", final: true } });
    expect(decide(old, [mod("DME")], NOW, false).kind).toBe("final");
  });
  it("a final stop starts new with restart", () => {
    const d = decide(stored({ stopped: { at: "x", reason: "job_timeout", final: true } }), [mod("DME")], NOW, true);
    expect(d.kind === "new" && d.state.previousSilent).toEqual(["EGS"]);
  });
  it("isResumable: not final, under 12 h, no restart", () => {
    expect(isResumable(stored(), NOW, false)).toBe(true);
    expect(isResumable(stored(), NOW, true)).toBe(false);
    expect(isResumable(null, NOW, false)).toBe(false);
    expect(isResumable(stored({ stopped: { at: "x", reason: "done", final: true } }), NOW, false)).toBe(false);
    expect(isResumable(stored({ startedAt: new Date(NOW - RESUME_WINDOW_MS).toISOString() }), NOW, false)).toBe(false);
  });
  it("resumes a non-final stopped sweep", () => {
    const d = decide(stored({ stopped: { at: "x", reason: "r", final: false } }), [mod("DME"), mod("EGS")], NOW, false);
    expect(d.kind).toBe("resume");
  });
  it("starts new with restart", () => {
    const d = decide(stored(), [mod("DME")], NOW, true);
    expect(d.kind === "new" && d.state.previousSilent).toEqual(["EGS"]);
  });
  it("reports a different list", () => {
    expect(decide(stored({ list: [mod("DME"), mod("Y")] }), [mod("DME"), mod("X")], NOW, false)).toEqual({ kind: "differs", added: ["X"], removed: ["Y"] });
    expect(decide(stored({ list: [mod("DME"), mod("Y")] }), [mod("DME"), mod("X")], NOW, true).kind).toBe("new");
  });
  it("resumes with the stored list when the list is null", () => {
    const s = stored();
    expect(decide(s, null, NOW, false)).toEqual({ kind: "resume", state: s, note: "the vehicle order could not be read; the sweep's own list is used" });
  });
  it("throws when no list can be built", () => {
    expect(() => decide(null, null, NOW, false)).toThrow();
  });

  // PE-R23: the order's source is kept at a fresh start; a resume compares lists only from the same source.
  describe("the vehicle order's source", () => {
    it("a new sweep records where its order came from", () => {
      const d = decide(null, [mod("DME")], NOW, false, "car");
      expect(d.kind === "new" && d.state.orderSource).toBe("car");
      const r = decide(stored(), [mod("DME")], NOW, true, "file");
      expect(r.kind === "new" && r.state.orderSource).toBe("file");
    });
    it("a resume from the same source still refuses a changed list", () => {
      const s = stored({ list: [mod("DME"), mod("Y")], orderSource: "car" });
      expect(decide(s, [mod("DME"), mod("X")], NOW, false, "car")).toEqual({ kind: "differs", added: ["X"], removed: ["Y"] });
      expect(decide(s, [mod("DME"), mod("Y")], NOW, false, "car")).toEqual({ kind: "resume", state: s });
    });
    it("a resume from another source keeps the sweep's own list and names both sources", () => {
      const s = stored({ list: [mod("DME"), mod("Y")], orderSource: "file" });
      expect(decide(s, [mod("DME"), mod("X")], NOW, false, "car")).toEqual({
        kind: "resume",
        state: s,
        note: "the vehicle order's source changed since the sweep started (then: the copied fa.trc; now: the order read from the car); the sweep's own list is used",
      });
    });
    it("a stored sweep with no source (an older file, or started without an order) reads as null", () => {
      const s = stored({ list: [mod("DME"), mod("Y")] });
      expect(decide(s, [mod("DME"), mod("X")], NOW, false, null)).toEqual({ kind: "differs", added: ["X"], removed: ["Y"] });
      expect(decide(s, [mod("DME"), mod("X")], NOW, false, "car")).toEqual({
        kind: "resume",
        state: s,
        note: "the vehicle order's source changed since the sweep started (then: not recorded; now: the order read from the car); the sweep's own list is used",
      });
    });
  });
});

describe("SweepStore", () => {
  it("round-trips and leaves no temp file", () => {
    const dir = mkdtempSync(join(tmpdir(), "sweep-"));
    const path = join(dir, "sweep.json");
    const store = new SweepStore(path);
    expect(store.load()).toBeNull();
    const s = stored();
    expect(store.save(s)).toBe(true);
    expect(store.load()).toEqual(s);
    expect(readdirSync(dir)).toEqual(["sweep.json"]);
  });
  it("keeps a valid orderSource and reads any other value as null", () => {
    const dir = mkdtempSync(join(tmpdir(), "sweep-"));
    const path = join(dir, "sweep.json");
    const store = new SweepStore(path);
    for (const src of ["car", "file", null] as const) {
      writeFileSync(path, JSON.stringify({ ...stored(), orderSource: src }));
      expect(store.load()?.orderSource).toBe(src);
    }
    // "vm": a sweep stored before the VM backend was removed reads as not recorded.
    for (const bad of ["vm", "CAR", 1, {}]) {
      writeFileSync(path, JSON.stringify({ ...stored(), orderSource: bad }));
      expect(store.load()).toEqual({ ...stored(), orderSource: null });
    }
    writeFileSync(path, JSON.stringify(stored()));
    expect(store.load()).toEqual(stored());
  });
  it("keeps census and each module's ident; a file without them loads as before; a census that is not a boolean reads as absent", () => {
    const dir = mkdtempSync(join(tmpdir(), "sweep-"));
    const path = join(dir, "sweep.json");
    const store = new SweepStore(path);
    const s = stored({ census: true, done: { DME: { at: "x", outcome: "read", faults: [], ident: { outcome: "read" }, fields: { ID_BMW_NR: "1" } }, EGS: { at: "x", outcome: "no_job", ident: { outcome: "error", code: "job_status" } } } });
    expect(store.save(s)).toBe(true);
    expect(store.load()).toEqual(s);
    writeFileSync(path, JSON.stringify(stored()));
    const old = store.load()!;
    expect(old).toEqual(stored());
    expect(old).not.toHaveProperty("census");
    writeFileSync(path, JSON.stringify({ ...stored(), census: "yes" }));
    expect(store.load()).toEqual(stored());
  });
  it("loads invalid or misshapen files as null", () => {
    const dir = mkdtempSync(join(tmpdir(), "sweep-"));
    const path = join(dir, "sweep.json");
    writeFileSync(path, "{nope");
    expect(new SweepStore(path).load()).toBeNull();
    writeFileSync(path, JSON.stringify({ startedAt: "x", list: [] }));
    expect(new SweepStore(path).load()).toBeNull();
    expect(readFileSync(path, "utf8")).toContain("startedAt");
  });
  it("loads files with misshapen elements as null", () => {
    const dir = mkdtempSync(join(tmpdir(), "sweep-"));
    const path = join(dir, "sweep.json");
    const store = new SweepStore(path);
    for (const bad of [{ list: [null] }, { list: [{ ecu: "A" }] }, { done: { A: null } }, { stopped: "x" }]) {
      writeFileSync(path, JSON.stringify({ ...stored(), ...bad }));
      expect(store.load()).toBeNull();
    }
  });
  it("returns false and logs when it cannot write", () => {
    const dir = mkdtempSync(join(tmpdir(), "sweep-"));
    const file = join(dir, "f");
    writeFileSync(file, "");
    const logs: string[] = [];
    expect(new SweepStore(join(file, "sub", "sweep.json"), (m) => logs.push(m)).save(stored())).toBe(false);
    expect(logs).toHaveLength(1);
  });
});
