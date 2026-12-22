// A module replaced since the earlier read: another SGBD answers under the same name. Its counters
// are not the old one's, so no view works out a difference, a rate or a distance between the two.
// Synthetic reads only.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { JobResult } from "../src/apiTypes.js";
import type { CarEvent } from "../src/carLog.js";
import { DRAIN_BATCH, runDrain, type DrainDeps } from "../src/drainRead.js";
import { faultHistory } from "../src/faultHistory.js";
import { runJobBatch } from "../src/faults.js";
import * as formatEdiabas from "../src/formatEdiabas.js";
import { PolicyGuard } from "../src/policy.js";
import { timelineOf } from "../src/readings.js";
import { SessionLog } from "../src/sessionLog.js";
import { sessionMarkdown } from "../src/sessionReport.js";
import { changesText, storedVisit, trendUpTo } from "../src/sessionReportInputs.js";
import type { SnapshotRead } from "../src/snapshotStore.js";
import { trendTable } from "../src/trend.js";
import { buildVisitReport } from "../src/visitReport.js";
import { renderVisitReport } from "../src/visitReportHtml.js";
import { batchDeps } from "./fakeCar.js";
import { read, storeOf } from "./stored.js";

const V0 = "2026-11-28T09:00:00Z";
const V1 = "2026-12-01T09:00:00Z";
const V2 = "2026-12-05T09:00:00Z";
const PM1 = "STATUS_SYSTEMCHECK_PM_INFO_1";
const PM2 = "STATUS_SYSTEMCHECK_PM_INFO_2";
const IBS = "STATUS_IBS_MESSWERTE";
const B1 = "STATUS_HISTORIENSPEICHER_LESEN_BLOCK_1";
const B3 = "STATUS_HISTORIENSPEICHER_LESEN_BLOCK_3";
const at = (start: string, min: number) => new Date(Date.parse(start) + min * 60_000).toISOString();
const BY_OLD = "the earlier read was answered by ME9_OLD";

type Stored = { start: string; reads: SnapshotRead[] }[];
const cycles = (n: number) => Object.fromEntries(Array.from({ length: 31 }, (_, i) => [`STAT_RUHESTROM_VOR_${i + 1}_WERT`, (i + n) % 5]));
/** The DME's reads, sent to D_MOTOR: the counters grow by 500 Ah a step. */
const dme = (start: string, variant: string | null, n: number): SnapshotRead[] => [
  read("D_MOTOR", PM1, [{ STAT_KM_STAND_AKTUELL_WERT: 100_000 * n, STAT_BATTERIELADUNG_GESAMT_WERT: 500 * n, STAT_BATTERIEENTLADUNG_GESAMT_WERT: 500 * n, STAT_BATTENTLADUNG_GESAMT_BEI_MOTOR_LAEUFT_WERT: 0, STAT_BATTERIETAUSCH_LETZTER_WERT: 5, ...cycles(n) }], at(start, 1), "", variant),
  read("D_MOTOR", PM2, [{ STAT_Q_SOC_AKTUELL_WERT: 20 + 20 * n, STAT_Q_SOC_AKTUELL_EINH: "Ah" }], at(start, 2), "", variant),
  read("D_MOTOR", IBS, [{ STAT_UBATT_IBS_WERT: 12 + n / 10, STAT_UBATT_IBS_EINH: "V" }], at(start, 3), "", variant),
];
const row = (rel: number, id: number) => ({ STAT_WECKER_CAN_ID_1: id, STAT_RELATIVZEIT_BEGINN_WERT_1: rel });
const kgm = (start: string, variant: string, rel: number): SnapshotRead[] => [
  read("D_KGM", B3, [row(rel, 0x4e0)], at(start, 1), "", variant),
  read("D_KGM", B1, [row(rel, 0x4e0)], at(start, 2), "", variant),
];
const REPLACED: Stored = [{ start: V1, reads: dme(V1, "ME9_OLD", 1) }, { start: V2, reads: dme(V2, "N62_TUE", 2) }];

const changes = (s: Stored) => changesText(storeOf(s), undefined, {}, []);
/** What a difference between the two DMEs would print. */
const INVENTED = /5208|\+500|\+20\b|\+0\.1|driven|mA on average|new cycle|cycles? overlap/;
const visitOf = (s: Stored) => {
  const v = storedVisit(timelineOf(storeOf(s)), undefined, {}, []);
  if ("none" in v) throw new Error(v.none);
  return v;
};
const table = (s: Stored, codes: Parameters<typeof trendTable>[3] = []) => {
  const tl = timelineOf(storeOf(s));
  return trendTable(tl, tl.visits().reverse(), null, codes, {});
};
/** The newest visit's row, by the column's name. */
const cells = (t: string) => {
  const rows = t.split("\n").filter((l) => l.startsWith("| ")).map((l) => l.slice(2, -2).split(" | "));
  return Object.fromEntries(rows[0]!.map((h, i) => [h, rows.at(-1)![i]]));
};

describe("a replaced DME", () => {
  it("ediabas_changes: no difference in any section; a state is given for both, each with its SGBD", () => {
    const text = changes(REPLACED);
    expect(text).not.toMatch(INVENTED);
    const section = (title: string) => text.split("\n\n").find((b) => b.startsWith(title))!.split("\n").slice(1);
    expect(section("Sleep cycles")).toEqual([expect.stringMatching(new RegExp(`^ {2}N62_TUE ${PM1} \\(.* → .*\\): not compared: ${BY_OLD}$`))]);
    const battery = section("Battery");
    expect(battery).toEqual([
      expect.stringMatching(new RegExp(`: 40 Ah \\(ME9_OLD\\), then 60 Ah \\(N62_TUE\\); not compared: ${BY_OLD}$`)),
      expect.stringMatching(new RegExp(`: 12.1 V \\(ME9_OLD\\), then 12.2 V \\(N62_TUE\\); not compared: ${BY_OLD}$`)),
      expect.stringMatching(new RegExp(`^ {2}Charge counters, N62_TUE ${PM1} .*: not compared: ${BY_OLD}$`)),
    ]);
    expect(section("Mileage").at(-1)).toMatch(new RegExp(`^ {2}DME, N62_TUE ${PM1} .*: not compared: ${BY_OLD}$`));
  });

  it("the session report and the visit report: the same", () => {
    const v = visitOf(REPLACED);
    const md = sessionMarkdown(v.cur, v.diff, {}, v.prevStart, undefined, [], v.block3Previous);
    expect(md).not.toMatch(INVENTED);
    expect(md).toContain(BY_OLD);
    const tl = timelineOf(storeOf(REPLACED));
    const html = renderVisitReport(buildVisitReport({ cur: v.cur, diff: v.changes!, prev: v.prevStart, offsets: {}, trend: trendUpTo(tl, "/nonexistent", V2, 10, []), obdLogs: null, vins: [], showVin: false, now: new Date(V2) }));
    expect(html).not.toMatch(INVENTED);
    expect(html).toContain(BY_OLD);
    expect(html).toContain("other SGBD");
  });

  it("the trend: a short cell, and the sentence once below", () => {
    const t = table(REPLACED);
    expect(cells(t)).toMatchObject({ "New cycles": "other SGBD", "Off-drain mA (calc)": "other SGBD", "Q SOC (Ah)": "60 Ah" });
    expect(t).not.toContain("5208");
    expect(t.split(`other SGBD: N62_TUE not compared: ${BY_OLD}.`)).toHaveLength(2);
  });

  it("the drain read: its changes say so", async () => {
    // Every step is held, so nothing is sent.
    const held = { start: V2, reads: [...REPLACED[1]!.reads, ...DRAIN_BATCH.filter((b) => b.ecu === "KGM_60").map((b) => read(b.ecu, b.job, [], at(V2, 4))), ...["N62_TUE", "KGM_60"].map((e) => read(e, "FS_LESEN", [], at(V2, 5))), read("KGM_60", "IS_LESEN", [], at(V2, 6))] };
    const s: Stored = [REPLACED[0]!, held];
    const deps = { car: { finalCode: () => null }, now: () => Date.parse(V2), sessionStart: () => Date.parse(V2), stored: (start: string) => timelineOf(storeOf(s)).session(start), expectedSilent: [], odometerOffsets: {}, changes: () => changes(s) } as unknown as DrainDeps;
    const text = await runDrain(deps, { ran: null }, { ecus: [], budgetSeconds: 60, startedAt: Date.parse(V2) });
    expect(text).toMatch(/^Drain read complete/);
    expect(text).not.toMatch(INVENTED);
    expect(text).toContain(`Charge counters, N62_TUE ${PM1}`);
    expect(text).toContain(BY_OLD);
  });

  it("an older read by the SGBD that answers now does not stand in for the replaced one's", () => {
    const s: Stored = [{ start: V0, reads: dme(V0, "N62_TUE", 1) }, ...REPLACED];
    expect(changes(s)).not.toMatch(INVENTED);
    expect(cells(table(s))["Off-drain mA (calc)"]).toBe("other SGBD");
  });

  it("a read whose SGBD the engine did not name is compared as before", () => {
    for (const [a, b] of [[null, "N62_TUE"], ["N62_TUE", "N62_TUE"]] as const) {
      const s: Stored = [{ start: V1, reads: dme(V1, a, 1) }, { start: V2, reads: dme(V2, b, 2) }];
      expect(changes(s)).toMatch(/SOC, .*: 40 → 60 Ah \(\+20\)/);
      expect(changes(s)).toContain("5208 mA on average");
      expect(cells(table(s))["Off-drain mA (calc)"]).toBe("5208");
    }
  });

  it("a still code's frequency is not compared with a detail read of the other SGBD", () => {
    const list = (start: string, min: number, variant: string) => read("D_MOTOR", "FS_LESEN", [{ F_ORT_NR: 7, F_ORT_TEXT: "Fault 7" }], at(start, min), "", variant);
    const detail = (start: string, min: number, variant: string, hfk: number) => read("D_MOTOR", "FS_LESEN_DETAIL", [{ F_ORT_NR: 7, F_ORT_TEXT: "Fault 7", F_HFK: hfk }], at(start, min), "7", variant);
    const s: Stored = [{ start: V1, reads: [detail(V1, 1, "ME9_OLD", 3), list(V1, 2, "N62_TUE")] }, { start: V2, reads: [list(V2, 1, "N62_TUE"), detail(V2, 2, "N62_TUE", 9)] }];
    expect(changes(s)).toContain("    still: 0x0007 Fault 7\n");
    expect(changes(s)).not.toContain("frequency");
  });
});

describe("a replaced KGM", () => {
  const s: Stored = [{ start: V1, reads: kgm(V1, "KGM_OLD", 1000) }, { start: V2, reads: kgm(V2, "KGM_60", 1000 + 4 * 86_400) }];
  const why = "the earlier read was answered by KGM_OLD";

  it("its rows are not new against the old one's, and its counter is not checked against it", () => {
    const text = changes(s);
    for (const job of [B3, B1]) expect(text).toMatch(new RegExp(`  KGM_60 ${job} \\(.*\\): not compared: ${why}`));
    expect(text).not.toMatch(/new row|new record/);
    const v = visitOf(s);
    const md = sessionMarkdown(v.cur, v.diff, {}, v.prevStart, undefined, [], v.block3Previous);
    expect(md).toContain(`not checked: ${why}`);
    expect(md).not.toMatch(/checked against the read|no earlier read to check/);
    expect(cells(table(s))["Wake rows new"]).toBe("other SGBD");
  });
});

describe("a module replaced between two sessions of one visit", () => {
  // V1: the old modules. V2 a: the old DME's detail and the old KGM's block 3; then both are replaced; V2 b, an hour later: the new ones.
  const V2B = at(V2, 60);
  const NOW = { F_VORHANDEN_NR: 0x23, F_VORHANDEN_TEXT: "Fehler momentan vorhanden" };
  const fault = (extra: Record<string, unknown> = {}) => [{ F_ORT_NR: 7, F_ORT_TEXT: "Fault 7", ...NOW, ...extra }];
  const list = (start: string, min: number, variant: string | null) => read("D_MOTOR", "FS_LESEN", fault(), at(start, min), "", variant);
  const detail = (start: string, min: number, variant: string | null, hfk: number) => read("D_MOTOR", "FS_LESEN_DETAIL", fault({ F_HFK: hfk }), at(start, min), "7", variant);
  const cause = (rel: number) => ({ STAT_VERURSACHER_1: 0x27, STAT_RELATIVZEIT_WERT_1: rel, STAT_KM_STAND_WERT_1: 197_000 });
  const wake = { ...row(5000, 0x4e0), STAT_WECKER_SG_ANZAHL_1: 1, STAT_WECKER_SG_ID_1_1: 0x27, STAT_WECKER_SG_NAME_1_1: "PGS", STAT_KM_STAND_WERT_1: 197_000 };
  const midswap: Stored = [
    { start: V1, reads: [read("D_KGM", B1, [cause(400)], at(V1, 1), "", "KGM_OLD"), detail(V1, 2, "ME9_OLD", 31), list(V1, 30, "ME9_OLD")] },
    { start: V2, reads: [detail(V2, 1, "ME9_OLD", 33), read("D_KGM", B3, [wake], at(V2, 2), "", "KGM_OLD")] },
    { start: V2B, reads: [list(V2B, 1, "N62_TUE"), read("D_KGM", B1, [cause(900)], at(V2B, 2), "", "KGM_60")] },
  ];
  const report = (s: Stored) => {
    const v = visitOf(s);
    expect(v.cur.sessions).toHaveLength(2);
    return sessionMarkdown(v.cur, v.diff, {}, v.prevStart, undefined, [], v.block3Previous);
  };

  it("the old module's detail is not shown under the new one's list", () => {
    const md = report(midswap);
    expect(md).toContain("### D_MOTOR (variant N62_TUE)");
    expect(md).not.toMatch(/\b33\b|before this table/);
    const v = visitOf(midswap);
    const html = renderVisitReport(buildVisitReport({ cur: v.cur, diff: v.changes!, prev: v.prevStart, offsets: {}, trend: trendUpTo(timelineOf(storeOf(midswap)), "/nonexistent", V2B, 10, []), obdLogs: null, vins: [], showVin: false, now: new Date(V2B) }));
    expect(html).toContain("Fault 7");
    expect(html).not.toMatch(/F_HFK|frequency/i);
  });

  it("the new KGM's block 1 is not dated from the old one's block 3", () => {
    const block1 = (s: Stored) => report(s).split(`### D_KGM ${B1}`)[1]!.split("\n### ")[0]!;
    expect(block1(midswap)).toContain("Times: not dated: block 3 is not in this call");
    expect(block1(midswap)).not.toMatch(/no later than|PGS/);
    // The same reads with one KGM: block 3 dates it.
    const one = midswap.map((s) => ({ ...s, reads: (s.reads as SnapshotRead[]).map((r) => (r.ecu === "D_KGM" ? { ...r, variant: "KGM_60" } : r)) }));
    expect(block1(one)).toMatch(/\| no later than 2026-12-05 /);
  });

  it("a code's frequency is not worked out between the two, also when the engine did not name the list's SGBD", () => {
    expect(changes(midswap)).toContain("    same code in both SGBDs: 0x0007 Fault 7 (present now)\n");
    expect(changes(midswap)).not.toContain("frequency");
    const unnamed: Stored = [
      { start: V1, reads: [list(V1, 1, null), detail(V1, 2, "ME9_OLD", 31)] },
      { start: V2, reads: [list(V2, 1, null)] },
      { start: V2B, reads: [detail(V2B, 1, "N62_TUE", 2)] },
    ];
    expect(changes(unnamed)).toContain("    still: 0x0007 Fault 7 (present now)\n");
    expect(changes(unnamed)).not.toContain("frequency");
  });

  it("the car log's span starts at the earliest read a line compares: the list, not the old detail or the old block 1", () => {
    const ev = (id: string, min: number, item: string): CarEvent => ({ id, at: at(V1, min), day: false, kind: "fuse_out", item, modules: ["PGS_65_2"], added: at(V2, 0) });
    const text = changesText(storeOf(midswap), undefined, {}, [ev("e1", 10, "F36"), ev("e2", 40, "F37")]);
    const carLog = text.split("\n\n").find((b) => b.startsWith("Car log"))!;
    // An event between the reads has a line; one before them only counts as out.
    expect(carLog).toMatch(/fuse out F37/);
    expect(carLog).not.toMatch(/fuse out F36/);
  });
});

describe("a live mark", () => {
  const run = async (ecu: string, job: string, then: string, now: string, sets: (n: number) => Record<string, unknown>[]) => {
    const dir = mkdtempSync(join(tmpdir(), "replaced-"));
    try {
      const clock = { t: Date.parse(at(V1, 1)) };
      const log = new SessionLog(dir, () => clock.t);
      const result = (variant: string, n: number): JobResult => ({ ecu, job, variant, jobStatus: "OKAY", sets: sets(n) });
      log.record(Date.parse(V1), { ecu, job }, result(then, 1));
      clock.t = Date.parse(at(V2, 1));
      const spy = vi.spyOn(formatEdiabas, "formatJobResult");
      const deps = batchDeps({ client: { runJobs: async () => ({ items: [{ ok: true, result: result(now, 2), error: null }] }) }, policy: PolicyGuard.load(), store: { log, sessionStart: Date.parse(V2), now: () => clock.t } });
      const { text } = await runJobBatch(deps, [{ ecu, job, results: undefined }]);
      return { text, ctx: spy.mock.lastCall![1]! };
    } finally {
      vi.restoreAllMocks();
      rmSync(dir, { recursive: true, force: true });
    }
  };

  it.each([
    ["D_MOTOR", PM1, "ME9_OLD", "N62_TUE", (n: number) => [cycles(n)]],
    ["D_MOTOR", PM2, "ME9_OLD", "N62_TUE", (n: number) => [{ STAT_Q_SOC_AKTUELL_WERT: 20 * n }]],
    ["D_KGM", B3, "KGM_OLD", "KGM_60", (n: number) => [row(1000 * n, 0x4e0)]],
    ["D_CAS", "STATUS_ZVFH_RINGBUFFER", "CAS", "CAS3", (n: number) => [{ BUFFER_POINTER: n, ZVFH_RINGBUFFER: "2301" + "00".repeat(62), JOB_STATUS: "OKAY" }]],
  ])("%s %s: %s's read is not the earlier one of %s's", async (ecu, job, then, now, sets) => {
    const { text, ctx } = await run(ecu, job, then, now, sets);
    expect([ctx.previous, ctx.block3Previous]).toEqual([undefined, undefined]);
    expect(text).toContain(`Not compared with an earlier read: the earlier read was answered by ${then}`);
    if (job === B3) expect(text).toContain(`not checked: the earlier read was answered by ${then}`);
  });
});

describe("the names a view is asked for", () => {
  const list = (ecu: string, start: string, min: number, codes: number[], variant = "SAME") => read(ecu, "FS_LESEN", codes.map((c) => ({ F_ORT_NR: c, F_ORT_TEXT: `Fault ${c}` })), at(start, min), "", variant);

  it("a history told apart gives the reason whatever was asked, and says under which name it was not read", () => {
    const s: Stored = [{ start: V1, reads: [list("D_A", V1, 1, [1]), list("D_B", V1, 2, [])] }, { start: V2, reads: [list("SAME", V2, 1, [1])] }];
    const tl = timelineOf(storeOf(s));
    const reason = "SAME was read as D_A and D_B, which are told apart: each has a history of its own.";
    for (const q of [{ ecu: "D_A" }, { ecu: "SAME" }, { code: "1" }]) {
      const text = faultHistory({ ...q, includeInfoMemory: false }, null, "p", tl, {});
      expect(text.split(reason)).toHaveLength(2);
      expect(text).toContain("  not read under this name in 1 session (2026-12-05)");
      expect(text).not.toMatch(/not read in/);
    }
    expect(faultHistory({ ecu: "D_B", includeInfoMemory: false }, null, "p", tl, {})).toContain("SAME (asked as D_B): read in 1 session, no faults stored; not read under this name in 1 session (2026-12-05)");
  });

  it("a trend code by a group's name: read by the SGBD's own name is read", () => {
    const s: Stored = [{ start: V1, reads: [list("D_MOTOR", V1, 1, [7], "N62_TUE")] }, { start: V2, reads: [list("N62_TUE", V2, 1, [], "N62_TUE")] }];
    expect(cells(table(s, [{ ecu: "D_MOTOR", code: "7", label: "C" }])).C).toBe("absent");
  });
});
