import { describe, expect, it } from "vitest";
import type { JobResult, JobsResponse } from "../src/apiTypes.js";
import { BridgeError, callCancelled, engineAnswerUnreadable, engineRequestLost } from "../src/errors.js";
import * as faults from "../src/faults.js";
import { detailLines } from "../src/formatEdiabas.js";
import { PolicyGuard, type JobRequest } from "../src/policy.js";
import { batchDeps, type BatchFakes } from "./fakeCar.js";

const readFaults = (d: BatchFakes, ecus: string[], info: boolean, details?: boolean) => faults.readFaults(batchDeps(d), ecus, info, details);
const runBatch = (d: BatchFakes, items: JobRequest[], timeoutSeconds?: number) => faults.runBatch(batchDeps(d), items, timeoutSeconds);
const runJobBatch = (d: BatchFakes, reqs: JobRequest[]) => faults.runJobBatch(batchDeps(d), reqs);
const runVehicleSplit = (d: BatchFakes, sources: JobRequest[]) => faults.runVehicleSplit(batchDeps(d), sources);

const policy = PolicyGuard.load();

/** FS_LESEN or IS_LESEN that read OKAY with one fault, code 42. Synthetic. */
const read = (ecu: string, job: string): JobResult => ({ ecu, job, variant: ecu, jobStatus: "OKAY", sets: [{ JOB_STATUS: "OKAY" }, { F_ORT_NR: 42, F_ORT_TEXT: "Fault 42" }] });

/** A backend whose request number `fail` (0-based) fails as a whole with `error`; every request is recorded. */
function backend(fail: number | null, error?: BridgeError) {
  const sent: JobRequest[][] = [];
  return {
    sent,
    runJobs: async (items: JobRequest[]): Promise<JobsResponse> => {
      sent.push(items);
      if (sent.length - 1 === fail) throw error!;
      return { items: items.map((i) => ({ ok: true, result: read(i.ecu, i.job) })) };
    },
  };
}

// 12 modules with info memory: 24 items, so two requests (20 and 4), then the detail request.
const ECUS = Array.from({ length: 12 }, (_, i) => `M${String(i).padStart(2, "0")}`);

describe("readFaults after a request of the call failed as a whole", () => {
  it("with nothing failing, details: true sends the detail request third", async () => {
    const b = backend(null);
    const text = await readFaults({ client: b, policy }, ECUS, true, true);
    expect(b.sent.map((r) => r.length)).toEqual([20, 4, 20]);
    expect(b.sent[2]!.every((i) => i.job === "FS_LESEN_DETAIL" || i.job === "IS_LESEN_DETAIL")).toBe(true);
    expect(text).not.toContain("Details not read");
  });

  const failures: BridgeError[] = [
    engineRequestLost(),
    new BridgeError("job_timeout", "The job did not finish in time."),
    new BridgeError("frame_refused", "The cable layer's frame gate refused a telegram."),
    new BridgeError("ediabas_busy", "Another EDIABAS request is still running; this one was not sent."),
    new BridgeError("cable_in_use", "Another program on this Mac holds the cable."),
    new BridgeError("internal_error", "ediabasd failed while handling the request."),
  ];
  for (const e of failures) {
    it(`[${e.code}] on the second request: no detail request, and the answer says why`, async () => {
      const b = backend(1, e);
      const text = await readFaults({ client: b, policy }, ECUS, true, true);
      expect(b.sent.map((r) => r.length)).toEqual([20, 4]);
      expect(text).toContain(`[${e.code}] ${e.message}`);
      expect(text).toContain("M00");
      expect(text.trimEnd().endsWith(
        `Details not read: a request of this call failed as a whole ([${e.code}]; its ECUs show the error above), so nothing more was sent and the fault rows above have no details.`,
      )).toBe(true);
    });
  }

  it("with no fault row shown, the note says nothing of fault rows", async () => {
    const e = new BridgeError("cable_in_use", "Another program on this Mac holds the cable.");
    let n = 0;
    const client = {
      runJobs: async (items: JobRequest[]): Promise<JobsResponse> => {
        if (n++ > 0) throw e;
        return { items: items.map((i) => ({ ok: true, result: { ...read(i.ecu, i.job), sets: [{ JOB_STATUS: "OKAY" }] } })) };
      },
    };
    const text = await readFaults({ client, policy }, ECUS, true, true);
    expect(text.trimEnd().endsWith("Details not read: a request of this call failed as a whole ([cable_in_use]; its ECUs show the error above), so nothing more was sent.")).toBe(true);
  });

  it("without details nothing is added", async () => {
    const b = backend(1, engineRequestLost());
    const text = await readFaults({ client: b, policy }, ECUS, true, false);
    expect(b.sent).toHaveLength(2);
    expect(text).not.toContain("Details not read");
  });

  it("a failure of the first request still fails the call, and nothing more is sent", async () => {
    const b = backend(0, engineRequestLost());
    await expect(readFaults({ client: b, policy }, ECUS, true, true)).rejects.toMatchObject({ code: "ediabas_request_lost" });
    expect(b.sent).toHaveLength(1);
  });
});

describe("a final-class error of one item (FINAL_CODES) ends the call's requests", () => {
  /** Every item reads OKAY but `ecu`'s, which ends with `code`; the codes the call reports are kept. */
  function car(ecu: string, code: string) {
    const b = backend(null);
    const codes: string[] = [];
    const client = {
      runJobs: async (items: JobRequest[]): Promise<JobsResponse> => {
        const r = await b.runJobs(items);
        return { items: r.items.map((it, i) => (items[i]!.ecu === ecu ? { ok: false, result: null, error: { code, message: "synthetic", details: null } } : it)) };
      },
    };
    return { sent: b.sent, codes, deps: { client, policy, onError: (c: string) => void codes.push(c) } };
  }

  it("ediabas_read_faults keeps what was read, sends no detail request, and says so", async () => {
    const c = car("CAS", "job_timeout");
    const text = await readFaults(c.deps, ["N62_TUE", "CAS"], false, true);
    expect(c.sent).toEqual([[{ ecu: "N62_TUE", job: "FS_LESEN" }, { ecu: "CAS", job: "FS_LESEN" }]]);
    expect(text).toContain("Fault 42");
    expect(text).toContain("[job_timeout]");
    expect(text.trimEnd().endsWith("Details not read: a request of this call ended with [job_timeout] (shown above), so nothing more was sent and the fault rows above have no details.")).toBe(true);
    expect(c.codes).toEqual(["job_timeout"]);
  });

  it("with no fault row shown, the note says nothing of fault rows", async () => {
    const text = await readFaults(car("CAS", "job_timeout").deps, ["CAS"], false, true);
    expect(text.trimEnd().endsWith("Details not read: a request of this call ended with [job_timeout] (shown above), so nothing more was sent.")).toBe(true);
  });

  it.each([
    ["ok, with no result", { ok: true, result: null, error: null }],
    ["failed, with no error", { ok: false, result: null, error: null }],
  ])("an item with neither its result nor its error (%s) shows the lost request, wherever it is printed", async (_what, none) => {
    const lost = "error: [ediabas_request_lost] The native engine answered this request (jobs) in a form this server cannot read";
    const client = { runJobs: async (items: JobRequest[]): Promise<JobsResponse> => ({ items: items.map(() => none) }) };
    const text = await readFaults({ client, policy }, ["CAS"], true, true);
    expect(text).toContain(`: ${lost}`);
    expect(text.match(/\[ediabas_request_lost\] The native/g)).toHaveLength(2);
    expect(text).toContain("Details not read: a request of this call ended with [ediabas_request_lost] (shown above)");
    expect(detailLines(none)).toEqual([expect.stringContaining(`detail: ${lost}`)]);
    const batch = await runJobBatch({ client, policy }, [{ ecu: "CAS", job: "FS_LESEN", results: undefined }]);
    expect(batch.text).toContain("CAS FS_LESEN: [ediabas_request_lost] The native engine");
  });

  it("the second request is not sent either, and each of its items says so", async () => {
    const c = car("M01", "ediabas_unavailable");
    const text = await readFaults(c.deps, ECUS, true, false);
    expect(c.sent.map((r) => r.length)).toEqual([20]);
    expect(text.split("not read: an earlier request of this call ended with [ediabas_unavailable]; this one was not sent.").length - 1).toBe(4);
    expect(text).not.toContain("Details not read");
  });

  it("an item error that is not final changes nothing: the details are read", async () => {
    const c = car("CAS", "ediabas_error");
    await readFaults(c.deps, ["N62_TUE", "CAS"], false, true);
    expect(c.sent).toHaveLength(2);
  });

  it("the vehicle status sends no voltage source after it, and keeps the fixed readings", async () => {
    const c = car("TMODE", "job_timeout");
    const r = await runVehicleSplit(c.deps, [{ ecu: "NVE_65", job: "STATUS_BORDNETZSPANNUNG" }]);
    expect(c.sent).toHaveLength(1);
    expect(r.items.map((it) => it.ok)).toEqual([true, true, false, false, false]);
    expect(r.items[2]!.error).toMatchObject({ code: "not_run", text: "Not sent: a reading of this call's first request ended with [job_timeout], so nothing more was sent." });
  });
});

describe("an answer with another number of items than were sent", () => {
  it("is ediabas_request_lost: the jobs ran", async () => {
    const client = { runJobs: async (): Promise<JobsResponse> => ({ items: [{ ok: true, result: read("M00", "FS_LESEN") }] }) };
    const items = [{ ecu: "M00", job: "FS_LESEN" }, { ecu: "M01", job: "FS_LESEN" }];
    await expect(runBatch({ client, policy }, items)).rejects.toMatchObject({ code: "ediabas_request_lost", message: engineAnswerUnreadable("jobs").message });
  });
});

describe("readFaults when the client cancels the call (B20)", () => {
  it("stops between requests: the request in flight finishes, nothing after it is sent, and the answer says so", async () => {
    const ac = new AbortController();
    const b = backend(null);
    const client = {
      runJobs: async (items: JobRequest[]) => {
        const r = await b.runJobs(items);
        // The client cancels while the first request runs: it is answered, and kept.
        ac.abort();
        return r;
      },
    };
    const text = await readFaults({ client, policy, signal: ac.signal }, ECUS, true, true);
    expect(b.sent.map((r) => r.length)).toEqual([20]);
    expect(text).toContain("M00");
    expect(text).toContain("not read: the client cancelled this call before this request; it was not sent");
    expect(text.trimEnd().endsWith("Details not read: the client cancelled this call, so nothing more was sent and the fault rows above have no details.")).toBe(true);
  });

  it("a cancel after a first request that showed no fault says nothing of fault rows", async () => {
    const ac = new AbortController();
    const client = {
      runJobs: async (items: JobRequest[]): Promise<JobsResponse> => {
        ac.abort();
        return { items: items.map((i) => ({ ok: true, result: { ...read(i.ecu, i.job), sets: [{ JOB_STATUS: "OKAY" }] } })) };
      },
    };
    const text = await readFaults({ client, policy, signal: ac.signal }, ECUS, true, true);
    expect(text.trimEnd().endsWith("Details not read: the client cancelled this call, so nothing more was sent.")).toBe(true);
  });

  it("a cancel that arrived before the first request sends nothing, and every item says it was not sent", async () => {
    const ac = new AbortController();
    ac.abort();
    const b = backend(null);
    const text = await readFaults({ client: b, policy, signal: ac.signal }, ["M00", "M01"], true, true);
    expect(b.sent).toEqual([]);
    expect(text).not.toContain("OKAY");
    expect(text.split("not read: the client cancelled this call before this request; it was not sent").length - 1).toBe(4);
    // Nothing was sent at all, so not "nothing more" (fix round 2).
    expect(text.trimEnd().endsWith("Details not read: the client cancelled this call, so nothing was sent.")).toBe(true);
  });

  it("a cancel after the last fault request sends no detail request", async () => {
    const ac = new AbortController();
    const b = backend(null);
    const client = { runJobs: async (items: JobRequest[]) => ((await b.runJobs(items)), b.sent.length === 2 && ac.abort(), { items: items.map((i) => ({ ok: true, result: read(i.ecu, i.job) })) }) };
    const text = await readFaults({ client, policy, signal: ac.signal }, ECUS, true, true);
    expect(b.sent.map((r) => r.length)).toEqual([20, 4]);
    expect(text).toContain("Details not read: the client cancelled this call");
  });

  it("the engine's refusal after a cancel (code cancelled: the request waited, nothing written) reads as the check's own stop (fix round 3)", async () => {
    const b = backend(null);
    // The second request and the details request are refused unwritten.
    const client = { runJobs: async (items: JobRequest[]) => (b.sent.length >= 1 ? Promise.reject(callCancelled(true)) : b.runJobs(items)) };
    const text = await readFaults({ client, policy }, ECUS, true, true);
    expect(b.sent.map((r) => r.length)).toEqual([20]);
    expect(text).toContain("not read: the client cancelled this call before this request; it was not sent");
    expect(text.trimEnd().endsWith("Details not read: the client cancelled this call, so nothing more was sent and the fault rows above have no details.")).toBe(true);
    // Refused before the first: as a cancel before any request.
    const none = await readFaults({ client: { runJobs: () => Promise.reject(callCancelled(false)) }, policy }, ["M00"], false, true);
    expect(none.trimEnd().endsWith("Details not read: the client cancelled this call, so nothing was sent.")).toBe(true);
  });

  it("a details request refused after a cancel gives the same note, no per-detail error (fix round 3)", async () => {
    const b = backend(null);
    const client = { runJobs: async (items: JobRequest[]) => (items[0]!.job.endsWith("_DETAIL") ? Promise.reject(callCancelled(true)) : b.runJobs(items)) };
    const text = await readFaults({ client, policy }, ECUS, true, true);
    expect(text).not.toContain("[cancelled]");
    expect(text.trimEnd().endsWith("Details not read: the client cancelled this call, so nothing more was sent and the fault rows above have no details.")).toBe(true);
  });
});
