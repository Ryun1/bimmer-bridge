// The tool set and behaviour of each backend, through buildServer with stub backends. Nothing
// here starts ediabasd or reaches a VM. Every response is synthetic.
import { spawn as nodeSpawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it } from "vitest";
import type { JobResult, JobsResponse } from "../src/agentClient.js";
import type { EdiabasBackend, JobRequest } from "../src/backend.js";
import { BridgeError } from "../src/errors.js";
import { loadConfig } from "../src/config.js";
import type { NativeHealth, SpawnFn } from "../src/nativeClient.js";
import { PolicyGuard, fileSha256 } from "../src/policy.js";
import { NATIVE_INSTRUCTIONS, buildServer, createAppServer, type ServerParts } from "../src/server.js";
import { jobResult, phase2Health } from "./stubAgent.js";

const policy = PolicyGuard.load();
/** This checkout's policy/telegrams.json, as createAppServer reads it. */
const TELEGRAMS_SHA = fileSha256()!;

function nativeHealth(o: Partial<NativeHealth> = {}, cable: Partial<NativeHealth["cable"]> = {}): NativeHealth {
  return {
    engine: "ediabasd-net",
    version: "0.1.0",
    kline: "0.1.0",
    ecuPath: "/Users/test/ediabas-ecu/Ecu",
    cable: { state: "free", port: "/dev/cu.usbserial-X", latency: "1ms", holders: [], ...cable },
    policyVersion: policy.version,
    policySha256: policy.sha256,
    gate: { ruleVersion: 2, list: TELEGRAMS_SHA.slice(0, 12), matches: true },
    latch: null,
    approvals: { pinned: 0, ignored: 0, entries: [], hash: "h0" },
    ...o,
  };
}

/** A backend that answers every item OKAY, or as `answer` says, and records each runJobs call and each describe. */
class StubBackend implements EdiabasBackend {
  readonly kind: "vm" | "native";
  constructor(kind: "vm" | "native" = "native") {
    this.kind = kind;
  }
  readonly batches: JobRequest[][] = [];
  readonly jobs: string[] = [];
  readonly describes: { ecu: string; job?: string }[] = [];
  ecuLists = 0;
  answer: (items: JobRequest[], call: number) => JobsResponse = (items) => ({
    items: items.map((i) => ({ ok: true, result: jobResult(i.ecu, i.job, [{ STAT_WERT: 12.4 }]) as JobResult })),
  });

  async listEcus() {
    this.ecuLists++;
    return { ecuPath: "/ecu", count: 1, truncated: false, files: [{ name: "NVE_65", type: "prg" }] };
  }
  async describeJobs(q: { ecu: string }) {
    this.describes.push({ ecu: q.ecu });
    return { ecu: q.ecu, variant: q.ecu, jobCount: 0, jobs: [] };
  }
  async describeJob(q: { ecu: string; job: string }) {
    this.describes.push({ ecu: q.ecu, job: q.job });
    return { ecu: q.ecu, job: q.job, verdict: { allowed: true, rule: "read", review: "none" }, arguments: [], results: [] };
  }
  async runJob(body: { ecu: string; job: string }) {
    this.jobs.push(`${body.ecu} ${body.job}`);
    return jobResult(body.ecu, body.job, [{ STAT_WERT: 1 }]) as JobResult;
  }
  async runJobs(items: JobRequest[]) {
    this.batches.push(items.map((i) => ({ ecu: i.ecu, job: i.job })));
    return this.answer(items, this.batches.length);
  }
}

async function connect(parts: Partial<ServerParts> & Pick<ServerParts, "ediabas">) {
  const server = buildServer({ policy, audit: { record: async () => {} }, redact: (t) => t, log: () => {}, telegramsSha256: TELEGRAMS_SHA, ...parts });
  const [clientT, serverT] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "0.0.0" });
  await server.connect(serverT);
  await client.connect(clientT);
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const r = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: { type: string; text?: string }[] };
    return { ...r, text: r.content.map((c) => c.text ?? "").join("\n") };
  };
  return { client, call, instructions: client.getInstructions() };
}

const EDIABAS_TOOLS = ["ediabas_describe", "ediabas_job", "ediabas_jobs", "ediabas_list_ecus", "ediabas_read_faults", "ediabas_vehicle_status"];

describe("tool set by backend", () => {
  it("native registers bridge_health and the ediabas tools, no vm tools", async () => {
    const { client, instructions } = await connect({ ediabas: new StubBackend(), nativeHealth: async () => nativeHealth() });
    const names = (await client.listTools()).tools.map((t) => t.name).sort();
    expect(names).toEqual(["bridge_health", ...EDIABAS_TOOLS].sort());
    expect(instructions).toBe(NATIVE_INSTRUCTIONS);
    expect(instructions).toContain("bridge_health");
    expect(instructions).not.toContain("vm_");
  });

  it("vm registers today's tools and no bridge_health", async () => {
    const vm = new StubBackend("vm");
    const client = { ...stubVmClient(), ...bind(vm) };
    const { client: mcp } = await connect({ ediabas: vm, client });
    const names = (await mcp.listTools()).tools.map((t) => t.name).sort();
    expect(names).toEqual([...EDIABAS_TOOLS, "vm_health", "vm_list_windows", "vm_logs_list", "vm_logs_read", "vm_screenshot"].sort());
  });

  it("no tool description on native says the VM, but for naming the VM backend", async () => {
    const { client } = await connect({ ediabas: new StubBackend(), nativeHealth: async () => nativeHealth() });
    for (const t of (await client.listTools()).tools) expect(t.description ?? "").not.toMatch(/\bVM\b(?! backend)/);
  });
});

describe("bridge_health", () => {
  it("shows engine, version, ecuPath, cable state and latency, and policy version", async () => {
    const { call } = await connect({ ediabas: new StubBackend(), nativeHealth: async () => nativeHealth() });
    const r = await call("bridge_health");
    expect(r.isError).toBeFalsy();
    expect(r.text).toContain("ediabasd-net 0.1.0");
    expect(r.text).toContain("/Users/test/ediabas-ecu/Ecu");
    expect(r.text).toContain("cable: free (/dev/cu.usbserial-X, latency 1ms)");
    expect(r.text).toContain(`version ${policy.version}`);
  });

  it("on a cable passed to the VM says absent and how to fix it", async () => {
    const { call } = await connect({ ediabas: new StubBackend(), nativeHealth: async () => nativeHealth({}, { state: "absent", port: null, latency: null }) });
    const r = await call("bridge_health");
    expect(r.text).toContain("cable: absent");
    expect(r.text).toMatch(/not on this Mac/);
    expect(r.text).toMatch(/untick it in UTM's USB menu/);
  });

  it("an engine that will not start is its error", async () => {
    const { call } = await connect({
      ediabas: new StubBackend(),
      nativeHealth: async () => {
        throw new BridgeError("engine_unavailable", "no engine");
      },
    });
    const r = await call("bridge_health");
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/^\[engine_unavailable\]/);
  });
});

describe("native preflight", () => {
  it("a different policy SHA refuses with policy_mismatch and sends nothing", async () => {
    const backend = new StubBackend();
    const { call } = await connect({ ediabas: backend, nativeHealth: async () => nativeHealth({ policySha256: "0".repeat(64) }) });
    const r = await call("ediabas_job", { ecu: "NVE_65", job: "IDENT" });
    expect(r.text).toMatch(/^\[policy_mismatch\]/);
    expect(backend.jobs).toEqual([]);
  });

  /** One call of each ediabas_* tool, with arguments that pass the policy. */
  const EVERY_TOOL: [string, Record<string, unknown>][] = [
    ["ediabas_list_ecus", {}],
    ["ediabas_describe", { ecu: "NVE_65" }],
    ["ediabas_job", { ecu: "NVE_65", job: "IDENT" }],
    ["ediabas_jobs", { jobs: [{ ecu: "NVE_65", job: "IDENT" }] }],
    ["ediabas_read_faults", { ecus: ["NVE_65"] }],
    ["ediabas_vehicle_status", {}],
  ];

  /** Every ediabas_* tool refuses with gate_mismatch, and the backend is asked nothing. */
  async function expectGateMismatchEverywhere(parts: Partial<ServerParts>) {
    const backend = new StubBackend();
    const { call } = await connect({ ediabas: backend, ...parts });
    for (const [tool, args] of EVERY_TOOL) {
      const r = await call(tool, args);
      expect(r.text, tool).toMatch(/\[gate_mismatch\] The engine's frame gate \(list /);
      expect(r.text, tool).toContain("Nothing was sent. Rebuild ediabasd from this checkout and restart Claude. Do not retry.");
    }
    expect(backend.ecuLists).toBe(0);
    expect(backend.describes).toEqual([]);
    expect(backend.jobs).toEqual([]);
    expect(backend.batches).toEqual([]);
    return call;
  }

  it("a gate list that is not the Mac's refuses every ediabas_* tool with gate_mismatch and sends nothing", async () => {
    const backend = new StubBackend();
    const { call } = await connect({ ediabas: backend, nativeHealth: async () => nativeHealth({ gate: { ruleVersion: 2, list: "000000000000", matches: true } }) });
    const r = await call("ediabas_job", { ecu: "NVE_65", job: "IDENT" });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/^\[gate_mismatch\]/);
    expect(r.text).toContain(
      `The engine's frame gate (list 000000000000) is not built from this Mac's policy/telegrams.json (list ${TELEGRAMS_SHA.slice(0, 12)}). ` +
        "Nothing was sent. Rebuild ediabasd from this checkout and restart Claude. Do not retry.",
    );
    expect(backend.jobs).toEqual([]);
    expect(backend.batches).toEqual([]);
    await expectGateMismatchEverywhere({ nativeHealth: async () => nativeHealth({ gate: { ruleVersion: 2, list: "000000000000", matches: true } }) });
  });

  it("an engine that reports no gate is a gate_mismatch", async () => {
    const { gate: _gate, ...old } = nativeHealth();
    const call = await expectGateMismatchEverywhere({ nativeHealth: async () => old });
    expect((await call("ediabas_job", { ecu: "NVE_65", job: "IDENT" })).text).toContain("(list not reported)");
    await expectGateMismatchEverywhere({ nativeHealth: async () => nativeHealth({ gate: { ruleVersion: null, list: null, matches: false } }) });
  });

  it("a gate whose own check fails is a gate_mismatch, even with the Mac's list", async () => {
    await expectGateMismatchEverywhere({ nativeHealth: async () => nativeHealth({ gate: { ruleVersion: 2, list: TELEGRAMS_SHA.slice(0, 12), matches: false } }) });
  });

  it("a Mac that cannot read its own policy/telegrams.json is a gate_mismatch", async () => {
    const call = await expectGateMismatchEverywhere({ telegramsSha256: null, nativeHealth: async () => nativeHealth() });
    expect((await call("ediabas_job", { ecu: "NVE_65", job: "IDENT" })).text).toContain("(list unreadable)");
  });

  it("the gate's list is compared without regard to case", async () => {
    const backend = new StubBackend();
    const { call } = await connect({
      ediabas: backend,
      telegramsSha256: TELEGRAMS_SHA.toUpperCase(),
      nativeHealth: async () => nativeHealth({ gate: { ruleVersion: 2, list: TELEGRAMS_SHA.slice(0, 12).toUpperCase(), matches: true } }),
    });
    const r = await call("ediabas_job", { ecu: "NVE_65", job: "IDENT" });
    expect(r.isError).toBeFalsy();
    expect(backend.jobs).toEqual(["NVE_65 IDENT"]);
  });

  it("a policy mismatch is reported before a gate mismatch", async () => {
    const { call } = await connect({
      ediabas: new StubBackend(),
      nativeHealth: async () => nativeHealth({ policySha256: "0".repeat(64), gate: { ruleVersion: 2, list: "000000000000", matches: true } }),
    });
    expect((await call("ediabas_job", { ecu: "NVE_65", job: "IDENT" })).text).toMatch(/^\[policy_mismatch\]/);
  });

  it("bridge_health still answers when the gate is not this checkout's", async () => {
    const { call } = await connect({ ediabas: new StubBackend(), nativeHealth: async () => nativeHealth({ gate: { ruleVersion: 2, list: "000000000000", matches: true } }) });
    const r = await call("bridge_health");
    expect(r.isError).toBeFalsy();
    expect(r.text).toContain(`Frame gate: rule v2, list 000000000000; Mac list ${TELEGRAMS_SHA.slice(0, 12)}.`);
    expect(r.text).toContain("every ediabas_* tool refuses with [gate_mismatch]");
  });

  it("a change to reviewedJobs between two calls is announced once", async () => {
    const backend = new StubBackend();
    const hashes = ["h0", "h1", "h1"];
    let n = 0;
    const { call } = await connect({
      ediabas: backend,
      nativeHealth: async () => nativeHealth({ approvals: { pinned: 1, ignored: 0, entries: ["NVE_65:IDENT@b8ae0dd9d242"], hash: hashes[n++]! } }),
    });
    const first = await call("ediabas_job", { ecu: "NVE_65", job: "IDENT" });
    const second = await call("ediabas_job", { ecu: "NVE_65", job: "IDENT" });
    const third = await call("ediabas_job", { ecu: "NVE_65", job: "IDENT" });
    expect(first.text).not.toContain("[approvals changed]");
    expect(second.text).toContain(
      "[approvals changed] reviewedJobs in ediabasd's config on this Mac changed since this server started: now NVE_65:IDENT@b8ae0dd9d242. Only the owner should change it.",
    );
    expect(third.text).not.toContain("[approvals changed]");
    expect(backend.jobs).toHaveLength(3);
  });

  it("bridge_health announces a change to reviewedJobs, as vm_health does", async () => {
    const hashes = ["h0", "h1", "h1"];
    let n = 0;
    const { call } = await connect({
      ediabas: new StubBackend(),
      nativeHealth: async () => nativeHealth({ approvals: { pinned: 1, ignored: 0, entries: ["NVE_65:IDENT@b8ae0dd9d242"], hash: hashes[n++]! } }),
    });
    expect((await call("bridge_health")).text).not.toContain("[approvals changed]");
    const second = await call("bridge_health");
    expect(second.text).toMatch(/^\[approvals changed\] reviewedJobs in ediabasd's config on this Mac changed since this server started: now NVE_65:IDENT@b8ae0dd9d242\./);
    expect(second.text).toContain("Frame gate:");
    expect((await call("bridge_health")).text).not.toContain("[approvals changed]");
  });

  it("a matching policy runs the job", async () => {
    const backend = new StubBackend();
    const { call } = await connect({ ediabas: backend, nativeHealth: async () => nativeHealth() });
    const r = await call("ediabas_job", { ecu: "NVE_65", job: "IDENT" });
    expect(r.isError).toBeFalsy();
    expect(backend.jobs).toEqual(["NVE_65 IDENT"]);
  });
});

describe("ediabas_describe on native", () => {
  it("ediabas_describe on native reads through the engine whatever fromFile says", async () => {
    for (const fromFile of [undefined, true, false]) {
      const backend = new StubBackend();
      const { call } = await connect({ ediabas: backend, nativeHealth: async () => nativeHealth() });
      const r = await call("ediabas_describe", { ecu: "NVE_65", ...(fromFile === undefined ? {} : { fromFile }) });
      expect(r.isError).toBeFalsy();
      expect(backend.describes).toEqual([{ ecu: "NVE_65" }]);
    }
  });

  it("ediabas_describe table on native is refused before anything is asked", async () => {
    const backend = new StubBackend();
    const { call } = await connect({ ediabas: backend, nativeHealth: async () => nativeHealth() });
    const r = await call("ediabas_describe", { ecu: "NVE_65", table: "FORTTEXTE" });
    expect(r.text).toMatch(/^\[invalid_arguments\]/);
    expect(r.text).toContain("VM backend");
    expect(backend.describes).toEqual([]);
  });
});

describe("vehicle status", () => {
  const sources = [{ ecu: "NVE_65", job: "STATUS_BORDNETZSPANNUNG" }];

  it("native sends voltage sources in a second request", async () => {
    const backend = new StubBackend();
    backend.answer = (items, n) => {
      if (n === 2) throw new BridgeError("frame_refused", "refused");
      return { items: items.map((i) => ({ ok: true, result: jobResult(i.ecu, i.job, [{ STAT_WERT: 12.4 }]) as JobResult })) };
    };
    const { call } = await connect({ ediabas: backend, nativeHealth: async () => nativeHealth(), voltageSources: sources });
    const r = await call("ediabas_vehicle_status");
    expect(backend.batches).toEqual([
      [
        { ecu: "UTILITY", job: "STATUS_ZUENDUNG" },
        { ecu: "UTILITY", job: "STATUS_UBATT" },
        { ecu: "TMODE", job: "LESE_SPANNUNG_KL30" },
        { ecu: "TMODE", job: "LESE_SPANNUNG_KL15" },
      ],
      sources,
    ]);
    expect(r.isError).toBeFalsy();
    expect(r.text).toMatch(/Ignition \(UTILITY STATUS_ZUENDUNG\): job status OKAY/);
    expect(r.text).toMatch(/Cable supply \(UTILITY STATUS_UBATT; from the cable, not a battery reading\): job status OKAY/);
    expect(r.text).toMatch(/Voltage \(NVE_65 STATUS_BORDNETZSPANNUNG\): error: \[frame_refused\]/);
    expect(r.text).toMatch(/Cable KL15 \(TMODE LESE_SPANNUNG_KL15\): job status OKAY/);
  });

  it("native with no sources sends one request", async () => {
    const backend = new StubBackend();
    const { call } = await connect({ ediabas: backend, nativeHealth: async () => nativeHealth() });
    await call("ediabas_vehicle_status");
    expect(backend.batches).toHaveLength(1);
  });

  it("vm vehicle status is unchanged: one request", async () => {
    const vm = new StubBackend("vm");
    const { call } = await connect({ ediabas: vm, client: { ...stubVmClient(), ...bind(vm) }, voltageSources: sources });
    const r = await call("ediabas_vehicle_status");
    expect(r.isError).toBeFalsy();
    expect(vm.batches).toEqual([
      [
        { ecu: "UTILITY", job: "STATUS_ZUENDUNG" },
        { ecu: "UTILITY", job: "STATUS_UBATT" },
        ...sources,
        { ecu: "TMODE", job: "LESE_SPANNUNG_KL30" },
        { ecu: "TMODE", job: "LESE_SPANNUNG_KL15" },
      ],
    ]);
  });
});

/** The VM client's non-EDIABAS calls, for a vm-backend server. */
function stubVmClient() {
  return {
    health: async () => phase2Health() as never,
    listWindows: async () => ({ windows: [] }),
    capture: async () => {
      throw new Error("no capture in this test");
    },
    listLogs: async () => ({ roots: [], files: [] }) as never,
    readLog: async () => {
      throw new Error("no logs in this test");
    },
    describeFileJobs: async () => {
      throw new Error("no file describe in this test");
    },
    describeFileJob: async () => {
      throw new Error("no file describe in this test");
    },
    describeFileTable: async () => {
      throw new Error("no file describe in this test");
    },
  };
}

function bind(b: StubBackend) {
  return {
    listEcus: b.listEcus.bind(b),
    describeJobs: b.describeJobs.bind(b),
    describeJob: b.describeJob.bind(b),
    runJob: b.runJob.bind(b),
    runJobs: b.runJobs.bind(b),
  };
}

describe("createAppServer", () => {
  const FAKE = fileURLToPath(new URL("./fakeEdiabasd.ts", import.meta.url));

  async function app(env: Record<string, string>, local: Record<string, unknown>, script: unknown[]) {
    const dir = mkdtempSync(join(tmpdir(), "native-app-"));
    const logPath = join(dir, "log.jsonl");
    const localPath = join(dir, "config.local.json");
    writeFileSync(localPath, JSON.stringify(local));
    const { config } = loadConfig({ EDIABAS_AUDIT_LOG: join(dir, "audit.log"), ...env }, dir, localPath);
    const spawned: ChildProcess[] = [];
    const spawnEdiabasd: SpawnFn = (_c, args, options) => {
      const proc = nodeSpawn(process.execPath, [FAKE, ...args], {
        ...options,
        env: { ...options.env, FAKE_EDIABASD_SCRIPT: JSON.stringify(script), FAKE_EDIABASD_LOG: logPath },
      });
      spawned.push(proc);
      return proc;
    };
    const server = createAppServer(config, {
      execFile: async () => {
        throw new Error("no commands in this test");
      },
      readFile: async () => "",
      networkInterfaces: () => ({}) as never,
      log: () => {},
      spawnEdiabasd,
    });
    const [clientT, serverT] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test", version: "0.0.0" });
    await server.connect(serverT);
    await client.connect(clientT);
    const call = async (name: string) => {
      const r = (await client.callTool({ name, arguments: {} })) as { isError?: boolean; content: { text?: string }[] };
      return { ...r, text: r.content.map((c) => c.text ?? "").join("\n") };
    };
    const log = () =>
      readFileSync(logPath, "utf8")
        .split("\n")
        .filter((l) => l.trim())
        .map((l) => JSON.parse(l) as { argv: string[]; dotnetRoot: string | null });
    return { client, call, log, spawned, close: () => rmSync(dir, { recursive: true, force: true }) };
  }

  it("EDIABAS_BACKEND=native starts ediabasd with its config and DOTNET_ROOT, and bridge_health answers", async () => {
    const a = await app({ EDIABAS_BACKEND: "native" }, { ediabasdConfig: "/m2/e.json", dotnetRoot: "/opt/dotnet10" }, [
      { answer: { ok: true, result: nativeHealth() } },
    ]);
    try {
      const names = (await a.client.listTools()).tools.map((t) => t.name);
      expect(names).toContain("bridge_health");
      expect(names).not.toContain("vm_health");
      const r = await a.call("bridge_health");
      expect(r.text).toContain("cable: free");
      expect(a.log()[0]).toMatchObject({ argv: ["serve", "--config", "/m2/e.json"], dotnetRoot: "/opt/dotnet10" });
    } finally {
      a.close();
    }
  });

  it("bridge_health names the unlatch command for the server's own ediabasd and config", async () => {
    const latch = { at: "2026-12-01T10:00:00Z", ecu: "NVE_65", job: "STATUS_X", what: "send", reason: "service", concept: null, frame: "83 57 F1 2E 01 02 2D", frameLength: 7 };
    const withConfig = await app({ EDIABAS_BACKEND: "native" }, { ediabasdPath: "/opt/eb/ediabasd", ediabasdConfig: "/m2/e.json" }, [
      { answer: { ok: true, result: nativeHealth({ latch }) } },
    ]);
    try {
      const r = await withConfig.call("bridge_health");
      expect(r.text).toContain('Every job is refused until the owner runs "/opt/eb/ediabasd --config /m2/e.json unlatch" in a terminal.');
    } finally {
      withConfig.close();
    }
    const without = await app({ EDIABAS_BACKEND: "native" }, { ediabasdPath: "/opt/eb/ediabasd" }, [{ answer: { ok: true, result: nativeHealth({ latch }) } }]);
    try {
      const r = await without.call("bridge_health");
      expect(r.text).toContain('Every job is refused until the owner runs "/opt/eb/ediabasd unlatch" in a terminal.');
    } finally {
      without.close();
    }
  });

  it("the unlatch command quotes a path the shell would split", async () => {
    const latch = { at: "2026-12-01T10:00:00Z", ecu: "NVE_65", job: "STATUS_X", what: "send", reason: "service", concept: null, frame: null, frameLength: null };
    const a = await app({ EDIABAS_BACKEND: "native" }, { ediabasdPath: "/Users/me/My Tools/ediabasd", ediabasdConfig: "/m2/it's.json" }, [
      { answer: { ok: true, result: nativeHealth({ latch }) } },
    ]);
    try {
      const r = await a.call("bridge_health");
      expect(r.text).toContain(`runs "'/Users/me/My Tools/ediabasd' --config '/m2/it'\\''s.json' unlatch" in a terminal.`);
    } finally {
      a.close();
    }
  });

  it("closing the server stops the engine", async () => {
    const a = await app({ EDIABAS_BACKEND: "native" }, {}, [{ answer: { ok: true, result: nativeHealth() } }]);
    try {
      await a.call("bridge_health"); // starts the child
      expect(a.spawned).toHaveLength(1);
      const exited = new Promise<NodeJS.Signals | null>((resolve) => a.spawned[0]!.once("exit", (_code, signal) => resolve(signal)));
      expect(a.spawned[0]!.killed).toBe(false);
      await a.client.close();
      expect(a.spawned[0]!.killed).toBe(true);
      expect(await exited).toBe("SIGKILL");
    } finally {
      a.close();
    }
  });

  it("an unknown backend keeps the VM tools, and every ediabas tool says config_error before sending anything", async () => {
    const a = await app({ EDIABAS_BACKEND: "wine", EDIABAS_AGENT_URL: "http://127.0.0.1:9", EDIABAS_AGENT_TOKEN: "t" }, {}, []);
    try {
      const names = (await a.client.listTools()).tools.map((t) => t.name);
      expect(names).toContain("vm_health");
      const r = await a.call("ediabas_list_ecus");
      expect(r.text).toMatch(/^\[config_error\] EDIABAS_BACKEND is "wine"/);
    } finally {
      a.close();
    }
  });
});
