import { describe, expect, it } from "vitest";
import { localTime } from "../src/formatCommon.js";
import { parseBlock, type Rec } from "../src/formatHistory.js";
import { ANCHOR_TOLERANCE_MS, dateBlock1, dateBlock3, MIN_ANCHOR_SPAN_MS, sleepsSince, WAKE_CLUSTER_GAP_MS, whenText, type DatedRow } from "../src/wakeDating.js";

const B1 = "STATUS_HISTORIENSPEICHER_LESEN_BLOCK_1";
const B3 = "STATUS_HISTORIENSPEICHER_LESEN_BLOCK_3";

/** Block 3 records, newest first, from `[rel, km]` (km defaults to falling 8 km a row). */
function block3(rows: (number | [number, number])[]): Rec[] {
  const o: Record<string, unknown> = {};
  rows.forEach((row, i) => {
    const [rel, km] = Array.isArray(row) ? row : [row, 197000 - i * 8];
    const n = i + 1;
    o[`STAT_WECKER_CAN_ID_${n}`] = 0x4e0;
    o[`STAT_WECKER_SG_ANZAHL_${n}`] = 1;
    o[`STAT_WECKER_SG_ID_${n}_1`] = 0x27;
    o[`STAT_WECKER_SG_NAME_${n}_1`] = "PGS";
    o[`STAT_RELATIVZEIT_BEGINN_WERT_${n}`] = rel;
    o[`STAT_KM_STAND_WERT_${n}`] = km;
  });
  return parseBlock({ ecu: "KGM_60", job: B3, variant: "KGM_60", jobStatus: "OKAY", sets: [o] }).records;
}

/** Block 1 records from `[address, rel, km]`. */
function block1(rows: [number, number, number][]): Rec[] {
  const o: Record<string, unknown> = {};
  rows.forEach(([addr, rel, km], i) => {
    o[`STAT_VERURSACHER_${i + 1}`] = addr;
    o[`STAT_RELATIVZEIT_WERT_${i + 1}`] = rel;
    o[`STAT_KM_STAND_WERT_${i + 1}`] = km;
  });
  return parseBlock({ ecu: "KGM_60", job: B1, variant: "KGM_60", jobStatus: "OKAY", sets: [o] }).records;
}

// The owner's stored reads (desk evidence, design §4).
const READ_20 = Date.parse("2026-12-20T22:29:03Z");
const READ_04 = Date.parse("2026-12-04T20:13:03Z");
const now = block3([1759936, 1493916, 1360857, 1328692, 1324758, 1139615]);
const then = block3([369500, 368945, 5, 1558, 860075]);
const iso = (ms: number | null): string => new Date(ms!).toISOString();
const minute = (ms: number): string => localTime(new Date(ms)).slice(0, 16);

describe("dateBlock3", () => {
  it("records are newest first, as parseBlock gives them", () => {
    expect(now.map((r) => r.label)).toEqual(["1", "2", "3", "4", "5", "6"]);
  });

  it("dates rows from the newest row and checks the counter against the earlier read", () => {
    const d = dateBlock3(now, READ_20, { records: then, readAt: READ_04 });
    expect(d.quality).toBe("checked");
    expect(d.note).toBe(
      `Times: the cluster's counter, anchored on the newest row as this read's own wake-up; checked against the read of ${minute(READ_04)}: 2 min apart over 16.1 days.`,
    );
    expect(d.note).toMatch(/2 min apart over 16\.1 days/);
    expect(iso(d.rows[0]!.at)).toBe("2026-12-20T22:29:03.000Z");
    expect(iso(d.rows[2]!.at)).toBe("2026-12-16T07:37:44.000Z"); // 1360857
    expect(iso(d.rows[3]!.at)).toBe("2026-12-15T22:41:39.000Z"); // 1328692
    expect(iso(d.rows[4]!.at)).toBe("2026-12-15T21:36:05.000Z"); // 1324758
    expect(d.rows.every((r) => r.at !== null && r.why === undefined)).toBe(true);
  });

  it("dates nothing at or beyond a counter restart", () => {
    const d = dateBlock3(then, READ_04); // 369500, 368945, 5, 1558, 860075
    expect(d.rows.map((r) => r.at === null)).toEqual([false, false, false, true, true]);
    expect(d.rows[3]!.why).toBe("restart");
    expect(d.rows[4]!.why).toBe("restart");
    expect(d.quality).toBe("upper-bound");
    expect(d.note).toContain("not checked: no earlier read to check the counter against");
    expect(d.note).toContain("Rows from row 4 on are older than a counter restart and are not dated.");
  });

  it("is upper-bound when the check is 20 minutes out, and says so", () => {
    const d = dateBlock3(now, READ_20, { records: then, readAt: READ_04 + 20 * 60_000 + 124_000 });
    expect(d.quality).toBe("upper-bound");
    expect(d.note).toContain(`the check against the read of ${minute(READ_04 + 20 * 60_000 + 124_000)} failed: 20 min apart over 16.1 days (more than 15 min)`);
    expect(iso(d.rows[2]!.at)).toBe("2026-12-16T07:37:44.000Z");
    // Just inside the tolerance is checked.
    const inside = READ_04 - (ANCHOR_TOLERANCE_MS - 124_000);
    expect(dateBlock3(now, READ_20, { records: then, readAt: inside }).quality).toBe("checked");
  });

  it("is upper-bound when the earlier read is less than 6 h before, however well the counter agrees", () => {
    const HOUR = 3_600_000;
    // A newer row 6 min on and a read 6 min on: they agree, and both could share one wrong anchor.
    const soon = dateBlock3(block3([369860, 369500, 368945]), READ_04 + 6 * 60_000, { records: then, readAt: READ_04 });
    expect(soon.quality).toBe("upper-bound");
    expect(soon.note).toContain(`; not checked: the read of ${minute(READ_04)} is less than 6 h before this one; times are upper bounds ("no later than").`);
    // One second short of 6 h, then 6 h.
    expect(MIN_ANCHOR_SPAN_MS).toBe(6 * HOUR);
    const at = (s: number) => dateBlock3(block3([369500 + s, 369500]), READ_04 + s * 1000, { records: then, readAt: READ_04 }).quality;
    expect(at(6 * 3600 - 1)).toBe("upper-bound");
    expect(at(6 * 3600)).toBe("checked");
  });

  it("is upper-bound when the newest row is the one the earlier read had", () => {
    for (const hours of [0.1, 0.25, 7, 48]) {
      const d = dateBlock3(then, READ_04 + hours * 3_600_000, { records: then, readAt: READ_04 });
      expect(d.quality).toBe("upper-bound");
      expect(d.note).toContain(`not checked: the newest row is the one the read of ${minute(READ_04)} had, so this read added none`);
      expect(whenText(d.rows[0]!, d.quality)).toMatch(/^no later than /);
    }
  });

  it("is upper-bound when the counter is lower than at the earlier read (a restart in between)", () => {
    const d = dateBlock3(then, READ_20, { records: now, readAt: READ_04 });
    expect(d.quality).toBe("upper-bound");
    expect(d.note).toContain(`the counter is lower than at the read of ${minute(READ_04)}: it restarted in between`);
  });

  it("is upper-bound when either newest row has no counter, or the earlier read's time is unknown", () => {
    const placeholderThen = block3([0xffffffff, 368945]);
    expect(dateBlock3(now, READ_20, { records: placeholderThen, readAt: READ_04 }).note).toContain(`the newest row of the read of ${minute(READ_04)} has no counter`);
    expect(dateBlock3(now, READ_20, { records: [], readAt: READ_04 }).quality).toBe("upper-bound");
    const nan = dateBlock3(now, READ_20, { records: then, readAt: Number.NaN });
    expect(nan.quality).toBe("upper-bound");
    expect(nan.note).toContain("the earlier read's time is not known");
    expect(nan.note).not.toMatch(/NaN|Invalid Date/);
  });

  it("placeholder counters, one row and no rows give no NaN time", () => {
    // The anchor a placeholder: nothing is dated.
    const noAnchor = dateBlock3(block3([0xffffffff, 1493916, 1360857]), READ_20);
    expect(noAnchor.rows.map((r) => [r.at, r.why])).toEqual([[null, "no counter"], [null, "no counter"], [null, "no counter"]]);
    expect(noAnchor.note).toContain("the newest row, the anchor, has no counter");
    // A placeholder further down: that row only.
    const mid = dateBlock3(block3([1759936, 0xffffffff, 1360857, 0xffff]), READ_20);
    expect(mid.rows.map((r) => r.why)).toEqual([undefined, "no counter", undefined, "no counter"]);
    expect(iso(mid.rows[2]!.at)).toBe("2026-12-16T07:37:44.000Z");
    // One row: the read's own wake-up.
    const one = dateBlock3(block3([1759936]), READ_20);
    expect(one.rows.map((r) => r.at)).toEqual([READ_20]);
    // No rows.
    const none = dateBlock3([], READ_20);
    expect(none.rows).toEqual([]);
    expect(none.note).toBe("Times: no row to date.");
    // No read time.
    const noTime = dateBlock3(now, Number.NaN);
    expect(noTime.rows.every((r) => r.at === null)).toBe(true);
    expect(noTime.note).toContain("the read's time is not known");
    for (const d of [noAnchor, mid, one, none, noTime]) {
      expect(d.note).not.toMatch(/NaN|Invalid Date/);
      for (const r of d.rows) {
        if (r.at !== null) expect(Number.isFinite(r.at)).toBe(true);
        expect(whenText(r, d.quality)).not.toMatch(/NaN|Invalid Date/);
      }
    }
  });
});

describe("dateBlock1", () => {
  it("block 1 rows below the oldest dated block-3 row's km are not dated", () => {
    // Block 3: rows at 1759936 (197,000 km) … 1324758 (196,968 km); 1900000 after a restart is not dated.
    const b3 = dateBlock3(block3([[1759936, 197000], [1493916, 196992], [1360857, 196984], [1324758, 196968], [1900000, 196960]]), READ_20, { records: then, readAt: READ_04 });
    expect(b3.rows[4]!.why).toBe("restart");
    const rows = dateBlock1(block1([[0x27, 1360857, 196984], [0x72, 1324758, 196968], [0x40, 1200000, 196960], [0x55, 1800000, 196999], [0x63, 0xffffffff, 196990]]), b3);
    expect(iso(rows[0]!.at)).toBe("2026-12-16T07:37:44.000Z");
    expect(iso(rows[1]!.at)).toBe("2026-12-15T21:36:05.000Z");
    expect(rows[2]).toMatchObject({ at: null, why: "mileage below the dated rows" });
    // A counter above the anchor's is from before a restart.
    expect(rows[3]).toMatchObject({ at: null, why: "restart" });
    expect(rows[4]).toMatchObject({ at: null, why: "no counter" });
    // A row with no km cannot be placed against the floor.
    const noKm = block1([[0x27, 1360857, 196984]]);
    noKm[0]!.f.delete("km");
    expect(dateBlock1(noKm, b3)[0]).toMatchObject({ at: null, why: "no mileage" });
  });

  it("nothing is dated when block 3 dated nothing", () => {
    const rows = dateBlock1(block1([[0x27, 1360857, 196984]]), dateBlock3([], READ_20));
    expect(rows[0]!.at).toBeNull();
    expect(dateBlock1(block1([[0x27, 1360857, 196984]]), dateBlock3(now, Number.NaN))[0]!.at).toBeNull();
  });
});

describe("whenText", () => {
  const row = (at: number | null): DatedRow => ({ rec: now[0]!, at });
  it("about, no later than, or a dash", () => {
    const at = Date.parse("2026-12-16T07:37:44Z");
    expect(whenText(row(at), "checked")).toBe(`about ${minute(at)}`);
    expect(whenText(row(at), "upper-bound")).toBe(`no later than ${minute(at)}`);
    expect(whenText(row(null), "checked")).toBe("–");
    expect(minute(at)).toMatch(/^\d{4}-\d\d-\d\d \d\d:\d\d$/);
  });
});

describe("sleepsSince", () => {
  const t = (s: string) => Date.parse(s);
  const rows = (...at: (number | null)[]): DatedRow[] => at.map((a) => ({ rec: now[0]!, at: a }));

  it("groups rows under an hour apart into one wake-up and lists the sleeps between", () => {
    const r = rows(t("2026-12-16T22:24:00Z"), t("2026-12-16T20:40:00Z"), t("2026-12-16T20:15:00Z"), t("2026-12-15T12:00:00Z"));
    expect(sleepsSince(r, t("2026-12-01T00:00:00Z"))).toEqual([
      { from: t("2026-12-16T20:40:00Z"), to: t("2026-12-16T22:24:00Z") },
      { from: t("2026-12-15T12:00:00Z"), to: t("2026-12-16T20:15:00Z") },
    ]);
    // Only the sleeps that end after `since`.
    expect(sleepsSince(r, t("2026-12-16T21:00:00Z"))).toEqual([{ from: t("2026-12-16T20:40:00Z"), to: t("2026-12-16T22:24:00Z") }]);
  });

  it("an hour apart is two wake-ups; undated rows and fewer than two wake-ups give no sleep", () => {
    const a = t("2026-12-16T22:00:00Z");
    expect(sleepsSince(rows(a, a - WAKE_CLUSTER_GAP_MS), 0)).toEqual([{ from: a - WAKE_CLUSTER_GAP_MS, to: a }]);
    expect(sleepsSince(rows(a, a - WAKE_CLUSTER_GAP_MS + 1), 0)).toEqual([]);
    expect(sleepsSince(rows(a, null, null), 0)).toEqual([]);
    expect(sleepsSince([], 0)).toEqual([]);
  });
});
