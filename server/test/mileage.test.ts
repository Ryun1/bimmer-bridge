import { describe, expect, it } from "vitest";
import type { JobResult } from "../src/apiTypes.js";
import { formatKm } from "../src/formatCommon.js";
import { runJobBatch as runJobBatchOf } from "../src/faults.js";
import type { PolicyGuard } from "../src/policy.js";
import { isNoStamp, measuredOffsetLine, mileageText, NO_STAMP_KM, stampText } from "../src/mileage.js";
import { batchDeps, type BatchFakes } from "./fakeCar.js";

const runJobBatch = (d: BatchFakes, ...rest: Parameters<typeof runJobBatchOf> extends [unknown, ...infer R] ? R : never) => runJobBatchOf(batchDeps(d), ...rest);

const OFFSETS = { N62_TUE: { km: 7718, note: "DME ~4,796 mi high" } };

const job = (ecu: string, name: string, set: Record<string, unknown>, variant = ecu): JobResult => ({ ecu, job: name, variant, jobStatus: "OKAY", sets: [{}, set], durationMs: 10 });
const dash = (km: number): JobResult => job("KOMB60", "STATUS_GWSZ_ANZEIGE", { STAT_GWSZ_ANZEIGE_WERT: km, STAT_GWSZ_ANZEIGE_EINH: "km" });
const dme = (km: number): JobResult => job("N62_TUE", "STATUS_SYSTEMCHECK_PM_INFO_1", { STAT_KM_STAND_AKTUELL_WERT: km, STAT_KM_STAND_AKTUELL_EINH: "km" });

describe("mileageText", () => {
  it("no offset: unchanged", () => {
    expect(mileageText(196909, "KGM_60", OFFSETS)).toBe(formatKm(196909));
    expect(mileageText(196909, undefined, OFFSETS)).toBe(formatKm(196909));
    expect(mileageText(196909, "N62_TUE", {})).toBe("122,353 mi (196,909 km)");
  });

  it("offset: dash first, module second", () => {
    expect(mileageText(204627, "n62_tue", OFFSETS)).toBe("dash 122,353 mi (196,909 km); module 127,149 mi (offset 7,718 km from the settings file)");
  });

  it("negative offset", () => {
    expect(mileageText(99500, "EWS", { EWS: { km: -500 } })).toBe("dash 62,137 mi (100,000 km); module 61,826 mi (offset -500 km from the settings file)");
  });
});

describe("measuredOffsetLine", () => {
  it("with a configured offset", () => {
    expect(measuredOffsetLine([dash(196900), dme(204610)], OFFSETS)).toBe("Measured DME − dash in this read: 7,710 km (configured 7,718 km).");
  });

  it("without one, and by variant", () => {
    const d = job("D_KOMBI", "STATUS_GWSZ_ANZEIGE", { STAT_GWSZ_ANZEIGE_WERT: 1000 }, "KOMB60");
    expect(measuredOffsetLine([d, dme(8710)], {})).toBe("Measured DME − dash in this read: 7,710 km.");
  });

  it("null unless both reads are in the batch", () => {
    expect(measuredOffsetLine([dash(1000)], OFFSETS)).toBeNull();
    expect(measuredOffsetLine([dme(1000)], OFFSETS)).toBeNull();
    expect(measuredOffsetLine([], OFFSETS)).toBeNull();
  });
});

describe("runJobBatch", () => {
  const run = (results: JobResult[], odometerOffsets?: typeof OFFSETS) =>
    runJobBatch(
      {
        client: { runJobs: async () => ({ items: results.map((result) => ({ ok: true, result, error: null })) }) },
        policy: { evaluate: () => ({ allowed: true }) } as unknown as PolicyGuard,
        odometerOffsets,
      },
      results.map((r) => ({ ecu: r.ecu, job: r.job })),
    );

  it("ends with the measured line once, when the batch qualifies", async () => {
    const out = await run([dash(196900), dme(204610)], OFFSETS);
    expect(out.text.endsWith("\n\nMeasured DME \u2212 dash in this read: 7,710 km (configured 7,718 km).")).toBe(true);
    expect(out.text.match(/Measured DME/g)).toHaveLength(1);
  });

  it("has no measured line without the dash read", async () => {
    expect((await run([dme(204610)], OFFSETS)).text).not.toContain("Measured DME");
  });
});

describe("stampText", () => {
  it("no-stamp values", () => {
    expect(NO_STAMP_KM).toEqual([65535, 524280, 655350, 16777215]);
    expect(isNoStamp(524280)).toBe(true);
    expect(isNoStamp(196909)).toBe(false);
    expect(stampText(524280, "N62_TUE", {})).toBe("no stamp (raw 524280 = all ones)");
    expect(stampText(524280, "N62_TUE", OFFSETS, 196904)).toBe("no stamp (raw 524280 = all ones)");
  });

  it("declared dash scale (offset km 0)", () => {
    expect(stampText(150000, "TELE60_2", { TELE60_2: { km: 0 } })).toBe(`${formatKm(150000)}; dash scale (the settings file)`);
  });

  it("above the dash, no entry: labelled", () => {
    expect(stampText(205000, "KGM_60", {}, 196904)).toBe(`${formatKm(205000)} (above the dash's current 122,350 mi: not on the dash scale)`);
  });

  it("below the dash, no dash known, or an offset entry: no label", () => {
    expect(stampText(190000, "KGM_60", {}, 196904)).toBe(formatKm(190000));
    expect(stampText(205000, "KGM_60", {})).toBe(formatKm(205000));
    expect(stampText(204627, "N62_TUE", OFFSETS, 196904)).toBe(mileageText(204627, "N62_TUE", OFFSETS));
  });
});
