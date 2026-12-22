import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { eventLine, type CarEvent } from "../src/carLog.js";
import { localTime, valueText } from "../src/formatCommon.js";
import type { SessionSnapshot } from "../src/snapshotStore.js";
import { readTrendSeed, saveTrend, trendTable as tableOf, type TrendCode, type TrendOptions } from "../src/trend.js";
import { earlierRead } from "./kgmBlock3Fixture.js";
import { timeline } from "./stored.js";

/** The stored car session of 2026-12-02 (the reads the trend uses, `_TEL_*` fields left out). */
const session = (): SessionSnapshot => JSON.parse(readFileSync(new URL("./data/session-2026-12-02.json", import.meta.url), "utf8"));

/** The table of these sessions, each a visit; `before` and `earlier` are stored too, and not shown. */
function trendTable(shown: SessionSnapshot[], seed: Parameters<typeof tableOf>[2], codes: TrendCode[], offsets: Parameters<typeof tableOf>[4], o: Omit<TrendOptions, "before"> & { before?: SessionSnapshot; earlier?: SessionSnapshot[] } = {}): string {
  const { before, earlier = [], ...opts } = o;
  const t = timeline(...shown, ...(before ? [before] : []), ...earlier);
  return tableOf(t, shown.map((s) => t.visit(s.start)), seed, codes, offsets, { ...opts, before: before && t.visit(before.start) });
}

const CODES: TrendCode[] = [
  { ecu: "N62_TUE", code: "2DED", label: "2DED" },
  { ecu: "KGM_60", code: "9448", info: true, label: "MPM AUS" },
];

/** The table's rows (lines starting `| ` after the header and its rule), split into trimmed cells. */
function rows(text: string): string[][] {
  const lines = text.split("\n").filter((l) => l.startsWith("| "));
  return lines.slice(1).map((l) => l.slice(2, -2).split(" | ").map((c) => c.trim()));
}
const header = (text: string): string[] => text.split("\n").find((l) => l.startsWith("| Date"))!.slice(2, -2).split(" | ").map((c) => c.trim());
const cell = (text: string, row: number, col: string): string => rows(text)[row]![header(text).indexOf(col)]!;

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "ediabas-trend-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const seedFile = (value: unknown): string => {
  const p = join(dir, "trend-seed.json");
  writeFileSync(p, typeof value === "string" ? value : JSON.stringify(value));
  return p;
};

describe("readTrendSeed", () => {
  it("no file is null", () => {
    expect(readTrendSeed(join(dir, "none.json"))).toBeNull();
  });

  it("reads rows with date and source", () => {
    const p = seedFile([{ date: "2026-11-30", dashMi: 122300, soc: 78, restingV: 12.4, ibsV: 12.3, note: "after a week parked", source: "owner's notes" }]);
    expect(readTrendSeed(p)).toEqual({ rows: [{ date: "2026-11-30", dashMi: 122300, soc: 78, restingV: 12.4, ibsV: 12.3, note: "after a week parked", source: "owner's notes" }] });
  });

  it("date and source are required, numbers must be finite", () => {
    expect(readTrendSeed(seedFile([{ source: "x" }]))).toEqual({ error: expect.stringMatching(/row 0: date/) });
    expect(readTrendSeed(seedFile([{ date: "2026-02-30", source: "x" }]))).toEqual({ error: expect.stringMatching(/row 0: date/) });
    expect(readTrendSeed(seedFile([{ date: "2026-11-30" }]))).toEqual({ error: expect.stringMatching(/row 0: source/) });
    expect(readTrendSeed(seedFile([{ date: "2026-11-30", source: "x", soc: "78" }]))).toEqual({ error: expect.stringMatching(/row 0: soc/) });
    expect(readTrendSeed(seedFile('[{"date": "2026-11-30", "source": "x", "restingV": 1e999}]'))).toEqual({ error: expect.stringMatching(/row 0: restingV/) });
    expect(readTrendSeed(seedFile("{not json"))).toEqual({ error: "not valid JSON" });
    expect(readTrendSeed(seedFile({ rows: [] }))).toEqual({ error: expect.stringMatching(/list/) });
  });
});

describe("trendTable", () => {
  const read = (): SessionSnapshot => session();
  const seed = () => ({ rows: [{ date: "2026-11-30", soc: 78, restingV: 12.4, note: "after a week parked", source: "owner's notes" }] });

  it("the columns, in order", () => {
    const t = trendTable([read()], null, CODES, {});
    expect(header(t)).toEqual(["Date", "Source", "Car-on", "Dash mi", "Q SOC (Ah)", "SOC % (hand)", "SOC fit", "Sleep (newest 3)", "New cycles", "Off-drain mA (calc)", "IBS V", "Resting V", "Wake rows new", "2DED", "MPM AUS", "Notes"]);
  });

  it("one bridge read of 02/12 and a seed row for 30/11: two rows, oldest first, the seed marked hand", () => {
    const t = trendTable([read()], seed(), CODES, {});
    const r = rows(t);
    expect(r).toHaveLength(2);
    expect(cell(t, 0, "Date")).toBe("2026-11-30");
    expect(cell(t, 0, "Source")).toBe("hand: owner's notes");
    expect(cell(t, 0, "SOC % (hand)")).toBe("78 %");
    expect(cell(t, 0, "Q SOC (Ah)")).toBe("–");
    expect(cell(t, 0, "SOC fit")).toBe("–");
    expect(cell(t, 0, "Resting V")).toBe("12.4 V");
    expect(cell(t, 0, "Notes")).toBe("after a week parked");
    expect(cell(t, 0, "IBS V")).toBe("–");
    expect(cell(t, 0, "New cycles")).toBe("–");
    expect(cell(t, 0, "Off-drain mA (calc)")).toBe("–");
    expect(cell(t, 1, "Date")).toBe(localTime(new Date("2026-12-02T20:57:28Z")).slice(0, 16));
    expect(cell(t, 1, "Source")).toBe("bridge 2026-12-02T20:57:28Z");
    // PM_INFO_2: STAT_Q_SOC_AKTUELL_WERT (Ah in this module) and STAT_SOC_FIT_WERT.
    expect(cell(t, 1, "Q SOC (Ah)")).toBe("0 Ah");
    expect(cell(t, 1, "SOC % (hand)")).toBe("");
    expect(cell(t, 1, "SOC fit")).toBe("69.922 %");
    expect(cell(t, 1, "IBS V")).toBe("12.068 V");
    expect(cell(t, 1, "Sleep (newest 3)")).toBe("0 / 0 / 0");
    expect(cell(t, 1, "Resting V")).toBe("");
    // No KOMB60 STATUS_GWSZ_ANZEIGE in that session: not read.
    expect(cell(t, 1, "Dash mi")).toBe("–");
    // No read before it: the new rows cannot be told.
    expect(cell(t, 1, "Wake rows new")).toBe("?");
    expect(cell(t, 1, "New cycles")).toBe("?");
    expect(cell(t, 1, "Off-drain mA (calc)")).toBe("?");
    expect(cell(t, 1, "Car-on")).toBe(`${localTime(new Date("2026-12-02T20:57:34.345Z")).slice(11, 16)}–${localTime(new Date("2026-12-02T21:01:17.623Z")).slice(11, 16)}`);
    expect(t).not.toContain("session notes are not stored yet");
  });

  it("watched codes: present, absent, not read; an info code adds its detail's frequency", () => {
    const t = trendTable([read()], null, [...CODES, { ecu: "IHKA60", code: "1234", label: "IHKA" }], {});
    // 2DED is not in N62_TUE's fault memory of that read.
    expect(cell(t, 0, "2DED")).toBe("absent");
    expect(cell(t, 0, "MPM AUS")).toBe("present, frequency 5");
    expect(cell(t, 0, "IHKA")).toBe("not read");
  });

  it("a stored, not present code is stored", () => {
    const t = trendTable([read()], null, [{ ecu: "KGM_60", code: "9445", info: true, label: "RES SVA" }], {});
    expect(cell(t, 0, "RES SVA")).toBe("stored");
  });

  it("a bad seed keeps the bridge rows and says why in one line", () => {
    const t = trendTable([read()], { error: "row 0: source missing" }, CODES, {}, { seedPath: "/d/trend-seed.json" });
    expect(rows(t)).toHaveLength(1);
    expect(cell(t, 0, "Source")).toBe("bridge 2026-12-02T20:57:28Z");
    expect(t.split("\n").filter((l) => l.includes("trend-seed.json") && l.includes("row 0: source missing"))).toHaveLength(1);
  });

  it("wake rows new: counted by module against the previous bridge read", () => {
    const cur = session();
    const prev: SessionSnapshot = JSON.parse(JSON.stringify(cur));
    prev.start = "2026-11-28T10:00:00Z";
    const b3 = prev.reads["KGM_60:STATUS_HISTORIENSPEICHER_LESEN_BLOCK_3"]!;
    b3.sets = earlierRead(b3.sets as Record<string, unknown>[], 2, false) as typeof b3.sets;
    const t = trendTable([prev, cur], null, [], {});
    expect(cell(t, 0, "Wake rows new")).toBe("?");
    expect(cell(t, 1, "Wake rows new")).toMatch(/^2: /);
  });

  describe("new cycles and the calculated off-drain against the previous bridge row", () => {
    const PM1 = "N62_TUE:STATUS_SYSTEMCHECK_PM_INFO_1";
    const KEY = (i: number) => (i === 1 ? "STAT_RUHESTROM_VOR_1_ZYKLUS" : `STAT_RUHESTROM_VOR_${i}_ZYKLEN`);
    /** The 2026-12-02 session with its PM_INFO_1 cycles (VOR_1 … VOR_31) and charge counters set. */
    function withPm1(start: string, at: string, cycles: unknown[], c: { charge: number; discharge: number; running: number }): SessionSnapshot {
      const s = session();
      s.start = start;
      const r = s.reads[PM1]!;
      r.at = at;
      const set = r.sets[0]!;
      cycles.forEach((v, i) => (set[KEY(i + 1)] = v));
      Object.assign(set, { STAT_BATTERIELADUNG_GESAMT_WERT: c.charge, STAT_BATTERIEENTLADUNG_GESAMT_WERT: c.discharge, STAT_BATTENTLADUNG_GESAMT_BEI_MOTOR_LAEUFT_WERT: c.running });
      return s;
    }
    // 31 distinct stored values, newest first: only one shift fits.
    const older = Array.from({ length: 31 }, (_, i) => `${(i * 7) % 31} stored text`);
    const a = withPm1("2026-12-04T20:10:00Z", "2026-12-04T20:13:03Z", older, { charge: 832.744, discharge: 25.632, running: 0.878 });
    // Two new cycles: code 1 (newest), then code 0, as the DME stores them.
    const b = withPm1("2026-12-20T22:25:00Z", "2026-12-20T22:29:03Z", ["1 Ruhestromverletzung 80-200 mA", "0 keine Ruhestromverletzung", ...older.slice(0, 29)], {
      charge: 936.437,
      discharge: 111.266,
      running: 4.078,
    });

    it("counts the new cycles with the codes other than 0, and the engine-off average in whole mA", () => {
      const t = trendTable([a, b], null, [], {});
      expect(cell(t, 0, "New cycles")).toBe("?");
      expect(cell(t, 0, "Off-drain mA (calc)")).toBe("?");
      expect(cell(t, 1, "New cycles")).toBe("2: 1× 80–200 mA");
      expect(cell(t, 1, "Off-drain mA (calc)")).toBe("213");
      // The oldest shown row is compared with the read before it.
      const one = trendTable([b], null, [], {}, { before: a, olderReads: 1 });
      expect(cell(one, 0, "New cycles")).toBe("2: 1× 80–200 mA");
      expect(cell(one, 0, "Off-drain mA (calc)")).toBe("213");
      expect(t).toMatch(/^- New cycles: N62_TUE STATUS_SYSTEMCHECK_PM_INFO_1 completed sleep cycles new since the newest earlier bridge row that holds the read/m);
      expect(t).toMatch(/^- Off-drain mA \(calc\): calculated by the bridge from N62_TUE STATUS_SYSTEMCHECK_PM_INFO_1's charge counters/m);
    });

    it("a new cycle value the table cannot decode prints cut to 20 characters", () => {
      const odd = "Unbekannter Zustand der Ruhestromueberwachung, sehr lang";
      const c = withPm1("2026-12-20T22:25:00Z", "2026-12-20T22:29:03Z", [odd, ...older.slice(0, 30)], { charge: 936.437, discharge: 111.266, running: 4.078 });
      const t = trendTable([a, c], null, [], {});
      expect(cell(t, 1, "New cycles")).toBe(`1: 1× ${valueText(odd, 20)}`);
      expect(valueText(odd, 20).length).toBeLessThan(odd.length);
    });

    it("a row without the read compares with the newest earlier row that holds it (A, B without, C: C against A)", () => {
      const none = { ...session(), start: "2026-12-13T19:09:51Z" };
      delete none.reads[PM1];
      const t = trendTable([a, none, b], null, [], {});
      expect(cell(t, 1, "New cycles")).toBe("?");
      expect(cell(t, 2, "New cycles")).toBe("2: 1× 80–200 mA");
      expect(cell(t, 2, "Off-drain mA (calc)")).toBe("213");
      // Before the first shown row: the read before it, else the earlier reads.
      const viaBefore = trendTable([b], null, [], {}, { before: none, earlier: [a] });
      expect(cell(viaBefore, 0, "New cycles")).toBe("2: 1× 80–200 mA");
      expect(cell(viaBefore, 0, "Off-drain mA (calc)")).toBe("213");
      expect(t).toMatch(/^- New cycles: N62_TUE STATUS_SYSTEMCHECK_PM_INFO_1 completed sleep cycles new since the newest earlier bridge row that holds the read/m);
    });

    it("the Notes cell: the car log's events since the previous row, without ids, cut at 200 characters", () => {
      const ev = (id: string, at: string, note?: string): CarEvent => ({ id, at, day: false, kind: "fuse_out", item: "F36", modules: ["PGS_65_2"], added: "2026-12-21T00:00:00Z", ...(note ? { note } : {}) });
      const e1 = ev("e1", "2026-12-10T10:00:00Z");
      const e2 = { ...ev("e2", "2026-12-16T12:46:00Z"), kind: "fuse_in" as const, modules: undefined };
      const before = ev("e3", "2026-12-01T10:00:00Z");
      const t = trendTable([a, b], null, [], {}, { carLog: [before, e1, e2] });
      expect(cell(t, 0, "Notes")).toBe("");
      expect(cell(t, 1, "Notes")).toBe(`${eventLine(e1).replace(/ {2}\[e1\]$/, "")}; ${eventLine(e2).replace(/ {2}\[e2\]$/, "")}`);
      const long = trendTable([a, b], null, [], {}, { carLog: [ev("e1", "2026-12-10T10:00:00Z", "x".repeat(150)), ev("e2", "2026-12-11T10:00:00Z", "y".repeat(150))] });
      expect(cell(long, 1, "Notes")).toHaveLength(200);
      expect(cell(long, 1, "Notes").endsWith("…")).toBe(true);
      expect(long).toMatch(/^- Notes: bridge rows: the car log's events since the previous bridge row/m);
    });

    it("with an empty log the table is the same as without", () => {
      expect(trendTable([a, b], null, [], {}, { carLog: [] })).toBe(trendTable([a, b], null, [], {}));
    });

    it("0 new cycles; all new cycles code 0 is the count alone", () => {
      const same = withPm1("2026-12-20T22:25:00Z", "2026-12-20T22:29:03Z", older, { charge: 936.437, discharge: 111.266, running: 4.078 });
      expect(cell(trendTable([a, same], null, [], {}), 1, "New cycles")).toBe("0");
      const quiet = withPm1("2026-12-20T22:25:00Z", "2026-12-20T22:29:03Z", ["0 keine Ruhestromverletzung", "0 keine Ruhestromverletzung", ...older.slice(0, 29)], { charge: 936.437, discharge: 111.266, running: 4.078 });
      expect(cell(trendTable([a, quiet], null, [], {}), 1, "New cycles")).toBe("2");
    });

    it("off-drain is – when it cannot be calculated: a counter lower, reads under 6 h apart, the job not read", () => {
      const reset = withPm1("2026-12-20T22:25:00Z", "2026-12-20T22:29:03Z", older, { charge: 2, discharge: 1, running: 0.1 });
      expect(cell(trendTable([a, reset], null, [], {}), 1, "Off-drain mA (calc)")).toBe("–");
      const soon = withPm1("2026-12-05T02:11:00Z", "2026-12-05T02:12:03Z", older, { charge: 840, discharge: 26, running: 0.9 });
      expect(cell(trendTable([a, soon], null, [], {}), 1, "Off-drain mA (calc)")).toBe("–");
      const none = { ...session(), start: "2026-12-20T22:25:00Z" };
      delete none.reads[PM1];
      const t = trendTable([a, none], null, [], {});
      expect(cell(t, 1, "Off-drain mA (calc)")).toBe("–");
      expect(cell(t, 1, "New cycles")).toBe("?");
    });
  });

  it("a read without the job prints – (never 0)", () => {
    const s = session();
    delete s.reads["N62_TUE:STATUS_IBS_MESSWERTE"];
    delete s.reads["N62_TUE:STATUS_SYSTEMCHECK_PM_INFO_2"];
    const t = trendTable([s], null, [], {});
    expect(cell(t, 0, "IBS V")).toBe("–");
    expect(cell(t, 0, "Q SOC (Ah)")).toBe("–");
    expect(cell(t, 0, "SOC fit")).toBe("–");
  });

  it("a blank (all-ones) dash value is no stamp, not a mileage", () => {
    const s = session();
    s.reads["KOMB60:STATUS_GWSZ_ANZEIGE"] = { ecu: "KOMB60", job: "STATUS_GWSZ_ANZEIGE", args: "", at: "2026-12-02T20:58:00Z", variant: "KOMB60", sets: [{ STAT_GWSZ_ANZEIGE_WERT: 655350, STAT_GWSZ_ANZEIGE_EINH: "km" }] };
    expect(cell(trendTable([s], null, [], {}), 0, "Dash mi")).toBe("no stamp");
    s.reads["KOMB60:STATUS_GWSZ_ANZEIGE"]!.sets = [{ STAT_GWSZ_ANZEIGE_WERT: 196909, STAT_GWSZ_ANZEIGE_EINH: "km" }];
    expect(cell(trendTable([s], null, [], {}), 0, "Dash mi")).toBe("122,353");
  });

  it("footer: each sleep code seen, with its stored text", () => {
    const s = session();
    const p1 = s.reads["N62_TUE:STATUS_SYSTEMCHECK_PM_INFO_1"]!.sets[0]!;
    p1.STAT_RUHESTROM_VOR_2_ZYKLEN = "12 keine Ruhestromverletzung, Standverbraucher Sonstige aktiv";
    const t = trendTable([s], null, [], {});
    expect(cell(t, 0, "Sleep (newest 3)")).toBe("0 / 12 / 0");
    expect(t).toContain("Sleep codes: 0 = keine Ruhestromverletzung, keine Standverbraucher aktiv; 12 = keine Ruhestromverletzung, Standverbraucher Sonstige aktiv");
  });

  it("watched code states: debouncing is not stored; the module's own phrase otherwise; a code read through a group name counts", () => {
    const s = session();
    // 944D: "Fehler bisher nicht aufgetreten" in the 02/12 IS_LESEN.
    const t = trendTable([s], null, [{ ecu: "KGM_60", code: "944D", info: true, label: "944D" }, { ecu: "N62_TUE", code: "2EF4", label: "2EF4" }], {});
    expect(cell(t, 0, "944D")).not.toBe("in memory");
    expect(cell(t, 0, "944D")).not.toBe("stored");
    expect(cell(t, 0, "2EF4")).toBe("present");
    const fs = s.reads["N62_TUE:FS_LESEN"]!;
    s.reads["N62_TUE:FS_LESEN"] = { ...fs, ecu: "D_MOTOR", variant: "N62_TUE" };
    const g = trendTable([s], null, [{ ecu: "D_MOTOR", code: "29DD", label: "G" }], {});
    expect(cell(g, 0, "G")).toBe("present");
  });

  it("footer: one source line per column", () => {
    const t = trendTable([read()], null, CODES, {});
    for (const col of header(t)) expect(t).toMatch(new RegExp(`^- ${col.replace(/[()]/g, "\\$&")}: `, "m"));
  });
});

describe("saveTrend", () => {
  it("writes bridge-trend-<local time>.md, never overwriting", () => {
    const at = new Date(2026, 11, 3, 9, 5);
    const one = saveTrend(dir, at, "a");
    const two = saveTrend(dir, at, "b");
    expect([one, two].map((p) => p.slice(dir.length + 1))).toEqual(["bridge-trend-2026-12-03-0905.md", "bridge-trend-2026-12-03-0905-2.md"]);
    expect(readdirSync(dir).sort()).toEqual(["bridge-trend-2026-12-03-0905-2.md", "bridge-trend-2026-12-03-0905.md"]);
    expect(readFileSync(one, "utf8")).toBe("a");
  });
});
