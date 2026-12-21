import { describe, expect, it } from "vitest";
import { pidByKey } from "../../src/obd/pids.js";
import { PRESETS, presetWeights } from "../../src/obd/presets.js";
import { WeightedScheduler } from "../../src/obd/scheduler.js";

describe("WeightedScheduler", () => {
  it("weights {a:2,b:1} over 6 calls give a,b,a,a,b,a", () => {
    const s = new WeightedScheduler({ a: 2, b: 1 });
    expect(Array.from({ length: 6 }, () => s.next())).toEqual(["a", "b", "a", "a", "b", "a"]);
  });

  it("spreads 4:2:1 evenly (A B A C A B A), not in runs", () => {
    const s = new WeightedScheduler({ A: 4, B: 2, C: 1 });
    expect(Array.from({ length: 7 }, () => s.next()).join(" ")).toEqual("A B A C A B A");
  });

  it("gives each key its share of the picks over many rounds", () => {
    const w = presetWeights("drive");
    const s = new WeightedScheduler(w);
    const total = Object.values(w).reduce((a, b) => a + b, 0);
    const counts = new Map<string, number>();
    for (let i = 0; i < total * 10; i++) {
      const k = s.next();
      counts.set(k, (counts.get(k) ?? 0) + 1);
    }
    for (const [k, weight] of Object.entries(w)) expect(counts.get(k)).toBe(weight * 10);
  });

  it("refuses an empty set or a weight that is not a positive number", () => {
    expect(() => new WeightedScheduler({})).toThrow();
    expect(() => new WeightedScheduler({ a: 0 })).toThrow();
    expect(() => new WeightedScheduler({ a: -1 })).toThrow();
    expect(() => new WeightedScheduler({ a: Number.NaN })).toThrow();
  });
});

describe("PRESETS", () => {
  it("has the spike's weights and only known PID keys", () => {
    expect(presetWeights("drive")).toEqual({ rpm: 4, speed: 4, load: 3, throttle: 3, maf: 2, timing: 2, coolant: 1, iat: 1 });
    expect(presetWeights("warmup")).toEqual({ rpm: 2, coolant: 1, iat: 1, stft_b1: 2, stft_b2: 2, ltft_b1: 1, ltft_b2: 1, load: 2, fuel_status: 1 });
    expect(presetWeights("trims")).toEqual({ stft_b1: 3, stft_b2: 3, o2_b1s1: 3, o2_b2s1: 3, maf: 2, load: 2, rpm: 2, ltft_b1: 1, ltft_b2: 1, coolant: 1, fuel_status: 1 });
    for (const preset of Object.values(PRESETS)) for (const { key } of preset) expect(pidByKey(key)?.key).toBe(key);
  });
});
