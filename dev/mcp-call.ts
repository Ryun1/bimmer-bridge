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
 *     --engine ediabasd-zig --tool ediabas_read_faults --args '{"ecus":["NVE_65"]}' --out ~/m2/e/zig-faults.txt
 *
 * It starts mac-mcp/dist/index.js with this Node over stdio, giving it this process's whole
 * environment (the caller chooses the backend, the engine and every folder the server writes).
 * Then, once each and never again: lists the tools (a missing bridge_health or tool is an error
 * before anything is called), calls bridge_health, and calls the tool only if the health is
 * plainly fine: not an error, not empty, and no line that starts (after leading white space)
 * with WARNING in any letter case, other than those starting exactly with an --allow-warning
 * text (which must itself start "WARNING:" and name a warning), and that names exactly the
 * --engine asked for: exactly one line, after leading white space, starts "Engine:", and it
 * starts "Engine: NAME " (the server's line, mac-mcp/src/format.ts formatBridgeHealth; with
 * EDIABASD_PATH unset the server falls back to the .NET build, ruling P6-R10). The tool is given 120 s; a
 * timeout or a lost server is reported (the read may have reached the car), with what
 * bridge_health said, and the tool is not called again.
 *
 * --out must not exist, not even as a dangling link, and its folder must exist and be writable:
 * checked before the server starts. The result is printed to stdout first, then written to
 * --out once (flag wx): "## bridge_health", its text, "## <tool>", then the tool's text or
 * "(not called: <the blocking lines>)". A run that throws writes no file. Build mac-mcp first:
 * the build in mac-mcp/dist is what runs, whatever src/ holds.
 *
 * --must-pass: the server answers an item that did not read (a fault read of an ECU that gave no
 * answer) inside a result that is not an error, as an indented "<label>: error: …" or
 * "<label>: no result returned" line (mac-mcp/src/formatEdiabas.ts, itemSection). With the flag,
 * such a line, or an answer with no text, makes the exit 4, after the result is printed and filed
 * (ruling P6-R10).
 *
 * Exit codes: 0 the tool answered a result, 1 it answered an error result or anything was thrown
 * (a missing tool, a server that does not start, a health that failed to answer, a timeout),
 * 2 a usage error (an --out that exists or cannot be written included; nothing was started),
 * 3 the health blocked the call (whether or not --out could be written), 4 (--must-pass only) the
 * call was made and an item of its answer did not read (do not repeat it), 5 the call was made and
 * its result printed, but --out could not be written (do not repeat it).
 */
import { accessSync, constants, existsSync, lstatSync, statSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { startScript } from "./entry-mode.ts";
import { allowanceProblem, CallFailedError, callOnce, engineNameProblem, failedItems, serverParams, type CallOutcome } from "./mcp-call-lib.ts";

const repo = resolve(fileURLToPath(new URL("..", import.meta.url)));
const USAGE =
  "usage: node --import ./dev/ts-resolve.mjs dev/mcp-call.ts --engine NAME --tool NAME --args JSON --out FILE [--allow-warning TEXT]… [--must-pass]\n" +
  '  --engine (required) must be the one engine bridge_health names: exactly one line starting "Engine: NAME ".\n' +
  '  --args is a JSON object; --allow-warning (starting "WARNING:") matches the start of a health line exactly, e.g. "WARNING: this engine is a replay build".\n' +
  "  --must-pass: an answer with no text, or a line where an item did not read (\"<label>: error: …\", \"<label>: no result returned\"), exits 4.\n" +
  "  Exit 0 a result, 1 an error result or a failure, 2 a usage error, 3 the health blocked the call,\n" +
  "  4 (--must-pass) the call was made and an item of its answer failed,\n" +
  "  5 the call was made and its result printed, but --out could not be written (a blocked call is 3).";

export interface McpCallArgs {
  /** The engine bridge_health must name (ruling P6-R10). */
  engine: string;
  tool: string;
  args: Record<string, unknown>;
  out: string;
  allowWarnings: string[];
  /** An answer in which an item did not read is exit 4 (ruling P6-R10). */
  mustPass: boolean;
}

export function parseArgs(argv: string[]): McpCallArgs {
  const one: Record<string, string> = {};
  const allowWarnings: string[] = [];
  let mustPass = false;
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    if (flag === "--must-pass") {
      if (mustPass) throw new Error("--must-pass is given twice");
      mustPass = true;
      continue;
    }
    const value = argv[i + 1];
    if (flag !== "--engine" && flag !== "--tool" && flag !== "--args" && flag !== "--out" && flag !== "--allow-warning") throw new Error(`unknown argument ${flag}`);
    if (value === undefined) throw new Error(`${flag} needs a value`);
    i++;
    if (flag === "--allow-warning") {
      const problem = allowanceProblem(value);
      if (problem !== null) throw new Error(problem);
      allowWarnings.push(value);
    } else {
      if (one[flag] !== undefined) throw new Error(`${flag} is given twice`);
      if (value === "") throw new Error(`${flag} is empty`);
      one[flag] = value;
    }
  }
  const engine = one["--engine"];
  const tool = one["--tool"];
  const argsText = one["--args"];
  const out = one["--out"];
  if (engine === undefined || tool === undefined || argsText === undefined || out === undefined) throw new Error("--engine, --tool, --args and --out are required");
  const nameProblem = engineNameProblem(engine);
  if (nameProblem !== null) throw new Error(nameProblem);
  let args: unknown;
  try {
    args = JSON.parse(argsText);
  } catch {
    throw new Error("--args is not JSON");
  }
  if (typeof args !== "object" || args === null || Array.isArray(args)) throw new Error("--args must be a JSON object");
  return { engine, tool, args: args as Record<string, unknown>, out, allowWarnings, mustPass };
}

/**
 * Why --out cannot take the result, or null: anything at the path (a dangling link included) is
 * refused, and its folder must exist and be writable. Checked before the server starts, so the
 * one call is never made into a file that cannot be written.
 */
export function outProblem(out: string): string | null {
  try {
    lstatSync(out);
    return `--out ${out} exists: it is never overwritten`;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") return `--out ${out} cannot be checked (${(e as Error).message})`;
  }
  const folder = dirname(resolve(out));
  try {
    if (!statSync(folder).isDirectory()) return `--out ${out}: ${folder} is not a folder`;
    accessSync(folder, constants.W_OK);
  } catch (e) {
    return `--out ${out}: its folder ${folder} does not exist or cannot be written (${(e as Error).message})`;
  }
  return null;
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
    const problem = outProblem(a.out);
    if (problem !== null) throw new Error(problem);
  } catch (e) {
    deps.err(`${e instanceof Error ? e.message : String(e)}\n${USAGE}`);
    return 2;
  }

  let outcome: CallOutcome;
  let session: Awaited<ReturnType<McpCallDeps["connect"]>> | undefined;
  try {
    session = await deps.connect();
    outcome = await callOnce(session.client, a.tool, a.args, { engine: a.engine, allowWarnings: a.allowWarnings });
  } catch (e) {
    // What bridge_health said before a call that gave no result is the record of the engine then.
    if (e instanceof CallFailedError) deps.err(`## bridge_health\n${e.health}\n`);
    deps.err(e instanceof Error ? e.message : String(e));
    return 1;
  } finally {
    await session?.close().catch(() => {});
  }

  // Printed before it is filed: a write that fails must not lose the one read.
  const text = report(a.tool, outcome);
  deps.out(text);
  try {
    writeFileSync(a.out, text, { flag: "wx" });
  } catch (e) {
    const called = outcome.result === null ? "the tool was not called" : "the call was made: do not repeat it";
    deps.err(`the result above was not written to ${a.out} (${e instanceof Error ? e.message : String(e)}); ${called}`);
    // 5 means only "the call was made, the file is missing" (ruling P6-R10): a blocked call is 3.
    return outcome.blockedBy.length > 0 ? 3 : 5;
  }
  if (outcome.blockedBy.length > 0) return 3;
  if (outcome.isError) return 1;
  if (a.mustPass && outcome.result !== null) {
    if (outcome.result.trim() === "") {
      deps.err("the call was made and its answer is empty (--must-pass): nothing was read. Do not repeat it.");
      return 4;
    }
    const failed = failedItems(outcome.result);
    if (failed.length > 0) {
      deps.err(`the call was made and an item failed (--must-pass): ${failed.map((l) => l.trim()).join("; ")}. Do not repeat it.`);
      return 4;
    }
  }
  return 0;
}

startScript(import.meta, "mcp-call.ts", main);
