// NativeClient against a scripted stand-in for `ediabasd serve` (test/fakeEdiabasd.ts). Never
// starts the real engine or opens a device. Every response is synthetic.
import { spawn as nodeSpawn, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StoppedAtWrite } from "../src/backend.js";
import { BridgeError, MESSAGES, engineAnswerUnreadable, engineError, engineItemErrorText } from "../src/errors.js";
import type { MacLatchEvent } from "../src/macLatch.js";
import { CHILD_ENV_KEYS, NATIVE_REQUEST_TIMEOUT_MS, NativeClient, type SpawnFn } from "../src/nativeClient.js";

const FAKE = fileURLToPath(new URL("./fakeEdiabasd.ts", import.meta.url));

let dir: string;
let logPath: string;
const clients: NativeClient[] = [];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "native-client-"));
  logPath = join(dir, "log.jsonl");
});

afterEach(() => {
  for (const c of clients.splice(0)) c.close();
  rmSync(dir, { recursive: true, force: true });
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

interface LogEntry {
  kind: "req" | "ans";
  index: number;
  line?: string;
  argv?: string[];
  dotnetRoot?: string | null;
  pid?: number;
}

/** Whole lines only: tests poll this while the fake may be between creating the file and
 * finishing its line. */
function readLog(): LogEntry[] {
  if (!existsSync(logPath)) return [];
  const text = readFileSync(logPath, "utf8");
  return text
    .slice(0, text.lastIndexOf("\n") + 1)
    .split("\n")
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l) as LogEntry);
}

/** Runs the fake with Node in place of the binary; the binary's arguments are passed on. */
function fakeSpawn(script: unknown[]): SpawnFn {
  return (_command, args, options) =>
    nodeSpawn(process.execPath, [FAKE, ...args], {
      ...options,
      env: { ...options.env, FAKE_EDIABASD_SCRIPT: JSON.stringify(script), FAKE_EDIABASD_LOG: logPath },
    });
}

function client(script: unknown[], extra: Partial<ConstructorParameters<typeof NativeClient>[0]> = {}): NativeClient {
  const c = new NativeClient({ binary: "/fake/ediabasd", spawn: fakeSpawn(script), log: () => {}, ...extra });
  clients.push(c);
  return c;
}

const describeList = { ecu: "NVE_65", variant: "NVE_65", jobCount: 1, jobs: [{ name: "IDENT", comment: "Identdaten", verdict: { allowed: true, rule: "read", review: "none" } }] };
const ecus = { ecuPath: "/ecu", count: 1, truncated: false, files: [{ name: "NVE_65", type: "prg" }] };
const jobResult = { ecu: "NVE_65", job: "IDENT", variant: "NVE_65", jobStatus: "OKAY", systemResults: null, sets: [{ JOB_STATUS: "OKAY" }] };

async function rejection(p: Promise<unknown>): Promise<BridgeError> {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(BridgeError);
    return e as BridgeError;
  }
  throw new Error("expected a rejection");
}

describe("NativeClient", () => {
  it("sends one JSON line per request and parses the result", async () => {
    const c = client([{ answer: { ok: true, result: describeList } }]);
    const r = await c.describeJobs({ ecu: "NVE_65" });
    expect(r.jobs[0]?.name).toBe("IDENT");
    const reqs = readLog().filter((e) => e.kind === "req");
    expect(reqs).toHaveLength(1);
    expect(JSON.parse(reqs[0]!.line!)).toEqual({ id: 1, method: "describe", params: { ecu: "NVE_65" } });
    expect(reqs[0]!.argv).toEqual(["serve"]);
  });

  it("the file reads are describeFile requests; a job's carries code: true", async () => {
    const fileJob = { ecu: "NVE_65", variant: "NVE_65", job: "IDENT", verdict: { allowed: true, rule: "read", review: "none" }, arguments: [], results: [], file: "nve_65.prg", source: "file", code: "AQI=" };
    const fileList = { ecu: "NVE_65", variant: "NVE_65", jobCount: 0, jobs: [], file: "nve_65.prg", source: "file", info: {}, tables: ["FORTTEXTE"] };
    const table = { ecu: "NVE_65", file: "nve_65.prg", source: "file", table: "FORTTEXTE", columns: ["ORT", "ORTTEXT"], rowCount: 1, matched: 1, rows: [["0x1", "synthetic"]], truncated: false };
    const c = client([{ answer: { ok: true, result: fileJob } }, { answer: { ok: true, result: fileList } }, { answer: { ok: true, result: table } }]);
    expect((await c.describeFileJob({ ecu: "NVE_65", job: "IDENT" })).code).toBe("AQI=");
    expect((await c.describeFileJobs({ ecu: "NVE_65", filter: "ID", code: true })).tables).toEqual(["FORTTEXTE"]);
    expect((await c.describeFileTable({ ecu: "NVE_65", table: "FORTTEXTE" })).rows).toEqual([["0x1", "synthetic"]]);
    const params = readLog()
      .filter((e) => e.kind === "req")
      .map((e) => JSON.parse(e.line!) as { method: string; params: unknown });
    expect(params).toEqual([
      { id: 1, method: "describeFile", params: { ecu: "NVE_65", job: "IDENT", code: true } },
      { id: 2, method: "describeFile", params: { ecu: "NVE_65", filter: "ID", code: true } },
      { id: 3, method: "describeFile", params: { ecu: "NVE_65", table: "FORTTEXTE" } },
    ]);
  });

  it("describeFileJobs sends detail when asked, and not otherwise", async () => {
    const fileList = { ecu: "CAS", variant: "CAS", jobCount: 0, jobs: [], file: "cas.prg", source: "file", info: {}, tables: [] };
    const c = client([{ answer: { ok: true, result: fileList } }, { answer: { ok: true, result: fileList } }]);
    await c.describeFileJobs({ ecu: "CAS", detail: true });
    await c.describeFileJobs({ ecu: "CAS", detail: false });
    const requests = readLog()
      .filter((e) => e.kind === "req")
      .map((e) => JSON.parse(e.line!) as { method: string; params: unknown });
    expect(requests.map((r) => r.method)).toEqual(["describeFile", "describeFile"]);
    expect(requests.map((r) => r.params)).toEqual([{ ecu: "CAS", detail: true }, { ecu: "CAS" }]);
  });

  it("an engine without detail answers bad_request, which reaches the caller as it is", async () => {
    const c = client([{ answer: { ok: false, error: { code: "bad_request", message: "unknown key", details: { parameter: "detail" } } } }]);
    const e = await rejection(c.describeFileJobs({ ecu: "CAS", detail: true }));
    expect(e.code).toBe("bad_request");
    const sent = readLog().filter((l) => l.kind === "req");
    expect(sent.map((l) => (JSON.parse(l.line!) as { params: unknown }).params)).toEqual([{ ecu: "CAS", detail: true }]);
  });

  it("passes --config when a config path is set", async () => {
    const c = client([{ answer: { ok: true, result: ecus } }], { configPath: "/cfg/ediabasd.json" });
    await c.listEcus();
    expect(readLog()[0]!.argv).toEqual(["serve", "--config", "/cfg/ediabasd.json"]);
  });

  it("an engine error becomes a BridgeError with its code", async () => {
    const c = client([{ answer: { ok: false, error: { code: "cable_not_found", message: "m" } } }]);
    const e = await rejection(c.runJob({ ecu: "NVE_65", job: "IDENT" }));
    expect(e.code).toBe("cable_not_found");
    expect(e.message).toContain("UTM");
  });

  it("an item's error in a jobs batch gets the engine's text, and a text sent on the wire is dropped", async () => {
    const details = { errorCode: 13, errorText: "IFH-0003: DATATRANSMISSION TO CONTROLUNIT DISTURBED" };
    const c = client([
      {
        answer: {
          ok: true,
          result: {
            items: [
              { ok: true, result: jobResult },
              { ok: false, result: null, error: { code: "ediabas_error", message: "m", details, text: "from the wire" } },
            ],
          },
        },
      },
    ]);
    const r = await c.runJobs([{ ecu: "NVE_65", job: "IDENT" }, { ecu: "CAS", job: "IDENT" }]);
    expect(r.items[0]!.error).toBeUndefined();
    expect(r.items[1]!.error).toEqual({ code: "ediabas_error", message: "m", details, text: engineError("ediabas_error", "m", details, true).message });
    expect(r.items[1]!.error!.text).toContain("plugged into this Mac");
  });

  it("a jobs answer with a different number of items is ediabas_request_lost: the jobs ran", async () => {
    const c = client([{ answer: { ok: true, result: { items: [{ ok: true, result: jobResult }] } } }]);
    const e = await rejection(c.runJobs([{ ecu: "NVE_65", job: "IDENT" }, { ecu: "CAS", job: "IDENT" }]));
    expect(e.code).toBe("ediabas_request_lost");
    expect(e.message).toBe(
      "The native engine answered this request (jobs) in a form this server cannot read, so the job ran on the car (in a batch, perhaps not every job) and its result is lost. " +
        "ediabasd and this server may be different versions. It was not sent again. Do not repeat it unless the user asks; run bridge_health to see the engine's version.",
    );
  });

  it("a jobs line carries startWithinSeconds only when it is given", async () => {
    const answer = { answer: { ok: true, result: { items: [{ ok: true, result: jobResult }] } } };
    const c = client([answer, answer]);
    await c.runJobs([{ ecu: "NVE_65", job: "IDENT" }], 10, () => ({ startWithinSeconds: 7 }));
    await c.runJobs([{ ecu: "NVE_65", job: "IDENT" }], 10);
    const params = readLog()
      .filter((e) => e.kind === "req")
      .map((e) => (JSON.parse(e.line!) as { params: Record<string, unknown> }).params);
    expect(params[0]).toEqual({ items: [{ ecu: "NVE_65", job: "IDENT" }], timeoutSeconds: 10, startWithinSeconds: 7 });
    expect(params[1]).toEqual({ items: [{ ecu: "NVE_65", job: "IDENT" }], timeoutSeconds: 10 });
    expect("startWithinSeconds" in params[1]!).toBe(false);
  });

  it("a startWithinSeconds that is not a whole number of at least 1 is invalid_arguments, and nothing is written", async () => {
    const c = client([{ answer: { ok: true, result: { items: [{ ok: true, result: jobResult }] } } }]);
    for (const bad of [0, -3, 2.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      const e = await rejection(c.runJobs([{ ecu: "NVE_65", job: "IDENT" }], 10, () => ({ startWithinSeconds: bad })));
      expect(e.code).toBe("invalid_arguments");
      expect(e.message).toContain("startWithinSeconds");
    }
    expect(readLog().filter((e) => e.kind === "req")).toEqual([]);
  });

  it("a job answer that fails its schema is ediabas_request_lost; a describe's stays bad_response", async () => {
    const c = client([{ answer: { ok: true, result: { ecu: "NVE_65", sets: "nope" } } }, { answer: { ok: true, result: { nonsense: true } } }]);
    const e = await rejection(c.runJob({ ecu: "NVE_65", job: "IDENT" }));
    expect(e.code).toBe("ediabas_request_lost");
    expect(e.message).toBe(engineAnswerUnreadable("job NVE_65 IDENT").message);
    const d = await rejection(c.describeJob({ ecu: "NVE_65", job: "IDENT" }));
    expect(d.code).toBe("bad_response");
  });

  it("a variant_changed item does not tell the model to send the batch again (the engine's text, from policy/cases/golden)", async () => {
    type Golden = { cases: { name: string; expect: { response: { error: { message: string; details: unknown } } } }[] };
    const golden = JSON.parse(readFileSync(new URL("../../policy/cases/golden/service-cases.json", import.meta.url), "utf8")) as Golden;
    const err = golden.cases.find((g) => g.name === "error: code 9008 is variant_changed")!.expect.response.error;
    const c = client([{ answer: { ok: true, result: { items: [{ ok: true, result: jobResult }, { ok: false, result: null, error: { code: "variant_changed", message: err.message, details: err.details } }] } } }]);
    const r = await c.runJobs([{ ecu: "NVE_65", job: "IDENT" }, { ecu: "G1", job: "IDENT" }]);
    const text = r.items[1]!.error!.text!;
    expect(text).toContain("g1_b is remembered now.");
    expect(text).not.toMatch(/same call/i);
    expect(text.endsWith(
      "This is not a refusal. The call's other jobs are not affected and are shown: do not send the whole call again. If this job's result is still needed, ask for it once more on its own (this ECU only).",
    )).toBe(true);
    // A single job's answer keeps "run the same call once more": nothing else ran with it.
    expect(engineError("variant_changed", err.message, err.details, true).message).toMatch(/This is not a refusal: run the same call once more\.$/);
  });

  it("an engine internal_error on a job request says the job may have run and is not repeated unless the user asks", async () => {
    const said = "ediabasd failed while handling the request; see its stderr.";
    const e = engineError("internal_error", said, null, true);
    expect(e.code).toBe("internal_error");
    expect(e.message).toBe(
      "The native engine (ediabasd) failed while handling this request, so the job may have run on the car. " +
        'The engine said: "ediabasd failed while handling the request; see its stderr.". ' +
        "It was not sent again. Do not repeat it unless the user asks; run bridge_health to see the engine and cable.",
    );
    // A jobs item reads the same.
    expect(engineItemErrorText("internal_error", said, null)).toBe(e.message);
    // A request that runs no job keeps the engine's own words.
    expect(engineError("internal_error", said, null, false).message).toBe(`The native engine reported an error: internal_error — ${said}.`);
  });

  it("two calls at once reach the child one after the other", async () => {
    const c = client([
      { delayMs: 150, answer: { ok: true, result: jobResult } },
      { answer: { ok: true, result: ecus } },
    ]);
    const [job, list] = await Promise.all([c.runJob({ ecu: "NVE_65", job: "IDENT" }), c.listEcus()]);
    expect(job.job).toBe("IDENT");
    expect(list.count).toBe(1);
    expect(readLog().map((e) => `${e.kind}${e.index}`)).toEqual(["req0", "ans0", "req1", "ans1"]);
  });

  it("the child exiting during a job is ediabas_request_lost and is not resent", async () => {
    const c = client([{ exit: 3 }, { answer: { ok: true, result: ecus } }]);
    const e = await rejection(c.runJob({ ecu: "NVE_65", job: "IDENT" }));
    expect(e.code).toBe("ediabas_request_lost");
    expect(e.message).toContain("bridge_health");
    const list = await c.listEcus();
    expect(list.count).toBe(1);
    const reqs = readLog().filter((x) => x.kind === "req");
    expect(reqs.map((r) => (JSON.parse(r.line!) as { method: string }).method)).toEqual(["job", "ecus"]);
    expect(reqs[0]!.pid).not.toBe(reqs[1]!.pid);
  });

  it("the child exiting during a jobs batch is ediabas_request_lost", async () => {
    const c = client([{ exit: 1 }]);
    const e = await rejection(c.runJobs([{ ecu: "NVE_65", job: "IDENT" }]));
    expect(e.code).toBe("ediabas_request_lost");
  });

  it("no answer within the timeout during a job is ediabas_request_lost, and the child is killed", async () => {
    // The test owns the client's clock: only setTimeout/clearTimeout are faked, so the 200 ms
    // budget passes when the test says, after the fake has the request, and never while the fake
    // is starting (Node plus type stripping took over 300 ms with the pre-push suites starting
    // together; the client's timer starts at "spawn", before that).
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const c = client([{ hang: true }, { answer: { ok: true, result: ecus } }], { requestTimeoutMs: 200 });
    let settled: unknown;
    void c.runJob({ ecu: "NVE_65", job: "IDENT" }).then(
      (r) => (settled = r),
      (e: unknown) => (settled = e),
    );
    // Real time (node:timers/promises is not faked), as long as the fake takes to start and log
    // the request; the deadline is only a hang guard.
    for (const end = Date.now() + 30_000; readLog().length === 0 && Date.now() < end; ) await sleep(20);
    expect(readLog().map((x) => x.kind)).toEqual(["req"]);
    await vi.advanceTimersByTimeAsync(199);
    expect(settled).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(settled).toBeInstanceOf(BridgeError);
    expect((settled as BridgeError).code).toBe("ediabas_request_lost");
    const hungPid = readLog()[0]!.pid!;
    for (const end = Date.now() + 30_000; alive(hungPid) && Date.now() < end; ) await sleep(20);
    expect(alive(hungPid)).toBe(false);
    // The clock stands still, so the fresh child answers however long it takes to start.
    expect((await c.listEcus()).count).toBe(1);
    expect(readLog().filter((x) => x.kind === "req")[1]!.pid).not.toBe(hungPid);
  }, 60_000);

  it("the child exiting during describe is engine_unavailable", async () => {
    const c = client([{ exit: 3 }]);
    const e = await rejection(c.describeJob({ ecu: "NVE_65", job: "IDENT" }));
    expect(e.code).toBe("engine_unavailable");
  });

  it("the child exiting during health is engine_unavailable", async () => {
    const c = client([{ exit: 78 }]);
    const e = await rejection(c.health());
    expect(e.code).toBe("engine_unavailable");
  });

  it("a child that exits without a word on stderr gives the text it always gave", async () => {
    const c = client([{ exit: 78 }]);
    const e = await rejection(c.health());
    expect(e.message).toBe(
      "The native engine (ediabasd at /fake/ediabasd) is not available: ediabasd exited with code 78. Nothing reached the car. " +
        "Rebuild or reinstall the bridge so the server and the engine come from the same build (from a source checkout: scripts/update-mac.sh), or check EDIABASD_PATH, else ediabasdPath in the settings file (config.local.json in a checkout, bridge.json in an install); in a source checkout, an ediabasdPath of reference/reference-engine.sh runs the .NET reference engine; run bridge_health. Do not retry in a loop.",
    );
  });

  it("a child that exits before answering gives its last line on stderr, cleaned and cut", async () => {
    const said = "ediabasd: config: /cfg/config.json: invalid JSON (a trailing comma at line 3, column 1; comments and trailing commas are not JSON)";
    const c = client([{ stderr: `ediabasd: warning: an earlier line\n${said}\u001b[2J\n\n  \n`, exit: 78 }]);
    const e = await rejection(c.health());
    expect(e.code).toBe("engine_unavailable");
    expect(e.message).toBe(
      `The native engine (ediabasd at /fake/ediabasd) is not available: ediabasd exited with code 78 (its last line on stderr: ${said} [2J). Nothing reached the car. ` +
        "Rebuild or reinstall the bridge so the server and the engine come from the same build (from a source checkout: scripts/update-mac.sh), or check EDIABASD_PATH, else ediabasdPath in the settings file (config.local.json in a checkout, bridge.json in an install); in a source checkout, an ediabasdPath of reference/reference-engine.sh runs the .NET reference engine; run bridge_health. Do not retry in a loop.",
    );
  });

  it("the stderr line in engine_unavailable is cut at 300 characters", async () => {
    const long = client([{ stderr: `${"x".repeat(1000)}\n`, exit: 3 }]);
    const cut = await rejection(long.describeJob({ ecu: "NVE_65", job: "IDENT" }));
    expect(cut.code).toBe("engine_unavailable");
    expect(cut.message).toContain(`ediabasd exited with code 3 (its last line on stderr: ${"x".repeat(299)}…). Nothing reached the car.`);
  });

  it("what the child said on stderr for an earlier request is not given as why a later one failed", async () => {
    // The answer comes after the stderr line has been read, so the line belongs to the first request.
    const c = client([{ stderr: "ediabasd: reviewedJobs re-read: 1 pinned, 0 ignored\n", delayMs: 50, answer: { ok: true, result: ecus } }, { exit: 3 }]);
    await c.listEcus();
    const e = await rejection(c.listEcus());
    expect(e.code).toBe("engine_unavailable");
    expect(e.message).toContain("is not available: ediabasd exited with code 3. Nothing reached the car.");
  });

  it("a missing binary is engine_unavailable with the path in the message, how to build it and how to go back", async () => {
    const c = new NativeClient({ binary: join(dir, "no-such-ediabasd"), log: () => {} });
    clients.push(c);
    const e = await rejection(c.runJob({ ecu: "NVE_65", job: "IDENT" }));
    expect(e.code).toBe("engine_unavailable");
    expect(e.message).toContain(join(dir, "no-such-ediabasd"));
    expect(e.message).toMatch(/Rebuild or reinstall the bridge .*\(from a source checkout: scripts\/update-mac\.sh\).*reference\/reference-engine\.sh/);
  });

  it("a binary verifyBinary refuses is engine_unavailable with its message, and nothing is spawned", async () => {
    const spawn = vi.fn<SpawnFn>();
    const verifyBinary = vi.fn(() => "ediabasd at /fake/ediabasd is not the build scripts/update-mac.sh pinned.");
    const c = client([], { spawn, verifyBinary });
    for (const p of [c.health(), c.runJob({ ecu: "NVE_65", job: "IDENT" }), c.runJobs([{ ecu: "NVE_65", job: "IDENT" }])]) {
      const e = await rejection(p);
      expect(e.code).toBe("engine_unavailable");
      expect(e.message).toBe("ediabasd at /fake/ediabasd is not the build scripts/update-mac.sh pinned.");
    }
    expect(spawn).not.toHaveBeenCalled();
    expect(verifyBinary).toHaveBeenCalledTimes(3);
  });

  it("verifyBinary is asked before every start, a restart after an exit included, and not while a child runs", async () => {
    let verdict: string | null = null;
    const verifyBinary = vi.fn(() => verdict);
    const c = client([{ answer: { ok: true, result: ecus } }, { answer: { ok: true, result: ecus } }, { exit: 1 }], { verifyBinary });
    await c.listEcus();
    await c.listEcus();
    expect(verifyBinary).toHaveBeenCalledTimes(1);
    await rejection(c.listEcus());
    verdict = "replaced since";
    const e = await rejection(c.listEcus());
    expect(e.message).toBe("replaced since");
    expect(verifyBinary).toHaveBeenCalledTimes(2);
    expect(readLog().filter((x) => x.kind === "req")).toHaveLength(3);
  });

  it("an answer that fails its schema is bad_response", async () => {
    const c = client([{ answer: { ok: true, result: { nonsense: true } } }]);
    const e = await rejection(c.listEcus());
    expect(e.code).toBe("bad_response");
  });

  it("a line that is not JSON is skipped while the answer is awaited", async () => {
    const c = client([{ raw: "not json" }], { requestTimeoutMs: 200 });
    const e = await rejection(c.listEcus());
    expect(e.code).toBe("engine_unavailable");
  });

  it("DOTNET_ROOT in the server's environment does not reach the child", async () => {
    vi.stubEnv("DOTNET_ROOT", "/from/process");
    expect(CHILD_ENV_KEYS).not.toContain("DOTNET_ROOT");
    await client([{ answer: { ok: true, result: ecus } }]).listEcus();
    expect(readLog()[0]!.dotnetRoot).toBeNull();
  });

  it("health parses the engine's health", async () => {
    const health = {
      engine: "ediabasd-net",
      version: "0.1.0",
      kline: "0.1.0",
      ecuPath: "/ecu",
      cable: { state: "free", port: "/dev/cu.usbserial-X", latency: null },
      policyVersion: 4,
      policySha256: "a".repeat(64),
    };
    const c = client([{ answer: { ok: true, result: health } }]);
    const h = await c.health();
    expect(h.cable.state).toBe("free");
    expect(h.policySha256).toBe("a".repeat(64));
    expect(h.approvalsProblem).toBeUndefined();
    expect(h.latchPath).toBeUndefined();
  });

  it("health parses approvalsProblem and latchPath, null or a string", async () => {
    const health = {
      engine: "ediabasd-net",
      version: "0.1.0",
      kline: "0.1.0",
      ecuPath: "/ecu",
      cable: { state: "free", port: null, latency: null },
      approvalsProblem: "/cfg/config.json: config: invalid JSON",
      latchPath: "/state/bimmer-bridge/latch.json",
    };
    const c = client([{ answer: { ok: true, result: health } }, { answer: { ok: true, result: { ...health, approvalsProblem: null, latchPath: null } } }]);
    const h = await c.health();
    expect(h.approvalsProblem).toBe("/cfg/config.json: config: invalid JSON");
    expect(h.latchPath).toBe("/state/bimmer-bridge/latch.json");
    const nulls = await c.health();
    expect(nulls.approvalsProblem).toBeNull();
    expect(nulls.latchPath).toBeNull();
  });

  it("health parses the state, trace and record folders: absent from an older engine, else null or a string", async () => {
    const health = {
      engine: "ediabasd-zig",
      version: "0.1.0",
      kline: "0.1.0",
      ecuPath: "/ecu",
      cable: { state: "absent", port: null, latency: null },
    };
    const folders = { latchPath: "/state/bimmer-bridge/latch.json", stateDir: "/state/bimmer-bridge", traceDir: null, recordDir: "/rec" };
    const c = client([{ answer: { ok: true, result: health } }, { answer: { ok: true, result: { ...health, ...folders } } }]);
    const older = await c.health();
    expect([older.stateDir, older.traceDir, older.recordDir]).toEqual([undefined, undefined, undefined]);
    const h = await c.health();
    expect([h.stateDir, h.traceDir, h.recordDir]).toEqual(["/state/bimmer-bridge", null, "/rec"]);
  });

  it("health parses cable.holdersFailed: absent from an engine before it, else a boolean", async () => {
    const health = {
      engine: "ediabasd-zig",
      version: "0.1.0",
      kline: "0.1.0",
      ecuPath: "/ecu",
      cable: { state: "free", port: "/dev/cu.usbserial-X", latency: null, holders: [] },
    };
    const failed = { ...health, cable: { ...health.cable, holdersFailed: true } };
    const c = client([{ answer: { ok: true, result: health } }, { answer: { ok: true, result: failed } }]);
    expect((await c.health()).cable.holdersFailed).toBeUndefined();
    expect((await c.health()).cable.holdersFailed).toBe(true);
  });
});

/** A child in this process: what the client writes to it, and a way to answer. Needs no real time. */
interface MemoryChild {
  proc: ChildProcess;
  env: NodeJS.ProcessEnv;
  /** Every line written to the child's stdin so far. */
  written(): string[];
  /** Answers the request with this id. */
  answer(id: number, result: unknown): void;
}

function memorySpawn(): { spawn: SpawnFn; children: MemoryChild[] } {
  const children: MemoryChild[] = [];
  const spawn: SpawnFn = (_command, _args, options) => {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const proc = Object.assign(new EventEmitter(), { stdin, stdout, stderr, killed: false }) as unknown as ChildProcess;
    (proc as unknown as { kill: (s?: string) => boolean }).kill = (signal?: string) => {
      (proc as unknown as { killed: boolean }).killed = true;
      queueMicrotask(() => proc.emit("exit", null, signal ?? "SIGTERM"));
      return true;
    };
    let text = "";
    stdin.on("data", (d: Buffer) => (text += d.toString("utf8")));
    children.push({
      proc,
      env: options.env,
      written: () => text.split("\n").filter((l) => l.trim()),
      answer: (id, result) => stdout.write(`${JSON.stringify({ id, ok: true, result })}\n`),
    });
    queueMicrotask(() => proc.emit("spawn"));
    return proc;
  };
  return { spawn, children };
}

function memoryClient(extra: Partial<ConstructorParameters<typeof NativeClient>[0]> = {}) {
  const m = memorySpawn();
  const c = new NativeClient({ binary: "/fake/ediabasd", spawn: m.spawn, log: () => {}, ...extra });
  clients.push(c);
  return { client: c, children: m.children };
}

function idOf(line: string): number {
  return (JSON.parse(line) as { id: number }).id;
}

describe("NativeClient queue", () => {
  // Long enough that the request in front does not time out first; the wait limit is what is tested.
  const requestTimeoutMs = 600_000;

  it("a request that waits 120 s behind another is ediabas_busy and is never written", async () => {
    vi.useFakeTimers();
    const { client: c, children } = memoryClient({ requestTimeoutMs });
    const first = c.runJob({ ecu: "A", job: "IDENT" }); // never answered
    first.catch(() => {});
    const second = c.runJob({ ecu: "B", job: "IDENT" });
    const secondError = rejection(second);
    await vi.advanceTimersByTimeAsync(119_999);
    expect(children[0]!.written()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    const e = await secondError;
    expect(e.code).toBe("ediabas_busy");
    expect(children).toHaveLength(1);
    expect(children[0]!.written().filter((l) => l.includes('"B"'))).toHaveLength(0);
    expect(children[0]!.written().filter((l) => l.includes('"A"'))).toHaveLength(1);
  });

  it("every queued method is covered by the wait", async () => {
    vi.useFakeTimers();
    const { client: c, children } = memoryClient({ queueWaitMs: 1_000, requestTimeoutMs });
    c.health().catch(() => {});
    const waiting = [c.listEcus(), c.describeJobs({ ecu: "X" }), c.describeJob({ ecu: "X", job: "J" }), c.runJob({ ecu: "X", job: "J" }), c.runJobs([{ ecu: "X", job: "J" }])];
    const errors = waiting.map((p) => rejection(p));
    await vi.advanceTimersByTimeAsync(1_000);
    for (const e of await Promise.all(errors)) expect(e.code).toBe("ediabas_busy");
    expect(children[0]!.written()).toHaveLength(1);
  });

  it("a request that gave up waiting does not hold up the one after it", async () => {
    vi.useFakeTimers();
    const { client: c, children } = memoryClient({ requestTimeoutMs });
    const first = c.runJob({ ecu: "A", job: "IDENT" });
    const second = c.runJob({ ecu: "B", job: "IDENT" });
    const secondError = rejection(second);
    await vi.advanceTimersByTimeAsync(60_000);
    const third = c.listEcus("C");
    await vi.advanceTimersByTimeAsync(60_000);
    expect((await secondError).code).toBe("ediabas_busy");
    // The third still waits for the first, in front of it.
    expect(children[0]!.written()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(30_000);
    const child = children[0]!;
    child.answer(idOf(child.written()[0]!), jobResult);
    expect((await first).job).toBe("IDENT");
    await vi.advanceTimersByTimeAsync(0);
    // Its turn came 90 s after it was queued: within the limit, so it is written and answered.
    expect(child.written()).toHaveLength(2);
    const sent = JSON.parse(child.written()[1]!) as { method: string; params: unknown };
    expect(sent).toMatchObject({ method: "ecus", params: { filter: "C" } });
    child.answer(idOf(child.written()[1]!), ecus);
    expect((await third).count).toBe(1);
    expect(child.written().filter((l) => l.includes('"B"'))).toHaveLength(0);
    expect(children).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("the request timeout starts when the request is written, not when it is queued", async () => {
    vi.useFakeTimers();
    const { client: c, children } = memoryClient({ requestTimeoutMs: 75_000 });
    const first = c.runJob({ ecu: "A", job: "IDENT" });
    const second = c.listEcus();
    await vi.advanceTimersByTimeAsync(70_000);
    const child = children[0]!;
    child.answer(idOf(child.written()[0]!), jobResult);
    await first;
    await vi.advanceTimersByTimeAsync(74_000);
    // 144 s after it was queued, 74 s after it was written: still waiting for its answer.
    expect(child.written()).toHaveLength(2);
    child.answer(idOf(child.written()[1]!), ecus);
    expect((await second).count).toBe(1);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("NativeClient request timeout", () => {
  it("by default a job's answer at 89.9 s is taken; with none by 90 s the child is killed and the job is ediabas_request_lost", async () => {
    vi.useFakeTimers();
    const { client: c, children } = memoryClient();
    const late = c.runJob({ ecu: "A", job: "IDENT" });
    await vi.advanceTimersByTimeAsync(89_900);
    const child = children[0]!;
    child.answer(idOf(child.written()[0]!), jobResult);
    expect((await late).job).toBe("IDENT");
    expect(child.proc.killed).toBe(false);

    const lost = rejection(c.runJob({ ecu: "B", job: "IDENT" }));
    await vi.advanceTimersByTimeAsync(NATIVE_REQUEST_TIMEOUT_MS - 1);
    expect(child.proc.killed).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect((await lost).code).toBe("ediabas_request_lost");
    expect(child.proc.killed).toBe(true);
  });
});

describe("NativeClient child environment", () => {
  it("the child gets only the listed environment", async () => {
    const { client: c, children } = memoryClient();
    // Read when the child starts, not when the client is made.
    vi.stubEnv("KLINE_LIB", "/tmp/evil-libkline.dylib");
    vi.stubEnv("EDIABAS_AGENT_TOKEN", "secret-token");
    vi.stubEnv("DYLD_INSERT_LIBRARIES", "/tmp/evil.dylib");
    vi.stubEnv("LD_PRELOAD", "/tmp/evil.so");
    vi.stubEnv("HOME", "/Users/test-home");
    vi.stubEnv("PATH", "/usr/bin:/bin");
    const answered = c.listEcus();
    await vi.waitFor(() => expect(children[0]?.written()).toHaveLength(1));
    children[0]!.answer(idOf(children[0]!.written()[0]!), ecus);
    await answered;
    const env = children[0]!.env;
    expect(env.HOME).toBe("/Users/test-home");
    expect(env.PATH).toBe("/usr/bin:/bin");
    for (const k of ["KLINE_LIB", "EDIABAS_AGENT_TOKEN", "DYLD_INSERT_LIBRARIES", "LD_PRELOAD"]) expect(env).not.toHaveProperty(k);
    for (const k of Object.keys(env)) expect(CHILD_ENV_KEYS as readonly string[]).toContain(k);
    for (const k of CHILD_ENV_KEYS) expect(env[k]).toBe(process.env[k]);
  });

  it("opts.env is added to the child's environment, over a listed variable of the same name", async () => {
    vi.stubEnv("PATH", "/usr/bin:/bin");
    const { client: c, children } = memoryClient({ env: { DOTNET_ROOT: "/opt/dotnet-test", PATH: "/opt/bin" } });
    const answered = c.listEcus();
    await vi.waitFor(() => expect(children[0]?.written()).toHaveLength(1));
    children[0]!.answer(idOf(children[0]!.written()[0]!), ecus);
    await answered;
    expect(children[0]!.env.DOTNET_ROOT).toBe("/opt/dotnet-test");
    expect(children[0]!.env.PATH).toBe("/opt/bin");
  });
});

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe("NativeClient onLatch (decision 2: what this Mac latches on)", () => {
  const frameRefused = { ok: false, error: { code: "frame_refused", message: "synthetic refusal", details: { what: "send", reason: "service", latched: false } } };
  const HINT = 'This Mac has latched the bridge: every job is refused until the owner runs "ediabasd unlatch" in a terminal.';

  function latching(script: unknown[], extra: Partial<ConstructorParameters<typeof NativeClient>[0]> = {}) {
    const events: MacLatchEvent[] = [];
    const c = client(script, { onLatch: (e) => events.push(e), latchedHint: () => HINT, ...extra });
    return { c, events };
  }

  it("a frame_refused answer to a job latches once, with the job's names", async () => {
    const { c, events } = latching([{ answer: frameRefused }]);
    const e = await rejection(c.runJob({ ecu: "NVE_65", job: "IDENT" }));
    expect(e.code).toBe("frame_refused");
    expect(events).toEqual([{ what: "mac", reason: "frame_refused", ecu: "NVE_65", job: "IDENT" }]);
  });

  it("a frame_refused answer to a jobs batch latches with no names", async () => {
    const { c, events } = latching([{ answer: frameRefused }]);
    await rejection(c.runJobs([{ ecu: "NVE_65", job: "IDENT" }]));
    expect(events).toEqual([{ what: "mac", reason: "frame_refused", ecu: null, job: null }]);
  });

  it("another error answered to a job does not latch", async () => {
    const { c, events } = latching([{ answer: { ok: false, error: { code: "ediabas_error", message: "synthetic", details: { errorCode: 19 } } } }]);
    await rejection(c.runJob({ ecu: "NVE_65", job: "IDENT" }));
    expect(events).toEqual([]);
  });

  it("the timeout's kill during a job latches request_lost, and the lost text ends with the latched sentence", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const events: MacLatchEvent[] = [];
    const { client: c, children } = memoryClient({ requestTimeoutMs: 1000, onLatch: (e) => events.push(e), latchedHint: () => HINT });
    let settled: unknown;
    void c.runJob({ ecu: "NVE_65", job: "IDENT" }).then(
      (r) => (settled = r),
      (e: unknown) => (settled = e),
    );
    for (let i = 0; i < 50 && children[0]?.written().length !== 1; i++) await Promise.resolve();
    await vi.advanceTimersByTimeAsync(1000);
    expect(settled).toBeInstanceOf(BridgeError);
    const e = settled as BridgeError;
    expect(e.code).toBe("ediabas_request_lost");
    expect(events).toEqual([{ what: "mac", reason: "request_lost", ecu: "NVE_65", job: "IDENT" }]);
    // The "ask again" clause is dropped once the bridge is latched; the latched sentence ends the text.
    expect(e.message).not.toContain("ask again");
    expect(e.message).toBe(
      "The native engine (ediabasd) exited or stopped answering after this request reached it, so the job may have run on the car. " +
        `It was not sent again. Run bridge_health to see the engine and cable. ${HINT}`,
    );
    expect(e.message).toBe(`${MESSAGES.engineRequestLostLatched} ${HINT}`);
  });

  it("the child exiting during a jobs batch latches request_lost", async () => {
    const { c, events } = latching([{ exit: 1 }]);
    const e = await rejection(c.runJobs([{ ecu: "NVE_65", job: "IDENT" }]));
    expect(e.code).toBe("ediabas_request_lost");
    expect(events).toEqual([{ what: "mac", reason: "request_lost", ecu: null, job: null }]);
  });

  it("exit 3 during a job latches stuck_exit first, then request_lost (the first is the one kept)", async () => {
    const { c, events } = latching([{ exit: 3 }]);
    await rejection(c.runJob({ ecu: "NVE_65", job: "IDENT" }));
    expect(events).toEqual([
      { what: "mac", reason: "stuck_exit", ecu: "NVE_65", job: "IDENT" },
      { what: "mac", reason: "request_lost", ecu: "NVE_65", job: "IDENT" },
    ]);
  });

  it("exit 3 after a job's answer latches stuck_exit with that job's names", async () => {
    const { c, events } = latching([{ answer: { ok: true, result: jobResult }, exitAfter: 3 }]);
    expect((await c.runJob({ ecu: "NVE_65", job: "IDENT" })).jobStatus).toBe("OKAY");
    for (const end = Date.now() + 30_000; events.length === 0 && Date.now() < end; ) await sleep(20);
    expect(events).toEqual([{ what: "mac", reason: "stuck_exit", ecu: "NVE_65", job: "IDENT" }]);
  }, 60_000);

  it("exit 3 before any job latches stuck_exit with no names", async () => {
    const { c, events } = latching([{ answer: { ok: true, result: ecus }, exitAfter: 3 }]);
    expect((await c.listEcus()).count).toBe(1);
    for (const end = Date.now() + 30_000; events.length === 0 && Date.now() < end; ) await sleep(20);
    expect(events).toEqual([{ what: "mac", reason: "stuck_exit", ecu: null, job: null }]);
  }, 60_000);

  it("a describe that times out or an exit other than 3 does not latch", async () => {
    const { c, events } = latching([{ exit: 1 }, { hang: true }], { requestTimeoutMs: 300 });
    expect((await rejection(c.describeJobs({ ecu: "NVE_65" }))).code).toBe("engine_unavailable");
    expect((await rejection(c.describeJobs({ ecu: "NVE_65" }))).code).toBe("engine_unavailable");
    expect(events).toEqual([]);
  }, 60_000);

  it("close() during a job latches request_lost before it returns (the server's shutdown kill), once", async () => {
    const events: MacLatchEvent[] = [];
    const { client: c, children } = memoryClient({ onLatch: (e) => events.push(e), latchedHint: () => HINT });
    const lost = rejection(c.runJob({ ecu: "NVE_65", job: "IDENT" }));
    for (let i = 0; i < 50 && children[0]?.written().length !== 1; i++) await Promise.resolve();
    expect(children[0]!.written()).toHaveLength(1);
    c.close();
    // Synchronously: the process may exit before the child's exit is seen.
    expect(events).toEqual([{ what: "mac", reason: "request_lost", ecu: "NVE_65", job: "IDENT" }]);
    expect((await lost).code).toBe("ediabas_request_lost");
    expect(events).toHaveLength(1);
  });

  it("close() before a queued request has started its child: no child is started and the request is refused (B13)", async () => {
    const { client: c, children } = memoryClient({ requestTimeoutMs: 1_000 });
    const pending = rejection(c.health());
    c.close();
    const e = await pending;
    expect(e.code).toBe("engine_unavailable");
    expect(e.message).toContain("the MCP server is shutting down");
    expect(children).toHaveLength(0);
  });

  it("close() while a child is starting: it is killed once started, nothing is written, and the request is refused (B13)", async () => {
    const m = memorySpawn();
    let started!: () => void;
    const gate = new Promise<void>((r) => (started = r));
    const spawn: SpawnFn = (command, args, options) => {
      const p = m.spawn(command, args, options);
      const emit = p.emit.bind(p);
      (p as unknown as { emit: (ev: string, ...a: unknown[]) => boolean }).emit = (ev, ...a) => (ev === "spawn" ? (void gate.then(() => emit(ev, ...a)), true) : emit(ev, ...a));
      return p;
    };
    const c = new NativeClient({ binary: "/fake/ediabasd", spawn, log: () => {}, requestTimeoutMs: 1_000 });
    clients.push(c);
    const pending = rejection(c.health());
    for (let i = 0; i < 50 && m.children.length !== 1; i++) await Promise.resolve();
    expect(m.children).toHaveLength(1);
    c.close();
    started();
    const e = await pending;
    expect(e.code).toBe("engine_unavailable");
    expect(m.children[0]!.proc.killed).toBe(true);
    expect(m.children[0]!.written()).toEqual([]);
  });

  it("close() with no job in flight latches nothing: idle, after a job's answer, or during a describe", async () => {
    const events: MacLatchEvent[] = [];
    const { client: c, children } = memoryClient({ onLatch: (e) => events.push(e) });
    const job = c.runJob({ ecu: "NVE_65", job: "IDENT" });
    for (let i = 0; i < 50 && children[0]?.written().length !== 1; i++) await Promise.resolve();
    children[0]!.answer(idOf(children[0]!.written()[0]!), jobResult);
    await job;
    const d = rejection(c.describeJobs({ ecu: "NVE_65" }));
    for (let i = 0; i < 50 && children[0]?.written().length !== 2; i++) await Promise.resolve();
    c.close();
    await d;
    c.close();
    expect(events).toEqual([]);
  });

  it("a latch no engine reads (latched()) refuses a job or jobs request before it is written; a describe still goes", async () => {
    const { c, events } = latching([{ answer: { ok: true, result: describeList } }], { latched: () => "synthetic latched text" });
    for (const p of [c.runJob({ ecu: "NVE_65", job: "IDENT" }), c.runJobs([{ ecu: "NVE_65", job: "IDENT" }])]) {
      const e = await rejection(p);
      expect(e.code).toBe("frame_refused");
      expect(e.message).toBe("synthetic latched text");
    }
    expect(readLog().filter((x) => x.kind === "req")).toEqual([]);
    expect((await c.describeJobs({ ecu: "NVE_65" })).jobs).toHaveLength(1);
    expect(events).toEqual([]);
  });

  it("without onLatch a lost job's text is as it always was", async () => {
    const c = client([{ exit: 1 }]);
    const e = await rejection(c.runJob({ ecu: "NVE_65", job: "IDENT" }));
    expect(e.message).toMatch(/ask again only if the result is still needed\.$/);
  });
});

describe("NativeClient checkSent (C5: the Mac's second check of what the engine sent)", () => {
  const sent = { live: true, complete: true, frames: [{ concept: 271, hex: "82 12 F1 1A 80", status: "sent" }] };
  const finding = () => new BridgeError("telegram_not_allowed", "synthetic finding");
  type Seen = Parameters<NonNullable<ConstructorParameters<typeof NativeClient>[0]["checkSent"]>>[0];

  function checking(script: unknown[], answer: (a: Seen) => BridgeError | null = () => null, extra: Partial<ConstructorParameters<typeof NativeClient>[0]> = {}) {
    const seen: Seen[] = [];
    const events: MacLatchEvent[] = [];
    const c = client(script, {
      checkSent: (a) => {
        seen.push(a);
        return answer(a);
      },
      onLatch: (e) => events.push(e),
      ...extra,
    });
    return { c, seen, events };
  }

  it("sees the job answer's top-level sent, its names and ok, and an ok answer with no finding is returned", async () => {
    const { c, seen } = checking([{ answer: { ok: true, result: jobResult, sent } }]);
    expect((await c.runJob({ ecu: "NVE_65", job: "IDENT" })).jobStatus).toBe("OKAY");
    expect(seen).toEqual([{ method: "job", target: "NVE_65 IDENT", ecu: "NVE_65", job: "IDENT", ok: true, result: jobResult, sent }]);
  });

  it("sees a jobs answer with no names, and an absent sent as undefined (a per-item sent is not read)", async () => {
    const result = { items: [{ ok: true, result: jobResult, error: null, sent }] };
    const { c, seen } = checking([{ answer: { ok: true, result } }]);
    await c.runJobs([{ ecu: "NVE_65", job: "IDENT" }]);
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ method: "jobs", ecu: null, job: null, ok: true, result });
    expect(seen[0]!.sent).toBeUndefined();
  });

  it("an error it returns is thrown in place of an ok answer", async () => {
    const { c } = checking([{ answer: { ok: true, result: jobResult, sent } }], finding);
    const e = await rejection(c.runJob({ ecu: "NVE_65", job: "IDENT" }));
    expect(e.code).toBe("telegram_not_allowed");
    expect(e.message).toBe("synthetic finding");
  });

  it("an error it returns replaces the engine's error, and a frame_refused answer then latches nothing more (P13)", async () => {
    const frameRefused = { ok: false, error: { code: "frame_refused", message: "synthetic refusal", details: { what: "send", reason: "service", latched: false } }, sent };
    const { c, seen, events } = checking([{ answer: frameRefused }], finding);
    const e = await rejection(c.runJob({ ecu: "NVE_65", job: "IDENT" }));
    expect(e.code).toBe("telegram_not_allowed");
    expect(seen[0]).toMatchObject({ ok: false, sent });
    expect(events).toEqual([]);
  });

  it("with no finding an engine error is the engine's, and frame_refused still latches", async () => {
    const frameRefused = { ok: false, error: { code: "frame_refused", message: "synthetic refusal", details: { what: "send", reason: "service", latched: false } }, sent };
    const { c, events } = checking([{ answer: frameRefused }]);
    expect((await rejection(c.runJob({ ecu: "NVE_65", job: "IDENT" }))).code).toBe("frame_refused");
    expect(events).toEqual([{ what: "mac", reason: "frame_refused", ecu: "NVE_65", job: "IDENT" }]);
  });

  it("a check that throws fails the request as an unusable record and latches (mac, no_record), so the next job is not written", async () => {
    const latch: { text: string | null } = { text: null };
    const { c, events } = checking(
      [{ answer: { ok: true, result: jobResult, sent } }],
      () => {
        throw new Error("synthetic\nfault");
      },
      {
        onLatch: (e) => {
          events.push(e);
          latch.text = "synthetic latched text";
        },
        latched: () => latch.text,
        checkStopped: () => "Synthetic stopped sentence.",
      },
    );
    const e = await rejection(c.runJob({ ecu: "NVE_65", job: "IDENT" }));
    expect(e.code).toBe("telegram_check_unavailable");
    expect(e.message).toBe(
      "The engine did not say what it sent for this request (the record cannot be read: the check failed: synthetic fault), so this Mac could not check it; its result is not shown. " +
        "Synthetic stopped sentence. Do not retry. Tell the user; only they can clear it. Do not run it yourself.",
    );
    expect(events).toEqual([{ what: "mac", reason: "no_record", ecu: "NVE_65", job: "IDENT" }]);
    expect((await rejection(c.runJob({ ecu: "NVE_65", job: "IDENT" }))).code).toBe("frame_refused");
    expect(readLog().filter((x) => x.kind === "req")).toHaveLength(1);
  });

  it("a check that throws still fails the request when latching throws too, and does not say the bridge stopped (B11)", async () => {
    const { c } = checking(
      [{ answer: { ok: false, error: { code: "ediabas_error", message: "failed" }, sent } }],
      () => {
        throw new Error("synthetic");
      },
      {
        onLatch: () => {
          throw new Error("synthetic latch fault");
        },
        checkStopped: () => "Synthetic stopped sentence.",
      },
    );
    const e = await rejection(c.runJob({ ecu: "NVE_65", job: "IDENT" }));
    expect(e.code).toBe("telegram_check_unavailable");
    expect(e.message).toBe(
      "The engine did not say what it sent for this request (the record cannot be read: the check failed: synthetic), so this Mac could not check it; its result is not shown. " +
        "This Mac failed part-way while recording its own latch, so the latch may or may not be set. Do not send anything more to the car and do not retry: " +
        "tell the user, and send nothing until bridge_health shows a latch or the user has restarted Claude (Cmd+Q). Do not run anything yourself.",
    );
    expect(e.message).not.toContain("Synthetic stopped sentence.");
  });

  it("is not asked for a request that runs no job, nor for a job lost before it answered", async () => {
    const { c, seen } = checking([{ answer: { ok: true, result: describeList } }, { exit: 1 }]);
    await c.describeJobs({ ecu: "NVE_65" });
    expect((await rejection(c.runJob({ ecu: "NVE_65", job: "IDENT" }))).code).toBe("ediabas_request_lost");
    expect(seen).toEqual([]);
  });
});

describe("NativeClient beforeJobWrite (fix round 2: the client's cancel, checked before every job line)", () => {
  it("a throw refuses the job or jobs line: nothing is written; other requests are not asked", async () => {
    let refuse = false;
    const c = client([{ answer: { ok: true, result: jobResult } }, { answer: { ok: true, result: { engine: "ediabasd-zig", version: "0.1.0", kline: "0.1.0", ecuPath: "/ecu", cable: { state: "free", port: null, latency: null }, policySha256: "a".repeat(64) } } }], {
      beforeJobWrite: () => {
        if (refuse) throw new BridgeError("cancelled", "synthetic: cancelled");
      },
    });
    await c.runJob({ ecu: "NVE_65", job: "IDENT" });
    refuse = true;
    expect((await rejection(c.runJob({ ecu: "NVE_65", job: "IDENT" }))).code).toBe("cancelled");
    expect((await rejection(c.runJobs([{ ecu: "NVE_65", job: "IDENT" }]))).code).toBe("cancelled");
    await c.health();
    expect(readLog().filter((e) => e.kind === "req").map((e) => (JSON.parse(e.line!) as { method: string }).method)).toEqual(["job", "health"]);
  });
});

describe("a job or jobs request's own limits (atWrite)", () => {
  const params = () => readLog().filter((e) => e.kind === "req").map((e) => (JSON.parse(e.line!) as { params: Record<string, unknown> }).params);
  const batch = { answer: { ok: true, result: { items: [{ ok: true, result: jobResult }] } } };

  it("are asked in the request's turn, after the ones before it, and the start limit is the one given then", async () => {
    const c = client([{ answer: { ok: true, result: jobResult } }, batch]);
    let firstDone = false;
    const asked: boolean[] = [];
    const first = c.runJob({ ecu: "NVE_65", job: "IDENT" }).then(() => (firstDone = true));
    await c.runJobs([{ ecu: "NVE_65", job: "IDENT" }], 10, () => (asked.push(firstDone), { startWithinSeconds: firstDone ? 3 : 15 }));
    await first;
    expect(asked).toEqual([true]);
    expect(params()[1]).toMatchObject({ startWithinSeconds: 3 });
  });

  it("a stop writes nothing: no latch, no lost request, no later hook; the next request runs", async () => {
    const latched: MacLatchEvent[] = [];
    let written = 0;
    const c = client([batch], { onLatch: (e) => latched.push(e), beforeJobWrite: () => void written++ });
    const stop = { reason: "time budget" };
    for (const p of [c.runJob({ ecu: "NVE_65", job: "IDENT" }, () => ({ stop })), c.runJobs([{ ecu: "NVE_65", job: "IDENT" }], 10, () => ({ stop }))]) {
      const e: unknown = await p.then(() => null, (x: unknown) => x);
      expect(e).toBeInstanceOf(StoppedAtWrite);
      expect((e as StoppedAtWrite).stop).toBe(stop);
    }
    expect(params()).toEqual([]);
    expect(written).toBe(0);
    await c.runJobs([{ ecu: "NVE_65", job: "IDENT" }], 10, () => ({ startWithinSeconds: 5 }));
    expect(params()).toHaveLength(1);
    c.close();
    expect(latched).toEqual([]);
  });
});

describe("NativeClient onFreshChild (B7: a fresh engine's health is checked before its first job)", () => {
  const health = { engine: "ediabasd-zig", version: "0.1.0", kline: "0.1.0", ecuPath: "/ecu", cable: { state: "free", port: null, latency: null }, policySha256: "a".repeat(64) };
  const methods = () => readLog().filter((e) => e.kind === "req").map((e) => (JSON.parse(e.line!) as { method: string }).method);

  it("asks a child that has answered no health for one before its first job; a throw refuses the job and nothing is written", async () => {
    const seen: unknown[] = [];
    const c = client([{ answer: { ok: true, result: health } }, { answer: { ok: true, result: health } }], {
      onFreshChild: (h) => {
        seen.push(h.policySha256);
        throw new BridgeError("frame_refused", "synthetic: latched");
      },
    });
    const e = await rejection(c.runJob({ ecu: "NVE_65", job: "IDENT" }));
    expect(e.code).toBe("frame_refused");
    expect(e.message).toBe("synthetic: latched");
    // Refused again on the same child: checked again, against its newest health, with no new request.
    expect((await rejection(c.runJobs([{ ecu: "NVE_65", job: "IDENT" }]))).code).toBe("frame_refused");
    expect(methods()).toEqual(["health"]);
    expect(seen).toEqual(["a".repeat(64), "a".repeat(64)]);
  });

  it("uses the child's own newest health when it has one (no extra request), once per child", async () => {
    let calls = 0;
    const c = client([{ answer: { ok: true, result: health } }, { answer: { ok: true, result: jobResult } }, { answer: { ok: true, result: jobResult } }], { onFreshChild: () => void calls++ });
    await c.health();
    await c.runJob({ ecu: "NVE_65", job: "IDENT" });
    await c.runJob({ ecu: "NVE_65", job: "IDENT" });
    expect(methods()).toEqual(["health", "job", "job"]);
    expect(calls).toBe(1);
  });

  it("a child started after the last one exited is checked again before its first job", async () => {
    const latched = { ...health, latch: { at: "2026-12-13T10:00:00Z", what: "gate", reason: "frame_refused" } };
    const c = client([{ answer: { ok: true, result: health } }, { answer: { ok: true, result: jobResult }, exitAfter: 1 }, { answer: { ok: true, result: latched } }], {
      onFreshChild: (h) => {
        if (h.latch) throw new BridgeError("frame_refused", "synthetic: the new child is latched");
      },
    });
    await c.health();
    await c.runJob({ ecu: "NVE_65", job: "IDENT" });
    // The first child has exited before the next job (it exits right after its answer).
    for (let i = 0; i < 400 && (c as unknown as { child: unknown }).child !== null; i++) await sleep(5);
    const e = await rejection(c.runJob({ ecu: "NVE_65", job: "IDENT" }));
    expect(e.code).toBe("frame_refused");
    expect(e.message).toBe("synthetic: the new child is latched");
    expect(methods()).toEqual(["health", "job", "health"]);
    expect(new Set(readLog().filter((e) => e.kind === "req").map((e) => e.pid)).size).toBe(2);
  });

  it("this Mac's own latch keeps its text: checked before the fresh child's health", async () => {
    let calls = 0;
    const c = client([], { latched: () => "The bridge is latched (synthetic).", onFreshChild: () => void calls++ });
    const e = await rejection(c.runJob({ ecu: "NVE_65", job: "IDENT" }));
    expect(e.code).toBe("frame_refused");
    expect(e.message).toBe("The bridge is latched (synthetic).");
    expect(calls).toBe(0);
    expect(methods()).toEqual([]);
  });
});
