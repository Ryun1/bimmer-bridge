// bridge_logs_read's VIN note is decided by the folder the read itself used: once the file has been
// read (its handle closed), the folders are not looked at again, so a folder removed or swapped in
// that moment cannot drop the note. node:fs is wrapped as in bridgeLogsRace.test.ts: each call does
// the real thing, except that after the read every lstat and realpath fails as if the folders were
// gone, and is counted. Every file's content is made up.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as realFs from "node:fs";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { SnapshotStore } from "../src/snapshotStore.js";

vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  const realpathSync = Object.assign(vi.fn(fs.realpathSync), { native: vi.fn(fs.realpathSync.native) });
  return { ...fs, closeSync: vi.fn(fs.closeSync), lstatSync: vi.fn(fs.lstatSync), realpathSync };
});

const { VIN_NOTE } = await import("../src/bridgeLogs.js");
const { buildServer } = await import("../src/server.js");
const { PolicyGuard, fileSha256 } = await import("../src/policy.js");

let dir: string;
let stateDir: string;
let traceDir: string;
let recordDir: string;
/** Disk lookups of folders or files made after the read closed its file. */
let lookupsAfterRead: string[];
/** Marks the start of a tool call: the read has not happened yet. */
let resetRead = () => {};

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "bridge-logs-note-"));
  stateDir = join(dir, "state");
  traceDir = join(dir, "trace");
  recordDir = join(dir, "record");
  for (const d of [stateDir, traceDir, recordDir]) mkdirSync(d);
  writeFileSync(join(stateDir, "audit.log"), "made-up audit line\n");
  writeFileSync(join(traceDir, "ifh.trc"), "made-up trace line\n");
  writeFileSync(join(recordDir, "kline-1-1.jsonl"), '{"made":"up"}\n');

  lookupsAfterRead = [];
  let read = false;
  const fs = vi.mocked(realFs);
  const closeSync = fs.closeSync.getMockImplementation()!;
  fs.closeSync.mockImplementation((fd) => {
    closeSync(fd);
    read = true;
  });
  const gone = (what: string, p: unknown) => {
    lookupsAfterRead.push(`${what} ${String(p)}`);
    throw Object.assign(new Error("no such file or directory"), { code: "ENOENT" });
  };
  const lstat = fs.lstatSync.getMockImplementation()!;
  fs.lstatSync.mockImplementation(((p: realFs.PathLike, o?: realFs.StatSyncOptions) => (read ? gone("lstat", p) : lstat(p, o))) as typeof realFs.lstatSync);
  const real = vi.mocked(realFs.realpathSync.native).getMockImplementation()!;
  vi.mocked(realFs.realpathSync.native).mockImplementation(((p: realFs.PathLike) => (read ? gone("realpath", p) : real(p))) as typeof realFs.realpathSync.native);
  resetRead = () => {
    read = false;
  };
});

afterEach(() => {
  vi.mocked(realFs.closeSync).mockReset();
  vi.mocked(realFs.lstatSync).mockReset();
  vi.mocked(realFs.realpathSync.native).mockReset();
  rmSync(dir, { recursive: true, force: true });
});

async function readTool(path: string): Promise<{ isError?: boolean; text: string }> {
  const policy = PolicyGuard.load();
  const telegrams = fileSha256()!;
  const health = {
    engine: "ediabasd-net",
    version: "0.1.0",
    kline: "0.1.0",
    ecuPath: "/Users/test/ediabas-ecu/Ecu",
    cable: { state: "free" as const, port: "/dev/cu.usbserial-X", latency: "1ms", holders: [] },
    policyVersion: policy.version,
    policySha256: policy.sha256,
    gate: { ruleVersion: 2, list: telegrams.slice(0, 12), matches: true },
    latch: null,
    approvals: { pinned: 0, ignored: 0, entries: [], hash: "h0" },
    stateDir,
    traceDir,
    recordDir,
  };
  const server = buildServer({
    policy,
    audit: { record: async () => {} },
    log: () => {},
    telegramsSha256: telegrams,
    ediabas: {} as never,
    nativeHealth: async () => health,
    // Never written here: no tool in this file reads the car.
    dataDir: join(stateDir, "data"),
    capturesDir: join(stateDir, "data", "captures"),
    snapshots: new SnapshotStore(join(stateDir, "data", "sessions")),
  });
  const [clientT, serverT] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "0.0.0" });
  await server.connect(serverT);
  await client.connect(clientT);
  resetRead();
  const r = (await client.callTool({ name: "bridge_logs_read", arguments: { path } })) as { isError?: boolean; content: { text?: string }[] };
  return { isError: r.isError, text: r.content.map((c) => c.text ?? "").join("\n") };
}

describe("bridge_logs_read: the VIN note comes from the read, not a second look at the folders", () => {
  it("a trace keeps the note with its folders gone after the read", async () => {
    const r = await readTool(join(traceDir, "ifh.trc"));
    expect(r.isError).toBeFalsy();
    expect(r.text.startsWith(`${VIN_NOTE}\n\n`)).toBe(true);
    expect(r.text).toContain("made-up trace line");
    expect(lookupsAfterRead).toEqual([]);
  });

  it("a recording keeps the note with its folders gone after the read", async () => {
    const r = await readTool(join(recordDir, "kline-1-1.jsonl"));
    expect(r.isError).toBeFalsy();
    expect(r.text.startsWith(`${VIN_NOTE}\n\n`)).toBe(true);
    expect(lookupsAfterRead).toEqual([]);
  });

  it("a state file has no note, with its folders gone after the read", async () => {
    const r = await readTool(join(stateDir, "audit.log"));
    expect(r.isError).toBeFalsy();
    expect(r.text).toContain("made-up audit line");
    expect(r.text).not.toContain("VIN");
    expect(lookupsAfterRead).toEqual([]);
  });
});
