import { describe, expect, it } from "vitest";
import { chartSeries, seriesText } from "../../src/obd/series.js";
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
    expect(text).toContain("Mean per 10 s; time is the bucket's start (UTC;");
    expect(text).toContain("Columns: rpm = Engine speed, rpm; coolant = Coolant temperature, °C.");
    expect(text).not.toContain("Gaps:");
  });

  it("a gap shorter than a bucket splits it: an empty row, then the readings after the gap at their own time", () => {
    expect(table(seriesText(session([...ramp(0, 14), gap(14, 17), ...ramp(17, 30)]), { pids: ["rpm"], bucketSec: 10 }))).toEqual([
      "time,offset_s,rpm", `${at(0)},0,1005`, `${at(10_000)},10,1012`, `${at(13_001)},13.001,`, `${at(17_000)},17,1018`, `${at(20_000)},20,1025`,
    ]);
    // At the start of a bucket.
    expect(table(seriesText(session([...ramp(0, 10), gap(10.2, 13), ...ramp(13, 20)]), { pids: ["rpm"], bucketSec: 10 }))).toEqual([
      "time,offset_s,rpm", `${at(0)},0,1005`, `${at(9001)},9.001,`, `${at(13_000)},13,1016`,
    ]);
  });

  it("a PID read rarely is not joined across a gap that another PID's readings surround", () => {
    const text = seriesText(session([...ramp(0, 5), rd(5, "05", 20), ...ramp(6, 14), gap(14, 17), ...ramp(17, 18), rd(18, "05", 80), ...ramp(19, 30)]), { pids: ["rpm", "coolant"], bucketSec: 10 });
    const rows = table(text).slice(1).map((r) => r.split(","));
    const [before, blank, after] = [rows.findIndex((r) => r[3] === "20"), rows.findIndex((r) => r[2] === "" && r[3] === ""), rows.findIndex((r) => r[3] === "80")];
    expect(before).toBeGreaterThanOrEqual(0);
    expect(blank).toBeGreaterThan(before);
    expect(after).toBeGreaterThan(blank);
  });

  it("a gap over whole buckets is one empty row; so are over 30 s with no reading, but not a PID read every 10 s", () => {
    const text = seriesText(session([...ramp(0, 10), gap(10, 30), ...ramp(30, 40)]), { pids: ["rpm"], bucketSec: 10 });
    expect(table(text)).toEqual(["time,offset_s,rpm", `${at(0)},0,1005`, `${at(9001)},9.001,`, `${at(30_000)},30,1035`]);
    expect(text).toContain(`Gaps: ${at(10_000)}, 20 s, link dropped.`);
    expect(table(seriesText(session([rd(0, "05", 20), rd(40, "05", 22)]), { pids: ["coolant"], bucketSec: 10 }))).toEqual(["time,offset_s,coolant", `${at(0)},0,20`, `${at(1)},0.001,`, `${at(40_000)},40,22`]);
    expect(table(seriesText(session([rd(0, "ATRV", 14), rd(10, "ATRV", 14), rd(20, "ATRV", 14)]), { pids: ["volts"], bucketSec: 5 }))).toHaveLength(4);
  });

  it("over 30 s with no reading inside one bucket splits it too: no mean of both sides, no two rows with one time", () => {
    expect(table(seriesText(session([rd(0, "05", 90), rd(4, "05", 90), rd(95, "05", 30), rd(130, "05", 28)]), { pids: ["coolant"], bucketSec: 120 }))).toEqual([
      "time,offset_s,coolant", `${at(0)},0,90`, `${at(4001)},4.001,`, `${at(95_000)},95,30`, `${at(95_001)},95.001,`, `${at(130_000)},130,28`,
    ]);
    const near = table(seriesText(session([rd(59.999, "05", 1), rd(95, "05", 2)]), { pids: ["coolant"], bucketSec: 60 })).slice(1).map((r) => r.split(",")[0]);
    expect(new Set(near).size).toBe(near.length);
  });

  it("the first row is never timed in or before a gap that comes before it", () => {
    const s = session([gap(0, 3), ...ramp(3, 14), gap(14, 17), ...ramp(17, 20)]);
    expect(table(seriesText(s, { pids: ["rpm"], bucketSec: 10 }))[1]).toBe(`${at(3000)},3,1006`);
    expect(table(seriesText(s, { pids: ["rpm"], bucketSec: 10, from: "+00:15" }))).toEqual(["time,offset_s,rpm", `${at(17_000)},17,1018`]);
  });

  it("a Mac that slept (no monotonic time passed): the two sides never share a mean, and the times after it are the wall clock's", () => {
    const hour = 3600;
    // As the logger writes it: the gap's m0 is the loop before the last reading.
    const lines = [rd(0, "0C", 1000), rd(10.1, "0C", 1900), gap(10, 10.3, "mac slept", 10.3 + hour), ...Array.from({ length: 19 }, (_, i) => rd(11 + i, "0C", 2000, hour))];
    const text = seriesText(session(lines), { pids: ["rpm"], bucketSec: 10 });
    expect(table(text).slice(1)).toEqual([`${at(0)},0,1000`, `${at(10_000)},10,1900`, `${at(10_101)},10.101,`, `${at((11 + hour) * 1000)},11,2000`, `${at((20 + hour) * 1000)},20,2000`]);
    expect(text).toContain("3600 s, mac slept");
  });

  it("the Mac's clock set back during a log: the rows stay in time order", () => {
    const text = seriesText(session([rd(0, "0C", 1), rd(10, "0C", 2, -30), gap(11, 12), rd(13, "0C", 3, -30), rd(21, "0C", 4, -30)]), { pids: ["rpm"], bucketSec: 10 });
    const times = table(text).slice(1).map((r) => Date.parse(r.split(",")[0] ?? ""));
    expect(times).toEqual([...times].sort((a, b) => a - b));
  });

  it("a coded value (fuel system status) is the last reading, never a mean of codes", () => {
    const text = seriesText(session([rd(0, "03", 1), rd(1, "03", 1), rd(2, "03", 2)]), { pids: ["fuel_status"], bucketSec: 10 });
    expect(table(text)[1]).toBe(`${at(0)},0,2`);
    expect(text).toContain("(a code: the last reading, not the mean)");
  });

  it("lines that parse but are malformed neither throw nor fill memory", () => {
    const text = seriesText(session([rd(0, "0C", 700), { t: at(1), m: 1, v: 5, lat: 1 }, { type: "gap", m0: 1, m1: 2 }, { t: at(1), m: 1e200, pid: "0C", v: 5, lat: 1 }, { t: "?", m: 3, pid: "0C", v: 5, lat: 1 }]), { pids: ["rpm"] });
    expect(table(text)[1]).toBe(`${at(0)},0,700`);
    expect(seriesText(session([{ t: at(1), m: 1, v: 5, lat: 1 }]), { pids: ["rpm"] })).toMatch(/holds no readings/);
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
    expect(rows.some((r) => r[2] === "" && Number(r[1]) >= 295 && Number(r[1]) <= 301)).toBe(true);
    expect(text).toMatch(/Gaps: 2026-12-15T09:05:0\S+, 26 s, /);
  });

  it("a PID two modules answered is the engine's readings alone, and says what it left out; one only another module answered names it", () => {
    const from = (sec: number, pid: string, v: number, src: string) => ({ ...rd(sec, pid, v), src });
    const text = seriesText(session([rd(0, "0C", 800), from(1, "0C", 0, "18"), rd(2, "0C", 900), from(3, "0D", 50, "18"), from(4, "0D", 52, "18")]), { pids: ["rpm", "speed"], bucketSec: 10 });
    expect(table(text)).toEqual(["time,offset_s,rpm,speed", `${at(0)},0,850,51`]);
    expect(text).toContain("Modules: rpm: 1 reading of module 18 left out; speed: module 18's.");
  });

  it("no word of modules when every reading is the engine's, or for a PID not asked for", () => {
    expect(seriesText(session([rd(0, "0C", 800), { ...rd(1, "0D", 5), src: "18" }]), { pids: ["rpm"] })).not.toMatch(/module/i);
  });

  it("two hours at six readings a second with six PIDs stays small", () => {
    const pids = ["0C", "0D", "04", "11", "05", "0F"];
    const lines = Array.from({ length: 43_200 }, (_, i) => rd(i / 6, pids[i % 6] ?? "0C", 1234.567 + i));
    expect(seriesText(session(lines), { pids: ["rpm", "speed", "load", "throttle", "coolant", "iat"] }).length).toBeLessThan(8000);
  });
});

describe("chartSeries", () => {
  const from = (sec: number, pid: string, v: number, src: string) => ({ ...rd(sec, pid, v), src });

  it("draws one module's readings per PID: the engine's, else another's, which its column names", () => {
    const { columns, points } = chartSeries(session([from(0, "0C", 600, "18"), rd(0, "0C", 800), from(1, "05", 40, "18"), from(2, "05", 90, "29")]), ["05", "0C"], 3);
    expect(columns.map((c) => c.name)).toEqual(["Coolant temperature (module 18, not the engine)", "Engine speed"]);
    const drawn = (i: number) => points.map((p) => p.values[i]).filter((v) => v !== null);
    expect(drawn(0)).toEqual([40]);
    expect(drawn(1)).toEqual([800]);
  });
});
