#!/usr/bin/env node
/**
 * A list of tool calls through this checkout's built MCP server, on a replay build only (plan 5,
 * task 18): the desk sessions of the desk gate.
 *
 *   (cd server && npm run build)
 *   EDIABAS_BACKEND=native EDIABASD_PATH=<a replay build> … node --import ./tools/ts-resolve.mjs tools/mcp-desk.ts \
 *     --calls FILE.json --out DIR
 *
 * It starts server/dist/index.js with this Node over stdio, giving it this process's whole
 * environment (mcp-call-lib.ts serverParams: the caller chooses the backend, the engine and every
 * folder the server writes), then runs mcp-desk-lib.ts runCalls: bridge_health first, and nothing
 * else unless a line of it starts with the replay warning; then each call of FILE once, in order;
 * a call that throws stops the rest, which are recorded as skipped. It never repeats a call.
 *
 * FILE is a JSON array of { "tool": NAME, "args": { … } } ("args" may be left out: {}). DIR must
 * not exist (not even as a dangling link) and its folder must exist and be writable: checked
 * before the server starts. After the run, DIR is made and holds 00-bridge_health.txt, then
 * <nn>-<tool>.txt per call, each the tool's text as it came, or "(skipped: …)" or
 * "(no result: …)". One line per call on stdout says what happened to it (an error result
 * included). A run that fails before bridge_health answers writes nothing.
 *
 * Before the server starts it also requires EDIABAS_BACKEND=native and EDIABASD_PATH,
 * EDIABAS_AUDIT_LOG, XDG_CONFIG_HOME and XDG_STATE_HOME set (deskEnvProblem), so a forgotten
 * export cannot reach the owner's audit log or state folders.
 *
 * Exit codes: 0 every call was made (an error result included: its text is the record), 1 a call
 * threw (the rest skipped), the server did not start, a tool of the list or bridge_health is
 * missing (nothing was called), or DIR could not be written, 2 a usage error or an incomplete
 * desk environment (nothing was started), 3 bridge_health did not show the replay warning (nothing else was called).
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { startScript } from "./entry-mode.ts";
import { serverParams } from "./mcp-call-lib.ts";
import { isReplayHealth, runCalls, type Call, type CallRecord } from "./mcp-desk-lib.ts";
import { outProblem } from "./out-path.ts";

const repo = resolve(fileURLToPath(new URL("..", import.meta.url)));
const USAGE =
  "usage: node --import ./tools/ts-resolve.mjs tools/mcp-desk.ts --calls FILE.json --out DIR\n" +
  '  FILE: a JSON array of {"tool": NAME, "args": {…}}; DIR must not exist.\n' +
  "  Needs EDIABAS_BACKEND=native and EDIABASD_PATH, EDIABAS_AUDIT_LOG, XDG_CONFIG_HOME, XDG_STATE_HOME set.\n" +
  "  Exit 0 every call made, 1 a call threw or the run failed, 2 a usage error or missing environment,\n" +
  "  3 bridge_health did not show the replay warning (nothing else was called).";

/** The calls of a --calls file, or a thrown reason. A tool name is a file name part: letters, digits, _ and -. */
export function parseCalls(text: string): Call[] {
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    throw new Error("--calls is not JSON");
  }
  if (!Array.isArray(v)) throw new Error("--calls must hold a JSON array of calls");
  return v.map((c: unknown, i) => {
    if (typeof c !== "object" || c === null || Array.isArray(c)) throw new Error(`--calls entry ${i} is not an object`);
    const { tool, args, ...rest } = c as Record<string, unknown>;
    if (Object.keys(rest).length > 0) throw new Error(`--calls entry ${i} has unknown keys: ${Object.keys(rest).join(", ")}`);
    if (typeof tool !== "string" || !/^[A-Za-z0-9_-]+$/.test(tool)) throw new Error(`--calls entry ${i}: "tool" must be a tool name`);
    if (args !== undefined && (typeof args !== "object" || args === null || Array.isArray(args))) throw new Error(`--calls entry ${i}: "args" must be a JSON object`);
    return { tool, args: (args ?? {}) as Record<string, unknown> };
  });
}

export function parseArgs(argv: string[]): { calls: string; out: string } {
  const one: Record<string, string> = {};
  for (let i = 0; i < argv.length; i += 2) {
    const flag = argv[i]!;
    const value = argv[i + 1];
    if (flag !== "--calls" && flag !== "--out") throw new Error(`unknown argument ${flag}`);
    if (value === undefined || value === "") throw new Error(`${flag} needs a value`);
    if (one[flag] !== undefined) throw new Error(`${flag} is given twice`);
    one[flag] = value;
  }
  if (one["--calls"] === undefined || one["--out"] === undefined) throw new Error("--calls and --out are required");
  return { calls: one["--calls"], out: one["--out"] };
}

/** What happened to a call, in one line. */
function status(r: CallRecord): string {
  if (r.skipped !== undefined) return `skipped: ${r.skipped}`;
  if (r.error !== undefined) return `gave no result: ${r.error}`;
  return r.isError ? "answered an error result" : "answered";
}

/** The file of a record: the tool's text as it came, or why there is none. */
function fileText(r: CallRecord): string {
  if (r.skipped !== undefined) return `(skipped: ${r.skipped})\n`;
  if (r.error !== undefined) return `(no result: ${r.error})\n`;
  return r.text ?? "";
}

/**
 * The environment a desk run needs, so that the server writes nothing under the owner's state,
 * config or log folders and runs a chosen engine: the native backend, an engine path, and the
 * audit log, config and state folders set. EDIABAS_DATA_DIR is not required: task 18 step 5 runs
 * once without it on purpose (the server then answers [config_error] for every ediabas_* call).
 */
export const DESK_ENV_KEYS = ["EDIABASD_PATH", "EDIABAS_AUDIT_LOG", "XDG_CONFIG_HOME", "XDG_STATE_HOME"] as const;

/** Why `env` is not a desk environment, or null when it is. */
export function deskEnvProblem(env: Record<string, string | undefined>): string | null {
  const problems: string[] = [];
  if (env.EDIABAS_BACKEND !== "native") problems.push(`EDIABAS_BACKEND must be native (it is ${env.EDIABAS_BACKEND === undefined ? "unset" : `"${env.EDIABAS_BACKEND}"`})`);
  const missing = DESK_ENV_KEYS.filter((k) => (env[k] ?? "") === "");
  if (missing.length > 0) problems.push(`not set: ${missing.join(", ")}`);
  return problems.length === 0 ? null : `the desk environment is incomplete, nothing was started: ${problems.join("; ")}`;
}

export interface McpDeskDeps {
  /** Starts the server and connects; called only after the arguments, --calls and --out are checked. */
  connect: () => Promise<{ client: Pick<Client, "listTools" | "callTool">; close: () => Promise<void> }>;
  /** The environment checked before connect (deskEnvProblem); the server is started with process.env. */
  env: Record<string, string | undefined>;
  out: (text: string) => void;
  err: (text: string) => void;
}

/** This checkout's built server, started with this Node and this process's whole environment. */
async function connectBuiltServer() {
  const params = serverParams(process.env, repo, process.execPath);
  if (!existsSync(params.args![0]!)) throw new Error(`${params.args![0]} does not exist: build the MCP server first (cd server && npm run build)`);
  const client = new Client({ name: "mcp-desk", version: "0.0.0" });
  await client.connect(new StdioClientTransport(params));
  return { client, close: () => client.close() };
}

const defaultDeps: McpDeskDeps = {
  connect: connectBuiltServer,
  env: process.env,
  out: (t) => process.stdout.write(t),
  err: (t) => console.error(t),
};

export async function main(argv: string[], deps: McpDeskDeps = defaultDeps): Promise<number> {
  let out: string;
  let calls: Call[];
  try {
    const a = parseArgs(argv);
    out = a.out;
    calls = parseCalls(readFileSync(a.calls, "utf8"));
    const problem = outProblem(out);
    if (problem !== null) throw new Error(problem);
    const envProblem = deskEnvProblem(deps.env);
    if (envProblem !== null) throw new Error(envProblem);
  } catch (e) {
    deps.err(`${e instanceof Error ? e.message : String(e)}\n${USAGE}`);
    return 2;
  }

  let records: CallRecord[];
  let session: Awaited<ReturnType<McpDeskDeps["connect"]>> | undefined;
  try {
    session = await deps.connect();
    records = await runCalls(session.client, calls);
  } catch (e) {
    deps.err(e instanceof Error ? e.message : String(e));
    return 1;
  } finally {
    await session?.close().catch(() => {});
  }

  const names = records.map((r, i) => `${String(i).padStart(2, "0")}-${r.tool}.txt`);
  deps.out(records.map((r, i) => `${names[i]}: ${status(r)}\n`).join(""));
  try {
    mkdirSync(out);
    records.forEach((r, i) => writeFileSync(join(out, names[i]!), fileText(r), { flag: "wx" }));
  } catch (e) {
    deps.err(`${out} was not written in full (${e instanceof Error ? e.message : String(e)}); the lines above are what happened`);
    return 1;
  }
  const health = records[0]!;
  if (health.isError || !isReplayHealth(health.text ?? "")) return 3;
  return records.some((r) => r.error !== undefined) ? 1 : 0;
}

startScript(import.meta, "mcp-desk.ts", main);
