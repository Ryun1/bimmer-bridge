import { parseMeaning } from "../src/valueMeanings.js";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BatchItem, JobResult } from "../src/apiTypes.js";
import { runJobBatch as runJobBatchOf } from "../src/faults.js";
import * as formatEdiabas from "../src/formatEdiabas.js";
import { comparesWithLastRead, HistoryStore, historyKey, isHistoryJobName } from "../src/historyStore.js";
import { PolicyGuard } from "../src/policy.js";
import { batchDeps, type BatchFakes } from "./fakeCar.js";

const runJobBatch = (d: BatchFakes, ...rest: Parameters<typeof runJobBatchOf> extends [unknown, ...infer R] ? R : never) => runJobBatchOf(batchDeps(d), ...rest);

let dir: string;
let path: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "ediabas-history-"));
  path = join(dir, "sub", "last-reads.json");
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

const KEY = "KGM_60:STATUS_HISTORIENSPEICHER_LESEN_BLOCK_3";
const DAY = 86_400_000;

function result(ecu: string, job: string, sets: Record<string, unknown>[], o: Partial<JobResult> = {}): JobResult {
  return { ecu, job, variant: ecu, jobStatus: "OKAY", systemResults: null, sets, durationMs: 10, ...o };
}

describe("HistoryStore", () => {
  it("baseline is the current read when it came from an earlier session", () => {
    const store = new HistoryStore(path, () => 1_000);
    store.record(KEY, 1, [{ A: 1 }]);
    expect(store.baseline(KEY, 1 + DAY)).toEqual({ at: new Date(1_000).toISOString(), sets: [{ A: 1 }] });
  });

  it("baseline is the previous read when current is from this session", () => {
    let t = 1_000;
    const store = new HistoryStore(path, () => t);
    store.record(KEY, 1, [{ A: 1 }]);
    t = 2_000 + DAY;
    store.record(KEY, DAY, [{ A: 2 }]);
    t = 3_000 + DAY;
    store.record(KEY, DAY, [{ A: 3 }]);
    expect(store.baseline(KEY, DAY)).toEqual({ at: new Date(1_000).toISOString(), sets: [{ A: 1 }] });
  });

  it("a new session moves current to previous", () => {
    let t = 1_000;
    const store = new HistoryStore(path, () => t);
    store.record(KEY, 1, [{ A: 1 }]);
    t = 2_000;
    store.record(KEY, 2, [{ A: 2 }]);
    const file = JSON.parse(readFileSync(path, "utf8"));
    expect(file[KEY].previous).toEqual({ at: new Date(1_000).toISOString(), session: 1, sets: [{ A: 1 }] });
    expect(file[KEY].current).toEqual({ at: new Date(2_000).toISOString(), session: 2, sets: [{ A: 2 }] });
    expect(store.baseline(KEY, 2)?.sets).toEqual([{ A: 1 }]);
    expect(store.baseline(KEY, 3)?.sets).toEqual([{ A: 2 }]);
  });

  it("has no baseline for a key never read, or only read in this session", () => {
    const store = new HistoryStore(path);
    expect(store.baseline(KEY, 5)).toBeUndefined();
    store.record(KEY, 5, [{ A: 1 }]);
    expect(store.baseline(KEY, 5)).toBeUndefined();
  });

  it("a corrupt file reads as empty (and logs once)", () => {
    writeFileSync(join(dir, "bad.json"), "{not json");
    const log = vi.fn();
    const store = new HistoryStore(join(dir, "bad.json"), Date.now, log);
    expect(store.baseline(KEY, 5)).toBeUndefined();
    expect(store.baseline(KEY, 5)).toBeUndefined();
    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0]![0]).toMatch(/last-read|bad\.json/);
  });

  it("a stored read whose sets are not all objects gives no baseline", () => {
    const bad = (sets: unknown) => ({ at: "2026-11-29T10:00:00.000Z", session: 1, sets });
    writeFileSync(path.replace("/sub/", "/"), JSON.stringify({ [KEY]: { current: bad([null, 3]) }, "N62_TUE:STATUS_SYSTEMCHECK_PM_INFO_1": { current: bad([[1], { A: 1 }]) } }));
    const store = new HistoryStore(path.replace("/sub/", "/"));
    expect(store.baseline(KEY, 5)).toBeUndefined();
    expect(store.baseline("N62_TUE:STATUS_SYSTEMCHECK_PM_INFO_1", 5)).toBeUndefined();
  });

  it("writes through a per-write temp file and leaves none behind", () => {
    const store = new HistoryStore(path);
    store.record(KEY, 1, [{ A: 1 }]);
    store.record(KEY, 2, [{ A: 2 }]);
    expect(readdirSync(dirname(path))).toEqual(["last-reads.json"]);
  });

  it("a failed write is logged, not thrown, and record says it did not write", () => {
    const log = vi.fn();
    const store = new HistoryStore("/dev/null/x/last-reads.json", Date.now, log);
    expect(() => store.record(KEY, 1, [{ A: 1 }])).not.toThrow();
    expect(store.record(KEY, 1, [{ A: 1 }])).toBe(false);
    expect(log).toHaveBeenCalled();
  });

  it("record says it wrote", () => {
    expect(new HistoryStore(path).record(KEY, 1, [{ A: 1 }])).toBe(true);
  });

  it("a corrupt file is replaced by the next record", () => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, "{not json");
    expect(new HistoryStore(path).record(KEY, 1, [{ A: 1 }])).toBe(true);
    expect(Object.keys(JSON.parse(readFileSync(path, "utf8")))).toEqual([KEY]);
  });

  it.skipIf(process.getuid?.() === 0)("a file that cannot be read (EACCES) is not overwritten, and the error is logged once", () => {
    mkdirSync(dirname(path), { recursive: true });
    const other = JSON.stringify({ "N62_TUE:STATUS_SYSTEMCHECK_PM_INFO_1": { current: { at: "2026-11-29T10:00:00.000Z", session: 1, sets: [{ B: 1 }] } } });
    writeFileSync(path, other);
    chmodSync(path, 0o000);
    const before = statSync(path).mtimeMs;
    const log = vi.fn();
    const store = new HistoryStore(path, Date.now, log);
    try {
      expect(store.record(KEY, 1, [{ A: 1 }])).toBe(false);
      expect(store.record(KEY, 2, [{ A: 2 }])).toBe(false);
      expect(statSync(path).mtimeMs).toBe(before);
      expect(readdirSync(dirname(path))).toEqual(["last-reads.json"]);
      expect(log).toHaveBeenCalledTimes(1);
      expect(log.mock.calls[0]![0]).toMatch(/could not read/);
    } finally {
      chmodSync(path, 0o600);
    }
    expect(readFileSync(path, "utf8")).toBe(other);
  });

  it("keeps what it does not recognise when it rewrites the file, uses none of it, and logs it once", () => {
    const PM1 = "N62_TUE:STATUS_SYSTEMCHECK_PM_INFO_1";
    const file = join(dir, "last-reads.json");
    const entry = (session: number, n: number) => ({ at: new Date(session).toISOString(), session, sets: [{ A: n }] });
    const newer = { at: 5, visit: "2026-12-01", results: { A: 1 } };
    writeFileSync(file, JSON.stringify({ version: 2, [KEY]: { previous: newer, current: entry(DAY, 1), note: "x" }, [PM1]: { previous: entry(1, 1), current: newer } }));
    const log = vi.fn();
    const store = new HistoryStore(file, () => DAY + 5, log);
    expect(store.latest(PM1)).toBeUndefined();
    expect(store.baseline(KEY, DAY)).toBeUndefined();
    // Same session as KEY's current: its unrecognised previous stays.
    expect(store.record(KEY, DAY, [{ A: 2 }])).toBe(true);
    let saved = JSON.parse(readFileSync(file, "utf8"));
    expect(saved.version).toBe(2);
    expect(saved[KEY]).toEqual({ previous: newer, current: { at: new Date(DAY + 5).toISOString(), session: DAY, sets: [{ A: 2 }] }, note: "x" });
    expect(saved[PM1]).toEqual({ previous: entry(1, 1), current: newer });
    // An unrecognised current is set aside: the good previous stays the one to compare with.
    expect(store.record(PM1, DAY, [{ A: 3 }])).toBe(true);
    saved = JSON.parse(readFileSync(file, "utf8"));
    expect(saved[PM1]).toEqual({ previous: entry(1, 1), current: { at: new Date(DAY + 5).toISOString(), session: DAY, sets: [{ A: 3 }] }, unrecognised: [newer] });
    expect(store.baseline(PM1, DAY)).toEqual({ at: entry(1, 1).at, sets: [{ A: 1 }] });
    // A second one does not push out the first.
    const again = { ...newer, at: 6 };
    writeFileSync(file, JSON.stringify({ ...saved, [PM1]: { ...saved[PM1], current: again } }));
    expect(store.record(PM1, DAY, [{ A: 4 }])).toBe(true);
    saved = JSON.parse(readFileSync(file, "utf8"));
    expect(saved[PM1].unrecognised).toEqual([newer, again]);
    expect(store.baseline(PM1, DAY)?.sets).toEqual([{ A: 1 }]);
    expect(log.mock.calls).toEqual([[`warning: ${file} holds 3 entries this server does not recognise (version, ${KEY} previous, ${PM1} current): kept in the file, not used.`]]);
  });

  it("a later car session keeps an unrecognised previous too, when the current moves there", () => {
    const entry = (session: number, n: number) => ({ at: new Date(session).toISOString(), session, sets: [{ A: n }] });
    const newer = { at: 5, session: "2026", sets: "x" };
    const odd = { ...newer, at: 6 };
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify({ [KEY]: { previous: newer, current: entry(DAY, 1), unrecognised: [odd] } }));
    const store = new HistoryStore(path, () => DAY + 10, vi.fn());
    expect(store.record(KEY, DAY + 5, [{ A: 2 }])).toBe(true);
    const slot = JSON.parse(readFileSync(path, "utf8"))[KEY];
    expect(slot).toEqual({ previous: entry(DAY, 1), current: { at: new Date(DAY + 10).toISOString(), session: DAY + 5, sets: [{ A: 2 }] }, unrecognised: [odd, newer] });
    // A recognised previous is replaced, as before.
    expect(store.record(KEY, DAY + 20, [{ A: 3 }])).toBe(true);
    expect(JSON.parse(readFileSync(path, "utf8"))[KEY].unrecognised).toEqual([odd, newer]);
  });

  it("two records to different keys both survive", () => {
    const a = new HistoryStore(path);
    const b = new HistoryStore(path);
    a.record(KEY, 1, [{ A: 1 }]);
    b.record("N62_TUE:STATUS_SYSTEMCHECK_PM_INFO_1", 1, [{ B: 1 }]);
    a.record("N62_TUE:STATUS_SYSTEMCHECK_PM_INFO_2", 1, [{ C: 1 }]);
    const file = JSON.parse(readFileSync(path, "utf8"));
    expect(Object.keys(file).sort()).toEqual([KEY, "N62_TUE:STATUS_SYSTEMCHECK_PM_INFO_1", "N62_TUE:STATUS_SYSTEMCHECK_PM_INFO_2"]);
    expect(a.baseline("N62_TUE:STATUS_SYSTEMCHECK_PM_INFO_1", 2)?.sets).toEqual([{ B: 1 }]);
  });
});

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

describe("runJobBatch with the history store", () => {
  const policy = PolicyGuard.load();
  const ROWS = [{ ROW: 1 }, { ROW: 2 }];

  function deps(results: (JobResult | null)[], store: HistoryStore, sessionStart: number | null = DAY) {
    const items: BatchItem[] = results.map((r) => (r ? { ok: true, result: r, error: null } : { ok: false, result: null, error: { code: "ediabas_error", message: "x" } }));
    return { client: { runJobs: async () => ({ items }) }, policy, history: { store, sessionStart: () => sessionStart } };
  }
  const block3 = (o: Partial<JobResult> = {}) => result("KGM_60", "STATUS_HISTORIENSPEICHER_LESEN_BLOCK_3", ROWS, o);
  const req = (results?: string) => ({ ecu: "KGM_60", job: "STATUS_HISTORIENSPEICHER_LESEN_BLOCK_3", results });

  it("records a full read and hands the formatter the earlier session's read", async () => {
    const store = new HistoryStore(path, () => 5);
    store.record(KEY, 1, [{ ROW: 1 }]);
    const spy = vi.spyOn(formatEdiabas, "formatJobResult");
    const out = await runJobBatch(deps([block3()], store), [req()]);
    expect(out.baselines[0]).toEqual({ at: new Date(5).toISOString(), sets: [{ ROW: 1 }] });
    expect(spy.mock.calls[0]![1]).toMatchObject({ previous: { sets: [{ ROW: 1 }] } });
    expect(spy.mock.calls[0]![1]?.notCompared).toBeUndefined();
    expect(JSON.parse(readFileSync(path, "utf8"))[KEY].current.sets).toEqual(ROWS);
  });

  it("hands the formatter the read's time from the history clock (for the wake-up rows' times)", async () => {
    const store = new HistoryStore(path, () => 5);
    const spy = vi.spyOn(formatEdiabas, "formatJobResult");
    await runJobBatch({ ...deps([block3()], store), history: { store, sessionStart: () => DAY, now: () => 2 * DAY } }, [req()]);
    expect(spy.mock.calls[0]![1]?.readAt).toBe(2 * DAY);
  });

  it("hands block 1's view block 3's earlier read, so both tables check the counter alike", async () => {
    const store = new HistoryStore(path, () => 5);
    store.record(KEY, 1, [{ ROW: 3 }]);
    store.record("KGM_60:STATUS_HISTORIENSPEICHER_LESEN_BLOCK_1", 1, [{ ROW: 1 }]);
    const spy = vi.spyOn(formatEdiabas, "formatJobResult");
    const b1 = result("KGM_60", "STATUS_HISTORIENSPEICHER_LESEN_BLOCK_1", ROWS);
    await runJobBatch(deps([b1, block3()], store), [{ ecu: "KGM_60", job: "STATUS_HISTORIENSPEICHER_LESEN_BLOCK_1" }, req()]);
    const ctxOf = (job: string) => spy.mock.calls.find((c) => c[0].job === job)![1];
    expect(ctxOf("STATUS_HISTORIENSPEICHER_LESEN_BLOCK_1")?.block3Previous).toEqual({ at: new Date(5).toISOString(), sets: [{ ROW: 3 }] });
    expect(ctxOf("STATUS_HISTORIENSPEICHER_LESEN_BLOCK_3")?.block3Previous).toBeUndefined();
    expect(ctxOf("STATUS_HISTORIENSPEICHER_LESEN_BLOCK_3")?.previous?.sets).toEqual([{ ROW: 3 }]);
  });

  it("says there is no read from an earlier car session on the first read", async () => {
    const store = new HistoryStore(path);
    const spy = vi.spyOn(formatEdiabas, "formatJobResult");
    const out = await runJobBatch(deps([block3()], store), [req()]);
    expect(out.baselines[0]).toBeUndefined();
    expect(spy.mock.calls[0]![1]).toMatchObject({ notCompared: "no read from an earlier car session stored" });
    expect(spy.mock.calls[0]![1]?.previous).toBeUndefined();
  });

  it("says the read could not be stored when the write failed and there is no earlier read", async () => {
    const store = new HistoryStore("/dev/null/x/last-reads.json", Date.now, () => {});
    const spy = vi.spyOn(formatEdiabas, "formatJobResult");
    const out = await runJobBatch(deps([block3()], store), [req()]);
    expect(spy.mock.calls[0]![1]).toMatchObject({ notCompared: "the read could not be stored (see the server log)" });
    expect(out.text).toContain("Not compared with an earlier read: the read could not be stored (see the server log)");
  });

  it("still compares when the write failed but there is an earlier read", async () => {
    const store = new HistoryStore(path, () => 5);
    store.record(KEY, 1, [{ ROW: 1 }]);
    vi.spyOn(store, "record").mockReturnValue(false);
    const spy = vi.spyOn(formatEdiabas, "formatJobResult");
    const out = await runJobBatch(deps([block3()], store), [req()]);
    expect(out.baselines[0]?.sets).toEqual([{ ROW: 1 }]);
    expect(spy.mock.calls[0]![1]?.notCompared).toBeUndefined();
  });

  it.each([
    ["ERROR_ECU_NACK", "job status not reported as OKAY"],
    [null, "job status not reported as OKAY"],
  ])("a history read with job status %s says it was not compared", async (jobStatus, why) => {
    const store = new HistoryStore(path);
    store.record(KEY, 1, [{ ROW: 1 }]);
    const out = await runJobBatch(deps([block3({ jobStatus })], store), [req()]);
    expect(out.baselines[0]).toBeUndefined();
    expect(out.text).toContain(`Not compared with an earlier read: ${why}`);
  });

  it("a stored read whose result the history view does not recognise says it was not compared", async () => {
    const store = new HistoryStore(path);
    store.record(KEY, 1, [{ ROW: 1 }]);
    const out = await runJobBatch(deps([block3()], store), [req()]);
    expect(out.text).toContain("Not compared with an earlier read: the result does not have the fields the view compares");
  });

  it("an OKAY history read with no result sets says it was not compared", async () => {
    const store = new HistoryStore(path);
    store.record(KEY, 1, [{ ROW: 1 }]);
    const out = await runJobBatch(deps([block3({ sets: [] })], store), [req()]);
    expect(out.text).toContain("Not compared with an earlier read: no result sets returned");
  });

  it("runJobBatch does not record or compare a read with results set", async () => {
    const store = new HistoryStore(path);
    store.record(KEY, 1, [{ ROW: 1 }]);
    const spy = vi.spyOn(formatEdiabas, "formatJobResult");
    const out = await runJobBatch(deps([block3()], store), [req("ROW")]);
    expect(out.baselines[0]).toBeUndefined();
    expect(spy.mock.calls[0]![1]).toMatchObject({ notCompared: "trimmed with results" });
    expect(spy.mock.calls[0]![1]?.previous).toBeUndefined();
    expect(JSON.parse(readFileSync(path, "utf8"))[KEY].current.sets).toEqual([{ ROW: 1 }]);
  });

  it("does not record a job status other than OKAY or no sets", async () => {
    const store = new HistoryStore(path);
    await runJobBatch(deps([block3({ jobStatus: "ERROR_ECU_NACK" }), block3({ sets: [] }), null], store), [req(), req(), req()]);
    expect(() => readFileSync(path, "utf8")).toThrow();
  });

  it("raw records but formats raw", async () => {
    const store = new HistoryStore(path);
    store.record(KEY, 1, [{ ROW: 1 }]);
    const spy = vi.spyOn(formatEdiabas, "formatJobResult");
    const out = await runJobBatch(deps([block3()], store), [req()], { raw: true });
    expect(spy).not.toHaveBeenCalled();
    expect(out.text).toContain('"ROW": 2');
    expect(out.text).not.toMatch(/compare/);
    expect(JSON.parse(readFileSync(path, "utf8"))[KEY].current.sets).toEqual(ROWS);
  });

  it("does nothing for jobs that are not history jobs", async () => {
    const store = new HistoryStore(path);
    const spy = vi.spyOn(formatEdiabas, "formatJobResult");
    await runJobBatch(deps([result("KGM_60", "IDENT", ROWS)], store), [{ ecu: "KGM_60", job: "IDENT" }]);
    expect(spy.mock.calls[0]![1]?.previous).toBeUndefined();
    expect(spy.mock.calls[0]![1]?.notCompared).toBeUndefined();
    expect(() => readFileSync(path, "utf8")).toThrow();
  });

  it("a failed write does not fail the call", async () => {
    const log = vi.fn();
    const store = new HistoryStore("/dev/null/x/last-reads.json", Date.now, log);
    const out = await runJobBatch(deps([block3()], store), [req()]);
    expect(out.text).toContain("1 of 1 ran.");
    expect(out.text).toContain("ROW=2");
    expect(log).toHaveBeenCalled();
  });
});

describe("the CAS ring buffer: compared with the last stored read, even from the same car session", () => {
  const policy = PolicyGuard.load();
  const RING_KEY = "CAS:STATUS_ZVFH_RINGBUFFER";
  const ring = (hex: string, p: number) => result("CAS", "STATUS_ZVFH_RINGBUFFER", [{ BUFFER_POINTER: p, ZVFH_RINGBUFFER: hex, JOB_STATUS: "OKAY" }]);
  const deps = (r: JobResult, store: HistoryStore) => ({
    client: { runJobs: async () => ({ items: [{ ok: true, result: r, error: null }] }) },
    policy,
    history: { store, sessionStart: () => DAY },
  });
  const req = { ecu: "CAS", job: "STATUS_ZVFH_RINGBUFFER" };

  it("keys, is not refused by the watch, and says 'no earlier read' on the first read", async () => {
    expect(historyKey(ring("00".repeat(64), 0), "CAS")).toBe(RING_KEY);
    // Any CAS variant the view takes is stored under the one key.
    expect(historyKey({ ...ring("00".repeat(64), 0), variant: "CAS3" }, "D_CAS")).toBe(RING_KEY);
    expect(historyKey({ ...ring("00".repeat(64), 0), variant: null }, "cas")).toBe(RING_KEY);
    expect(comparesWithLastRead(RING_KEY)).toBe(true);
    expect(comparesWithLastRead(KEY)).toBe(false);
    expect(isHistoryJobName("status_zvfh_ringbuffer")).toBe(false);
    expect(isHistoryJobName("STATUS_HISTORIENSPEICHER_LESEN_BLOCK_3")).toBe(true);
    const store = new HistoryStore(path, () => DAY + 1000);
    const out = await runJobBatch(deps(ring("00".repeat(64), 0), store), [req]);
    expect(out.text).toContain("Not compared with an earlier read: no earlier read stored");
  });

  it("a second read in the same car session is compared with the first", async () => {
    let t = DAY + 1000;
    const store = new HistoryStore(path, () => t);
    await runJobBatch(deps(ring("00".repeat(64), 0), store), [req]);
    t += 60_000;
    const out = await runJobBatch(deps(ring("2301" + "00".repeat(62), 1), store), [req]);
    expect(out.baselines[0]?.sets[0]).toMatchObject({ BUFFER_POINTER: 0 });
    expect(out.text).toContain("1 slot changed (0); the pointer moved 1 slot (0x00 → 0x01)");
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
