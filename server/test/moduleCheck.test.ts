import { describe, expect, it } from "vitest";
import { parseFaTrc } from "../src/faTrc.js";
import { moduleCheck, type CheckInput } from "../src/moduleCheck.js";
import type { SessionSnapshot } from "../src/snapshotStore.js";
import type { SweepState } from "../src/sweepState.js";

const order = { chassis: "E61", typeKey: "NH52", options: ["205", "672", "800"] } as never;
const fa = { order, source: "file", at: "2026-11-29T14:02:00Z", from: "/car/fa.trc" } as CheckInput["fa"];
const cfg = { always: ["DME", "KGM_60"], byOption: { "672": ["CDC_E65"], "205": ["EGS"] } };

function snap(...reads: { ecu: string; variant: string | null }[]): SessionSnapshot {
  const r: SessionSnapshot["reads"] = {};
  for (const x of reads) {
    r[`${x.ecu}:JOB`] = { ecu: x.ecu, job: "JOB", args: "", at: "2026-12-02T10:00:00Z", variant: x.variant, sets: [] };
  }
  return { start: "2026-12-02T10:00:00Z", reads: r };
}

function sweep(done: SweepState["done"]): SweepState {
  return { startedAt: "2026-12-02T10:00:00Z", list: [], sessions: [], done, previousSilent: [] };
}

function check(over: Partial<CheckInput>): string {
  return moduleCheck({ fa, cfg, snapshots: [], sweep: null, expectedSilent: [], ...over });
}

describe("moduleCheck", () => {
  it("lists expected and answering by variant, with why", () => {
    const out = check({ snapshots: [snap({ ecu: "DME", variant: "MSV80" }, { ecu: "EGS", variant: null })] });
    expect(out).toContain("Expected and answering (2): DME (always), EGS ($205)");
    expect(out).toContain("(2 mapped)");
  });

  it("matches on the variant too", () => {
    const out = check({ snapshots: [snap({ ecu: "ENGINE", variant: "DME" })] });
    expect(out).toContain("Expected and answering (1): DME (always)");
    expect(out).not.toContain("Answering but not expected");
  });

  it("reports silent modules from the sweep", () => {
    const out = check({ sweep: sweep({ CDC_E65: { at: "x", outcome: "silent" } }) });
    expect(out).toContain("Expected but silent (1): CDC_E65 ($672)");
    expect(out).toContain("Expected, not read in this session (3): DME (always), KGM_60 (always), EGS ($205)");
  });

  it("counts read outcomes from the sweep as answering", () => {
    const out = check({ sweep: sweep({ DME: { at: "x", outcome: "read" } }) });
    expect(out).toContain("Expected and answering (1): DME (always)");
  });

  it("lists expected modules not read, with the last error", () => {
    const out = check({ sweep: sweep({ EGS: { at: "x", outcome: "error", code: "ediabas_busy" } }) });
    expect(out).toContain("Expected, not read in this session (4): DME (always), KGM_60 (always), EGS ($205) — last error: ediabas_busy, CDC_E65 ($672)");
  });

  it("lists an expected module whose SGBD has no fault memory job as not read, with why", () => {
    const out = check({ sweep: sweep({ EGS: { at: "x", outcome: "no_job", code: "ediabas_error" } }) });
    expect(out).toContain("Expected, not read in this session (4): DME (always), KGM_60 (always), EGS ($205) — no fault memory job in its SGBD, CDC_E65 ($672)");
  });

  it("lists answering modules that are not expected, alphabetically, without interface ECUs", () => {
    const out = check({
      snapshots: [snap({ ecu: "X", variant: "NVC_65" }, { ecu: "HUD", variant: "HUD_60" }, { ecu: "TMODE", variant: null }, { ecu: "UTILITY", variant: null })],
    });
    expect(out).toContain("Answering but not expected (2): HUD_60, NVC_65 — add an always or byOption entry");
    expect(out).not.toContain("TMODE");
    expect(out).not.toContain("UTILITY");
  });

  it("puts expectedSilent modules only on their own line", () => {
    const out = check({ expectedSilent: [{ ecu: "CDC_E65", reason: "pulled for the drain test" }] });
    expect(out).toContain("expectedSilent: CDC_E65 (pulled for the drain test)");
    expect(out).not.toContain("CDC_E65 ($672)");
    expect(out).toContain("Expected, not read in this session (3): DME (always), KGM_60 (always), EGS ($205)");
  });

  it("a car-log entry is checked like any module: a silent one is labelled with the fuse, none on the expectedSilent line", () => {
    const logged = { ecu: "CDC_E65", reason: "F40 out since 2026-12-16 (car log)", carLog: true as const };
    const out = check({ expectedSilent: [logged], sweep: sweep({ CDC_E65: { at: "x", outcome: "silent" } }) });
    expect(out).toContain("Expected but silent (1): CDC_E65 ($672) — expected: F40 out since 2026-12-16 (car log)");
    expect(out).not.toContain("expectedSilent:");
    // Not read at all: listed as not read, as without the log.
    expect(check({ expectedSilent: [logged] })).toContain("EGS ($205), CDC_E65 ($672)");
  });

  it("prints the KGM line only when KGM_60 is expected", () => {
    const line = "KGM LIN devices (LCPA) are not checked: their reads are not allowed yet.";
    expect(check({}).split("\n").at(-1)).toBe(line);
    expect(check({ cfg: { always: ["DME"], byOption: {} } })).not.toContain("KGM LIN");
  });

  it("lists option codes with no byOption entry", () => {
    expect(check({})).toContain("Option codes with no byOption entry (1): 800");
  });

  it("says so when expectedModules is empty and lists only answering", () => {
    const out = check({ cfg: undefined, snapshots: [snap({ ecu: "DME", variant: "MSV80" })] });
    expect(out.split("\n")[0]).toBe('expectedModules in config.local.json is empty: fill "always" and "byOption" first.');
    expect(out).toContain("Answering (1): MSV80");
    expect(out).not.toContain("Expected");
  });

  it("uses the missing-order line and the always modules only", () => {
    const out = check({ fa: { missing: "not_found" } });
    expect(out).toContain("No vehicle order (not_found)");
    expect(out).toContain("DME (always)");
    expect(out).not.toContain("EGS");
    expect(out).not.toContain("Option codes");
  });

  describe("optionChecks", () => {
    const oc = [{ code: "322", label: "Comfort Access" }, { code: "8SA", label: "LCPA load cover" }];
    const faTrc = { order: { chassis: "E61", options: ["322", "205"] }, source: "file", at: "2026-11-29T14:02:00Z", from: "/car/fa.trc" } as never as CheckInput["fa"];
    it("says in or not in the vehicle order, with the fa.trc time", () => {
      const out = check({ fa: faTrc, optionChecks: oc });
      expect(out).toMatch(/^\$322 Comfort Access: in the vehicle order \(copied fa\.trc, written .+\)$/m);
      expect(out).toMatch(/^\$8SA LCPA load cover: not in the vehicle order \(copied fa\.trc, written .+\)$/m);
    });
    it("says not checked without a vehicle order, never present or absent", () => {
      const out = check({ fa: { missing: "gone" }, optionChecks: oc });
      expect(out).toContain("$322 Comfort Access: not checked (no vehicle order)");
      expect(out).toContain("$8SA LCPA load cover: not checked (no vehicle order)");
      expect(out).not.toContain("in the vehicle order");
    });
    it("is printed when expectedModules is not configured, and absent when none are asked about", () => {
      expect(check({ fa: faTrc, cfg: undefined, optionChecks: oc })).toContain("$322 Comfort Access: in the vehicle order");
      expect(check({ fa: faTrc })).not.toContain("Comfort Access");
    });
    it("an option line names the copied file as its source", () => {
      const text = check({ fa: { order: parseFaTrc("E99_$1AA"), source: "file", at: null, from: "/car/fa.trc" }, optionChecks: [{ code: "1AA", label: "Made up" }, { code: "2BB", label: "Other" }] });
      expect(text).toContain("$1AA Made up: in the vehicle order (copied fa.trc, written at an unknown time)");
      expect(text).toContain("$2BB Other: not in the vehicle order (copied fa.trc, written at an unknown time)");
    });
    it("with no order, option lines say not checked and name no file", () => {
      expect(check({ fa: { missing: "x" }, optionChecks: [{ code: "1AA", label: "Made up" }] })).toContain("$1AA Made up: not checked (no vehicle order)");
    });
  });
});

describe("the car's order against the copied fa.trc (B19)", () => {
  const carFa = { order, source: "car", at: "2026-12-10T09:00:00Z", from: "CAS" } as CheckInput["fa"];
  const LINE = /^Vehicle order: /m;

  it("one information line when the option codes differ: + only in the car's order, - only in the copy", () => {
    const copied = { chassis: "E61", typeKey: "NH52", options: ["205", "430", "431"] } as never;
    const lines = check({ fa: carFa, copiedOrder: copied }).split("\n");
    expect(lines[1]).toBe("Vehicle order: the car's order and the copied fa.trc differ: +672 +800, -430 -431");
    expect(lines.filter((l) => l.startsWith("WARNING"))).toEqual([]);
  });

  it("silent when they are equal, when the order is the copy itself, and with no copy", () => {
    const same = { chassis: "E61", typeKey: "NH52", options: ["800", "205", "672"] } as never;
    expect(check({ fa: carFa, copiedOrder: same })).not.toMatch(LINE);
    expect(check({ fa, copiedOrder: { chassis: "E61", typeKey: "NH52", options: ["999"] } as never })).not.toMatch(LINE);
    expect(check({ fa: carFa })).not.toMatch(LINE);
  });

  it("one information line when the copy could not be read, so the owner knows it was not compared (fix round 1)", () => {
    const lines = check({ fa: carFa, copiedOrder: "/x/fa.trc could not be read (ENOENT)" }).split("\n");
    expect(lines[1]).toBe("Vehicle order: the copied fa.trc was not compared with the car's order: /x/fa.trc could not be read (ENOENT).");
    expect(lines.filter((l) => l.startsWith("WARNING"))).toEqual([]);
  });
});
