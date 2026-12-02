import { describe, expect, it } from "vitest";
import type { JobResult } from "../src/agentClient.js";
import { formatKm } from "../src/formatCommon.js";
import { runJobBatch } from "../src/faults.js";
import type { PolicyGuard } from "../src/policy.js";
import { measuredOffsetLine, mileageText } from "../src/mileage.js";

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
    expect(mileageText(204627, "n62_tue", OFFSETS)).toBe("dash 122,353 mi (196,909 km); module 127,149 mi (offset 7,718 km from config.local.json)");
  });

  it("negative offset", () => {
    expect(mileageText(99500, "EWS", { EWS: { km: -500 } })).toBe("dash 62,137 mi (100,000 km); module 61,826 mi (offset -500 km from config.local.json)");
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
