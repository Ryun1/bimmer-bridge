// Which stored reads are of one module: all of one variant, whatever name they were sent to, but for
// two group names that one visit sent the same job to (left and right, say): those stay two modules
// in every view. Synthetic reads only.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { JobResult } from "../src/apiTypes.js";
import { drainReadsMissing } from "../src/drainRead.js";
import { faultHistory, type SeedEntry } from "../src/faultHistory.js";
import { runJobBatch } from "../src/faults.js";
import { localTime } from "../src/formatCommon.js";
import * as formatEdiabas from "../src/formatEdiabas.js";
import { PolicyGuard } from "../src/policy.js";
import { timelineOf } from "../src/readings.js";
import { SessionLog } from "../src/sessionLog.js";
import { sessionMarkdown } from "../src/sessionReport.js";
import { changesText, storedVisit, trendUpTo, visitStore } from "../src/sessionReportInputs.js";
import type { SnapshotRead } from "../src/snapshotStore.js";
import { trendTable } from "../src/trend.js";
import { buildVisitReport } from "../src/visitReport.js";
import { batchDeps } from "./fakeCar.js";
import { read, storeOf } from "./stored.js";

const V0 = "2026-11-28T09:00:00Z";
const V1 = "2026-12-01T09:00:00Z";
const V2 = "2026-12-03T09:00:00Z";
const at = (start: string, min: number) => new Date(Date.parse(start) + min * 60_000).toISOString();
const time = (start: string, min: number) => localTime(new Date(at(start, min)));
const fault = (code: number, more: Record<string, unknown> = {}) => ({ F_ORT_NR: code, F_ORT_TEXT: `Fault ${code.toString(16)}`, ...more });
/** An FS_LESEN of `ecu`, answered by `variant`, with these codes. */
const list = (ecu: string, start: string, min: number, codes: number[], variant: string | null = "SAME") => read(ecu, "FS_LESEN", codes.map((c) => fault(c)), at(start, min), "", variant);
const detail = (ecu: string, start: string, min: number, code: number, hfk: number, variant: string | null = "SAME") => read(ecu, "FS_LESEN_DETAIL", [fault(code, { F_HFK: hfk })], at(start, min), String(code), variant);

type Stored = { start: string; reads: SnapshotRead[] }[];
const changes = (s: Stored) => changesText(storeOf(s), undefined, {}, []);
/** The Faults section's lines. */
const faults = (text: string) => text.split("\n\n").find((b) => b.startsWith("Faults"))!.split("\n").slice(1);
const report = (s: Stored) => {
  const v = storedVisit(timelineOf(storeOf(s)), undefined, {}, []);
  if ("none" in v) throw new Error(v.none);
  return sessionMarkdown(v.cur, v.diff);
};
const visitReport = (s: Stored) => {
  const { store, vins } = visitStore(storeOf(s), false);
  const tl = timelineOf(store);
  const v = storedVisit(tl, undefined, {}, []);
  if ("none" in v) throw new Error(v.none);
  return buildVisitReport({ cur: v.cur, diff: v.changes ?? v.diff, prev: v.prevStart, offsets: {}, trend: trendUpTo(tl, "/nonexistent", v.cur.start, 10, []), obdLogs: null, vins, showVin: false, now: new Date(V2) });
};
const history = (s: Stored, ecu: string, seed: SeedEntry[] = []) => {
  const tl = timelineOf(storeOf(s));
  return faultHistory({ ecu, includeInfoMemory: false }, seed.length ? { entries: seed, source: "test" } : null, "p", tl, {});
};
const APART = "SAME was read as D_A and D_B, which are told apart";

afterEach(() => void vi.restoreAllMocks());

/** D_A has a new fault; D_B, read after it, has none, and a detail read with a frequency of its own. */
const TWINS: Stored = [
  { start: V1, reads: [list("D_A", V1, 1, []), list("D_B", V1, 2, [])] },
  { start: V2, reads: [list("D_A", V2, 1, [0x4444]), list("D_B", V2, 2, []), detail("D_B", V2, 3, 0x4444, 99)] },
];

describe("two groups answered by one SGBD", () => {
  it("ediabas_changes: a section each, headed with the variant and the name asked", () => {
    expect(faults(changes(TWINS))).toEqual([
      `  SAME (asked as D_A) FS_LESEN (${time(V1, 1)} → ${time(V2, 1)}):`,
      "    new: 0x4444 Fault 4444",
      `  SAME (asked as D_B) FS_LESEN (${time(V1, 2)} → ${time(V2, 2)}):`,
      "    none stored in either read",
    ]);
  });

  it("the session report: a detail of the one is not shown under the other's fault", () => {
    const md = report(TWINS);
    expect(md).toContain("### D_A (variant SAME)");
    expect(md).toContain("### D_B (variant SAME)");
    expect(md).not.toContain("detail:");
    const own = report([TWINS[0]!, { start: V2, reads: [...TWINS[1]!.reads, detail("D_A", V2, 4, 0x4444, 7)] }]);
    expect(own).toContain("detail:");
    expect(own).toContain("frequency: 7");
    expect(own).not.toContain("99");
  });

  it("the visit report: two modules, each named", () => {
    const r = visitReport(TWINS);
    expect(r.faults.modules.map((m) => [m.name, m.faults.map((f) => f.code)])).toEqual([["SAME (asked as D_A)", ["0x4444"]]]);
    expect(r.faults.empty).toEqual(["SAME (asked as D_B)"]);
    expect(JSON.stringify(r.faults)).not.toContain("99");
    expect(r.changes.sections.find((s) => s.title === "Faults")!.lines).toEqual(["  SAME (asked as D_A)", "    new: 0x4444 Fault 4444", "  nothing stored at either visit: SAME (asked as D_B)"]);
  });

  it("the fault history of the SGBD's own name: both, also the one without faults, and why there are two; a hand-kept row of that name is neither's", () => {
    const both = history(TWINS, "SAME");
    expect(both.split("\n")[0]).toBe(`${APART}: each has a history of its own.`);
    expect(both).toContain("SAME (asked as D_A) 4444 — Fault 4444");
    expect(both).not.toContain("SAME (asked as D_B) 4444");
    expect(both).toContain("\n\nSAME (asked as D_B): read in 2 sessions, no faults stored");
    expect(history(TWINS, "D_A")).toMatch(/^D_A: answered by SAME; the history is kept under SAME \(asked as D_A\)\.\n\nSAME was read as D_A and D_B, which are told apart: each has a history of its own\.\n\nSAME \(asked as D_A\) 4444/);
    expect(history(TWINS, "D_A")).not.toContain("asked as D_B");
    expect(history(TWINS, "D_B")).toContain("SAME (asked as D_B): read in 2 sessions, no faults stored");
    const seeded = history(TWINS, "SAME", [{ ecu: "SAME", code: "4444", date: "2026-11-01", state: "present" }]);
    expect(seeded).toMatch(/\nSAME 4444 — \(no text\)\n {2}2026-11-01 \| hand-kept/);
    expect(seeded.match(/hand-kept/g)).toHaveLength(1);
  });

  it("the fault history: one visit of two car sessions is evidence too", () => {
    const later = at(V2, 20).replace(".000", "");
    const s: Stored = [{ start: V2, reads: [list("D_A", V2, 1, [1])] }, { start: later, reads: [list("D_B", later, 1, [2])] }];
    expect(history(s, "SAME").split("\n")[0]).toBe(`${APART}: each has a history of its own.`);
  });

  it("the trend's code column: by the group's name; by the SGBD's own it says that there are two, and why once below", () => {
    const tl = timelineOf(storeOf(TWINS));
    const codes = [{ ecu: "D_A", code: "4444", label: "A" }, { ecu: "D_B", code: "4444", label: "B" }, { ecu: "SAME", code: "4444", label: "S" }];
    const table = trendTable(tl, [tl.visit(V1), tl.visit(V2)], null, codes, {});
    expect(table).toMatch(/\| absent \| absent \| told apart \|.*\n.*\| in memory \(no state\) \| absent \| told apart \|/);
    expect(table.split(`${APART}: name one of them`)).toHaveLength(2);
  });

  it("the fixed sections of the DME and the KGM, and their trend cells, say why there is nothing", () => {
    const PM1 = "STATUS_SYSTEMCHECK_PM_INFO_1";
    const PM2 = "STATUS_SYSTEMCHECK_PM_INFO_2";
    const both = (start: string): SnapshotRead[] => ["D_A", "D_B"].flatMap((e, i) => [read(e, PM1, [{ STAT_KM_STAND_AKTUELL_WERT: 5 }], at(start, i), "", "N62_TUE"), read(e, PM2, [{ STAT_Q_SOC_AKTUELL_WERT: 5 }], at(start, i), "", "N62_TUE")]);
    const s: Stored = [{ start: V1, reads: both(V1) }, { start: V2, reads: both(V2) }];
    // Nobody gives a name there, so not what to do about it.
    const why = "N62_TUE was read as D_A and D_B, which are told apart";
    const text = changes(s);
    for (const job of [PM1, PM2]) expect(text).toContain(`  not compared: N62_TUE ${job}: ${why}\n`);
    // Not read at all is still not read.
    expect(text).toContain("  not compared: N62_TUE STATUS_IBS_MESSWERTE not read in either session");
    const tl = timelineOf(storeOf(s));
    const table = trendTable(tl, [tl.visit(V2)], null, [], {});
    expect(table.match(/told apart \|/g)).toHaveLength(5);
    expect(table.split(`told apart: ${why}.`)).toHaveLength(2);
    // A code that names the DME by its SGBD: the note is there once, with what to do about it.
    const lists = timelineOf(storeOf(s.map((x) => ({ ...x, reads: [...Object.values(x.reads), ...["D_A", "D_B"].map((e, i) => list(e, x.start, 5 + i, [1], "N62_TUE"))] }))));
    const named = trendTable(lists, [lists.visit(V2)], null, [{ ecu: "N62_TUE", code: "4444", label: "S" }], {});
    expect(named.match(/told apart \|/g)).toHaveLength(6);
    expect(named.split(why)).toHaveLength(2);
    expect(named).toContain(`told apart: ${why}: name one of them.`);
    const r = visitReport(s);
    expect(r.changes.sections.find((x) => x.title === "Sleep cycles")!.lines).toEqual([`  not compared: N62_TUE ${PM1}: ${why}`]);
    expect(r.trend?.notes.join("\n") ?? why).toContain(why);
  });

  it("the drain read: a read missing under the SGBD's own name says why", () => {
    const s = timelineOf(storeOf([{ start: V1, reads: [list("D_A", V1, 1, [], "N62_TUE"), list("D_B", V1, 2, [], "N62_TUE")] }])).session(V1);
    expect(drainReadsMissing(s, 2, [])).toEqual(["N62_TUE:FS_LESEN (N62_TUE was read as D_A and D_B, which are told apart)"]);
    const extra = timelineOf(storeOf([{ start: V1, reads: [list("N62_TUE", V1, 1, [], "N62_TUE"), list("D_A", V1, 1, []), list("D_B", V1, 2, [])] }])).session(V1);
    expect(drainReadsMissing(extra, 2, ["same"])).toEqual([`SAME:FS_LESEN (${APART}: name one of them)`]);
  });

  it("a live mark: compared with the same group's earlier read, checked against its counter", async () => {
    const dir = mkdtempSync(join(tmpdir(), "twins-"));
    try {
      const B3 = "STATUS_HISTORIENSPEICHER_LESEN_BLOCK_3";
      const clock = { t: 0 };
      const log = new SessionLog(dir, () => clock.t);
      const result = (ecu: string, row: number): JobResult => ({ ecu, job: B3, variant: "KGM_60", jobStatus: "OKAY", sets: [{ ROW: row }] });
      const store = (start: string, min: number, ecu: string, row: number) => {
        clock.t = Date.parse(at(start, min));
        log.record(Date.parse(start), { ecu, job: B3 }, result(ecu, row));
      };
      store(V1, 1, "D_A", 1);
      store(V1, 2, "D_B", 2);
      clock.t = Date.parse(at(V2, 1));
      const spy = vi.spyOn(formatEdiabas, "formatJobResult");
      const run = async (ecu: string) => {
        const deps = batchDeps({ client: { runJobs: async () => ({ items: [{ ok: true, result: result(ecu, 9), error: null }] }) }, policy: PolicyGuard.load(), store: { log, sessionStart: Date.parse(V2), now: () => clock.t } });
        await runJobBatch(deps, [{ ecu, job: B3, results: undefined }]);
        return spy.mock.lastCall![1]!;
      };
      const a = await run("D_A");
      expect([a.previous?.sets, a.block3Previous?.sets]).toEqual([[{ ROW: 1 }], [{ ROW: 1 }]]);
      const b = await run("D_B");
      expect([b.previous?.sets, b.block3Previous?.sets]).toEqual([[{ ROW: 2 }], [{ ROW: 2 }]]);
      // The variant's own name could be either: compared with neither, and it says why.
      const own = await run("KGM_60");
      expect(own).toMatchObject({ notCompared: "KGM_60 was read as D_A and D_B, which are told apart: name one of them" });
      expect([own.previous, own.block3Previous]).toEqual([undefined, undefined]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("both and the variant's own name in one visit: three modules, the own name compared only with itself", () => {
    const s: Stored = [
      { start: V1, reads: [list("SAME", V1, 1, [1]), list("D_A", V1, 2, [2])] },
      { start: V2, reads: [list("D_A", V2, 1, [2, 3]), list("D_B", V2, 2, [4]), list("SAME", V2, 3, [1, 5]), detail("SAME", V2, 4, 3, 99)] },
    ];
    const text = faults(changes(s));
    expect(text).toEqual([
      `  SAME FS_LESEN (${time(V1, 1)} → ${time(V2, 3)}):`,
      "    new: 0x0005 Fault 5",
      "    still: 0x0001 Fault 1",
      `  SAME (asked as D_A) FS_LESEN (${time(V1, 2)} → ${time(V2, 1)}):`,
      "    new: 0x0003 Fault 3",
      "    still: 0x0002 Fault 2",
      "  not compared: SAME (asked as D_B) FS_LESEN not read in the previous session",
    ]);
    expect(visitReport(s).faults.modules.map((m) => m.name)).toEqual(["SAME (asked as D_A)", "SAME (asked as D_B)", "SAME"]);
    expect(report(s)).not.toContain("detail:");
  });

  it("a stand-in from an older visit that holds both groups is not the own name's", () => {
    const s: Stored = [
      { start: V0, reads: [list("D_A", V0, 1, [1]), list("D_B", V0, 2, [2])] },
      { start: V1, reads: [read("CAS", "IDENT", [], at(V1, 1))] },
      { start: V2, reads: [list("SAME", V2, 1, [1])] },
    ];
    expect(faults(changes(s))).toEqual([`  not compared: SAME FS_LESEN: ${APART}`]);
  });
});

describe("one module by two names", () => {
  it("its group one day and its own name the next compare as one", () => {
    for (const [group, own] of [["D_MOTOR", "N62_TUE"], ["D_KGM", "KGM_60"]] as const) {
      const s: Stored = [{ start: V1, reads: [list(group, V1, 1, [1], own)] }, { start: V2, reads: [list(own, V2, 1, [1, 2], own), detail(group, V2, 2, 2, 3, own)] }];
      expect(faults(changes(s))).toEqual([`  ${own} FS_LESEN (${time(V1, 1)} → ${time(V2, 1)}):`, "    new: 0x0002 Fault 2", "    still: 0x0001 Fault 1"]);
      expect(report(s)).toContain("frequency: 3");
      expect(visitReport(s).faults.modules.map((m) => m.name)).toEqual([own]);
    }
  });

  it("the variant known on one side only: one comparison and no line that it was not read", () => {
    const s: Stored = [{ start: V1, reads: [list("D_A", V1, 1, [1], null)] }, { start: V2, reads: [list("D_A", V2, 1, [1])] }];
    expect(faults(changes(s))).toEqual([`  SAME FS_LESEN (${time(V1, 1)} → ${time(V2, 1)}):`, "    still: 0x0001 Fault 1"]);
  });

  it("two group names of one module: compared, each named; not when one read was sent to the SGBD's own name", () => {
    const s: Stored = [{ start: V1, reads: [list("D_0012", V1, 1, [1], "N62_TUE")] }, { start: V2, reads: [list("D_MOTOR", V2, 1, [1, 2], "N62_TUE")] }];
    expect(faults(changes(s))).toEqual([
      `  N62_TUE FS_LESEN (${time(V1, 1)} → ${time(V2, 1)}) (asked as D_MOTOR, the earlier read as D_0012):`,
      "    new: 0x0002 Fault 2",
      "    still: 0x0001 Fault 1",
    ]);
    expect(visitReport(s).changes.sections.find((x) => x.title === "Faults")!.lines).toEqual(["  N62_TUE (asked as D_MOTOR, the earlier read as D_0012)", "    new: 0x0002 Fault 2", "  unchanged: 1 entry, listed above"]);
  });

  it("the fault history: one old read under another group name does not split it, whichever name is asked", () => {
    const [JUNE, DEC1, DEC5] = ["2026-06-10T09:00:00Z", "2026-12-01T09:00:00Z", "2026-12-05T09:00:00Z"] as const;
    const s: Stored = [
      { start: JUNE, reads: [list("D_0012", JUNE, 1, [1], "N62_TUE")] },
      { start: DEC1, reads: [list("D_MOTOR", DEC1, 1, [1], "N62_TUE")] },
      { start: DEC5, reads: [list("N62_TUE", DEC5, 1, [1], "N62_TUE")] },
    ];
    const seed: SeedEntry[] = [{ ecu: "N62_TUE", code: "1", date: "2026-05-01", state: "present" }];
    const own = history(s, "N62_TUE", seed);
    expect(own.match(/^N62_TUE 0001 — Fault 1$/gm)).toHaveLength(1);
    expect(own.match(/bridge session/g)).toHaveLength(3);
    expect(own).toContain("2026-05-01 | hand-kept");
    expect(own).not.toContain("not read in");
    // A hand-kept row under any of the names is of that module too, whichever name was read last.
    for (const ecu of ["D_MOTOR", "D_0012"]) {
      const shown = history(s, "N62_TUE", [{ ...seed[0]!, ecu }]);
      expect(shown.match(/^\S+ 0001 — /gm)).toEqual(["N62_TUE 0001 — "]);
      expect(shown).toContain("2026-05-01 | hand-kept");
    }
    for (const group of ["D_MOTOR", "D_0012"]) expect(history(s, group, seed)).toBe(`${group}: answered by N62_TUE; the history is kept under that name.\n\n${own}`);
  });

  it("an IDENT under another group name changes nothing in the DME's and the KGM's sections, nor in the trend", () => {
    const PM1 = "STATUS_SYSTEMCHECK_PM_INFO_1";
    const visitOf = (start: string, n: number, ident: SnapshotRead[]) => ({
      start,
      reads: [
        read("D_MOTOR", PM1, [{ STAT_KM_STAND_AKTUELL_WERT: 1000 + n, STAT_RUHESTROM_VOR_1_WERT: n }], at(start, 1), "", "N62_TUE"),
        read("D_MOTOR", "STATUS_SYSTEMCHECK_PM_INFO_2", [{ STAT_Q_SOC_AKTUELL_WERT: 50 + n }], at(start, 2), "", "N62_TUE"),
        read("D_MOTOR", "STATUS_IBS_MESSWERTE", [{ STAT_UBATT_IBS_WERT: 12 + n / 10 }], at(start, 3), "", "N62_TUE"),
        ...ident,
      ],
    });
    const store = (more: boolean): Stored => [V1, V2].map((v, n) => visitOf(v, n, more ? [read("D_0012", "IDENT", [], at(v, 1), "", "N62_TUE")] : []));
    expect(changes(store(true))).toBe(changes(store(false)));
    expect(changes(store(true))).toMatch(/SOC, N62_TUE .*: 50 → 51/);
    const table = (s: Stored) => {
      const tl = timelineOf(storeOf(s));
      return trendTable(tl, [tl.visit(V1), tl.visit(V2)], null, [], {});
    };
    expect(table(store(true))).toBe(table(store(false)));
    expect(table(store(true))).toContain("| 51 |");
  });

  it("a module replaced: the group is the same place in the car, and the line says that another SGBD answered", () => {
    const s: Stored = [{ start: V1, reads: [list("D_A", V1, 1, [1], "OLD_1")] }, { start: V2, reads: [list("D_A", V2, 1, [2], "NEW_2")] }];
    expect(faults(changes(s))).toEqual([`  NEW_2 FS_LESEN (${time(V1, 1)} → ${time(V2, 1)}) (the earlier read was answered by OLD_1):`, "    new: 0x0002 Fault 2", "    gone: 0x0001 Fault 1"]);
    const h = history(s, "D_A");
    expect(h).toContain("NEW_2 0002 — Fault 2");
    expect(h).toMatch(/NEW_2 0001 — Fault 1\n.*\| answered by OLD_1\n.*not in memory.* \(gone since 2026-12-01; the module was replaced, or answers under another SGBD\)/);
    expect(h).not.toContain("self-healed");
    expect(visitReport(s).changes.sections.find((x) => x.title === "Faults")!.lines[0]).toBe("  NEW_2 (the earlier read was answered by OLD_1)");
  });

  it("a code that both of the two SGBDs have: said to be that, and no counts or states compared", () => {
    const of = (start: string, variant: string, hfk: number, state: string) => ({ start, reads: [read("D_A", "FS_LESEN", [fault(7, { F_HFK: hfk, F_VORHANDEN_TEXT: state })], at(start, 1), "", variant)] });
    const s: Stored = [of(V1, "OLD_1", 3, "Fehler momentan vorhanden"), of(V2, "NEW_2", 9, "Fehler momentan nicht vorhanden, aber gespeichert")];
    expect(faults(changes(s)).slice(1)).toEqual(["    same code in both SGBDs: 0x0007 Fault 7 (not present now, stored)"]);
    expect(visitReport(s).changes.sections.find((x) => x.title === "Faults")!.lines).toEqual(["  NEW_2 (the earlier read was answered by OLD_1)", "    same code in both SGBDs: 0x0007 Fault 7 (not present now, stored)"]);
  });

  it("a live mark across two group names: compared, and it says which names", async () => {
    const dir = mkdtempSync(join(tmpdir(), "alias-"));
    try {
      const B3 = "STATUS_HISTORIENSPEICHER_LESEN_BLOCK_3";
      const clock = { t: Date.parse(at(V1, 1)) };
      const log = new SessionLog(dir, () => clock.t);
      const result = (ecu: string): JobResult => ({ ecu, job: B3, variant: "KGM_60", jobStatus: "OKAY", sets: [{ ROW: 1 }] });
      log.record(Date.parse(V1), { ecu: "D_0000", job: B3 }, result("D_0000"));
      clock.t = Date.parse(at(V2, 1));
      const spy = vi.spyOn(formatEdiabas, "formatJobResult");
      const deps = batchDeps({ client: { runJobs: async () => ({ items: [{ ok: true, result: result("D_KGM"), error: null }] }) }, policy: PolicyGuard.load(), store: { log, sessionStart: Date.parse(V2), now: () => clock.t } });
      const { text } = await runJobBatch(deps, [{ ecu: "D_KGM", job: B3, results: undefined }]);
      expect(spy.mock.lastCall![1]!.previous?.sets).toEqual([{ ROW: 1 }]);
      expect(text).toContain("KGM_60: asked as D_KGM, the earlier read as D_0000.");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("a stand-in from a visit that tells two names apart: the heading names the one compared", () => {
    const s: Stored = [
      { start: V0, reads: [list("D_A", V0, 1, [1]), list("D_B", V0, 2, [2])] },
      { start: V1, reads: [read("CAS", "FS_LESEN", [], at(V1, 1))] },
      { start: V2, reads: [list("D_A", V2, 1, [1])] },
    ];
    expect(faults(changes(s)).filter((l) => l.includes("SAME"))).toEqual([expect.stringMatching(/^ {2}SAME \(asked as D_A\) FS_LESEN /)]);
  });
});
