// The car comparison's result comparison and job lists. Synthetic results only; nothing here
// reaches a VM, the engine or a car.
import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { BridgeError } from "../../mac-mcp/src/errors.ts";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { EdiabasBackend } from "../../mac-mcp/src/backend.ts";
import { NativeClient, type SpawnFn } from "../../mac-mcp/src/nativeClient.ts";
import { PolicyGuard, fileSha256, type JobRequest } from "../../mac-mcp/src/policy.ts";
import { buildServer } from "../../mac-mcp/src/server.ts";
import { SnapshotStore } from "../../mac-mcp/src/snapshotStore.ts";
import {
  checkExpected,
  compareJobResults,
  compareRuns,
  countIfh0003,
  ENGINE_LOST_CODES,
  gateRefusedIn,
  kindLabel,
  nativeCheckLine,
  nativeRunSide,
  oneEngineProcess,
  nativeReady,
  readGateRefused,
  readJobList,
  runJobs,
  stopsRun,
  unexpectedFailure,
  type JobSpec,
  type Response,
  type RunLine,
} from "../car-compare-lib.ts";
import { entryMode, parseCompareArgs, parseRunArgs, run as runCommand, type RunArgs } from "../car-compare.ts";

const ok = (sets: Record<string, unknown>[], o: Record<string, unknown> = {}) => ({
  ok: true as const,
  result: { ecu: "NVE_65", job: "IDENT", variant: "NVE_65", jobStatus: "OKAY", systemResults: { SAETZE: sets.length }, sets, durationMs: 120, ...o },
});
const err = (code: string, message = "m") => ({ ok: false as const, code, message });

describe("compareJobResults", () => {
  it("same results in a different order match", () => {
    const r = compareJobResults(ok([{ A: 1, B: "x" }]), ok([{ B: "x", A: 1 }], { durationMs: 900, systemResults: { SAETZE: 1, OTHER: 2 } }));
    expect(r).toEqual({ kind: "match", differences: [] });
  });

  it("a differing value is reported with set and name", () => {
    const r = compareJobResults(ok([{ A: 1 }, { ID_SG_ADR: 18 }]), ok([{ A: 1 }, { ID_SG_ADR: 19 }]));
    expect(r.kind).toBe("differ");
    expect(r.differences).toEqual([{ path: "sets[1].ID_SG_ADR", vm: 18, native: 19 }]);
  });

  it("a differing type is a difference", () => {
    expect(compareJobResults(ok([{ A: 1 }]), ok([{ A: "1" }])).differences).toEqual([{ path: "sets[0].A", vm: 1, native: "1" }]);
  });

  it("a field on one side only, and a different set count, are differences", () => {
    expect(compareJobResults(ok([{ A: 1 }]), ok([{ A: 1, B: 2 }])).differences).toEqual([{ path: "sets[0].B", vm: undefined, native: 2 }]);
    expect(compareJobResults(ok([{ A: 1 }]), ok([{ A: 1 }, { A: 1 }])).differences).toContainEqual({ path: "sets.length", vm: 1, native: 2 });
  });

  it("GRUPPE and FAMILIE are ignored", () => {
    expect(compareJobResults(ok([{ A: 1 }]), ok([{ A: 1, GRUPPE: "D_0012", FAMILIE: "NVE" }])).kind).toBe("match");
  });

  it("job status and variant are compared", () => {
    expect(compareJobResults(ok([{ A: 1 }]), ok([{ A: 1 }], { jobStatus: "ERROR_ECU" })).differences).toEqual([{ path: "jobStatus", vm: "OKAY", native: "ERROR_ECU" }]);
  });

  it("error on one side is vm_error / native_error", () => {
    expect(compareJobResults(err("ediabas_error"), ok([{ A: 1 }])).kind).toBe("vm_error");
    expect(compareJobResults(ok([{ A: 1 }]), err("cable_not_found")).kind).toBe("native_error");
    expect(compareJobResults(err("ediabas_error"), err("ediabas_error")).kind).toBe("both_error");
  });

  it("errors with different codes on both sides say so", () => {
    expect(compareJobResults(err("ediabas_error"), err("job_timeout")).differences).toEqual([{ path: "code", vm: "ediabas_error", native: "job_timeout" }]);
  });

  it("a native BIP-0007 or BIP-0011 is noted as the EDIABAS 7.7.3 emulation difference", () => {
    const r = compareJobResults(ok([{ A: 1 }]), err("ediabas_error", "EDIABAS reported error 67: BIP-0007: DIVISION BY ZERO"));
    expect(r.kind).toBe("native_error");
    expect(r.note).toMatch(/7\.7\.3/);
  });
});

describe("compareJobResults, exact", () => {
  it("GRUPPE and FAMILIE are compared", () => {
    const c = compareJobResults(ok([{ GRUPPE: "A", X: 1 }]), ok([{ GRUPPE: "B", X: 1 }]), { exact: true });
    expect(c.kind).toBe("differ");
    expect(c.differences).toEqual([{ path: "sets[0].GRUPPE", vm: "A", native: "B" }]);
    expect(compareJobResults(ok([{ GRUPPE: "A" }]), ok([{ GRUPPE: "B" }])).kind).toBe("match");
  });
  it("adds no emulation note", () => {
    expect(compareJobResults(ok([{}]), err("ediabas_error", "BIP-0007"), { exact: true }).note).toBeUndefined();
  });
  // Ruling P6-F2: the desk proof needs "the same code and message" on a both_error.
  it("a both_error whose messages differ has a message difference, and the kind stays both_error", () => {
    const c = compareJobResults(err("ediabas_error", "IFH-0009"), err("ediabas_error", "IFH-0003"), { exact: true });
    expect(c).toEqual({ kind: "both_error", differences: [{ path: "message", vm: "IFH-0009", native: "IFH-0003" }] });
    expect(compareJobResults(err("ediabas_error", "IFH-0009"), err("ediabas_error", "IFH-0003")).differences).toEqual([]);
    expect(compareJobResults(err("ediabas_error", "IFH-0009"), err("ediabas_error", "IFH-0009"), { exact: true }).differences).toEqual([]);
  });
});

describe("a run against a reference", () => {
  const line = (ecu: string, job: string, response: object) => ({ ecu, job, response }) as never;
  const jobs = [{ ecu: "A", job: "IDENT" }, { ecu: "B", job: "FS_LESEN" }];
  it("checkExpected takes a run of the same list and refuses any other, naming the entry", () => {
    expect(() => checkExpected(jobs, [line("A", "IDENT", ok([{}])), line("B", "FS_LESEN", err("ediabas_error"))])).not.toThrow();
    expect(() => checkExpected(jobs, [line("A", "IDENT", ok([{}])), line("B", "IS_LESEN", ok([{}]))])).toThrow(/\[1\]/);
    expect(() => checkExpected(jobs, [line("A", "IDENT", ok([{}]))])).toThrow(/has 1 jobs and the job list 2/);
  });
  it("checkExpected compares a job's args and results too (fix 1, Minor 6)", () => {
    const withArgs = [{ ecu: "A", job: "IDENT", args: "1" }];
    expect(() => checkExpected(withArgs, [{ ecu: "A", job: "IDENT", args: "1", response: ok([{}]) }])).not.toThrow();
    expect(() => checkExpected(withArgs, [{ ecu: "A", job: "IDENT", args: "2", response: ok([{}]) }])).toThrow('reference [0] has args "2", the job list "1"');
    expect(() => checkExpected(withArgs, [{ ecu: "A", job: "IDENT", response: ok([{}]) }])).toThrow('reference [0] has args (none), the job list "1"');
    expect(() => checkExpected([{ ecu: "A", job: "IDENT", results: "X" }], [{ ecu: "A", job: "IDENT", response: ok([{}]) }])).toThrow('reference [0] has results (none), the job list "X"');
  });
  it("checkExpected refuses a reference line with no response (it must not read as a failure the reference had)", () => {
    expect(() => checkExpected(jobs, [line("A", "IDENT", ok([{}])), { ecu: "B", job: "FS_LESEN" } as never])).toThrow("reference [1] has no response");
  });
  it("unexpectedFailure: an error where the reference had a result, or any error with no reference", () => {
    expect(unexpectedFailure(ok([{}]), err("ediabas_error"))).toBe(true);
    expect(unexpectedFailure(err("ediabas_error"), err("job_timeout"))).toBe(false);
    expect(unexpectedFailure(ok([{}]), ok([{}]))).toBe(false);
    expect(unexpectedFailure(null, err("ediabas_error"))).toBe(true);
    expect(unexpectedFailure(null, ok([{}]))).toBe(false);
  });
});

describe("nativeReady", () => {
  const h = (engine: string, state: string) => ({ engine, cable: { state, port: "/dev/cu.x" } });
  it("the engine asked for, on a free cable, is ready", () => {
    expect(nativeReady(h("ediabasd-zig", "free"), { engine: "ediabasd-zig", rehearsal: false })).toBeNull();
    expect(nativeReady(h("ediabasd-net", "free"), { rehearsal: false })).toBeNull();
  });
  it("another engine is refused by name", () => {
    expect(nativeReady(h("ediabasd-net", "free"), { engine: "ediabasd-zig", rehearsal: false })).toMatch(/ediabasd-net, not ediabasd-zig/);
  });
  it("a replay build never runs at the car, and a rehearsal never on a real cable", () => {
    expect(nativeReady(h("ediabasd-zig", "replay"), { engine: "ediabasd-zig", rehearsal: false })).toMatch(/replay build/);
    expect(nativeReady(h("ediabasd-zig", "free"), { engine: "ediabasd-zig", rehearsal: true })).toMatch(/needs a replay build/);
    expect(nativeReady(h("ediabasd-zig", "replay"), { engine: "ediabasd-zig", rehearsal: true })).toBeNull();
  });
  it("a cable that is not free is refused as before", () => {
    expect(nativeReady(h("ediabasd-zig", "locked"), { rehearsal: false })).toMatch(/locked.*not free/);
  });
});

describe("kindLabel", () => {
  it("names the sides", () => {
    expect((["match", "differ", "vm_error", "native_error", "both_error"] as const).map((k) => kindLabel(k, ["net", "zig"]))).toEqual(["match", "differ", "net_error", "zig_error", "both_error"]);
  });
});

// Task 2 (trip E): the native check, run's job loop (the stop rule) and compare's exit code.
describe("trip E: nativeCheckLine", () => {
  const health = (engine: string, state: string, port: string | null = "/dev/cu.x") => ({
    engine,
    version: "0.9.1",
    kline: "1.4.0",
    cable: { state, port },
    policyVersion: 7,
    latch: null,
    gate: { ruleVersion: 3, list: "0123456789ab", matches: true },
  });
  it("names the engine first, then its version, libkline and the cable", () => {
    expect(nativeCheckLine(health("ediabasd-zig", "free"), { engine: "ediabasd-zig", rehearsal: false })).toBe("ediabasd-zig 0.9.1, libkline 1.4.0, cable free at /dev/cu.x, policy version 7");
  });
  it("a rehearsal on a replay build passes and says so; the .NET engine's replay build too (P6-F12)", () => {
    expect(nativeCheckLine(health("ediabasd-zig", "replay", null), { rehearsal: true })).toBe("ediabasd-zig 0.9.1, libkline 1.4.0, cable replay at ?, policy version 7");
    expect(nativeCheckLine(health("ediabasd-net", "replay"), { engine: "ediabasd-net", rehearsal: true })).toMatch(/^ediabasd-net /);
  });
  it("a refusal is nativeReady's text and says nothing was sent", () => {
    expect(() => nativeCheckLine(health("ediabasd-net", "free"), { engine: "ediabasd-zig", rehearsal: false })).toThrow("the engine is ediabasd-net, not ediabasd-zig; nothing was sent");
    expect(() => nativeCheckLine(health("ediabasd-zig", "busy"), { rehearsal: false })).toThrow(
      "the cable is busy (/dev/cu.x), not free. If the Windows VM may have the cable, first ask the user whether a tool there (WinKFP, NCS Expert) is flashing or coding with it: if so, or if the user is not sure, the cable and the VM are left alone until it has finished, as interrupting a flash can leave a module unusable. Only then, if the VM has it, untick it in UTM's USB menu; nothing was sent",
    );
  });
});

// Ruling P6-R4 (Minor 3): a latched engine, or one whose frame gate is not its own, is refused before anything is sent.
describe("trip E fix 1: the guard refuses a latch and a gate that is not the engine's own", () => {
  const base = { engine: "ediabasd-zig", version: "1", kline: "1", cable: { state: "free", port: "/dev/cu.x" } };
  const want = { engine: "ediabasd-zig", rehearsal: false };
  const gate = { ruleVersion: 3, list: "0123456789ab", matches: true };
  it("a latch is refused, naming when and what", () => {
    const latch = { at: "2026-12-05T10:00:00Z", what: "send", reason: "service" };
    expect(() => nativeCheckLine({ ...base, gate, latch }, want)).toThrow("the engine is latched since 2026-12-05T10:00:00Z (send, service); nothing was sent");
  });
  it("a gate that does not match, or no gate at all, is refused", () => {
    expect(() => nativeCheckLine({ ...base, latch: null, gate: { ...gate, matches: false } }, want)).toThrow("the engine's frame gate is not its own (gate.matches is false); nothing was sent");
    expect(() => nativeCheckLine({ ...base, latch: null }, want)).toThrow("the engine's frame gate is not its own (gate.matches is absent); nothing was sent");
  });
  it("no latch and a matching gate pass", () => {
    expect(nativeCheckLine({ ...base, latch: null, gate }, want)).toMatch(/^ediabasd-zig 1, /);
  });
});

describe("trip E: runJobs, the stop rule", () => {
  const jobs: JobSpec[] = [
    { ecu: "A", job: "J1" },
    { ecu: "B", job: "J2" },
    { ecu: "C", job: "J3" },
  ];
  const refLines = (rs: Response[]): RunLine[] => rs.map((response, i) => ({ ecu: jobs[i]!.ecu, job: jobs[i]!.job, response }));

  /** A fake side: answers each job from `answers` in order and records what was sent. */
  function harness(answers: (Response | Error)[], check: () => Promise<string> = async () => "fake 1.0") {
    const sent: string[] = [];
    const log: string[] = [];
    let file = "";
    const side = {
      name: "native" as const,
      check,
      send: async (j: JobSpec) => {
        sent.push(`${j.ecu} ${j.job}`);
        const a = answers[sent.length - 1];
        if (!a) throw new Error("the fake side has no answer for this job");
        if (a instanceof Error) throw a;
        return a;
      },
    };
    return {
      sent,
      log,
      written: () => file.split("\n").filter(Boolean).map((l) => JSON.parse(l) as RunLine),
      run: (o: { reference?: RunLine[]; mustPass?: boolean } = {}) => runJobs(side, jobs, { out: "OUT.jsonl", append: (t) => (file += t), log: (l) => log.push(l), ...o }),
    };
  }

  it("without --must-pass or --expect, a failure does not stop the run (as before)", async () => {
    const t = harness([ok([{}]), err("ediabas_error"), ok([{}])]);
    expect(await t.run()).toBe(0);
    expect(t.sent).toEqual(["A J1", "B J2", "C J3"]);
    expect(t.written().map((l) => l.job)).toEqual(["J1", "J2", "J3"]);
    expect(t.log[0]).toBe("native: fake 1.0");
    expect(t.log.at(-1)).toMatch(/^3 jobs in \d+ s; written to OUT\.jsonl$/);
  });

  it("a refusal stops at once with exit 3, before the must-pass stop", async () => {
    const t = harness([ok([{}]), err("frame_refused", "refused 0x30"), ok([{}])]);
    expect(await t.run({ mustPass: true })).toBe(3);
    expect(t.sent).toEqual(["A J1", "B J2"]);
    expect(t.written().map((l) => l.response.ok)).toEqual([true, false]);
    expect(t.log).toContain("STOPPED after job 2 of 3: [frame_refused] refused 0x30");
  });

  it("--must-pass: the first failure stops with exit 4 and nothing after it is sent", async () => {
    const t = harness([ok([{}]), err("ediabas_error", "IFH-0003"), ok([{}])]);
    expect(await t.run({ mustPass: true })).toBe(4);
    expect(t.sent).toEqual(["A J1", "B J2"]);
    expect(t.written().map((l) => `${l.ecu} ${l.job}`)).toEqual(["A J1", "B J2"]);
    expect(t.log.slice(-2)).toEqual([
      "STOPPED after job 2 of 3: [ediabas_error] IFH-0003",
      // Ruling P6-R10: with no reference the text names none.
      "This job failed, and --must-pass stops at the first failure. 1 jobs not sent. Do not run them again. Written to OUT.jsonl",
    ]);
  });

  it("--must-pass: a failure of the last job is still exit 4", async () => {
    const t = harness([ok([{}]), ok([{}]), err("job_timeout", "t")]);
    expect(await t.run({ mustPass: true })).toBe(4);
    expect(t.log.slice(-2)).toEqual(["STOPPED after job 3 of 3: [job_timeout] t", "This job failed, and --must-pass stops at the first failure. 0 jobs not sent. Do not run them again. Written to OUT.jsonl"]);
  });

  // Final review Minor 4: a line that cannot be written after its job was sent is printed, and the
  // run stops there; nothing is lost and nothing more is sent.
  it("a line that cannot be written is printed, and the run stops with exit 1 before the next job", async () => {
    const answers = [ok([{ X: 1 }]), ok([{ X: 2 }]), ok([{ X: 3 }])];
    const sent: string[] = [];
    const log: string[] = [];
    let appends = 0;
    const side = { name: "native" as const, check: async () => "fake 1.0", send: async (j: JobSpec) => (sent.push(j.job), answers[sent.length - 1]!) };
    const append = () => {
      if (++appends === 2) throw new Error("ENOSPC: no space left on device");
    };
    expect(await runJobs(side, jobs, { out: "OUT.jsonl", append, log: (l) => log.push(l), mustPass: true })).toBe(1);
    expect(sent).toEqual(["J1", "J2"]);
    const printed = log.find((l) => l.startsWith("{"));
    expect(JSON.parse(printed!)).toMatchObject({ ecu: "B", job: "J2", response: ok([{ X: 2 }]) });
    expect(log).toContain("The line above was not written to OUT.jsonl (ENOSPC: no space left on device): it is the only record of job 2.");
    expect(log.slice(-2)).toEqual(["STOPPED after job 2 of 3: its line could not be written.", "1 jobs not sent. Do not run them again."]);
  });

  it("a refusal whose line cannot be written still stops with exit 3, and the line is printed", async () => {
    const log: string[] = [];
    const side = { name: "native" as const, check: async () => "fake 1.0", send: async () => err("frame_refused", "refused 0x30") };
    const append = () => {
      throw new Error("ENOENT: no such file or directory");
    };
    expect(await runJobs(side, jobs, { out: "OUT.jsonl", append, log: (l) => log.push(l) })).toBe(3);
    expect(JSON.parse(log.find((l) => l.startsWith("{"))!)).toMatchObject({ job: "J1", response: { ok: false, code: "frame_refused" } });
    expect(log).toContain("STOPPED after job 1 of 3: [frame_refused] refused 0x30");
  });

  it("a send that throws, whose send_failed line cannot be written, prints the line and exits 1", async () => {
    const log: string[] = [];
    const side = { name: "native" as const, check: async () => "fake 1.0", send: async (): Promise<Response> => { throw new Error("pipe closed"); } };
    const append = () => {
      throw new Error("EIO");
    };
    expect(await runJobs(side, jobs, { out: "OUT.jsonl", append, log: (l) => log.push(l) })).toBe(1);
    expect(JSON.parse(log.find((l) => l.startsWith("{"))!)).toMatchObject({ job: "J1", response: { ok: false, code: "send_failed", message: "pipe closed" } });
    expect(log).toContain("STOPPED after job 1 of 3: the send failed: pipe closed");
  });

  it("--expect: a failure the reference also had at the same index goes on", async () => {
    // The reference's failure is at index 1 only: a reference taken one job early or late would stop here.
    const t = harness([ok([{}]), err("ediabas_error", "x"), ok([{}])]);
    expect(await t.run({ reference: refLines([ok([{}]), err("ediabas_error", "y"), ok([{}])]) })).toBe(0);
    expect(t.sent).toEqual(["A J1", "B J2", "C J3"]);
  });

  it("--expect: a failure where the reference had a result stops with exit 4 at that job", async () => {
    // Taken one job late, the reference's line for job 1 would be a result and the run would stop at job 1.
    const t = harness([err("ediabas_error", "x"), err("ediabas_error", "IFH-0009"), ok([{}])]);
    expect(await t.run({ reference: refLines([err("ediabas_error", "x"), ok([{}]), ok([{}])]) })).toBe(4);
    expect(t.sent).toEqual(["A J1", "B J2"]);
    expect(t.written()).toHaveLength(2);
    expect(t.log).toContain("STOPPED after job 2 of 3: [ediabas_error] IFH-0009");
    // With a reference the text is unchanged.
    expect(t.log.at(-1)).toBe("This read failed where the reference did not. 1 jobs not sent. Do not run them again. Written to OUT.jsonl");
  });

  it("--expect: a reference that is not this job list sends nothing", async () => {
    const t = harness([ok([{}]), ok([{}]), ok([{}])]);
    await expect(t.run({ reference: refLines([ok([{}]), ok([{}])]) })).rejects.toThrow(/has 2 jobs and the job list 3/);
    expect(t.sent).toEqual([]);
    expect(t.written()).toEqual([]);
  });

  const health = (engine: string, state: string) => ({ engine, version: "1", kline: "1", cable: { state, port: "/dev/cu.x" } });
  it.each([
    ["another engine", health("ediabasd-net", "free"), { engine: "ediabasd-zig", rehearsal: false }, /ediabasd-net, not ediabasd-zig; nothing was sent$/],
    ["a cable not free", health("ediabasd-zig", "locked"), { engine: "ediabasd-zig", rehearsal: false }, /not free.*; nothing was sent$/],
    ["a replay build at the car", health("ediabasd-zig", "replay"), { engine: "ediabasd-zig", rehearsal: false }, /replay build: it never runs at the car; nothing was sent$/],
    ["a rehearsal on a real cable", health("ediabasd-zig", "free"), { engine: "ediabasd-zig", rehearsal: true }, /needs a replay build.*; nothing was sent$/],
  ] as const)("a health with %s sends nothing at all", async (_name, h, want, message) => {
    const t = harness([ok([{}]), ok([{}]), ok([{}])], async () => nativeCheckLine(h, want));
    await expect(t.run({ mustPass: true })).rejects.toThrow(message);
    expect(t.sent).toEqual([]);
    expect(t.written()).toEqual([]);
  });

  // Ruling P6-R4 SAFETY: after an engine-level failure the next job would go to a new, unchecked engine process.
  const engineLost = ["bad_response", "config_error", "ediabas_busy", "ediabas_request_lost", "engine_unavailable"];
  it("the engine-lost codes are the client's no-answer codes", () => {
    expect([...ENGINE_LOST_CODES].sort()).toEqual(engineLost);
  });

  describe.each(engineLost)("fix 1: native %s", (code) => {
    const lost = err(code, "the engine went away");
    it("stops at once with exit 4 even where the reference had the same error, nothing sent after", async () => {
      const t = harness([ok([{}]), lost, ok([{}])]);
      expect(await t.run({ reference: refLines([ok([{}]), err(code, "the engine went away"), ok([{}])]) })).toBe(4);
      expect(t.sent).toEqual(["A J1", "B J2"]);
      expect(t.written().map((l) => (l.response.ok ? "ok" : l.response.code))).toEqual(["ok", code]);
      expect(t.log.slice(-2)).toEqual([
        `STOPPED after job 2 of 3: [${code}] the engine went away`,
        "The engine was lost (no answer from the engine that was checked); nothing more was sent. 1 jobs not sent. Do not run them again. Written to OUT.jsonl",
      ]);
    });
    it("stops with exit 4 without any flag, and under --must-pass", async () => {
      for (const o of [{}, { mustPass: true }]) {
        const t = harness([lost, ok([{}]), ok([{}])]);
        expect(await t.run(o)).toBe(4);
        expect(t.sent).toEqual(["A J1"]);
      }
    });
  });

  it("an IFH error the reference also had (a both_error, not engine-level) still goes on", async () => {
    const t = harness([ok([{}]), err("ediabas_error", "IFH-0009: NO RESPONSE FROM CONTROLUNIT"), ok([{}])]);
    expect(await t.run({ reference: refLines([ok([{}]), err("ediabas_error", "IFH-0009: NO RESPONSE FROM CONTROLUNIT"), ok([{}])]) })).toBe(0);
    expect(t.sent).toEqual(["A J1", "B J2", "C J3"]);
  });

  // Ruling P6-R4 (Minors 7 and 2): a send that throws something other than a bridge error.
  it("a send that throws writes a line for that job, sends nothing more and exits 1", async () => {
    const t = harness([ok([{}]), new Error("socket hang up"), ok([{}])]);
    expect(await t.run()).toBe(1);
    expect(t.sent).toEqual(["A J1", "B J2"]);
    expect(t.written().map((l) => (l.response.ok ? "ok" : `${l.response.code}: ${l.response.message}`))).toEqual(["ok", "send_failed: socket hang up"]);
    expect(t.log.slice(-2)).toEqual(["STOPPED after job 2 of 3: the send failed: socket hang up", "1 jobs not sent. Do not run them again. Written to OUT.jsonl"]);
  });

  // Ruling P6-R4 (Minor 6): the job's args and results are written with its line.
  it("a job's args and results are written with its line", async () => {
    const sent: JobSpec[] = [];
    let file = "";
    const side = { name: "native" as const, check: async () => "x", send: async (j: JobSpec) => (sent.push(j), ok([{}])) };
    await runJobs(side, [{ ecu: "A", job: "J", args: "1;2", results: "R" }, { ecu: "B", job: "K" }], { out: "o", append: (t) => (file += t), log: () => {} });
    const lines = file.split("\n").filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(lines.map((l) => [l.args, l.results])).toEqual([["1;2", "R"], [undefined, undefined]]);
  });
});

describe("trip E: compareRuns", () => {
  const run = (...rs: Response[]): RunLine[] => rs.map((response, i) => ({ ecu: "E", job: `J${i}`, response }));
  const go = (a: RunLine[], b: RunLine[], o: { labels?: readonly [string, string]; exact?: boolean } = {}) => {
    const log: string[] = [];
    return { code: compareRuns(a, b, { log: (l) => log.push(l), ...o }), log };
  };

  it("exit 0 only when every job matches", () => {
    expect(go(run(ok([{ A: 1 }]), err("ediabas_error")), run(ok([{ A: 1 }]), ok([{}]))).code).toBe(1);
    const r = go(run(ok([{ A: 1 }])), run(ok([{ A: 1 }])));
    expect(r.code).toBe(0);
    expect(r.log).toEqual(["E J0: match", "match 1", "IFH-0003: VM 0, native 0"]);
  });

  // Ruling P6-F1: a pass must have measured every job of both runs.
  it("runs of different lengths exit 1 even when the shared jobs match", () => {
    const r = go(run(ok([{ A: 1 }]), ok([{ A: 2 }])), run(ok([{ A: 1 }])));
    expect(r.code).toBe(1);
    expect(r.log[0]).toBe("The runs differ in length: VM 2 jobs, native 1; comparing the first 1.");
    expect(go(run(ok([{ A: 1 }])), run(ok([{ A: 1 }]), ok([{ A: 2 }])), { exact: true }).code).toBe(1);
  });

  it("an empty run is never a pass, under every flag", () => {
    for (const o of [{}, { exact: true }, { labels: ["net", "zig"] as const, exact: true }]) {
      expect(go([], [], o).code).toBe(1);
      expect(go(run(ok([{}])), [], o).code).toBe(1);
      expect(go([], run(ok([{}])), o).code).toBe(1);
    }
    expect(go([], []).log).toContain("Nothing was compared: both runs must have jobs.");
  });

  it("with no --labels the kinds print as before this task (vm_error, native_error)", () => {
    const r = go(run(err("ediabas_error", "e"), ok([{}])), run(ok([{}]), err("ediabas_error", "e")));
    expect(r.log).toContain("E J0: vm_error");
    expect(r.log).toContain("E J1: native_error");
    expect(r.log).toContain("vm_error 1, native_error 1");
    expect(r.log).toContain("  VM: [ediabas_error] e");
  });

  it("labels replace VM and native in every line, and kinds are named by side", () => {
    const r = go(run(err("ediabas_error", "IFH-0009"), ok([{ A: 1 }])), run(ok([{}]), ok([{ A: 2 }]), ok([{}])), { labels: ["net", "zig"] });
    expect(r.log).toEqual([
      "The runs differ in length: net 2 jobs, zig 3; comparing the first 2.",
      "E J0: net_error",
      "  net: [ediabas_error] IFH-0009",
      "E J1: differ",
      "  sets[0].A: net 1, zig 2",
      "net_error 1, differ 1",
      "IFH-0003: net 0, zig 0",
    ]);
  });

  it("--exact compares GRUPPE and a both_error's message", () => {
    const a = run(ok([{ GRUPPE: "X" }]), err("ediabas_error", "IFH-0009"));
    const b = run(ok([{ GRUPPE: "Y" }]), err("ediabas_error", "IFH-0003"));
    expect(go(a, b).code).toBe(1); // the both_error is not a match either way
    const r = go(a, b, { exact: true, labels: ["first", "second"] });
    expect(r.code).toBe(1);
    expect(r.log).toContain('  sets[0].GRUPPE: first "X", second "Y"');
    expect(r.log).toContain('  message: first "IFH-0009", second "IFH-0003"');
    expect(go(run(ok([{ GRUPPE: "X" }])), run(ok([{ GRUPPE: "Y" }]))).code).toBe(0);
  });

  it("a job list that differs is an error naming the job", () => {
    expect(() => compareRuns([{ ecu: "E", job: "A", response: ok([{}]) }], [{ ecu: "E", job: "B", response: ok([{}]) }], { log: () => {} })).toThrow(
      "job 0 is E A in the VM run but E B in the native run: not the same job list",
    );
  });

  // Final review Minor 1: the same job with other arguments or result names is another job.
  it("the same job with other args or results is an error naming the job", () => {
    const line = (o: Partial<RunLine>): RunLine => ({ ecu: "E", job: "A", response: ok([{}]), ...o });
    expect(() => compareRuns([line({ args: "1" })], [line({ args: "2" })], { log: () => {} })).toThrow(
      'job 0 is E A with args "1" in the VM run but args "2" in the native run: not the same job list',
    );
    expect(() => compareRuns([line({ results: "X" })], [line({})], { log: () => {} })).toThrow(
      'job 0 is E A with results "X" in the VM run but results (none) in the native run: not the same job list',
    );
    expect(compareRuns([line({ args: "1", results: "X" })], [line({ args: "1", results: "X" })], { log: () => {} })).toBe(0);
  });
});

describe("trip E: argument errors", () => {
  const base = ["--jobs", "j.json", "--out", "o.jsonl"];
  it("run takes --engine, --rehearsal, --must-pass and --expect on the native side", () => {
    expect(parseRunArgs(["--side", "native", ...base, "--engine", "ediabasd-zig", "--rehearsal", "--must-pass"])).toMatchObject({ engine: "ediabasd-zig", rehearsal: true, mustPass: true, expect: undefined });
    expect(parseRunArgs(["--side", "native", ...base, "--engine", "ediabasd-net", "--expect", "ref.jsonl"])).toMatchObject({ engine: "ediabasd-net", rehearsal: false, mustPass: false, expect: "ref.jsonl" });
    expect(parseRunArgs(["--side", "native", ...base])).toMatchObject({ engine: undefined, mustPass: false, expect: undefined });
  });
  it("--side vm is refused with the last release that had it, and --must-pass with --expect is refused", () => {
    expect(() => parseRunArgs(["--side", "vm", ...base, "--must-pass"])).toThrow(/--side vm was removed with the VM backend after 0\.15\.0 \(release v0\.15\.0 has it\)/);
    expect(() => parseRunArgs(["--side", "wine", ...base])).toThrow(/--side is native/);
    expect(() => parseRunArgs(["--side", "native", ...base, "--engine", "e", "--must-pass", "--expect", "r.jsonl"])).toThrow(/--must-pass or --expect, not both/);
  });
  it("fix 1: --side native with --must-pass or --expect needs --engine", () => {
    expect(() => parseRunArgs(["--side", "native", ...base, "--must-pass"])).toThrow("--side native with --must-pass or --expect needs --engine NAME");
    expect(() => parseRunArgs(["--side", "native", ...base, "--rehearsal", "--expect", "r.jsonl"])).toThrow("--side native with --must-pass or --expect needs --engine NAME");
  });
  it("compare takes two files, --labels a,b and --exact", () => {
    expect(parseCompareArgs(["a.jsonl", "b.jsonl"])).toEqual({ a: "a.jsonl", b: "b.jsonl", labels: undefined, exact: false });
    expect(parseCompareArgs(["a.jsonl", "--labels", "net,zig", "b.jsonl", "--exact"])).toEqual({ a: "a.jsonl", b: "b.jsonl", labels: ["net", "zig"], exact: true });
    expect(() => parseCompareArgs(["a.jsonl"])).toThrow(/two run files/);
    expect(() => parseCompareArgs(["a.jsonl", "b.jsonl", "--labels", "net"])).toThrow(/two names/);
    expect(() => parseCompareArgs(["a.jsonl", "b.jsonl", "--labels", "net,"])).toThrow(/two names/);
    expect(() => parseCompareArgs(["a.jsonl", "b.jsonl", "--labels", "net,net"])).toThrow(/two names/);
    expect(() => parseCompareArgs(["a.jsonl", "b.jsonl", "--fast"])).toThrow(/unknown argument --fast/);
  });
});

describe("countIfh0003", () => {
  it("counts IFH-0003 errors in a run's lines", () => {
    const lines = [
      { ecu: "A", job: "J", response: err("ediabas_error", "EDIABAS reported error 13: IFH-0003: DATATRANSMISSION TO CONTROLUNIT DISTURBED") },
      { ecu: "B", job: "J", response: ok([{ A: 1 }]) },
      { ecu: "C", job: "J", response: err("ediabas_error", "EDIABAS reported error 19: IFH-0009") },
    ];
    expect(countIfh0003(lines)).toBe(1);
  });
});

describe("stopsRun", () => {
  it("stops on a refused telegram or an agent check that cannot run", () => {
    for (const code of ["telegram_not_allowed", "telegram_check_unavailable", "frame_refused"]) {
      expect(stopsRun({ ok: false, code, message: "m" })).toBe(true);
    }
  });

  it("goes on after an ordinary failure or a result", () => {
    expect(stopsRun({ ok: false, code: "ediabas_error", message: "IFH-0003" })).toBe(false);
    expect(stopsRun({ ok: false, code: "job_not_allowed", message: "m" })).toBe(false);
    expect(stopsRun({ ok: true, result: {} })).toBe(false);
  });
});

describe("job lists", () => {
  const files = ["session-b.json", "session-c.json", "session-e-volts.json", "session-d-warm.json"].map((f) => new URL(`../sessions/${f}`, import.meta.url));

  it.each(files.map((f) => [f.pathname.split("/").pop()!, f] as const))("%s reads and has no gate-refused read", (_name, file) => {
    const jobs = readJobList(readFileSync(file, "utf8"));
    expect(jobs.length).toBeGreaterThan(0);
    // M1 section 2 names LM_60's 17 refused STATUS_ reads only as a count, and the gate screen
    // (gate-refused.json) did not cover LM_60 (not this car's light module): no LM_60 STATUS_ read.
    for (const j of jobs) expect(j.ecu.toUpperCase() === "LM_60" && j.job.toUpperCase().startsWith("STATUS_")).toBe(false);
  });

  it.each(files.map((f) => [f.pathname.split("/").pop()!, f] as const))("%s has no read the gate screen refused (gate-refused.json)", (_name, file) => {
    const refused = readGateRefused(readFileSync(new URL("../sessions/gate-refused.json", import.meta.url), "utf8"));
    expect(gateRefusedIn(readJobList(readFileSync(file, "utf8")), refused)).toEqual([]);
  });

  it.each(files.map((f) => [f.pathname.split("/").pop()!, f] as const))("%s holds only jobs the policy allows", (_name, file) => {
    const policy = PolicyGuard.load(new URL("../../policy/policy.json", import.meta.url).pathname);
    for (const j of readJobList(readFileSync(file, "utf8"))) {
      // Ruling P6-R6: with the entry's args and results, so the policy's argument rules see them.
      expect(policy.evaluate({ ecu: j.ecu, job: j.job, args: j.args, results: j.results }).allowed, `${j.ecu} ${j.job}`).toBe(true);
    }
  });

  it("session B is NVE_65 IDENT alone", () => {
    expect(readJobList(readFileSync(files[0]!, "utf8"))).toEqual([{ ecu: "NVE_65", job: "IDENT" }]);
  });

  it("trip E sends nothing the .NET engine did not run on this car on 2026-12-04", async () => {
    const read = (f: string) => readJobList(readFileSync(new URL(`../sessions/${f}`, import.meta.url), "utf8"));
    const c = read("session-c.json");
    expect(c).toHaveLength(20);
    // The voltage read and the MCP step's fault read are two of session C's twenty.
    expect(read("session-e-volts.json")).toEqual([{ ecu: "KOMB60", job: "STATUS_KLEMMENSPANNUNG" }]);
    expect(c).toContainEqual({ ecu: "KOMB60", job: "STATUS_KLEMMENSPANNUNG" });
    expect(c).toContainEqual({ ecu: "NVE_65", job: "FS_LESEN" });
    expect(read("session-b.json")).toEqual([{ ecu: "NVE_65", job: "IDENT" }]);
    // Ruling P6-F18: and so is every job the MCP step's read sends.
    const { jobs: sent } = await callMcpStep();
    expect(sent.length).toBeGreaterThan(0);
    for (const r of sent) expect(c).toContainEqual(r);
  });

  // Ruling P6-R6: every list the trip sends is pinned entry by entry, in order, with every key.
  it("session C is exactly the twenty reads of 2026-12-04, in order", () => {
    expect(readJobList(readFileSync(files[1]!, "utf8"))).toEqual([
      { ecu: "UTILITY", job: "STATUS_ZUENDUNG" },
      { ecu: "UTILITY", job: "STATUS_UBATT" },
      { ecu: "TMODE", job: "LESE_SPANNUNG_KL30" },
      { ecu: "TMODE", job: "LESE_SPANNUNG_KL15" },
      { ecu: "NVE_65", job: "FS_LESEN" },
      { ecu: "NVE_65", job: "IS_LESEN" },
      { ecu: "D_MOTOR", job: "IDENT" },
      { ecu: "D_MOTOR", job: "FS_LESEN" },
      { ecu: "D_PGS", job: "FS_LESEN" },
      { ecu: "CAS", job: "FS_LESEN" },
      { ecu: "KGM_60", job: "FS_LESEN" },
      { ecu: "D_KBM", job: "FS_LESEN" },
      { ecu: "KGM_60", job: "STATUS_HISTORIENSPEICHER_LESEN_BLOCK_1" },
      { ecu: "KGM_60", job: "STATUS_HISTORIENSPEICHER_LESEN_BLOCK_2" },
      { ecu: "KGM_60", job: "STATUS_HISTORIENSPEICHER_LESEN_BLOCK_3" },
      { ecu: "CAS", job: "STATUS_WUP" },
      { ecu: "CAS", job: "STATUS_PA_WUP" },
      { ecu: "KOMB60", job: "STATUS_KL30_H_ZAEHLER" },
      { ecu: "KOMB60", job: "STATUS_KLEMMENSPANNUNG" },
      { ecu: "CAS", job: "C_FA_LESEN" },
    ]);
  });

  it("session D's warm list is exactly UTILITY STATUS_UBATT then NVE_65 IDENT", () => {
    expect(readJobList(readFileSync(files[3]!, "utf8"))).toEqual([
      { ecu: "UTILITY", job: "STATUS_UBATT" },
      { ecu: "NVE_65", job: "IDENT" },
    ]);
  });

  // Ruling P6-F18 and P6-R6. The trip's one MCP read takes its tool and arguments from
  // tools/sessions/session-e-mcp.json, shaped { "tool": NAME, "args": { ...the tool's arguments } }, so a
  // script passes `.tool` to mcp-call's --tool and `.args`, as compact JSON, to --args unchanged.
  // The test calls that tool on the real server (buildServer, native, as mac-mcp's
  // nativeTools.test.ts does) with those args unchanged, over an in-memory transport. The fake
  // engine records every backend call and answers FS_LESEN with one synthetic fault, so a
  // `details` would reach FS_LESEN_DETAIL. Its data folder is a temp folder the test removes.
  // Trip F's status step (P1) is called the same way from tools/sessions/session-f-status.json.
  const mcpStep = (file = "session-e-mcp.json") => JSON.parse(readFileSync(new URL(`../sessions/${file}`, import.meta.url), "utf8")) as { tool: string; args: Record<string, unknown> };
  async function callMcpStep(file?: string): Promise<{ jobs: JobRequest[]; other: string[]; healths: number; isError: boolean; text: string }> {
    const step = mcpStep(file);
    const jobs: JobRequest[] = [];
    const other: string[] = [];
    let healths = 0;
    const result = (ecu: string, job: string, sets: Record<string, unknown>[]) => ({ ecu, job, variant: ecu, jobStatus: "OKAY", systemResults: { SAETZE: sets.length }, sets, durationMs: 1 });
    const ediabas: EdiabasBackend = {
      listEcus: async (filter) => (other.push(`listEcus ${filter ?? ""}`.trim()), { ecuPath: "/ecu", count: 0, truncated: false, files: [] }) as never,
      describeJobs: async (q) => (other.push(`describeJobs ${q.ecu}`), { ecu: q.ecu, variant: q.ecu, jobCount: 0, jobs: [] }) as never,
      describeJob: async (q) => (other.push(`describeJob ${q.ecu} ${q.job}`), { ecu: q.ecu, job: q.job, arguments: [], results: [] }) as never,
      describeFileJobs: async (q) => (other.push(`describeFileJobs ${q.ecu}`), { ecu: q.ecu, variant: q.ecu, jobCount: 0, jobs: [] }) as never,
      describeFileJob: async (q) => (other.push(`describeFileJob ${q.ecu} ${q.job}`), { ecu: q.ecu, job: q.job, arguments: [], results: [], code: null }) as never,
      describeFileTable: async (q) => (other.push(`describeFileTable ${q.ecu} ${q.table}`), { ecu: q.ecu, table: q.table, columns: [], rows: [], truncated: false }) as never,
      runJob: async (b) => (jobs.push({ ecu: b.ecu, job: b.job, ...(b.args === undefined ? {} : { args: b.args }) }), result(b.ecu, b.job, [])) as never,
      runJobs: async (items) => {
        for (const i of items) jobs.push({ ecu: i.ecu, job: i.job, ...(i.args === undefined ? {} : { args: i.args }) });
        return { items: items.map((i) => ({ ok: true, result: result(i.ecu, i.job, i.job === "FS_LESEN" ? [{ F_ORT_NR: 0x5e40, F_ORT_TEXT: "synthetic" }] : []) })) } as never;
      },
    };
    const policy = PolicyGuard.load(new URL("../../policy/policy.json", import.meta.url).pathname);
    const telegrams = fileSha256(new URL("../../policy/telegrams.json", import.meta.url).pathname)!;
    const dir = mkdtempSync(join(tmpdir(), "trip-e-mcp-"));
    const health = {
      engine: "ediabasd-zig",
      version: "0.0.0",
      kline: "0.0.0",
      ecuPath: "/ecu",
      cable: { state: "free", port: "/dev/cu.synthetic", latency: "1ms", holders: [] },
      policyVersion: policy.version,
      policySha256: policy.sha256,
      gate: { ruleVersion: 2, list: telegrams.slice(0, 12), matches: true },
      latch: null,
      approvals: { pinned: 0, ignored: 0, entries: [], hash: "h0" },
      // A car tool needs the engine's state folder from its config's stateDir, and a latch file it can write.
      stateDir: join(dir, "state"),
      stateDirFrom: "config",
      latchPath: join(dir, "state", "latch.json"),
      // A car tool needs an engine that reports what it sends (C5).
      sentLog: 1,
    };
    try {
      const server = buildServer({
        ediabas,
        nativeHealth: async () => (healths++, health) as never,
        policy,
        audit: { record: async () => {} },
        log: () => {},
        telegramsSha256: telegrams,
        dataDir: dir,
        capturesDir: join(dir, "captures"),
        snapshots: new SnapshotStore(join(dir, "sessions")),
      });
      const [clientT, serverT] = InMemoryTransport.createLinkedPair();
      const client = new Client({ name: "trip-e-test", version: "0.0.0" });
      await server.connect(serverT);
      await client.connect(clientT);
      const r = (await client.callTool({ name: step.tool, arguments: step.args })) as { isError?: boolean; content?: { type: string; text?: string }[] };
      await client.close();
      const text = (r.content ?? []).map((c) => c.text ?? "").join("\n");
      return { jobs, other, healths, isError: r.isError === true, text };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it("the MCP step (session-e-mcp.json: { tool, args }) is ediabas_read_faults with only the tool's own arguments", () => {
    const m = mcpStep();
    expect(Object.keys(m).sort()).toEqual(["args", "tool"]);
    expect(m.tool).toBe("ediabas_read_faults");
    for (const k of Object.keys(m.args)) expect(["ecus", "includeInfoMemory", "details"], k).toContain(k);
  });

  it("the MCP step, called on the registered tool, sends exactly NVE_65 FS_LESEN, and reaches the engine for nothing else", async () => {
    const r = await callMcpStep();
    expect(r.isError).toBe(false);
    expect(r.jobs).toEqual([{ ecu: "NVE_65", job: "FS_LESEN" }]);
    // What reaches no ECU: the engine's health once, and the pre-flight's read of the SGBD file.
    expect(r.healths).toBe(1);
    expect(r.other).toEqual(["describeFileJob NVE_65 FS_LESEN"]);
  });

  // Trip F, P1 (ruling P6-F18's form): the status step's file, and what it makes the server send.
  // buildServer gets no voltageSources, as the trip's config has none.
  it("the status step (session-f-status.json: { tool, args }) is ediabas_vehicle_status with no arguments", () => {
    expect(mcpStep("session-f-status.json")).toEqual({ tool: "ediabas_vehicle_status", args: {} });
  });

  it("the status step, called on the registered tool with no voltageSources, sends exactly the four cable readings, session C's first four", async () => {
    const r = await callMcpStep("session-f-status.json");
    expect(r.isError).toBe(false);
    const four = [
      { ecu: "UTILITY", job: "STATUS_ZUENDUNG" },
      { ecu: "UTILITY", job: "STATUS_UBATT" },
      { ecu: "TMODE", job: "LESE_SPANNUNG_KL30" },
      { ecu: "TMODE", job: "LESE_SPANNUNG_KL15" },
    ];
    expect(r.jobs).toEqual(four);
    expect(readJobList(readFileSync(new URL("../sessions/session-c.json", import.meta.url), "utf8")).slice(0, 4)).toEqual(four);
    // What reaches no ECU: the engine's health once, and the pre-flight's read of each job in its SGBD file.
    expect(r.healths).toBe(1);
    expect(r.other).toEqual(four.map((j) => `describeFileJob ${j.ecu} ${j.job}`));
    expect(r.text).toContain("Voltage sources: none configured");
  });

  it("gateRefusedIn finds a refused read whatever the case", () => {
    const refused = readGateRefused('{"refused":[{"ecu":"NVE_65","job":"STATUS_TASTER","service":"30"}],"unscreened":[]}');
    expect(gateRefusedIn([{ ecu: "nve_65", job: "status_taster" }, { ecu: "NVE_65", job: "FS_LESEN" }], refused)).toEqual(["nve_65 status_taster"]);
  });

  it("readGateRefused rejects a file without a refused array", () => {
    expect(() => readGateRefused("{}")).toThrow(/refused/);
  });

  it("a malformed list is an error naming the entry", () => {
    expect(() => readJobList('[{"ecu":"A"}]')).toThrow(/\[0\]/);
    expect(() => readJobList('[{"ecu":"A","job":"B","extra":1}]')).toThrow(/extra/);
    expect(() => readJobList("{}")).toThrow(/array/);
  });

  // Final review Minor 3: run must not exit 0 having sent nothing.
  it("an empty list is an error", () => {
    expect(() => readJobList("[]")).toThrow("a job list must hold at least one job");
    expect(() => readJobList(" [ ]\n")).toThrow("a job list must hold at least one job");
  });
});

// Ruling P6-R4 (Minors 7 and 2): run() itself, with an injected side. Synthetic files in a temp folder.
describe("trip E fix 1: run() checks the reference before the engine starts, and the guard before the first send", () => {
  let dir = "";
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "car-compare-run-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const setup = (reference: RunLine[] | null, check: () => Promise<string>) => {
    const jobs = join(dir, "jobs.json");
    writeFileSync(jobs, JSON.stringify([{ ecu: "A", job: "J1" }, { ecu: "B", job: "J2" }]));
    const expectPath = reference ? join(dir, "ref.jsonl") : undefined;
    if (expectPath) writeFileSync(expectPath, reference!.map((l) => JSON.stringify(l)).join("\n") + "\n");
    const events: string[] = [];
    const args: RunArgs = { side: "native", jobs, out: join(dir, "out.jsonl"), ediabasd: "unused", ediabasdConfig: undefined, engine: "ediabasd-zig", rehearsal: false, mustPass: false, expect: expectPath };
    const deps = {
      log: () => {},
      startSide: async () => {
        events.push("started");
        return {
          side: {
            name: "native" as const,
            check: async () => (events.push("check"), check()),
            send: async (j: JobSpec) => (events.push(`send ${j.ecu} ${j.job}`), ok([{}])),
          },
          close: () => events.push("closed"),
        };
      },
    };
    return { args, deps, events };
  };
  const ref = (job2: string): RunLine[] => [
    { ecu: "A", job: "J1", response: ok([{}]) },
    { ecu: "B", job: job2, response: ok([{}]) },
  ];

  it("a reference of another job list starts no engine", async () => {
    const t = setup(ref("OTHER"), async () => "ready");
    await expect(runCommand(t.args, t.deps)).rejects.toThrow("reference [1] is B OTHER, the job list has B J2");
    expect(t.events).toEqual([]);
  });

  it("a guard that refuses sends nothing, and the engine is closed", async () => {
    const t = setup(ref("J2"), async () => {
      throw new Error("the engine is ediabasd-net, not ediabasd-zig; nothing was sent");
    });
    await expect(runCommand(t.args, t.deps)).rejects.toThrow(/nothing was sent/);
    expect(t.events).toEqual(["started", "check", "closed"]);
  });

  it("in order: reference, engine start, guard, then the sends", async () => {
    const t = setup(ref("J2"), async () => "ready");
    expect(await runCommand(t.args, t.deps)).toBe(0);
    expect(t.events).toEqual(["started", "check", "send A J1", "send B J2", "closed"]);
    expect(readFileSync(t.args.out, "utf8").trim().split("\n")).toHaveLength(2);
  });

  it("an existing --out starts nothing", async () => {
    const t = setup(null, async () => "ready");
    writeFileSync(t.args.out, "");
    await expect(runCommand(t.args, t.deps)).rejects.toThrow(/exists/);
    expect(t.events).toEqual([]);
  });

  // Final review Minor 4: --out is checked as mcp-call checks it, before the engine starts.
  it("a dangling link at --out, or a folder that does not exist, starts nothing", async () => {
    const t = setup(null, async () => "ready");
    symlinkSync(join(dir, "nowhere.jsonl"), t.args.out);
    await expect(runCommand(t.args, t.deps)).rejects.toThrow(/exists/);
    const u = setup(null, async () => "ready");
    await expect(runCommand({ ...u.args, out: join(dir, "missing", "out.jsonl") }, u.deps)).rejects.toThrow(/does not exist or cannot be written/);
    expect([...t.events, ...u.events]).toEqual([]);
  });
});

// Ruling P6-R4 (Minor 1): a Node without import.meta.main must not exit 0 having done nothing.
describe("trip E fix 1: entryMode", () => {
  it("runs as the entry script, stays quiet when imported, and refuses a Node without import.meta.main", () => {
    expect(entryMode(true, "/x/tools/car-compare.ts", "/x/tools/car-compare.ts")).toBe("run");
    expect(entryMode(false, "/x/vitest.mjs", "/x/tools/car-compare.ts")).toBe("imported");
    expect(entryMode(undefined, "/x/tools/car-compare.ts", "/x/tools/car-compare.ts")).toBe("unsupported");
    expect(entryMode(undefined, "/x/vitest.mjs", "/x/tools/car-compare.ts")).toBe("imported");
  });
});

// Ruling P6-R5 SAFETY: one engine process per run. The real NativeClient (mac-mcp/src) with an
// in-memory stand-in for `ediabasd serve`, started through the run's spawn guard. No process, no device.
describe("trip E fix 2: one engine process per run", () => {
  interface Step {
    result?: Record<string, unknown>;
    error?: { code: string; message: string };
    /** The child exits with this code after this answer: "answered" once the run has written the job's line (before the next request), "later" after the next request was written. */
    exit?: { code: number; when: "answered" | "later" };
  }
  const health = { engine: "ediabasd-zig", version: "1", kline: "1", ecuPath: "/ecu", cable: { state: "free", port: "/dev/cu.x" }, policyVersion: 1, latch: null, gate: { ruleVersion: 1, list: "0123456789ab", matches: true } };
  const result = (job: string) => ({ ecu: "E", job, variant: "E", jobStatus: "OKAY", systemResults: null, sets: [{ JOB_STATUS: "OKAY" }] });

  /** A fake engine: answers health, then each job from `steps` in order; records what each child was sent. */
  function fakeEngine(steps: Step[]) {
    const children: { written: string[]; exit: (code: number) => void }[] = [];
    let onAnswered: (() => void) | null = null;
    const spawn: SpawnFn = () => {
      const stdin = new PassThrough();
      const stdout = new PassThrough();
      const stderr = new PassThrough();
      const proc = Object.assign(new EventEmitter(), { stdin, stdout, stderr, killed: false }) as unknown as ChildProcess;
      let exited = false;
      // On its way out: what it is sent is recorded and never answered.
      let dying = false;
      const exit = (code: number | null, signal: string | null = null) => {
        if (exited) return;
        exited = true;
        stderr.destroy();
        proc.emit("exit", code, signal);
      };
      (proc as unknown as { kill: (s?: string) => boolean }).kill = (signal?: string) => (queueMicrotask(() => exit(null, signal ?? "SIGTERM")), true);
      const child = { written: [] as string[], exit: (code: number) => exit(code) };
      children.push(child);
      let buf = "";
      stdin.on("data", (d: Buffer) => {
        buf += d.toString("utf8");
        for (let nl = buf.indexOf("\n"); nl >= 0; nl = buf.indexOf("\n")) {
          const line = buf.slice(0, nl);
          buf = buf.slice(nl + 1);
          child.written.push(line);
          if (exited || dying) continue;
          const req = JSON.parse(line) as { id: number; method: string; params: { job?: string } };
          if (req.method === "health") {
            stdout.write(`${JSON.stringify({ id: req.id, ok: true, result: health })}\n`);
            continue;
          }
          const step = steps.shift() ?? {};
          stdout.write(`${JSON.stringify(step.error ? { id: req.id, ok: false, error: step.error } : { id: req.id, ok: true, result: step.result ?? result(req.params.job ?? "?") })}\n`);
          const ex = step.exit;
          if (ex?.when === "answered") onAnswered = () => exit(ex.code);
          if (ex?.when === "later") {
            dying = true;
            setImmediate(() => exit(ex.code));
          }
        }
      });
      queueMicrotask(() => proc.emit("spawn"));
      return proc;
    };
    const answered = () => {
      const f = onAnswered;
      onAnswered = null;
      f?.();
    };
    return { spawn, children, answered };
  }

  const jobs: JobSpec[] = [
    { ecu: "E", job: "A" },
    { ecu: "E", job: "B" },
    { ecu: "E", job: "C" },
  ];
  const clients: NativeClient[] = [];
  afterEach(() => clients.splice(0).forEach((c) => c.close()));

  async function go(steps: Step[], o: { reference?: RunLine[]; mustPass?: boolean } = {}) {
    const engine = fakeEngine(steps);
    const guard = oneEngineProcess(engine.spawn);
    const client = new NativeClient({ binary: "/fake/ediabasd", spawn: guard.spawn, log: () => {} });
    clients.push(client);
    const side = nativeRunSide(client, guard, { engine: "ediabasd-zig", rehearsal: false }, (e): e is BridgeError => e instanceof BridgeError);
    const log: string[] = [];
    let file = "";
    const code = await runJobs(side, jobs, {
      out: "OUT.jsonl",
      append: (t) => {
        file += t;
        engine.answered();
      },
      log: (l) => log.push(l),
      ...o,
    });
    const sentJobs = engine.children.map((c) =>
      c.written
        .map((w) => JSON.parse(w) as { method: string; params: { job?: string } })
        .filter((r) => r.method === "job")
        .map((r) => r.params.job),
    );
    const lines = file
      .split("\n")
      .filter(Boolean)
      .map((l) => (JSON.parse(l) as RunLine).job);
    return { code, log, sentJobs, lines, guard, children: engine.children };
  }
  const ref = (b: Response): RunLine[] => [
    { ecu: "E", job: "A", response: ok([{}]) },
    { ecu: "E", job: "B", response: b },
    { ecu: "E", job: "C", response: ok([{}]) },
  ];
  const stuck: Step = { error: { code: "job_timeout", message: "stuck" }, exit: { code: 3, when: "answered" } };

  it("a stuck job (job_timeout, then the engine exits 3): the next job is sent to no engine, exit 4; no flags", async () => {
    const r = await go([{}, stuck, {}]);
    expect(r.code).toBe(4);
    expect(r.sentJobs).toEqual([["A", "B"]]);
    expect(r.lines).toEqual(["A", "B"]);
    expect(r.guard.starts()).toBe(1);
    expect(r.log.slice(-2)).toEqual([
      "STOPPED before job 3 of 3: the engine ended after the job before it.",
      "The engine ended (ediabasd exited with code 3) and was not started again (one engine process per run); nothing more was sent. 1 jobs not sent. Do not run them again. Written to OUT.jsonl",
    ]);
  });

  it("the same with --expect and a reference that had an error at that job", async () => {
    const r = await go([{}, { ...stuck }, {}], { reference: ref(err("ediabas_error", "IFH-0009")) });
    expect(r.code).toBe(4);
    expect(r.sentJobs).toEqual([["A", "B"]]);
    expect(r.guard.starts()).toBe(1);
  });

  it("the engine exits only after the next request was written: that request dies with the checked process, and no second one starts", async () => {
    const r = await go([{}, { error: { code: "job_timeout", message: "stuck" }, exit: { code: 3, when: "later" } }, {}]);
    expect(r.code).toBe(4);
    expect(r.children).toHaveLength(1);
    expect(r.guard.starts()).toBe(1);
    // C reached the checked process as it exited (the engine gives no sign before it exits); ediabas_request_lost stops the run.
    expect(r.sentJobs).toEqual([["A", "B", "C"]]);
    expect(r.log.at(-2)).toMatch(/^STOPPED after job 3 of 3: \[ediabas_request_lost\] /);
  });

  it("the engine dies between jobs with no failing answer: nothing more is sent, exit 4", async () => {
    const r = await go([{ exit: { code: 0, when: "answered" } }, {}, {}]);
    expect(r.code).toBe(4);
    expect(r.sentJobs).toEqual([["A"]]);
    expect(r.lines).toEqual(["A"]);
    expect(r.log.slice(-2)).toEqual([
      "STOPPED before job 2 of 3: the engine ended after the job before it.",
      "The engine ended (ediabasd exited with code 0) and was not started again (one engine process per run); nothing more was sent. 2 jobs not sent. Do not run them again. Written to OUT.jsonl",
    ]);
  });

  it("the health check's process is the one the jobs use: one start for health and three jobs", async () => {
    const r = await go([{}, {}, {}]);
    expect(r.code).toBe(0);
    expect(r.guard.starts()).toBe(1);
    expect(r.children).toHaveLength(1);
    expect(r.children[0]!.written.map((w) => (JSON.parse(w) as { method: string }).method)).toEqual(["health", "job", "job", "job"]);
  });

  it("an ordinary job_timeout whose engine stays up goes on, without flags and with a reference that had an error there", async () => {
    const steps = (): Step[] => [{}, { error: { code: "job_timeout", message: "slow" } }, {}];
    const a = await go(steps());
    expect(a.code).toBe(0);
    expect(a.sentJobs).toEqual([["A", "B", "C"]]);
    const b = await go(steps(), { reference: ref(err("job_timeout", "slow")) });
    expect(b.code).toBe(0);
    expect(b.sentJobs).toEqual([["A", "B", "C"]]);
  });

  it("the client asks for a second process after the first ended: the guard refuses, nothing is written to any child", async () => {
    const engine = fakeEngine([{}]);
    const guard = oneEngineProcess(engine.spawn);
    const client = new NativeClient({ binary: "/fake/ediabasd", spawn: guard.spawn, log: () => {} });
    clients.push(client);
    await client.health();
    engine.children[0]!.exit(3);
    expect(guard.state()).toEqual({ ended: "ediabasd exited with code 3", restartRefused: false });
    await expect(client.runJob({ ecu: "E", job: "A" })).rejects.toMatchObject({ code: "engine_unavailable" });
    expect(guard.state().restartRefused).toBe(true);
    expect(guard.starts()).toBe(1);
    expect(engine.children).toHaveLength(1);
    expect(engine.children[0]!.written.map((w) => (JSON.parse(w) as { method: string }).method)).toEqual(["health"]);
  });

  it("the guard refuses a second start even while the first process runs", () => {
    const engine = fakeEngine([]);
    const guard = oneEngineProcess(engine.spawn);
    guard.spawn("/fake/ediabasd", ["serve"], { env: {} });
    expect(() => guard.spawn("/fake/ediabasd", ["serve"], { env: {} })).toThrow("one engine process per run: a second start was refused");
    expect(guard.state()).toEqual({ ended: "a second engine process was asked for", restartRefused: true });
    expect(engine.children).toHaveLength(1);
  });

  it("an engine already ended before a job: that job is not sent at all (checked before each send)", async () => {
    const sent: string[] = [];
    let ended: string | null = null;
    const side = {
      name: "native" as const,
      check: async () => "x",
      engineState: () => ({ ended, restartRefused: false }),
      send: async (j: JobSpec): Promise<Response> => {
        sent.push(j.job);
        ended = "ediabasd exited with code 3";
        return ok([{}]);
      },
    };
    const log: string[] = [];
    expect(await runJobs(side, jobs, { out: "OUT.jsonl", append: () => {}, log: (l) => log.push(l) })).toBe(4);
    expect(sent).toEqual(["A"]);
    expect(log.at(-1)).toMatch(/^The engine ended \(ediabasd exited with code 3\) and was not started again .* 2 jobs not sent\./);
  });

  it("a send the guard refused is not a job sent: no line for it, exit 4", async () => {
    let state = { ended: null as string | null, restartRefused: false };
    const sent: string[] = [];
    const side = {
      name: "native" as const,
      check: async () => "x",
      engineState: () => state,
      send: async (j: JobSpec): Promise<Response> => {
        sent.push(j.job);
        if (j.job === "B") {
          state = { ended: "a second engine process was asked for", restartRefused: true };
          return err("engine_unavailable", "not started");
        }
        return ok([{}]);
      },
    };
    let file = "";
    const log: string[] = [];
    expect(await runJobs(side, jobs, { out: "OUT.jsonl", append: (t) => (file += t), log: (l) => log.push(l) })).toBe(4);
    expect(sent).toEqual(["A", "B"]);
    expect(file.split("\n").filter(Boolean)).toHaveLength(1);
    expect(log.slice(-2)).toEqual([
      "STOPPED before job 2 of 3: the engine ended after the job before it.",
      "The engine ended (a second engine process was asked for) and was not started again (one engine process per run); nothing more was sent. 2 jobs not sent. Do not run them again. Written to OUT.jsonl",
    ]);
  });
});

describe("trip E fix 2: entryMode through a symbolic link", () => {
  it("a link to the script is the script: a Node without import.meta.main refuses it", () => {
    const dir = mkdtempSync(join(tmpdir(), "car-compare-link-"));
    try {
      const self = join(dir, "car-compare.ts");
      writeFileSync(self, "");
      symlinkSync(self, join(dir, "link.ts"));
      expect(entryMode(undefined, join(dir, "link.ts"), self)).toBe("unsupported");
      expect(entryMode(undefined, join(dir, "missing.ts"), self)).toBe("imported");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
