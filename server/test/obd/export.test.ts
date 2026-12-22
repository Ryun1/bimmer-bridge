import { describe, expect, it } from "vitest";
import { sessionCsv } from "../../src/obd/export.js";
import { isSample, readSession, type Session } from "../../src/obd/summary.js";
import type { SessionLine } from "../../src/obd/sessionFile.js";
import { DRIVE_FIXTURE } from "./driveFixture.js";

const session = (lines: unknown[]): Session => ({
  header: { type: "header", format: "bimmer-bridge-obdlog", version: 1, session: "s", started: "2026-12-15T09:00:00.000Z" },
  lines: lines as SessionLine[],
  torn: false,
  ended: false,
});
const HEAD = "\uFEFFtime,offset_s,pid,key,name,value,unit,note";

describe("sessionCsv", () => {
  it("one row per line of the log, each with its own time; a gap, a failed reading and the end have no value", () => {
    const csv = sessionCsv(
      session([
        { t: "2026-12-15T09:00:00.120Z", m: 120, pid: "05", v: 90, lat: 40 },
        { t: "2026-12-15T09:00:00.400Z", m: 400, pid: "ATRV", v: 13.9, lat: 20 },
        { type: "error", t: "2026-12-15T09:00:00.700Z", m: 700, pid: "03", status: "no_data" },
        { type: "gap", from: "2026-12-15T09:00:01.000Z", to: "2026-12-15T09:00:27.000Z", m0: 1000, m1: 27000, reason: "link dropped", attempts: 2 },
        { type: "end", t: "2026-12-15T09:00:28.000Z", m: 28000, reason: "stopped by the user", samples: 2, gaps: 1 },
      ]),
    );
    expect(csv).toEqual({
      readings: 2,
      gaps: 1,
      text: [
        HEAD,
        "2026-12-15T09:00:00.120Z,0.120,05,coolant,Coolant temperature,90,°C,",
        "2026-12-15T09:00:00.400Z,0.400,ATRV,volts,voltage at the reader's port (ATRV),13.9,V,",
        '2026-12-15T09:00:00.700Z,0.700,03,fuel_status,"Fuel system status (bank 1, bit-coded)",,,no_data',
        "2026-12-15T09:00:01.000Z,1.000,,,,,,gap 26 s: link dropped",
        "2026-12-15T09:00:28.000Z,28.000,,,,,,end: stopped by the user",
        "",
      ].join("\n"),
    });
  });

  it("a reading of a module other than the engine says which in the note", () => {
    const csv = sessionCsv(session([{ t: "2026-12-15T09:00:00.120Z", m: 120, pid: "0C", v: 640, lat: 40, src: "18" }]));
    expect(csv.text).toContain("0.120,0C,rpm,Engine speed,640,rpm,module 18\n");
    expect(csv.readings).toBe(1);
  });

  it("quotes a comma, a quote and a line break, and a spreadsheet never gets a formula", () => {
    const { text } = sessionCsv(
      session([
        { type: "gap", from: "2026-12-15T09:00:01.000Z", to: "2026-12-15T09:00:02.000Z", m0: 1000, m1: 2000, reason: 'a "b", c\nd', attempts: 0 },
        { type: "error", t: "2026-12-15T09:00:03.000Z", m: 3000, pid: "0C", status: "=1+1" },
      ]),
    );
    expect(text).toContain(',"gap 1 s: a ""b"", c\nd"\n');
    expect(text).toMatch(/,'=1\+1\n$/);
  });

  it("a reading with no usable value is an empty cell, never NaN, and is not counted", () => {
    const csv = sessionCsv(session([{ t: "2026-12-15T09:00:00.000Z", m: 0, pid: "0C", v: "x", lat: 1 }, { t: "2026-12-15T09:00:01.000Z", pid: "0C", v: null, lat: 1 }]));
    expect(csv.readings).toBe(0);
    expect(csv.text).not.toMatch(/NaN|null|undefined/);
    expect(csv.text).toContain("2026-12-15T09:00:01.000Z,,0C,rpm,Engine speed,,rpm,no usable value\n");
  });

  it("the 10-minute drive fixture: every reading with its value and time, and its one gap", () => {
    const s = readSession(DRIVE_FIXTURE);
    const { text, readings, gaps } = sessionCsv(s);
    const rows = text.trimEnd().split("\n").slice(1);
    expect(rows).toHaveLength(s.lines.length);
    expect(gaps).toBe(1);
    const samples = s.lines.filter(isSample);
    expect(readings).toBe(samples.length);
    const read = rows.map((r) => r.split(",")).filter((c) => c[2] !== "" && c[7] === "");
    expect(read.map((c) => [c[0], c[2], Number(c[5])])).toEqual(samples.map((l) => [l.t, l.pid, l.v]));
    expect(rows.filter((r) => /,gap 26 s: /.test(r))).toHaveLength(1);
  });
});
