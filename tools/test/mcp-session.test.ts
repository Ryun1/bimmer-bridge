// tools/test/mcp-session.test.ts
// The one test that runs the real MCP server (mac-mcp/src, createAppServer) against a real engine
// process: ediabasd's replay build (`zig build replay`: ediabasd/zig-out/dev/ediabasd-replay) on an
// empty replay, its Ecu folder the fixture SGBDs (`zig build fixtures`: ediabasd/zig-out/fixtures/Ecu).
// No device is opened: the replay build's cable is the recording file. Every folder the server and
// the engine write is in this test's temp folder, so the replay rule that protects the owner's
// store (REPLAY_OWNER_STORE) is met, not bypassed. The engine pin is the server's own check
// (checkEnginePin): a replay build is not the pinned path, so it runs without a pin.
// A job the policy allows, run to its end through the server, is plan 5's desk gate (session C's
// recording), which needs the owner's files and stays at the desk.
import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "../../mac-mcp/src/config.ts";
import { createAppServer } from "../../mac-mcp/src/server.ts";

const repo = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const REPLAY_BUILD = join(repo, "ediabasd/zig-out/dev/ediabasd-replay");
const FIXTURES = join(repo, "ediabasd/zig-out/fixtures/Ecu");

/** Why the session cannot run here, or null when the replay build and the fixtures are built. */
function notBuilt(): string | null {
  const missing = [REPLAY_BUILD, FIXTURES].filter((p) => !existsSync(p));
  if (missing.length === 0) return null;
  return `not built: ${missing.map((p) => p.slice(repo.length + 1)).join(", ")}; run (cd ediabasd && zig build replay fixtures)`;
}

let root: string | undefined;
let close: (() => Promise<void>) | undefined;
afterEach(async () => {
  await close?.();
  close = undefined;
  if (root !== undefined) rmSync(root, { recursive: true, force: true });
  root = undefined;
});

describe("a session of the real MCP server on the replay engine", () => {
  it("lists the engine's tools, shows the replay cable, describes a fixture job, refuses a job that is not a read, and sends nothing", async (ctx) => {
    const reason = notBuilt();
    if (reason !== null) ctx.skip(reason);

    root = mkdtempSync(join(tmpdir(), "mcp-session-"));
    const dir = root;
    // Every folder of the server and the engine is here (ownerStore false: the history file, the
    // data folder and the audit log are all named, and captures are inside the data folder).
    const env = {
      EDIABAS_BACKEND: "native",
      EDIABASD_PATH: REPLAY_BUILD,
      EDIABAS_AUDIT_LOG: join(dir, "mcp-audit.log"),
      EDIABAS_DATA_DIR: join(dir, "data"),
      EDIABAS_HISTORY_FILE: join(dir, "data", "last-reads.json"),
      XDG_CONFIG_HOME: join(dir, "config"),
      XDG_STATE_HOME: join(dir, "state"),
    };
    const { config, warnings } = loadConfig(env, dir, undefined, "xdg");
    expect(warnings).toEqual([]);
    expect(config.ownerStore).toBe(false);
    // The engine's config, where the server tells it to look ($XDG_CONFIG_HOME/bimmer-bridge/config.json):
    // the fixtures, an empty replay (every open succeeds and nothing answers), strict (any send is a
    // mismatch it reports on stderr), a state folder of its own, and a port that names no device.
    const recording = join(dir, "empty-replay.jsonl");
    writeFileSync(recording, "");
    const engineState = join(dir, "engine-state");
    expect(config.ediabasdConfig).toBe(join(dir, "config", "bimmer-bridge", "config.json"));
    mkdirSync(join(dir, "config", "bimmer-bridge"), { recursive: true });
    writeFileSync(
      config.ediabasdConfig!,
      JSON.stringify({ ecuPath: FIXTURES, port: "/dev/does-not-exist-ediabasd", stateDir: engineState, replay: recording, replayStrict: true }),
    );

    // The real engine process, started as the server starts it, with its stderr also kept here.
    const engines: ChildProcess[] = [];
    // Each engine's "close": it has exited and its stdio is drained, so its stderr is all here.
    const closed: Promise<void>[] = [];
    let engineStderr = "";
    const server = createAppServer(config, {
      log: () => {},
      spawnEdiabasd: (command, args, options) => {
        const child = spawn(command, args, { ...options, env: { ...options.env, HOME: dir, XDG_CONFIG_HOME: env.XDG_CONFIG_HOME, XDG_STATE_HOME: env.XDG_STATE_HOME } });
        child.stderr?.on("data", (d: Buffer) => (engineStderr += d.toString("utf8")));
        closed.push(new Promise<void>((r) => child.once("close", () => r())));
        engines.push(child);
        return child;
      },
    });
    const [clientT, serverT] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "mcp-session", version: "0.0.0" });
    await server.connect(serverT);
    await client.connect(clientT);
    close = async () => {
      await client.close();
      await server.close();
    };
    const call = async (name: string, args: Record<string, unknown> = {}) => {
      const r = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: { type: string; text?: string }[] };
      return { isError: r.isError === true, text: r.content.map((c) => c.text ?? "").join("\n") };
    };

    const tools = (await client.listTools()).tools.map((t) => t.name);
    expect(tools).toEqual(expect.arrayContaining(["bridge_health", "ediabas_describe", "ediabas_job"]));
    expect(tools.filter((t) => t.startsWith("vm_"))).toEqual([]);

    const health = await call("bridge_health");
    expect(health.isError).toBe(false);
    expect(health.text).toContain("replay"); // the dev binary says what its cable is
    expect(health.text).toContain(recording);

    const describe = await call("ediabas_describe", { ecu: "fix_files" });
    expect(describe.isError).toBe(false);
    expect(describe.text).toContain("FILE_PRESENT"); // a job the fixture has

    // Not a read name: the policy refuses it before the engine is asked to run it.
    const refused = await call("ediabas_job", { ecu: "fix_files", job: "FILE_PRESENT" });
    expect(refused.isError).toBe(true);
    expect(refused.text).toMatch(/^\[job_not_allowed\]/);

    // One engine process served the session, and it is the replay build.
    expect(engines).toHaveLength(1);
    expect(engines[0]!.spawnfile).toBe(REPLAY_BUILD);
    await close();
    close = undefined;
    await Promise.all(closed);
    // Nothing reached the cable: a strict empty replay reports any send (a mismatch) or any event
    // left on stderr, as "ediabasd: recording: …", when the job's Live ends; there is none.
    const replayLines = engineStderr.split("\n").filter((l) => l.startsWith("ediabasd: recording:"));
    expect(replayLines).toEqual([]);
    // The engine kept to its own state folder (the replay build marks it as its own).
    expect(readdirSync(engineState)).toContain("replay-build");
  });
});
