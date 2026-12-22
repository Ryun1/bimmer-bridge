// What buildServer (src/server.ts) hands out: no tool and no guard gets an object that can send,
// whatever its type says. The real wiring runs; only the tool groups are replaced by probes.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { expect, it, onTestFinished, vi } from "vitest";
import type { EdiabasBackend } from "../src/backend.js";
import type { EngineGuardDeps } from "../src/engineGuard.js";
import { PolicyGuard } from "../src/policy.js";
import { buildServer } from "../src/server.js";
import { SnapshotStore } from "../src/snapshotStore.js";
import { tool } from "../src/toolDef.js";

const seen = vi.hoisted(() => ({}) as Record<string, unknown>);

vi.mock("../src/tools/files.js", () => ({
  fileTools: (deps: unknown) => {
    seen["the file tools' deps"] = deps;
    const base = { title: "t", description: "d" };
    return [
      tool({ ...base, name: "probe_engine", reach: "engine", check: () => {}, run: async (_a, c) => ((seen["an engine handler"] = c), await c.files.listEcus(), "ok") }),
      tool({ ...base, name: "probe_local", reach: "local", run: async (_a, c) => ((seen["a local handler"] = c), "ok") }),
    ];
  },
}));
vi.mock("../src/tools/health.js", () => ({ healthTools: (deps: unknown) => ((seen["the health tools' deps"] = deps), []) }));
vi.mock("../src/tools/stored.js", () => ({
  reportTools: (deps: unknown, held: unknown) => ((seen["the shared deps"] = deps), (seen["the held meanings"] = held), []),
  historyTools: () => [],
  moduleCheckTool: () => tool({ title: "t", description: "d", name: "probe_check", reach: "local", run: async () => "" }),
}));
vi.mock("../src/tools/car.js", () => ({ carTools: (_d: unknown, meanings: unknown) => ((seen["the live meanings"] = meanings), []) }));
vi.mock("../src/engineGuard.js", async (original) => {
  const real = await original<typeof import("../src/engineGuard.js")>();
  // Its health is not what is tested: a stub engine's would have to pass every check.
  return { createEngineGuard: (d: EngineGuardDeps) => ((seen["the guard's deps"] = d), { ...real.createEngineGuard(d), fileHealth: async () => {} }) };
});

/** An engine whose sends are methods of its class, as NativeClient's are. */
class Engine {
  asked = 0;
  async listEcus() {
    this.asked++;
    return { ecuPath: "/ecu", count: 0, truncated: false, files: [] };
  }
  async runJob() {}
  async runJobs() {}
  async request() {}
}

const SENDS = ["runJob", "runJobs", "request"];

/** Every path from `value` to something with a send on it, own or inherited; each object is looked at once. */
function sends(value: unknown, path = "", done = new Set<unknown>()): string[] {
  if ((typeof value !== "object" && typeof value !== "function") || value === null || done.has(value)) return [];
  done.add(value);
  const found = SENDS.filter((k) => k in value).map((k) => `${path}.${k}`);
  // Values only: a getter is not run.
  return [...found, ...Reflect.ownKeys(value).flatMap((k) => sends(Reflect.getOwnPropertyDescriptor(value, k)?.value, `${path}.${String(k)}`, done))];
}

it("nothing handed to a tool or to the guard has runJob, runJobs or request, own or inherited", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "wiring-"));
  onTestFinished(() => rmSync(dataDir, { recursive: true, force: true }));
  const engine = new Engine();
  expect(sends({ engine })).toEqual([".engine.runJob", ".engine.runJobs", ".engine.request"]);
  const server = buildServer({
    ediabas: engine as unknown as EdiabasBackend,
    nativeHealth: async () => {
      throw new Error("not asked");
    },
    policy: PolicyGuard.load(),
    audit: { record: async () => {} },
    log: () => {},
    dataDir,
    capturesDir: join(dataDir, "captures"),
    snapshots: new SnapshotStore(join(dataDir, "sessions")),
  });
  const [clientT, serverT] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "0.0.0" });
  await server.connect(serverT);
  await client.connect(clientT);
  onTestFinished(() => server.close());
  await client.callTool({ name: "probe_engine", arguments: {} });
  await client.callTool({ name: "probe_local", arguments: {} });

  expect(Object.keys(seen).sort()).toEqual([
    "a local handler",
    "an engine handler",
    "the file tools' deps",
    "the guard's deps",
    "the health tools' deps",
    "the held meanings",
    "the live meanings",
    "the shared deps",
  ]);
  for (const [who, what] of Object.entries(seen)) expect(sends(what), who).toEqual([]);
  // The files still reach the engine.
  expect(engine.asked).toBe(1);
  // A tool can read the car session, not start one: only CarCall records in it.
  expect(Object.keys((seen["the shared deps"] as { session: object }).session).sort()).toEqual(["isCarEcu", "isOfflineDecoder", "startedAt"]);
});
