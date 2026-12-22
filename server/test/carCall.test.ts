// The one way to the car (src/carCall.ts): what the types refuse, and what one CarCall holds to.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { StoppedAtWrite, type AtWrite, type JobRequest } from "../src/backend.js";
import { newCallState } from "../src/callState.js";
import type { Admitted, CarCall } from "../src/carCall.js";
import { BridgeError } from "../src/errors.js";
import { PolicyGuard } from "../src/policy.js";
import { tool } from "../src/toolDef.js";
import { fakeCar, type FakeCarParts } from "./fakeCar.js";

const IDENT: JobRequest = { ecu: "NVE_65", job: "IDENT" };
const answer = (r: { ecu: string; job: string }) => ({ ecu: r.ecu, job: r.job, variant: r.ecu, jobStatus: "OKAY", sets: [] });

/** A CarCall over an engine that answers every job, and what was asked and sent, in order. */
function rig(over: Partial<FakeCarParts> & { item?: (r: JobRequest) => BridgeError | null } = {}) {
  const events: string[] = [];
  const fail = over.item ?? (() => null);
  const call = newCallState();
  const car = fakeCar({
    call,
    port: {
      runJob: async (r) => {
        events.push(`send ${r.ecu}:${r.job}`);
        const e = fail(r);
        if (e) throw e;
        return answer(r);
      },
      runJobs: async (items) => {
        events.push(`send ${items.map((r) => `${r.ecu}:${r.job}`).join(" ")}`);
        return {
          items: items.map((r) => {
            const e = fail(r);
            return e ? { ok: false, result: null, error: { code: e.code, message: e.message, details: null } } : { ok: true, result: answer(r), error: null };
          }),
        };
      },
    },
    guard: { health: async () => void events.push("health"), preflight: async () => (events.push("pre-flight"), []) },
    ...over,
  });
  return { car, call, events };
}

describe("an unchecked send does not compile, and no other file names one", () => {
  // Never run: each line below must be a type error, or `npm run typecheck` fails.
  const neverRun = async (car: CarCall, admitted: Admitted) => {
    // @ts-expect-error a plain job request was not admitted
    await car.runJob(IDENT);
    // @ts-expect-error nor in a batch
    await car.runJobs([IDENT]);
    // @ts-expect-error an object literal with every field is not one either
    await car.runJob({ ecu: "NVE_65", job: "IDENT", args: undefined, results: undefined });
    // @ts-expect-error a spread of an admitted job, with another job in it, is not admitted
    await car.runJob({ ...admitted, job: "FS_LOESCHEN" });
    // @ts-expect-error an admitted job cannot be changed
    admitted.job = "FS_LOESCHEN";
  };

  it("a local tool's handler has no car and no files; an engine tool's has no car", () => {
    const base = { title: "t", description: "d" };
    tool({
      ...base,
      name: "x_local",
      reach: "local",
      run: async (_a, c) => {
        // @ts-expect-error a local tool cannot reach a send
        void c.car;
        // @ts-expect-error nor the engine's files
        void c.files;
        return "";
      },
    });
    tool({
      ...base,
      name: "x_engine",
      reach: "engine",
      check: () => {},
      run: async (_a, c) => {
        // @ts-expect-error a tool that reads files cannot reach a send
        void c.car;
        // @ts-expect-error the files are not a way to run a job
        void c.files.runJob;
        return "";
      },
    });
    expect(neverRun).toBeTypeOf("function");
  });

  it("only carCall.ts names the engine's job requests, and only the wiring holds the whole engine", () => {
    const src = join(import.meta.dirname, "../src");
    const files = readdirSync(src, { recursive: true, encoding: "utf8" }).filter((f) => f.endsWith(".ts"));
    const naming = (word: RegExp) => files.filter((f) => word.test(code(readFileSync(join(src, f), "utf8")))).sort();
    expect(naming(/\bJobPort\b/)).toEqual(["backend.ts", "carCall.ts"]);
    // The whole engine, which has them too: its interface, the engine itself and the wiring.
    expect(naming(/\bEdiabasBackend\b/)).toEqual(["backend.ts", "nativeClient.ts", "server.ts"]);
    expect(naming(NATIVE_CLIENT)).toEqual(["nativeClient.ts", "server.ts"]);
    // The port under another name, and who makes a CarCall.
    expect(naming(/\bCarCallDeps\b/)).toEqual(["carCall.ts"]);
    expect(naming(/\bcreateCarCall\b/)).toEqual(["carCall.ts", "server.ts"]);
    // A whole module under one name, or loaded as the code runs, would name none of these.
    expect(naming(WHOLE_MODULE)).toEqual([]);
  });

  it("the search sees a type import, an alias and a whole module, and passes over comments", () => {
    for (const line of ['import type { NativeClient } from "./nativeClient.js";', 'import { gateMatches, NativeClient as N } from "../nativeClient.js";', 'export { NativeClient } from "./nativeClient.js";']) expect(code(line)).toMatch(NATIVE_CLIENT);
    for (const line of ['import * as n from "./nativeClient.js";', 'import type * as n from "../server.js";', 'let n: import("./carCall.js").CarCall;', 'const n = await import("./backend.js");', 'export * from "./backend.js";']) expect(code(line)).toMatch(WHOLE_MODULE);
    expect(code("/** NativeClient */\n * NativeClient\n// NativeClient\nconst a = 1; // NativeClient")).not.toMatch(NATIVE_CLIENT);
    expect(code('/* a */ import { NativeClient } from "./nativeClient.js";')).toMatch(NATIVE_CLIENT);
    expect(code('import { gateMatches } from "./nativeClient.js";')).not.toMatch(NATIVE_CLIENT);
  });
});

const NATIVE_CLIENT = /\bNativeClient\b/;
const WHOLE_MODULE = /(?:\*(?:\s+as\s+\w+)?\s+from\s*|\bimport\s*\(\s*)["'][^"']*\/(?:nativeClient|backend|carCall|server)\.js["']/;

/** A source's lines without the comments. */
const code = (text: string): string =>
  text
    .split("\n")
    .map((l) => l.replace(/^\s*\/\*.*?\*\//, ""))
    .filter((l) => !/^\s*(?:\/\/|\/\*|\*(?:\s|\/|$))/.test(l))
    .map((l) => l.replace(/\s\/\/ .*$/, ""))
    .join("\n");

describe("CarCall", () => {
  it("asks the policy, then the health, then the pre-flight, then sends", async () => {
    const r = rig();
    const { jobs } = await r.car.admit([IDENT]);
    await r.car.runJob(jobs[0]!);
    expect(r.events).toEqual(["health", "pre-flight", "send NVE_65:IDENT"]);
  });

  it("a job the policy refuses stops the whole request before the health is asked", async () => {
    const r = rig({ policy: PolicyGuard.load() });
    await expect(r.car.admit([IDENT, { ecu: "NVE_65", job: "FS_LOESCHEN" }])).rejects.toMatchObject({ code: "job_not_allowed" });
    await expect(r.car.admitEach([{ ecu: "NVE_65", job: "FS_LOESCHEN" }])).rejects.toMatchObject({ code: "job_not_allowed" });
    expect(r.events).toEqual([]);
  });

  it("other arguments are judged by the policy again", async () => {
    const seen: (string | undefined)[] = [];
    const policy = { evaluate: (q: JobRequest) => (seen.push(q.args), q.args === "bad" ? { allowed: false, rule: "deny.x" } : { allowed: true }) } as unknown as PolicyGuard;
    const r = rig({ policy });
    const { jobs } = await r.car.admit([{ ...IDENT, args: "0" }]);
    expect(r.car.withArgs([{ job: jobs[0]!, args: "7" }])[0]).toMatchObject({ ...IDENT, args: "7" });
    expect(() => r.car.withArgs([{ job: jobs[0]!, args: "bad" }])).toThrow(expect.objectContaining({ code: "job_not_allowed" }));
    expect(seen).toEqual(["0", "7", "bad"]);
  });

  it("sends what was admitted, whatever becomes of the request object meanwhile", async () => {
    const r = rig();
    const req = { ...IDENT };
    const admitting = r.car.admit([req]);
    req.job = "FS_LOESCHEN";
    await r.car.runJob((await admitting).jobs[0]!);
    expect(r.events.at(-1)).toBe("send NVE_65:IDENT");
  });

  it("does not send a job another call admitted, nor one that is not admitted at all", async () => {
    const [a, b] = [rig(), rig()];
    const { jobs } = await a.car.admit([IDENT]);
    await expect(b.car.runJob(jobs[0]!)).rejects.toThrow(/did not admit/);
    await expect(b.car.runJobs([{ ...IDENT } as Admitted])).rejects.toThrow(/did not admit/);
    expect(b.events).toEqual([]);
  });

  it("after a final-class error of an item, every later send of the call is refused, admitted or not", async () => {
    const r = rig({ item: (q) => (q.ecu === "CAS" ? new BridgeError("job_timeout", "synthetic") : null) });
    const { jobs } = await r.car.admit([IDENT, { ecu: "CAS", job: "IDENT" }]);
    await r.car.runJobs(jobs);
    expect(r.car.finalCode()).toBe("job_timeout");
    const sent = r.events.length;
    const refused = { code: "not_run", message: "Not sent: an earlier request of this call ended with [job_timeout], so nothing more was sent." };
    await expect(r.car.runJob(jobs[0]!)).rejects.toMatchObject(refused);
    await expect(r.car.runJobs(jobs)).rejects.toMatchObject(refused);
    await expect(r.car.admit([IDENT])).rejects.toMatchObject(refused);
    await expect(r.car.admitEach([IDENT])).rejects.toMatchObject(refused);
    expect(r.events).toHaveLength(sent);
  });

  it("an item with neither its result nor its error is a request lost: final, in both forms", async () => {
    for (const item of [{ ok: true, result: null, error: null }, { ok: false, result: null, error: null }]) {
      const r = rig({ port: { runJobs: async () => ({ items: [item] }) } });
      const { jobs } = await r.car.admit([IDENT]);
      expect(await r.car.runJobs(jobs)).toEqual([item]);
      expect(r.car.finalCode()).toBe("ediabas_request_lost");
      await expect(r.car.runJobs(jobs)).rejects.toMatchObject({ code: "not_run" });
    }
  });

  it("two sends started together: a final-class error of the first stops the second as it is written", async () => {
    const written: string[] = [];
    let turn: Promise<unknown> = Promise.resolve();
    // One request at a time, its limits asked in its turn, as NativeClient does.
    const runJob = (r: JobRequest, atWrite?: AtWrite) => {
      const mine = turn.then(async () => {
        const limits = atWrite?.() ?? {};
        if ("stop" in limits) throw new StoppedAtWrite(limits.stop);
        written.push(r.ecu);
        throw new BridgeError("job_timeout", "synthetic");
      });
      turn = mine.catch(() => {});
      return mine;
    };
    const r = rig({ port: { runJob, runJobs: async (items, _t, atWrite) => ({ items: [{ ok: true, result: await runJob(items[0]!, atWrite), error: null }] }) } });
    const { jobs } = await r.car.admit([IDENT, { ecu: "CAS", job: "IDENT" }, { ecu: "KGM_60", job: "IDENT" }]);
    let asked = 0;
    const out = await Promise.allSettled([r.car.runJob(jobs[0]!), r.car.runJob(jobs[1]!, { atWrite: () => (asked++, {}) }), r.car.runJobs([jobs[2]!])]);
    expect(written).toEqual(["NVE_65"]);
    expect(out.map((o) => (o.status === "rejected" ? o.reason.code : "sent"))).toEqual(["job_timeout", "not_run", "not_run"]);
    expect(asked).toBe(0);
  });

  it("the caller's own limits are still asked, and its stop is still its own", async () => {
    const seen: unknown[] = [];
    const r = rig({
      port: {
        runJobs: async (_i, _t, atWrite) => {
          const limits = atWrite!();
          seen.push(limits);
          if ("stop" in limits) throw new StoppedAtWrite(limits.stop);
          return { items: [{ ok: true, result: answer(IDENT), error: null }] };
        },
      },
    });
    const { jobs } = await r.car.admit([IDENT]);
    await r.car.runJobs(jobs);
    await r.car.runJobs(jobs, { atWrite: () => ({ startWithinSeconds: 7 }) });
    await expect(r.car.runJobs(jobs, { atWrite: () => ({ stop: "mine" }) })).rejects.toMatchObject({ stop: "mine" });
    expect(seen).toEqual([{}, { startWithinSeconds: 7 }, { stop: "mine" }]);
    expect(r.car.finalCode()).toBeNull();
  });

  it("a health check that fails takes back the one before it", async () => {
    let checks = 0;
    const r = rig({
      guard: {
        health: async () => {
          if (++checks === 2) throw new BridgeError("ediabas_busy", "synthetic");
        },
      },
    });
    await r.car.ready();
    await r.car.admitEach([IDENT]);
    expect(checks).toBe(1);
    await expect(r.car.admit([IDENT])).rejects.toMatchObject({ code: "ediabas_busy" });
    await r.car.admitEach([IDENT]);
    expect(checks).toBe(3);
  });

  describe("what follows a send", () => {
    function kept(item?: (r: JobRequest) => BridgeError | null) {
      const did: string[] = [];
      const r = rig({
        ...(item ? { item } : {}),
        session: { record: (e) => void did.push(`session ${e}`), isCarEcu: (e) => e !== "TMODE", startedAt: () => 1 },
        snapshots: { record: (_s, q) => (did.push(`stored ${q.ecu}:${q.job}`), true) },
        keepAwake: { touch: () => void did.push("awake") },
      });
      return { ...r, did };
    }

    it("the car session, then the stored read; the cable's own reads are not stored", async () => {
      const r = kept();
      const { jobs } = await r.car.admit([IDENT, { ecu: "TMODE", job: "LESE_SPANNUNG_KL30" }]);
      await r.car.runJob(jobs[0]!);
      expect(r.did).toEqual(["session NVE_65", "awake", "stored NVE_65:IDENT"]);
      r.did.length = 0;
      await r.car.runJob(jobs[1]!);
      expect(r.did).toEqual(["session TMODE"]);
    });

    it("store: false stores nothing until keep", async () => {
      const r = kept();
      const { jobs } = await r.car.admit([IDENT]);
      const read = await r.car.runJob(jobs[0]!, { store: false });
      await r.car.runJobs(jobs, { store: false });
      expect(r.did).toEqual(["session NVE_65", "awake", "session NVE_65", "awake"]);
      r.did.length = 0;
      r.car.keep(jobs[0]!, read);
      expect(r.did).toEqual(["stored NVE_65:IDENT"]);
    });

    it("an ok item is recorded when a later one fails", async () => {
      const r = kept((q) => (q.ecu === "CAS" ? new BridgeError("job_timeout", "synthetic") : null));
      const { jobs } = await r.car.admit([IDENT, { ecu: "CAS", job: "IDENT" }]);
      await r.car.runJobs(jobs);
      expect(r.did).toEqual(["session NVE_65", "awake", "stored NVE_65:IDENT"]);
      expect(r.car.finalCode()).toBe("job_timeout");
    });
  });

  it("noteFinal ends the call as a code of its own would; the first one stays", async () => {
    const r = rig();
    const { jobs } = await r.car.admit([IDENT]);
    r.car.noteFinal("bad_request");
    r.car.noteFinal("job_timeout");
    expect(r.car.finalCode()).toBe("bad_request");
    await expect(r.car.runJob(jobs[0]!)).rejects.toMatchObject({ code: "not_run" });
  });

  it("so does a thrown final-class error; one that is not final changes nothing", async () => {
    let code = "ediabas_error";
    const r = rig({ item: () => new BridgeError(code, "synthetic") });
    const { jobs } = await r.car.admit([IDENT]);
    await expect(r.car.runJob(jobs[0]!)).rejects.toMatchObject({ code: "ediabas_error" });
    expect(r.car.finalCode()).toBeNull();
    code = "frame_refused";
    await expect(r.car.runJob(jobs[0]!)).rejects.toMatchObject({ code: "frame_refused" });
    await expect(r.car.runJob(jobs[0]!)).rejects.toMatchObject({ code: "not_run" });
    expect(r.call.finalCode).toBe("frame_refused");
  });
});
