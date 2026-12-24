import { describe, expect, it } from "vitest";
import { formatDtcs, formatLogStatus, formatLogStop, formatRead, type DtcResult, type ReadValue } from "../../src/obd/format.js";

const RPM = { pid: "0C", key: "rpm", name: "Engine speed", unit: "rpm", value: 1500 };
const BASE: DtcResult = { volts: 12.6, mil: true, count: 2, stored: [{ source: "12", codes: ["P0128", "P0300"] }], pending: [], freezeFrame: { dtc: "P0128", values: [RPM] } };

describe("formatDtcs", () => {
  it("gives each module's warning light and count, and names the freeze frame's module", () => {
    const text = formatDtcs(
      {
        ...BASE,
        modules: [
          { source: "18", mil: false, count: 0 },
          { source: "12", mil: true, count: 2 },
        ],
        freezeFrame: { ...BASE.freezeFrame, source: "12" },
      },
      undefined,
    );
    expect(text.split("\n")).toEqual([
      "MIL (check engine light): on; 2 stored codes (01 01).",
      "  module 18: off, 0 stored codes",
      "  module 12: on, 2 stored codes",
      "Stored codes (03): P0128, P0300 (module 12)",
      "Pending codes (07): none",
      "Freeze frame (02, frame 00) of module 12, stored with P0128:",
      "  Engine speed (rpm, 0C): 1500 rpm",
    ]);
  });

  it("an older recorder's answer, with neither, prints as it did", () => {
    expect(formatDtcs(BASE, undefined).split("\n")).toEqual([
      "MIL (check engine light): on; 2 stored codes (01 01).",
      "Stored codes (03): P0128, P0300 (module 12)",
      "Pending codes (07): none",
      "Freeze frame (02, frame 00), stored with P0128:",
      "  Engine speed (rpm, 0C): 1500 rpm",
    ]);
  });
});

it("a PID that was never sent says so, unlike one the reader did not answer", () => {
  const v = { pid: "0C", key: "rpm", name: "Engine speed", unit: "rpm", value: null };
  const text = formatRead({ values: [{ ...v, status: "timeout" }, { ...v, status: "reader_busy" }] }, undefined);
  expect(text).toContain("NO DATA (no answer in time)");
  expect(text).toContain("NO DATA (not asked: the reader had not finished an earlier line)");
});

it("the running log names the module of a last value that is not the engine's", () => {
  const pid = { pid: "0C", key: "rpm", name: "Engine speed", unit: "rpm", ratePerSec: 1 };
  const status = (last: { v: number; t: string; src?: string }) =>
    formatLogStatus({ running: true, session: "s", samples: 1, gaps: 0, pids: [{ ...pid, last }] });
  expect(status({ v: 640, t: "2026-12-15T09:00:00.000Z", src: "18" })).toMatch(/last 640 rpm \(module 18\) at /);
  expect(status({ v: 750, t: "2026-12-15T09:00:00.000Z" })).toMatch(/last 750 rpm at /);
});

describe("values in words and in miles", () => {
  const v = (key: string, value: number | null, unit = "%"): ReadValue => ({ pid: "00", key, name: key, unit, value });
  const read = (...values: ReadValue[]) => formatRead({ values }, undefined).split("\n").slice(1);

  it("speed prints in mph with km/h in brackets, a distance in miles", () => {
    expect(read(v("speed", 100, "km/h"), v("speed", 0, "km/h"), v("mil_distance", 1609, "km"))).toEqual([
      "speed (speed, 00): 62.1 mph (100 km/h)",
      "speed (speed, 00): 0 mph (0 km/h)",
      "mil_distance (mil_distance, 00): 999 mi (1,609 km)",
    ]);
  });

  it.each([
    [1, "open loop, engine not warm enough"],
    [2, "closed loop"],
    [4, "open loop, engine load or fuel cut"],
    [8, "open loop, system fault"],
    [16, "closed loop, fault in an O2 sensor"],
    [0, "not a status the standard names"],
  ])("fuel_status %i is %s", (n, text) => {
    expect(read(v("fuel_status", n, ""))[0]).toBe(`fuel_status (fuel_status, 00): ${n} (${text})`);
  });

  it("trims read with an open-loop status get a line that says so; closed loop, no trims or no status do not", () => {
    expect(read(v("fuel_status", 1, ""), v("stft_b1", 0)).at(-1)).toMatch(/^These fuel trims were read in open loop \(open loop, engine not warm enough\)/);
    expect(read(v("fuel_status", 2, ""), v("stft_b1", 0))).toHaveLength(2);
    expect(read(v("fuel_status", 1, ""), v("rpm", 700, "rpm"))).toHaveLength(2);
    expect(read(v("fuel_status", 1, ""), v("stft_b1", null))).toHaveLength(2);
    expect(read(v("stft_b1", 0))).toHaveLength(1);
  });

  it("so do those of a freeze frame", () => {
    const text = formatDtcs({ ...BASE, freezeFrame: { dtc: "P0128", values: [v("fuel_status", 4, ""), v("ltft_b2", 3)] } }, undefined);
    expect(text).toContain("\n  These fuel trims were read in open loop (open loop, engine load or fuel cut)");
  });
});

describe("a log's time limit", () => {
  const status = { running: true, session: "s", samples: 1, gaps: 0, pids: [], elapsedMs: 112_000 };

  it("the status says how much is left, and nothing with no limit", () => {
    expect(formatLogStatus({ ...status, maxMinutes: 4 })).toContain("1 min 52 s so far of 4 min; it stops by itself in 2 min 08 s");
    expect(formatLogStatus(status)).toContain("1 min 52 s so far.\n");
  });

  it("the stop says when it was cut short, not when it ran its time or had none", () => {
    const stop = { stopped: true, session: "s", endReason: "stopped by the user", elapsedMs: 112_000 };
    expect(formatLogStop({ ...stop, maxMinutes: 4 })).toMatch(/^OBD log stopped: s \(stopped by the user at 1 min 52 s of 4 min\)\./);
    expect(formatLogStop(stop)).toMatch(/^OBD log stopped: s \(stopped by the user\)\./);
    expect(formatLogStop({ ...stop, endReason: "duration reached", elapsedMs: 240_010, maxMinutes: 4 })).toMatch(/\(duration reached\)\./);
  });
});
