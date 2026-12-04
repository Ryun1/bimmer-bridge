import { describe, expect, it } from "vitest";
import type { JobResult } from "../src/agentClient.js";
import { lowVoltageWarning } from "../src/batteryGuard.js";

const read = (ecu: string, job: string, set: Record<string, unknown>): JobResult => ({ ecu, job, variant: ecu, sets: [set] });

describe("lowVoltageWarning", () => {
  it("warns below the limit, names the reading", () => {
    expect(lowVoltageWarning([read("NVE_65", "STATUS_BORDNETZSPANNUNG", { STAT_BORDNETZSPANNUNG_WERT: 11.94 })], 12.2)).toBe(
      "WARNING: battery 11.94 V (NVE_65 STATUS_BORDNETZSPANNUNG) is below 12.2 V: keep this read short; there is no charger at the car.",
    );
  });

  it("no limit configured: no warning; at or above the limit: none", () => {
    const r = [read("NVE_65", "J", { STAT_BORDNETZSPANNUNG_WERT: 11.0 })];
    expect(lowVoltageWarning(r, undefined)).toBeNull();
    expect(lowVoltageWarning([read("NVE_65", "J", { STAT_BORDNETZSPANNUNG_WERT: 12.2 })], 12.2)).toBeNull();
  });

  it("takes the lowest of two readings, matching the field name in any case", () => {
    const w = lowVoltageWarning([read("A", "J1", { stat_ubatt_ibs_wert: "11.9" }), read("B", "J2", { STAT_BORDNETZSPANNUNG_WERT: 11.5 })], 12.2);
    expect(w).toContain("battery 11.5 V (B J2)");
  });

  it("names from the agent are cleaned; an empty variant falls back to the ECU", () => {
    const w = lowVoltageWarning([{ ecu: "NVE_65", job: "STATUS\u001b[2JX\nY", variant: "", sets: [{ STAT_BORDNETZSPANNUNG_WERT: 11.5 }] }], 12.2);
    expect(w).toMatch(/^WARNING: battery 11\.5 V \(NVE_65 STATUS[^\u001b\n]*\) is below/);
  });

  it("non-numeric value ignored", () => {
    expect(lowVoltageWarning([read("A", "J", { STAT_BORDNETZSPANNUNG_WERT: "n/a" }), read("A", "J", { STAT_BORDNETZSPANNUNG_WERT: null })], 12.2)).toBeNull();
  });
});
