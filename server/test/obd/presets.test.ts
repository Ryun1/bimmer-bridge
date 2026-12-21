import { describe, expect, it } from "vitest";
import { pidByKey } from "../../src/obd/pids.js";
import { COLDSTART_MAX_MINUTES, PRESETS, presetWeights } from "../../src/obd/presets.js";

describe("presets", () => {
  it("coldstart: rpm 4, short-term trims 3, load 2, the slow values and the fuel system status 1", () => {
    expect(presetWeights("coldstart")).toEqual({ rpm: 4, stft_b1: 3, stft_b2: 3, load: 2, coolant: 1, iat: 1, ltft_b1: 1, ltft_b2: 1, throttle: 1, fuel_status: 1 });
    expect(COLDSTART_MAX_MINUTES).toBe(10);
  });

  it("every preset that logs fuel trims also logs what obd_log_compare joins them to: rpm, load, coolant and the fuel system status", () => {
    for (const [name, list] of Object.entries(PRESETS)) {
      const keys = list.map((p) => p.key);
      if (!keys.some((k) => k.startsWith("stft_"))) continue;
      for (const need of ["rpm", "load", "coolant", "fuel_status", "ltft_b1", "ltft_b2"]) expect(keys, `${name}: ${need}`).toContain(need);
    }
  });

  it("every preset's keys are in the PID table", () => {
    for (const [name, list] of Object.entries(PRESETS)) for (const p of list) expect(pidByKey(p.key), `${name}: ${p.key}`).toBeDefined();
  });
});
