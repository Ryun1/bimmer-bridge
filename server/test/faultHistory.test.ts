import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { faultHistory as historyOf, readSeed, type SeedEntry } from "../src/faultHistory.js";
import { localTime } from "../src/formatCommon.js";
import type { SnapshotRead } from "../src/snapshotStore.js";
import { snap, timeline, type SessionSnapshot } from "./stored.js";

const dir = mkdtempSync(join(tmpdir(), "seed-"));
const seedFile = (name: string, body: unknown): string => {
  const p = join(dir, name);
  writeFileSync(p, typeof body === "string" ? body : JSON.stringify(body));
  return p;
};
const entry = (over: Record<string, unknown> = {}) => ({ ecu: "N62_TUE", code: "9317", date: "2026-11-23", ...over });

const list = (ecu: string, variant: string | null, faults: Record<string, unknown>[]): SnapshotRead => ({ ecu, job: "FS_LESEN", args: "", at: "", variant, sets: faults });
const fault = (code: number, over: Record<string, unknown> = {}) => ({ F_ORT_NR: code, F_ORT_TEXT: `text ${code}`, F_VORHANDEN_TEXT: "Fehler momentan vorhanden", F_HFK: 3, ...over });
const session = (start: string, reads: SnapshotRead[]): SessionSnapshot => snap(start, reads.map((r) => ({ ...r, at: r.at || start })));
const faultHistory = (q: Parameters<typeof historyOf>[0], seed: Parameters<typeof historyOf>[1], path: string, sessions: SessionSnapshot[], offsets: Parameters<typeof historyOf>[4]) => historyOf(q, seed, path, timeline(...sessions), offsets);
const T1 = "2026-12-01T10:00:00Z";
const T2 = "2026-12-02T10:00:00Z";
const T3 = "2026-12-03T10:00:00Z";
const when = (t: string) => localTime(new Date(t));
const hm = (t: string) => when(t).slice(0, 16);
const dayOf = (t: string) => when(t).slice(0, 10);
const seedOf = (entries: SeedEntry[]) => ({ entries, source: "test" });
const none = {};

describe("readSeed", () => {
  it("reads a valid file", () => {
    const p = seedFile("ok.json", { version: 1, source: "my e61", entries: [entry({ state: "present", frequency: 3, dashMiles: 122355, note: "n", ecu: "n62_tue" })] });
    expect(readSeed(p)).toEqual({ source: "my e61", entries: [{ ecu: "N62_TUE", code: "9317", date: "2026-11-23", state: "present", frequency: 3, dashMiles: 122355, note: "n" }] });
  });
  it("returns null without a file", () => expect(readSeed(join(dir, "missing.json"))).toBeNull());
  it("names the problem", () => {
    const bad = (body: unknown) => (readSeed(seedFile("bad.json", body)) as { error: string }).error;
    expect(bad("{nope")).toMatch(/JSON/);
    expect(bad({ version: 2, entries: [] })).toMatch(/version/);
    expect(bad({ version: 1, entries: [entry(), { ecu: "X", date: "2026-11-23" }] })).toMatch(/entry 1: code/);
    expect(bad({ version: 1, entries: [entry({ date: "2026-02-30" })] })).toMatch(/entry 0: date/);
    expect(bad({ version: 1, entries: [entry({ date: "23.11.2026" })] })).toMatch(/entry 0: date/);
    expect(bad({ version: 1, entries: [entry({ state: "gone" })] })).toMatch(/entry 0: state/);
  });
});

describe("faultHistory", () => {
  it("ecu only, read but never a fault: says how often it was read and not read", () => {
    const s1 = session(T1, [list("CAS", "CAS", [])]);
    const s2 = session(T2, [list("N62_TUE", "N62_TUE", [])]);
    const s3 = session(T3, [list("CAS", "CAS", [{ JOB_STATUS: "OKAY" }])]);
    expect(faultHistory({ ecu: "cas", includeInfoMemory: false }, null, "p", [s3, s1, s2], none)).toBe(`CAS: read in 2 sessions, no faults stored; not read in 1 session (${dayOf(T2)})`);
    expect(faultHistory({ ecu: "CAS", includeInfoMemory: false }, null, "p", [s1, s3], none)).toBe("CAS: read in 2 sessions, no faults stored");
  });

  it("ecu only, never read: not read in any stored session", () => {
    const s1 = session(T1, [list("N62_TUE", "N62_TUE", [])]);
    expect(faultHistory({ ecu: "CAS", includeInfoMemory: false }, null, "p", [s1], none)).toBe("CAS: not read in any stored session");
    expect(faultHistory({ ecu: "CAS", includeInfoMemory: false }, null, "p", [], none)).toBe("CAS: not read in any stored session");
  });

  it("throws without ecu and code", () => {
    expect(() => faultHistory({ includeInfoMemory: false }, null, "p", [], none)).toThrow(/ecu, a code/);
  });

  it("timeline for one code across seed and two sessions", () => {
    const seed = seedOf([{ ecu: "N62_TUE", code: "9317", date: "2026-11-23", state: "present", frequency: 3, dashMiles: 122355, note: "from open-faults" }]);
    const s1 = session(T1, [list("N62_TUE", "N62_TUE", [fault(0x9317)])]);
    const s2 = session(T2, [list("N62_TUE", "N62_TUE", [fault(0x9317, { F_HFK: 5 })])]);
    const out = faultHistory({ ecu: "N62_TUE", code: "9317", includeInfoMemory: false }, seed, "p", [s2, s1], none).split("\n");
    expect(out).toEqual([
      "N62_TUE 9317 — text 37655",
      "  2026-11-23 | hand-kept | present | frequency 3 | 122,355 mi (hand-kept) | from open-faults",
      `  ${hm(T1)} | bridge session ${when(T1)} | present now | frequency 3 | —`,
      `  ${hm(T2)} | bridge session ${when(T2)} | present now | frequency 5 | —`,
    ]);
  });

  it("a frequency of -1 prints as not counted, from the list, the detail read or the seed", () => {
    const detail = (code: number, set: Record<string, unknown>): SnapshotRead => ({ ecu: "KOMB60", job: "FS_LESEN_DETAIL", args: String(code), at: "", variant: "KOMB60", sets: [set] });
    const seed = seedOf([{ ecu: "KOMB60", code: "9317", date: "2026-11-23", state: "stored", frequency: -1 }]);
    const s1 = session(T1, [list("KOMB60", "KOMB60", [fault(0x9317, { F_HFK: -1 })])]);
    const s2 = session(T2, [list("KOMB60", "KOMB60", [fault(0x9317)]), detail(0x9317, fault(0x9317, { F_HFK: -1 }))]);
    const out = faultHistory({ ecu: "KOMB60", code: "9317", includeInfoMemory: false }, seed, "p", [s1, s2], none);
    expect(out.match(/\| frequency not counted \|/g)).toHaveLength(3);
    expect(out).not.toContain("-1 |");
  });

  it("marks gone only when the module was read", () => {
    const s1 = session(T1, [list("N62_TUE", "N62_TUE", [fault(0x9317)])]);
    const s2 = session(T2, [list("KGM_60", "KGM_60", [])]);
    const s3 = session(T3, [list("N62_TUE", "N62_TUE", [fault(0x1234)])]);
    const out = faultHistory({ ecu: "N62_TUE", code: "9317", includeInfoMemory: false }, null, "p", [s1, s2, s3], none);
    const lines = out.split("\n");
    expect(lines).toHaveLength(4);
    expect(lines[2]).toContain("not in memory at this read");
    expect(lines[2]).toContain(`(gone since ${dayOf(T1)}; cleared or self-healed — the read does not say which)`);
    expect(lines[3]).toBe(`  not read in 1 session (${dayOf(T2)})`);
  });

  it("counts a read through a group name by its variant", () => {
    const s = session(T1, [list("D_MOTOR", "N62_TUE", [fault(0x9317)])]);
    const out = faultHistory({ ecu: "N62_TUE", code: "9317", includeInfoMemory: false }, null, "p", [s], none);
    expect(out).toContain("bridge session");
    expect(out).not.toContain("not read");
  });

  it("never merges two variants", () => {
    const s1 = session(T1, [list("N62_TUE", "N62_TUE", [fault(0x9317)])]);
    const s2 = session(T2, [list("D_MOTOR", "N62_TUE2", [fault(0x9317)])]);
    const out = faultHistory({ ecu: "N62_TUE", code: "9317", includeInfoMemory: false }, null, "p", [s1, s2], none);
    expect(out.match(/bridge session/g)).toHaveLength(1);
    expect(out).toContain(`not read in 1 session (${dayOf(T2)})`);
    expect(out).not.toContain("gone since");
  });

  it("seed and bridge row on the same day: seed first, both kept", () => {
    const seed = seedOf([{ ecu: "N62_TUE", code: "9317", date: dayOf(T1), state: "stored" }]);
    const s = session(T1, [list("N62_TUE", "N62_TUE", [fault(0x9317)])]);
    const lines = faultHistory({ ecu: "N62_TUE", code: "9317", includeInfoMemory: false }, seed, "p", [s], none).split("\n");
    expect(lines[1]).toContain("hand-kept");
    expect(lines[2]).toContain("bridge session");
    expect(lines).toHaveLength(3);
  });

  it("ecu only lists every code ever seen, newest activity first", () => {
    const s1 = session(T1, [list("N62_TUE", "N62_TUE", [fault(0xaaaa)])]);
    const s2 = session(T2, [list("N62_TUE", "N62_TUE", [fault(0xbbbb)])]);
    const out = faultHistory({ ecu: "N62_TUE", includeInfoMemory: false }, null, "p", [s1, s2], none);
    expect(out.indexOf("N62_TUE BBBB")).toBeGreaterThanOrEqual(0);
    expect(out.indexOf("N62_TUE BBBB")).toBeLessThan(out.indexOf("N62_TUE AAAA"));
  });

  it("code only finds the modules that have it", () => {
    const s = session(T1, [list("N62_TUE", "N62_TUE", [fault(0x9317)]), list("KGM_60", null, [fault(0x1111)])]);
    const out = faultHistory({ code: "9317", includeInfoMemory: false }, null, "p", [s], none);
    expect(out).toContain("N62_TUE 9317");
    expect(out).not.toContain("KGM_60");
  });

  it("invalid seed: first line seed file not used, bridge rows still printed", () => {
    const s = session(T1, [list("N62_TUE", "N62_TUE", [fault(0x9317)])]);
    const out = faultHistory({ ecu: "N62_TUE", code: "9317", includeInfoMemory: false }, { error: "entry 2: state not one of x" }, "/d/seed.json", [s], none).split("\n");
    expect(out[0]).toBe("seed file not used: /d/seed.json: entry 2: state not one of x");
    expect(out[2]).toContain("bridge session");
  });

  it("mileage through odometerOffsets", () => {
    const detail: SnapshotRead = { ecu: "N62_TUE", job: "FS_LESEN_DETAIL", args: "37655", at: T1, variant: "N62_TUE", sets: [fault(0x9317, { F_HFK: 7, F_UW1_WERT: 196909, F_UW1_EINH: "km" })] };
    const s = session(T1, [list("N62_TUE", "N62_TUE", [fault(0x9317)]), detail]);
    const out = faultHistory({ ecu: "N62_TUE", code: "9317", includeInfoMemory: false }, null, "p", [s], { N62_TUE: { km: 7718 } });
    expect(out).toContain("frequency 7");
    expect(out).toContain("dash 117,");
    expect(out).toContain("offset 7,718 km");
  });

  it("info memory is a second part", () => {
    const info: SnapshotRead = { ecu: "N62_TUE", job: "IS_LESEN", args: "", at: T1, variant: "N62_TUE", sets: [fault(0x0042)] };
    const s = session(T1, [list("N62_TUE", "N62_TUE", [fault(0x9317)]), info]);
    const out = faultHistory({ ecu: "N62_TUE", includeInfoMemory: true }, null, "p", [s], none);
    expect(out).toContain("info memory\nN62_TUE 0042");
    expect(out.split("info memory")[0]).not.toContain("0042");
  });

  it("ignores a no-stamp km and labels a stamp above the dash", () => {
    const dash = (km: number): SnapshotRead => ({ ecu: "KOMB60", job: "STATUS_GWSZ_ANZEIGE", args: "", at: "", variant: "KOMB60", sets: [{}, { STAT_GWSZ_ANZEIGE_WERT: km }] });
    const detail = (km: number): SnapshotRead => ({ ecu: "N62_TUE", job: "FS_LESEN_DETAIL", args: "37655", at: "", variant: "N62_TUE", sets: [fault(0x9317, { F_UW_KM: km })] });
    const s1 = session(T1, [list("N62_TUE", "N62_TUE", [fault(0x9317)]), detail(524280)]);
    const s2 = session(T2, [list("N62_TUE", "N62_TUE", [fault(0x9317)]), detail(205000), dash(196904)]);
    const out = faultHistory({ ecu: "N62_TUE", code: "9317", includeInfoMemory: false }, null, "p", [s1, s2], none);
    expect(out).toContain(`bridge session ${when(T1)} | present now | frequency 3 | —`);
    expect(out).toContain("(above the dash's current 122,350 mi: not on the dash scale)");
    expect(out).not.toContain("524,280");
  });

  it("a group name shows the history of the module that answered, and names it", () => {
    const s1 = session(T1, [list("D_MOTOR", "N62_TUE", [fault(0x9317)])]);
    const s2 = session(T2, [list("N62_TUE", "N62_TUE", [])]);
    const byGroup = faultHistory({ ecu: "d_motor", includeInfoMemory: false }, null, "p", [s1, s2], none);
    expect(byGroup).toBe(`D_MOTOR: answered by N62_TUE; the history is kept under that name.\n\n${faultHistory({ ecu: "N62_TUE", includeInfoMemory: false }, null, "p", [s1, s2], none)}`);
    expect(byGroup).toContain("N62_TUE 9317 — ");
    // Two modules answered to the name: both are named.
    const s3 = session(T3, [list("D_MOTOR", "ME9N62", [])]);
    expect(faultHistory({ ecu: "D_MOTOR", includeInfoMemory: false }, null, "p", [s1, s3], none)).toMatch(/^D_MOTOR: answered by ME9N62, N62_TUE; /);
  });
});
