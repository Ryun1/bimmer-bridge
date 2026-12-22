import { parseMeaning } from "../src/valueMeanings.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BatchItem, JobResult } from "../src/apiTypes.js";
import { runJobBatch as runJobBatchOf } from "../src/faults.js";
import * as formatEdiabas from "../src/formatEdiabas.js";
import { comparesWithLastRead, historyKey, isHistoryJobName } from "../src/historyStore.js";
import { PolicyGuard } from "../src/policy.js";
import { SessionLog } from "../src/sessionLog.js";
import { batchDeps, type BatchFakes } from "./fakeCar.js";

const runJobBatch = (d: BatchFakes, ...rest: Parameters<typeof runJobBatchOf> extends [unknown, ...infer R] ? R : never) => runJobBatchOf(batchDeps(d), ...rest);

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "ediabas-history-"));
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

const DAY = 86_400_000;

function result(ecu: string, job: string, sets: Record<string, unknown>[], o: Partial<JobResult> = {}): JobResult {
  return { ecu, job, variant: ecu, jobStatus: "OKAY", systemResults: null, sets, durationMs: 10, ...o };
}

describe("historyKey", () => {
  it("key uses the variant over the requested name", () => {
    expect(historyKey(result("D_MOTOR", "status_systemcheck_pm_info_1", [], { variant: "N62_TUE" }), "D_MOTOR")).toBe("N62_TUE:STATUS_SYSTEMCHECK_PM_INFO_1");
  });

  it("falls back to the requested name without a variant", () => {
    expect(historyKey(result("x", "STATUS_HISTORIENSPEICHER_LESEN_BLOCK_1", [], { variant: null }), "kgm_60")).toBe("KGM_60:STATUS_HISTORIENSPEICHER_LESEN_BLOCK_1");
  });

  it.each([
    ["KGM_60", "STATUS_HISTORIENSPEICHER_LESEN_BLOCK_1"],
    ["KGM_60", "STATUS_HISTORIENSPEICHER_LESEN_BLOCK_2"],
    ["KGM_60", "STATUS_HISTORIENSPEICHER_LESEN_BLOCK_3"],
    ["N62_TUE", "STATUS_SYSTEMCHECK_PM_INFO_1"],
    ["N62_TUE", "STATUS_SYSTEMCHECK_PM_INFO_2"],
  ])("%s %s has a key", (ecu, job) => {
    expect(historyKey(result(ecu, job, []), ecu)).toBe(`${ecu}:${job}`);
  });

  it("other jobs have no key", () => {
    expect(historyKey(result("KGM_60", "IDENT", []), "KGM_60")).toBeNull();
    expect(historyKey(result("N62_TUE", "STATUS_HISTORIENSPEICHER_LESEN_BLOCK_1", []), "N62_TUE")).toBeNull();
    expect(historyKey(result("KGM_60", "STATUS_HISTORIENSPEICHER_LESEN_BLOCK_4", []), "KGM_60")).toBeNull();
  });
});

describe("runJobBatch marks what is new since an earlier visit", () => {
  const policy = PolicyGuard.load();
  const ROWS = [{ ROW: 1 }, { ROW: 2 }];
  const HOUR = 3_600_000;
  const NOW = 10 * DAY;
  const KGM = "KGM_60";
  const BLOCK = (n: number) => `STATUS_HISTORIENSPEICHER_LESEN_BLOCK_${n}`;
  const block = (n: number, o: Partial<JobResult> = {}) => result(KGM, BLOCK(n), ROWS, o);
  const req = (results?: string, n = 3) => ({ ecu: KGM, job: BLOCK(n), results });

  /** A store with a clock to set, and a batch run in the car session that started at `start`. */
  function rig(folder = dir) {
    const clock = { t: NOW };
    const logs: string[] = [];
    const log = new SessionLog(folder, () => clock.t, (m) => logs.push(m));
    /** A read stored earlier: at `at`, in the session that started then or at `session`. */
    const earlier = (sets: Record<string, unknown>[], at: number, o: { n?: number; session?: number; ecu?: string; variant?: string } = {}) => {
      clock.t = at;
      log.record(o.session ?? at, { ecu: o.ecu ?? KGM, job: BLOCK(o.n ?? 3) }, result(KGM, BLOCK(o.n ?? 3), sets, { variant: o.variant ?? KGM }));
      clock.t = NOW;
    };
    const run = (results: (JobResult | null)[], reqs = [req()], opts?: { raw?: boolean }, start: number | null = NOW) => {
      const items: BatchItem[] = results.map((r) => (r ? { ok: true, result: r, error: null } : { ok: false, result: null, error: { code: "ediabas_error", message: "x" } }));
      return runJobBatch({ client: { runJobs: async () => ({ items }) }, policy, store: { log, sessionStart: start, now: () => clock.t } }, reqs, opts);
    };
    const spy = vi.spyOn(formatEdiabas, "formatJobResult");
    const ctx = (n = 3) => spy.mock.calls.findLast((c) => c[0].job === BLOCK(n))![1]!;
    return { log, logs, clock, earlier, run, spy, ctx };
  }
  const stored = (log: SessionLog) => log.sessions().flatMap((s) => log.readings(s.start)!);

  it("hands the formatter the previous visit's read, and the read is stored once", async () => {
    const r = rig();
    r.earlier([{ ROW: 0 }], NOW - 3 * DAY);
    r.earlier([{ ROW: 1 }], NOW - DAY);
    const out = await r.run([block(3)]);
    expect(out.baselines[0]).toEqual({ at: new Date(NOW - DAY).toISOString(), sets: [{ ROW: 1 }] });
    expect(r.ctx()).toMatchObject({ previous: { sets: [{ ROW: 1 }] }, readAt: NOW });
    expect(r.ctx().notCompared).toBeUndefined();
    expect(stored(r.log).map((x) => x.sets)).toEqual([ROWS, [{ ROW: 1 }], [{ ROW: 0 }]]);
  });

  it("a car session less than 6 h ago is the same visit: the read before it is the earlier one", async () => {
    const r = rig();
    r.earlier([{ ROW: 1 }], NOW - DAY);
    r.earlier([{ ROW: 2 }], NOW - 6 * HOUR + 1000);
    expect((await r.run([block(3)])).baselines[0]?.sets).toEqual([{ ROW: 1 }]);
    // Exactly 6 h is another visit.
    r.earlier([{ ROW: 3 }], NOW - 6 * HOUR);
    expect((await r.run([block(3)])).baselines[0]?.sets).toEqual([{ ROW: 3 }]);
  });

  it("only this visit's reads: says there is none from an earlier visit", async () => {
    const r = rig();
    r.earlier(ROWS, NOW - 10 * 60_000);
    const out = await r.run([block(3)]);
    expect(out.baselines[0]).toBeUndefined();
    expect(r.ctx()).toMatchObject({ notCompared: "no read from an earlier visit stored" });
    expect(r.ctx().previous).toBeUndefined();
  });

  it("an earlier read through the group is the module's, and one without result sets does not count", async () => {
    const r = rig();
    r.earlier([{ ROW: 1 }], NOW - 2 * DAY, { ecu: "D_KGM" });
    r.earlier([], NOW - DAY);
    expect((await r.run([block(3)])).baselines[0]?.sets).toEqual([{ ROW: 1 }]);
  });

  it("the counter is checked against the newest block 3 at least 6 h older, whichever visit it is from; both tables get the same", async () => {
    const r = rig();
    const YESTERDAY = NOW - DAY;
    r.earlier([{ ROW: 7 }], YESTERDAY);
    r.earlier([{ ROW: 8 }], NOW - 5 * 60_000);
    // Read again ten minutes later in the car session: yesterday's read still checks it.
    r.clock.t = NOW + 5 * 60_000;
    const twice = [block(1), block(3)];
    const reqs = [req(undefined, 1), req()];
    await r.run(twice, reqs);
    for (const n of [1, 3]) expect(r.ctx(n).block3Previous, `block ${n}`).toEqual({ at: new Date(YESTERDAY).toISOString(), sets: [{ ROW: 7 }] });
    // A read of this same visit, once it is 6 h old.
    r.clock.t = NOW + 6 * HOUR;
    await r.run(twice, reqs);
    expect(r.ctx(3).block3Previous?.sets).toEqual([{ ROW: 8 }]);
    expect(r.ctx(3).previous?.sets).toEqual([{ ROW: 7 }]);
  });

  it("no block 3 old enough: the earlier visit's is given all the same, for the note to say why it does not do", async () => {
    const r = rig();
    // Its session started 7 h ago and block 3 was read near its end.
    r.earlier([{ ROW: 7 }], NOW - 2 * HOUR, { session: NOW - 7 * HOUR });
    await r.run([block(3)]);
    expect(r.ctx().block3Previous?.sets).toEqual([{ ROW: 7 }]);
  });

  it("a write that failed: compared with the earlier read when there is one, else it says so; the call does not fail", async () => {
    const r = rig("/dev/null/x");
    const out = await r.run([block(3)]);
    expect(out.text).toContain("1 of 1 ran.");
    expect(out.text).toContain("ROW=2");
    expect(out.text).toContain("Not compared with an earlier read: the read could not be stored (see the server log)");
    expect(r.logs.filter((l) => l.includes("could not save the read"))).toHaveLength(1);
    const s = rig();
    s.earlier([{ ROW: 1 }], NOW - DAY);
    vi.spyOn(s.log, "record").mockReturnValue(null);
    expect((await s.run([block(3)])).baselines[0]?.sets).toEqual([{ ROW: 1 }]);
    expect(s.ctx().notCompared).toBeUndefined();
  });

  it.each([
    ["a job status that is an error", { jobStatus: "ERROR_ECU_NACK" }, undefined, "job status not reported as OKAY"],
    ["no job status", { jobStatus: null }, undefined, "job status not reported as OKAY"],
    ["no result sets", { sets: [] }, undefined, "no result sets returned"],
    ["a read trimmed with results", {}, "ROW", "trimmed with results"],
  ])("%s: not compared, and it says so", async (_what, o, results, why) => {
    const r = rig();
    r.earlier([{ ROW: 1 }], NOW - DAY);
    const out = await r.run([block(3, o)], [req(results)]);
    expect(out.baselines[0]).toBeUndefined();
    expect(r.ctx()).toMatchObject({ notCompared: why });
    expect(out.text).toContain(`Not compared with an earlier read: ${why}`);
  });

  it("a result the history view does not recognise says it was not compared", async () => {
    const r = rig();
    r.earlier([{ ROW: 1 }], NOW - DAY);
    expect((await r.run([block(3)])).text).toContain("Not compared with an earlier read: the result does not have the fields the view compares");
  });

  it("raw is stored and printed raw", async () => {
    const r = rig();
    r.earlier([{ ROW: 1 }], NOW - DAY);
    const out = await r.run([block(3)], [req()], { raw: true });
    expect(r.spy).not.toHaveBeenCalled();
    expect(out.text).toContain('"ROW": 2');
    expect(out.text).not.toMatch(/compare/);
    expect(stored(r.log)[0]!.sets).toEqual(ROWS);
  });

  it("other jobs, and a history job outside a car session, are not compared", async () => {
    const r = rig();
    await r.run([result(KGM, "IDENT", ROWS)], [{ ecu: KGM, job: "IDENT", results: undefined }]);
    await r.run([block(3)], [req()], {}, null);
    for (const [, ctx] of r.spy.mock.calls) {
      expect(ctx?.previous).toBeUndefined();
      expect(ctx?.notCompared).toBeUndefined();
    }
  });

  describe("the CAS ring buffer: compared with the last stored read, even from the same visit", () => {
    const ring = (hex: string, p: number, variant: string | null = "CAS") => result("CAS", "STATUS_ZVFH_RINGBUFFER", [{ BUFFER_POINTER: p, ZVFH_RINGBUFFER: hex, JOB_STATUS: "OKAY" }], { variant });
    const cas = [{ ecu: "CAS", job: "STATUS_ZVFH_RINGBUFFER", results: undefined }];

    it("keys, is not refused by the watch, and says 'no earlier read' on the first read", async () => {
      const RING_KEY = "CAS:STATUS_ZVFH_RINGBUFFER";
      expect(historyKey(ring("00".repeat(64), 0), "CAS")).toBe(RING_KEY);
      // Any CAS variant the view takes has the one key.
      expect(historyKey(ring("00".repeat(64), 0, "CAS3"), "D_CAS")).toBe(RING_KEY);
      expect(historyKey(ring("00".repeat(64), 0, null), "cas")).toBe(RING_KEY);
      expect(comparesWithLastRead(RING_KEY)).toBe(true);
      expect(comparesWithLastRead(`${KGM}:${BLOCK(3)}`)).toBe(false);
      expect(isHistoryJobName("status_zvfh_ringbuffer")).toBe(false);
      expect(isHistoryJobName(BLOCK(3))).toBe(true);
      expect((await rig().run([ring("00".repeat(64), 0)], cas)).text).toContain("Not compared with an earlier read: no earlier read stored");
    });

    it("a second read in the same car session is compared with the first; one that another variant answered is not", async () => {
      const r = rig();
      await r.run([ring("00".repeat(64), 0)], cas);
      const out = await r.run([ring("2301" + "00".repeat(62), 1)], cas);
      expect(out.baselines[0]?.sets[0]).toMatchObject({ BUFFER_POINTER: 0 });
      expect(out.text).toContain("1 slot changed (0); the pointer moved 1 slot (0x00 → 0x01)");
      // And a third with the second.
      expect((await r.run([ring("2301" + "00".repeat(62), 1)], cas)).baselines[0]?.sets[0]).toMatchObject({ BUFFER_POINTER: 1 });
      expect((await r.run([ring("2301" + "00".repeat(62), 1, "CAS3")], cas)).text).toContain("Not compared with an earlier read: the earlier read was answered by CAS");
    });
  });
});

describe("runJobBatch value meanings", () => {
  const policy = PolicyGuard.load();
  const res = (): JobResult => result("CAS", "STATUS_X", [{ MODE: 1 }]);
  const base = () => ({ client: { runJobs: async () => ({ items: [{ ok: true, result: res(), error: null } as BatchItem] }) }, policy });
  const req = { ecu: "CAS", job: "STATUS_X" };
  const meanings = (calls: string[]) => async (ecu: string, job: string) => (calls.push(`${ecu} ${job}`), new Map([["MODE", parseMeaning("Gültige Werte: 0=aus,1=an")]]));

  it("meanings reach the printed text", async () => {
    const calls: string[] = [];
    const out = await runJobBatch({ ...base(), meanings: meanings(calls) }, [req]);
    expect(out.text).toContain("MODE=1 (= an; SGBD)");
    expect(calls).toEqual(["CAS STATUS_X"]);
  });

  it("a rejecting lookup leaves the result as without", async () => {
    const plain = await runJobBatch(base(), [req]);
    const out = await runJobBatch({ ...base(), meanings: async () => { throw new Error("agent down"); } }, [req]);
    expect(out.text).toBe(plain.text);
    expect(out.text).toContain("MODE=1");
    expect(out.text).not.toContain("SGBD)");
  });

  it("raw skips the lookup", async () => {
    const calls: string[] = [];
    await runJobBatch({ ...base(), meanings: meanings(calls) }, [req], { raw: true });
    expect(calls).toEqual([]);
  });
});
