import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { JobResult } from "../src/apiTypes.js";
import { faultHistory } from "../src/faultHistory.js";
import { timelineOf } from "../src/readings.js";
import { SnapshotStore } from "../src/snapshotStore.js";

let dir: string;
let sessions: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "ediabas-snap-"));
  sessions = join(dir, "sessions");
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const T0 = Date.UTC(2026, 11, 1, 9, 30, 5, 123);
const START = "2026-12-01T09:30:05Z";

function result(sets: Record<string, unknown>[], o: Partial<JobResult> = {}): JobResult {
  return { ecu: "N62_TUE", job: "X", variant: "N62_TUE", jobStatus: "OKAY", systemResults: null, sets, durationMs: 10, ...o };
}

describe("SnapshotStore", () => {
  it("records an OKAY read under its session", () => {
    const store = new SnapshotStore(sessions, () => 5_000);
    expect(store.record(T0, { ecu: "n62_tue", job: "fs_lesen" }, result([{ A: 1 }], { variant: "N62_TUE" }))).toBe(true);
    expect(readdirSync(sessions)).toEqual(["2026-12-01T09-30-05Z.json"]);
    expect(store.load(START)).toEqual({
      start: START,
      reads: { "N62_TUE:FS_LESEN": { ecu: "N62_TUE", job: "FS_LESEN", args: "", at: new Date(5_000).toISOString(), variant: "N62_TUE", sets: [{ A: 1 }] } },
    });
  });

  it("args make separate keys", () => {
    const store = new SnapshotStore(sessions);
    store.record(T0, { ecu: "N62_TUE", job: "FS_LESEN_DETAIL", args: "11757" }, result([{ A: 1 }]));
    store.record(T0, { ecu: "N62_TUE", job: "FS_LESEN_DETAIL", args: " 12020 " }, result([{ A: 2 }]));
    store.record(T0, { ecu: "N62_TUE", job: "FS_LESEN_DETAIL" }, result([{ A: 3 }]));
    const reads = store.load(START)!.reads;
    expect(Object.keys(reads).sort()).toEqual(["N62_TUE:FS_LESEN_DETAIL", "N62_TUE:FS_LESEN_DETAIL:11757", "N62_TUE:FS_LESEN_DETAIL:12020"]);
    expect(reads["N62_TUE:FS_LESEN_DETAIL:12020"]!.args).toBe("12020");
  });

  it("last read of a key wins", () => {
    let t = 1_000;
    const store = new SnapshotStore(sessions, () => t);
    store.record(T0, { ecu: "N62_TUE", job: "FS_LESEN" }, result([{ A: 1 }]));
    t = 2_000;
    store.record(T0, { ecu: "N62_TUE", job: "FS_LESEN" }, result([{ A: 2 }]));
    const reads = store.load(START)!.reads;
    expect(Object.keys(reads)).toHaveLength(1);
    expect(reads["N62_TUE:FS_LESEN"]).toMatchObject({ at: new Date(2_000).toISOString(), sets: [{ A: 2 }] });
  });

  it("trimmed and error reads are not recorded", () => {
    const store = new SnapshotStore(sessions);
    expect(store.record(T0, { ecu: "N62_TUE", job: "X", results: "A" }, result([{ A: 1 }]))).toBe(false);
    expect(store.record(T0, { ecu: "N62_TUE", job: "X" }, result([{ A: 1 }], { jobStatus: "ERROR_ECU_JOB_NOT_SUPPORTED" }))).toBe(false);
    expect(store.record(T0, { ecu: "N62_TUE", job: "X" }, result([{ A: 1 }], { jobStatus: null }))).toBe(false);
    expect(store.sessions()).toEqual([]);
  });

  it("an unreadable file is never overwritten", () => {
    const logs: string[] = [];
    const store = new SnapshotStore(sessions, Date.now, (m) => logs.push(m));
    store.record(T0, { ecu: "N62_TUE", job: "A" }, result([{ A: 1 }]));
    const file = join(sessions, "2026-12-01T09-30-05Z.json");
    const before = readFileSync(file, "utf8");
    chmodSync(file, 0o000);
    try {
      if (process.getuid?.() === 0) return; // root reads anything
      expect(store.record(T0, { ecu: "N62_TUE", job: "B" }, result([{ A: 2 }]))).toBe(false);
      expect(logs.some((l) => l.includes(file))).toBe(true);
    } finally {
      chmodSync(file, 0o600);
    }
    expect(readFileSync(file, "utf8")).toBe(before);
  });

  it("replaces a file that is not valid JSON, and logs a write failure without throwing", () => {
    mkdirSync(sessions, { recursive: true });
    writeFileSync(join(sessions, "2026-12-01T09-30-05Z.json"), "{nope");
    const store = new SnapshotStore(sessions);
    expect(store.record(T0, { ecu: "N62_TUE", job: "A" }, result([{ A: 1 }]))).toBe(true);
    const logs: string[] = [];
    const bad = new SnapshotStore("/dev/null/x", Date.now, (m) => logs.push(m));
    expect(bad.record(T0, { ecu: "N62_TUE", job: "A" }, result([{ A: 1 }]))).toBe(false);
    expect(logs.length).toBeGreaterThan(0);
  });

  it("keeps what it does not recognise when it rewrites a file, uses none of it, and logs it once", () => {
    const file = join(sessions, "2026-12-01T09-30-05Z.json");
    mkdirSync(sessions, { recursive: true });
    const known = { ecu: "N62_TUE", job: "A", args: "", at: "2026-12-01T09:30:05Z", variant: "N62_TUE", sets: [{ A: 1 }], outcome: "ok" };
    const newer = { asked: "KGM_60", job: "B", readAt: 5, results: { B: 1 } };
    writeFileSync(file, JSON.stringify({ version: 2, start: START, reads: { "N62_TUE:A": known, "KGM_60:B": newer, "X:Y": null } }));
    const logs: string[] = [];
    const store = new SnapshotStore(sessions, () => 5_000, (m) => logs.push(m));
    expect(Object.keys(store.load(START)!.reads)).toEqual(["N62_TUE:A"]);
    expect(store.record(T0, { ecu: "N62_TUE", job: "C" }, result([{ C: 1 }]))).toBe(true);
    expect(store.record(T0, { ecu: "N62_TUE", job: "D" }, result([{ D: 1 }]))).toBe(true);
    const saved = JSON.parse(readFileSync(file, "utf8")) as { version: number; start: string; reads: Record<string, unknown> };
    expect(saved).toMatchObject({ version: 2, start: START });
    expect(saved.reads["KGM_60:B"]).toEqual(newer);
    expect(saved.reads["X:Y"]).toBeNull();
    expect(saved.reads["N62_TUE:A"]).toEqual(known);
    expect(Object.keys(saved.reads).sort()).toEqual(["KGM_60:B", "N62_TUE:A", "N62_TUE:C", "N62_TUE:D", "X:Y"]);
    expect(Object.keys(store.load(START)!.reads).sort()).toEqual(["N62_TUE:A", "N62_TUE:C", "N62_TUE:D"]);
    expect(logs).toEqual([`warning: ${file} holds 2 entries this server does not recognise (KGM_60:B, X:Y): kept in the file, not used.`]);
    // A new read of the same key replaces it, as it replaces any earlier read of the session.
    expect(store.record(T0, { ecu: "KGM_60", job: "B" }, result([{ B: 2 }]))).toBe(true);
    expect(store.load(START)!.reads["KGM_60:B"]).toMatchObject({ sets: [{ B: 2 }] });
  });

  it.each([
    ["a variant that is not text", { variant: { name: "CAS" } }],
    ["a set that is null", { sets: [null] }],
    ["a set that is a list", { sets: [[1]] }],
  ])("%s is not recognised: the other modules' reads still show, and it stays in the file", (_what, change) => {
    const file = join(sessions, "2026-12-01T09-30-05Z.json");
    mkdirSync(sessions, { recursive: true });
    const read = (ecu: string) => ({ ecu, job: "FS_LESEN", args: "", at: "2026-12-01T09:30:05Z", variant: ecu as unknown, sets: [{ F_ORT_NR: 0x9317, F_ORT_TEXT: "made up" }] as unknown[] });
    const odd = { ...read("CAS"), ...change };
    // The odd entry first: a lookup that scans the reads meets it before the others.
    const { variant: _absent, ...noVariant } = read("KGM_60");
    writeFileSync(file, JSON.stringify({ start: START, reads: { "CAS:FS_LESEN": odd, "N62_TUE:FS_LESEN": read("N62_TUE"), "KGM_60:FS_LESEN": noVariant } }));
    const logs: string[] = [];
    const store = new SnapshotStore(sessions, () => 5_000, (m) => logs.push(m));
    const session = timelineOf(store).session(START);
    expect(session.latest("N62_TUE", "FS_LESEN")?.asked).toBe("N62_TUE");
    expect(session.latest("KGM_60", "FS_LESEN")?.asked).toBe("KGM_60");
    expect(session.latest("CAS", "FS_LESEN")).toBeUndefined();
    const text = faultHistory({ code: "9317", includeInfoMemory: false }, null, "p", [session], {});
    expect(text).toContain("N62_TUE 9317 — made up");
    expect(text).toContain("KGM_60 9317 — made up");
    expect(text).not.toContain("CAS 9317");
    expect(store.record(T0, { ecu: "N62_TUE", job: "C" }, result([{ C: 1 }]))).toBe(true);
    expect((JSON.parse(readFileSync(file, "utf8")) as { reads: Record<string, unknown> }).reads["CAS:FS_LESEN"]).toEqual(odd);
    expect(logs).toEqual([`warning: ${file} holds 1 entry this server does not recognise (CAS:FS_LESEN): kept in the file, not used.`]);
  });

  it("newestVariant: the variant of the newest read sent to the name, from the newest session that has one", () => {
    let t = 1_000;
    const store = new SnapshotStore(sessions, () => (t += 1_000));
    expect(store.newestVariant("D_MOTOR")).toBeNull();
    store.record(T0, { ecu: "D_MOTOR", job: "FS_LESEN" }, result([{ A: 1 }], { variant: "ME9N62" }));
    store.record(T0 + 7 * 3_600_000, { ecu: "d_motor", job: "IDENT" }, result([{ A: 1 }], { variant: "N62_TUE" }));
    store.record(T0 + 8 * 3_600_000, { ecu: "D_MOTOR", job: "STATUS_X" }, result([{ A: 1 }], { variant: null }));
    store.record(T0 + 8 * 3_600_000, { ecu: "NVE_65", job: "IDENT" }, result([{ A: 1 }], { variant: "NVE_65" }));
    expect(store.newestVariant("D_Motor")).toBe("N62_TUE");
    expect(store.newestVariant("KGM_60")).toBeNull();
  });

  it("sessions() newest first", () => {
    const store = new SnapshotStore(sessions);
    expect(store.sessions()).toEqual([]);
    store.record(T0, { ecu: "N62_TUE", job: "A" }, result([{ A: 1 }]));
    store.record(T0 + 86_400_000, { ecu: "N62_TUE", job: "A" }, result([{ A: 1 }]));
    writeFileSync(join(sessions, "notes.txt"), "x");
    expect(store.sessions()).toEqual([
      { start: "2026-12-02T09:30:05Z", file: join(sessions, "2026-12-02T09-30-05Z.json") },
      { start: START, file: join(sessions, "2026-12-01T09-30-05Z.json") },
    ]);
    expect(store.load("2020-01-01T00:00:00Z")).toBeNull();
  });
});
