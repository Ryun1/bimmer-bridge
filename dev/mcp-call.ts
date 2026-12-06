#!/usr/bin/env node
/**
 * One MCP tool call through this checkout's built MCP server (trip E, task 3): roadmap step 4,
 * "one ediabas_read_faults through the MCP server on the Zig binary", as one command.
 *
 * THE TOOL CALL MAY TALK TO THE CAR: run it only at the car (with Ryan's go for that session) or
 * on a replay build.
 *
 *   (cd mac-mcp && npm run build)
 *   EDIABAS_BACKEND=native EDIABASD_PATH=… node --import ./dev/ts-resolve.mjs dev/mcp-call.ts \
 *     --tool ediabas_read_faults --args '{"ecus":["NVE_65"]}' --out ~/m2/e/zig-faults.txt
 *
 * It starts mac-mcp/dist/index.js with this Node over stdio, giving it this process's whole
 * environment (the caller chooses the backend, the engine and every folder the server writes).
 * Then, once each and never again: lists the tools (a missing bridge_health or tool is an error
 * before anything is called), calls bridge_health, and calls the tool only if no health line
 * starts with WARNING (leading spaces ignored) other than those starting with an
 * --allow-warning text, and the health is not an error. The tool is given 120 s; a timeout or a
 * lost server is reported and the tool is not called again.
 *
 * --out must not exist (checked before the server starts). It is written once, after the call,
 * and holds what stdout shows: "## bridge_health", its text, "## <tool>", then the tool's text
 * or "(not called: <the blocking lines>)". A run that throws writes no file.
 *
 * Exit codes: 0 the tool answered a result, 1 it answered an error result or anything was thrown
 * (a missing tool, a server that does not start, a timeout), 2 a usage error (an --out that
 * exists included), 3 the health blocked the call.
 */
import { existsSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { startScript } from "./entry-mode.ts";
import { callOnce, serverParams, type CallOutcome } from "./mcp-call-lib.ts";

const repo = resolve(fileURLToPath(new URL("..", import.meta.url)));
const USAGE =
  "usage: node --import ./dev/ts-resolve.mjs dev/mcp-call.ts --tool NAME --args JSON --out FILE [--allow-warning TEXT]…\n" +
  '  --args is a JSON object; --allow-warning matches the start of a health line, e.g. "WARNING: this engine is a replay build".\n' +
  "  Exit 0 a result, 1 an error result or a failure, 2 a usage error, 3 a health warning or error blocked the call.";

export interface McpCallArgs {
  tool: string;
  args: Record<string, unknown>;
  out: string;
  allowWarnings: string[];
}

export function parseArgs(argv: string[]): McpCallArgs {
  const one: Record<string, string> = {};
  const allowWarnings: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    const value = argv[i + 1];
    if (flag !== "--tool" && flag !== "--args" && flag !== "--out" && flag !== "--allow-warning") throw new Error(`unknown argument ${flag}`);
    if (value === undefined) throw new Error(`${flag} needs a value`);
    i++;
    if (flag === "--allow-warning") {
      if (value === "") throw new Error("--allow-warning needs a text");
      allowWarnings.push(value);
    } else {
      if (one[flag] !== undefined) throw new Error(`${flag} is given twice`);
      if (value === "") throw new Error(`${flag} is empty`);
      one[flag] = value;
    }
  }
  const tool = one["--tool"];
  const argsText = one["--args"];
  const out = one["--out"];
  if (tool === undefined || argsText === undefined || out === undefined) throw new Error("--tool, --args and --out are required");
  let args: unknown;
  try {
    args = JSON.parse(argsText);
  } catch {
    throw new Error("--args is not JSON");
  }
  if (typeof args !== "object" || args === null || Array.isArray(args)) throw new Error("--args must be a JSON object");
  return { tool, args: args as Record<string, unknown>, out, allowWarnings };
}

export function report(tool: string, o: CallOutcome): string {
  const called = o.result ?? `(not called: ${o.blockedBy.join("; ")})`;
  return `## bridge_health\n${o.health}\n## ${tool}\n${called}\n`;
}

export interface McpCallDeps {
  /** Starts the server and connects; called only after the arguments and --out are checked. */
  connect: () => Promise<{ client: Pick<Client, "listTools" | "callTool">; close: () => Promise<void> }>;
  out: (text: string) => void;
  err: (text: string) => void;
}

/** This checkout's built server, started with this Node and this process's whole environment. */
async function connectBuiltServer() {
  const params = serverParams(process.env, repo, process.execPath);
  if (!existsSync(params.args![0]!)) throw new Error(`${params.args![0]} does not exist: build mac-mcp first (cd mac-mcp && npm run build)`);
  const client = new Client({ name: "mcp-call", version: "0.0.0" });
  await client.connect(new StdioClientTransport(params));
  return { client, close: () => client.close() };
}

const defaultDeps: McpCallDeps = {
  connect: connectBuiltServer,
  out: (t) => process.stdout.write(t),
  err: (t) => console.error(t),
};

export async function main(argv: string[], deps: McpCallDeps = defaultDeps): Promise<number> {
  let a: McpCallArgs;
  try {
    a = parseArgs(argv);
    if (existsSync(a.out)) throw new Error(`${a.out} exists: it is never overwritten`);
  } catch (e) {
    deps.err(`${e instanceof Error ? e.message : String(e)}\n${USAGE}`);
    return 2;
  }

  let outcome: CallOutcome;
  let session: Awaited<ReturnType<McpCallDeps["connect"]>> | undefined;
  try {
    session = await deps.connect();
    outcome = await callOnce(session.client, a.tool, a.args, { allowWarnings: a.allowWarnings });
  } catch (e) {
    deps.err(e instanceof Error ? e.message : String(e));
    return 1;
  } finally {
    await session?.close().catch(() => {});
  }

  const text = report(a.tool, outcome);
  writeFileSync(a.out, text, { flag: "wx" });
  deps.out(text);
  if (outcome.blockedBy.length > 0) return 3;
  return outcome.isError ? 1 : 0;
}

startScript(import.meta, "mcp-call.ts", main);
