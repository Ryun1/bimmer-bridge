// Which stored reads are of one module: two groups answered by one SGBD (left and right, say) stay
// two modules in every view. Synthetic reads only.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { JobResult } from "../src/apiTypes.js";
import { faultHistory } from "../src/faultHistory.js";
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
  return buildVisitReport({ cur: v.cur, diff: v.diff, prev: v.prevStart, offsets: {}, trend: trendUpTo(tl, "/nonexistent", v.cur.start, 10, []), obdLogs: null, vins, showVin: false, now: new Date(V2) });
};
const history = (s: Stored, ecu: string) => {
  const tl = timelineOf(storeOf(s));
  return faultHistory({ ecu, includeInfoMemory: false }, null, "p", s.map((x) => tl.session(x.start)), {});
};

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

  it("the fault history: a block each, by either name; a hand-kept row of the variant's name is neither's", () => {
    const both = history(TWINS, "SAME");
    expect(both).toContain("SAME (asked as D_A) 4444 — Fault 4444");
    expect(both).not.toContain("SAME (asked as D_B) 4444");
    expect(history(TWINS, "D_A")).toMatch(/^D_A: answered by SAME; the history is kept under SAME \(asked as D_A\)\.\n\nSAME \(asked as D_A\) 4444/);
    expect(history(TWINS, "D_B")).toContain("SAME (asked as D_B): read in 2 sessions, no faults stored");
  });

  it("the trend's code column: by the group's name; the variant's own name could be either, so not read", () => {
    const tl = timelineOf(storeOf(TWINS));
    const table = trendTable(tl, [tl.visit(V2)], null, [{ ecu: "D_A", code: "4444", label: "A" }, { ecu: "D_B", code: "4444", label: "B" }, { ecu: "SAME", code: "4444", label: "S" }], {});
    expect(table).toMatch(/\| in memory \(no state\) \| absent \| not read \|/);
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
      // The variant's own name could be either: compared with neither.
      const own = await run("KGM_60");
      expect(own).toMatchObject({ notCompared: "no read from an earlier visit stored" });
      expect([own.previous, own.block3Previous]).toEqual([undefined, undefined]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("one group at one visit and the other at the next: not compared, each named", () => {
    const s: Stored = [{ start: V1, reads: [list("D_A", V1, 1, [1])] }, { start: V2, reads: [list("D_B", V2, 1, [2])] }];
    expect(faults(changes(s))).toEqual([
      "  not compared: SAME (asked as D_A) FS_LESEN not read in this session",
      "  not compared: SAME (asked as D_B) FS_LESEN not read in the previous session",
    ]);
    // The visit report keeps the lines: a module read at one visit only is something to know.
    expect(visitReport(s).changes.sections.find((x) => x.title === "Faults")!.lines).toHaveLength(2);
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
    expect(faults(changes(s))).toEqual(["  not compared: SAME FS_LESEN not read in the previous session"]);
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

  it("a module replaced: the group is the same place in the car, and the line says that another SGBD answered", () => {
    const s: Stored = [{ start: V1, reads: [list("D_A", V1, 1, [1], "OLD_1")] }, { start: V2, reads: [list("D_A", V2, 1, [2], "NEW_2")] }];
    expect(faults(changes(s))).toEqual([`  NEW_2 FS_LESEN (${time(V1, 1)} → ${time(V2, 1)}) (the earlier read was answered by OLD_1):`, "    new: 0x0002 Fault 2", "    gone: 0x0001 Fault 1"]);
    const h = history(s, "D_A");
    expect(h).toContain("NEW_2 0002 — Fault 2");
    expect(h).toMatch(/NEW_2 0001 — Fault 1\n.*\| answered by OLD_1\n.*not in memory/);
  });
});
