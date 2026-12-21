import { describe, expect, it } from "vitest";
import { dashboardPids } from "../../src/obd/dashboardMeta.js";
import { pidByKey, PIDS, type PidDef } from "../../src/obd/pids.js";
import { PRESETS } from "../../src/obd/presets.js";
import { DEFAULT_THRESHOLDS } from "../../src/obd/summary.js";

const def = (key: string): PidDef => {
  const d = pidByKey(key);
  if (d === undefined) throw new Error(`no PID ${key}`);
  return d;
};
const defs = (...keys: string[]) => keys.map((k) => ({ def: def(k), weight: 1 }));

describe("dashboardPids", () => {
  it("lists the log's PIDs in the header's order, then engine speed when the log has none, then ATRV", () => {
    const pids = dashboardPids([
      { def: def("coolant"), weight: 2 },
      { def: def("stft_b1"), weight: 1 },
    ]);
    expect(pids.map((p) => [p.pid, p.key, p.weight])).toEqual([
      ["05", "coolant", 2],
      ["06", "stft_b1", 1],
      ["0C", "rpm", 0],
      ["ATRV", "volts", 0],
    ]);
    expect(pids[2]).toMatchObject({ name: "Engine speed", unit: "rpm", min: 0, max: 7000 });
    expect(pids[3]).toEqual({ pid: "ATRV", key: "volts", name: "Voltage at the OBD port (ATRV)", unit: "V", weight: 0, min: 10, max: 16, warnBelow: 12.2 });
  });

  it("does not add engine speed when the log holds it: it keeps the log's place and weight", () => {
    const pids = dashboardPids([
      { def: def("coolant"), weight: 1 },
      { def: def("rpm"), weight: 3 },
    ]);
    expect(pids.map((p) => [p.pid, p.weight])).toEqual([
      ["05", 1],
      ["0C", 3],
      ["ATRV", 0],
    ]);
  });

  it("gives each scaled key the spec's dial scale", () => {
    const want: Record<string, [number, number]> = {
      rpm: [0, 7000],
      speed: [0, 260],
      load: [0, 100],
      throttle: [0, 100],
      fuel_level: [0, 100],
      coolant: [0, 130],
      iat: [-20, 80],
      ambient: [-20, 80],
      stft_b1: [-30, 30],
      stft_b2: [-30, 30],
      ltft_b1: [-30, 30],
      ltft_b2: [-30, 30],
      maf: [0, 300],
      map: [0, 255],
      baro: [60, 110],
      timing: [-20, 60],
      o2_b1s1: [0, 1.275],
      o2_b2s4: [0, 1.275],
      lambda_b1s1: [0, 2],
      lambda_b2s2: [0, 2],
      ecu_volts: [10, 16],
    };
    for (const [key, [min, max]] of Object.entries(want)) {
      const p = dashboardPids(defs(key)).find((x) => x.key === key);
      expect([p?.min, p?.max], key).toEqual([min, max]);
    }
  });

  it("gives every other PID (the coded ones, counters) no dial", () => {
    for (const key of ["dtc_count", "fuel_status", "o2_present", "obd_standard", "run_time", "mil_distance"]) {
      const p = dashboardPids(defs(key)).find((x) => x.key === key);
      expect(p, key).toBeDefined();
      expect("min" in (p ?? {}) || "max" in (p ?? {}), key).toBe(false);
    }
  });

  it("every PID of the table has an entry with its file pid, name and unit", () => {
    const all = dashboardPids(PIDS.map((d) => ({ def: d, weight: 1 })));
    expect(all.map((p) => p.pid)).toEqual([...PIDS.map((d) => d.pid.toString(16).toUpperCase().padStart(2, "0")), "ATRV"]);
    for (const d of PIDS) expect(all.find((p) => p.key === d.key)).toMatchObject({ name: d.name, unit: d.unit });
  });

  it("takes its thresholds from the summary's: coolant, the trims and the port voltage, nothing else", () => {
    const pids = dashboardPids(defs("coolant", "stft_b1", "stft_b2", "ltft_b1", "ltft_b2", "rpm", "ecu_volts", "iat"));
    const th = (key: string) => {
      const p = pids.find((x) => x.key === key);
      return { warnAbove: p?.warnAbove, warnBelow: p?.warnBelow };
    };
    expect(th("coolant")).toEqual({ warnAbove: DEFAULT_THRESHOLDS.coolantHighC, warnBelow: undefined });
    expect(th("coolant").warnAbove).toBe(110);
    for (const k of ["stft_b1", "stft_b2"]) expect(th(k)).toEqual({ warnAbove: 15, warnBelow: -15 });
    for (const k of ["ltft_b1", "ltft_b2"]) expect(th(k)).toEqual({ warnAbove: 10, warnBelow: -10 });
    expect(th("volts")).toEqual({ warnAbove: undefined, warnBelow: 12.2 });
    for (const k of ["rpm", "ecu_volts", "iat"]) expect(th(k), k).toEqual({ warnAbove: undefined, warnBelow: undefined });
    // Absent, not undefined: the `log` event's JSON carries no empty keys.
    expect(Object.keys(pids.find((p) => p.key === "rpm") ?? {})).toEqual(["pid", "key", "name", "unit", "weight", "min", "max"]);
  });

  it("the port voltage's threshold is the recorder's warnBelowVolts when it has one", () => {
    expect(dashboardPids(defs("rpm"), { warnBelowVolts: 12.4 }).find((p) => p.key === "volts")?.warnBelow).toBe(12.4);
    expect(dashboardPids(defs("rpm"), { warnBelowVolts: undefined }).find((p) => p.key === "volts")?.warnBelow).toBe(12.2);
  });

  it("covers every preset: each preset's PIDs, then the two the logger adds", () => {
    for (const [name, preset] of Object.entries(PRESETS)) {
      const pids = dashboardPids(preset.map(({ key, weight }) => ({ def: def(key), weight })));
      const keys = preset.map((p) => def(p.key).key);
      expect(pids.slice(0, keys.length).map((p) => p.key), name).toEqual(keys);
      expect(pids.at(-1)?.pid, name).toBe("ATRV");
      expect(pids.filter((p) => p.pid === "0C"), name).toHaveLength(1);
    }
  });
});
