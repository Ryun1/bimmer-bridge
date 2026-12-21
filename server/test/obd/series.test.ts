import { describe, expect, it } from "vitest";
import { seriesText } from "../../src/obd/series.js";
import { isSample, readSession, type Session } from "../../src/obd/summary.js";
import type { SessionLine } from "../../src/obd/sessionFile.js";
import { DRIVE_FIXTURE } from "./driveFixture.js";

const START = Date.parse("2026-12-15T09:00:00.000Z");
const at = (m: number) => new Date(START + m).toISOString();
const rd = (sec: number, pid: string, v: unknown, wallShiftSec = 0) => ({ t: at((sec + wallShiftSec) * 1000), m: sec * 1000, pid, v, lat: 40 });
const gap = (from: number, to: number, reason = "link dropped", wallTo = to) => ({ type: "gap", from: at(from * 1000), to: at(wallTo * 1000), m0: from * 1000, m1: to * 1000, reason, attempts: 1 });
const session = (lines: unknown[], ended = true): Session => ({
  header: { type: "header", format: "bimmer-bridge-obdlog", version: 1, session: "s", label: "test", started: at(0) },
  lines: lines as SessionLine[],
  torn: false,
  ended,
});
const table = (text: string) => (text.split("\n\n")[1] ?? "").split("\n");
/** rpm = 1000 + second, once a second, over [from, to). */
const ramp = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => rd(from + i, "0C", 1000 + from + i));

describe("seriesText", () => {
  it("the mean per bucket in a column per PID, at the bucket's start, empty where a PID has no reading", () => {
    const text = seriesText(session([rd(0, "0C", 700), rd(4, "0C", 801), rd(5, "05", 20), rd(12, "0C", 900.04), rd(21, "05", 21.5), rd(22, "0C", 1000)]), { pids: ["rpm", "coolant"], bucketSec: 10 });
    expect(table(text)).toEqual(["time,offset_s,rpm,coolant", `${at(0)},0,750.5,20`, `${at(10_000)},10,900,`, `${at(20_000)},20,1000,21.5`]);
    expect(text).toContain("Mean per 10 s; time is the bucket's start (UTC)");
    expect(text).toContain("Columns: rpm = Engine speed, rpm; coolant = Coolant temperature, °C.");
    expect(text).not.toContain("Gaps");
  });

  it("a gap shorter than a bucket leaves an empty row between the readings on its two sides", () => {
    // Inside a bucket with readings on both sides.
    expect(table(seriesText(session([...ramp(0, 14), gap(14, 17), ...ramp(17, 30)]), { pids: ["rpm"], bucketSec: 10 }))).toEqual([
      "time,offset_s,rpm", `${at(0)},0,1005`, `${at(10_000)},10,1014`, `${at(14_000)},14,`, `${at(20_000)},20,1025`,
    ]);
    // At the start of a bucket: all of the bucket was read after it.
    const early = table(seriesText(session([...ramp(0, 10), gap(10.2, 13), ...ramp(13, 20)]), { pids: ["rpm"], bucketSec: 10 }));
    expect(early).toEqual(["time,offset_s,rpm", `${at(0)},0,1005`, `${at(9999)},9.999,`, `${at(10_000)},10,1016`]);
  });

  it("a gap over whole buckets is their empty rows, with none added", () => {
    const text = seriesText(session([...ramp(0, 10), gap(10, 30), ...ramp(30, 40)]), { pids: ["rpm"], bucketSec: 10 });
    expect(table(text)).toEqual(["time,offset_s,rpm", `${at(0)},0,1005`, `${at(10_000)},10,`, `${at(20_000)},20,`, `${at(30_000)},30,1035`]);
    expect(text).toContain(`Gaps (never join a line across one): ${at(10_000)}, 20 s, link dropped.`);
  });

  it("a Mac that slept (no monotonic time passed): an empty row, and the times after it are the wall clock's", () => {
    const hour = 3600;
    const lines = [...ramp(0, 15), gap(15, 15, "mac slept", 15 + hour), ...Array.from({ length: 15 }, (_, i) => rd(15 + i, "0C", 2000, hour))];
    const text = seriesText(session(lines), { pids: ["rpm"], bucketSec: 10 });
    expect(table(text).slice(3)).toEqual([`${at(15_000)},15,`, `${at((20 + hour) * 1000)},20,2000`]);
    expect(text).toContain("3600 s, mac slept");
    const times = table(text).slice(1).map((r) => Date.parse(r.split(",")[0] ?? ""));
    expect(times).toEqual([...times].sort((a, b) => a - b));
  });

  it("takes hex, any case and volts, drops a PID given twice, and names one the log does not hold", () => {
    const text = seriesText(session([rd(0, "0C", 700), rd(1, "ATRV", 13.92)]), { pids: ["0c", "RPM", "volts", "maf"] });
    expect(table(text)).toEqual(["time,offset_s,rpm,volts", `${at(0)},0,700,13.92`]);
    expect(text).toContain("Left out, no reading in this window: maf.");
    expect(() => seriesText(session([]), { pids: ["nope"] })).toThrow(/Unknown OBD PID "nope"/);
  });

  it("no reading at all of what was asked: says so with what the window holds, and gives no table", () => {
    const s = session([rd(0, "0C", 700), rd(1, "05", 20)]);
    expect(seriesText(s, { pids: ["maf"] })).toMatch(/\nNo reading of maf in this window\. It holds: coolant, rpm\.$/);
    expect(seriesText(session([]), { pids: ["maf"] })).toMatch(/The window holds no readings\.$/);
  });

  it("skips a value that is not a number, and says when the log has no end line", () => {
    const text = seriesText(session([rd(0, "0C", 700), rd(1, "0C", "x"), rd(2, "0C", null), { t: at(3000), pid: "0C", v: 5, lat: 1 }], false), { pids: ["rpm"] });
    expect(table(text)).toEqual(["time,offset_s,rpm", `${at(0)},0,700`]);
    expect(text).toContain("The log has no end line: it is still running, or it was cut off.");
  });

  it("from, to and bucketSec: the window, and a bucket raised past 240 rows with a note", () => {
    const s = session(ramp(0, 1000));
    expect(table(seriesText(s, { pids: ["rpm"], from: "+01:00", to: "+01:29", bucketSec: 10 })).slice(1)).toEqual([`${at(60_000)},60,1065`, `${at(70_000)},70,1075`, `${at(80_000)},80,1085`]);
    const raised = seriesText(s, { pids: ["rpm"], bucketSec: 1 });
    expect(raised).toContain("Mean per 5 s (1 s asked: raised to 5 s, at most 240 rows)");
    expect(() => seriesText(s, { pids: ["rpm"], from: "+02:00", to: "+01:00" })).toThrow(/is before/);
  });

  it("the 10-minute drive: its means match the log, about 60 rows at most, and its 26 s gap breaks the line", () => {
    const s = readSession(DRIVE_FIXTURE);
    const text = seriesText(s, { pids: ["coolant"] });
    const rows = table(text).slice(1).map((r) => r.split(","));
    expect(rows.length).toBeLessThanOrEqual(63);
    const k = rows.findIndex((r) => r[2] !== "" && Number(r[1]) >= 100);
    const [lo, width] = [Number(rows[k]?.[1]) * 1000, 10_000];
    const vs = s.lines.filter(isSample).filter((l) => l.pid === "05" && l.m >= lo && l.m < lo + width).map((l) => l.v);
    expect(Number(rows[k]?.[2])).toBeCloseTo(vs.reduce((a, b) => a + b, 0) / vs.length, 1);
    // +05:00 to +05:26.
    expect(rows.some((r) => r[2] === "" && Number(r[1]) >= 299 && Number(r[1]) <= 326)).toBe(true);
    expect(text).toMatch(/Gaps \(never join a line across one\): 2026-12-15T09:05:0\S+, 26 s, /);
  });

  it("two hours at six readings a second with six PIDs stays small", () => {
    const pids = ["0C", "0D", "04", "11", "05", "0F"];
    const lines = Array.from({ length: 43_200 }, (_, i) => rd(i / 6, pids[i % 6] ?? "0C", 1234.567 + i));
    expect(seriesText(session(lines), { pids: ["rpm", "speed", "load", "throttle", "coolant", "iat"] }).length).toBeLessThan(8000);
  });
});
