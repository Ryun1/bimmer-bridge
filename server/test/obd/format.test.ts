import { describe, expect, it } from "vitest";
import { formatDtcs, formatLogStatus, formatRead, type DtcResult } from "../../src/obd/format.js";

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
