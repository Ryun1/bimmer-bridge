/**
 * One tool call through an MCP client, after the health tool (trip E, task 3). The CLI is
 * mcp-call.ts. No retry anywhere: the health tool is called once, the tool at most once, and
 * whatever comes back (a result, an error result, a timeout, a lost connection) is final.
 */
import { join } from "node:path";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type { StdioServerParameters } from "@modelcontextprotocol/sdk/client/stdio.js";

/** How long the one tool call is given (a fault read through the engine takes seconds). */
export const CALL_TIMEOUT_MS = 120_000;

export interface CallOutcome {
  /** The health tool's text. */
  health: string;
  /**
   * What blocked the call: the health lines that start with WARNING and with none of the allowed
   * texts, and a line saying the health does not name exactly the engine asked for (with what it
   * does name); or the first line of a health that answered an error. When there are any, the
   * tool was not called.
   */
  blockedBy: string[];
  /** The tool's text; null when it was not called. */
  result: string | null;
  isError: boolean;
}

/** A tool result as the client returns it, before its fields are checked (mcp-desk-lib.ts uses it too). */
export interface ToolResult {
  content?: unknown;
  isError?: unknown;
}

/** The text items of a tool result, one per line (mcp-desk-lib.ts uses it too). */
export function textOf(r: ToolResult): string {
  if (!Array.isArray(r.content)) return "";
  return r.content
    .filter((c): c is { type: "text"; text: string } => typeof c === "object" && c !== null && c.type === "text" && typeof c.text === "string")
    .map((c) => c.text)
    .join("\n");
}

/**
 * Why an --allow-warning text is refused, or null when it names a warning: it starts with
 * "WARNING:" and has a word after it (ruling P6-R7). A shorter one would lift every block.
 */
export function allowanceProblem(text: string): string | null {
  return /^WARNING:\s*\S/.test(text) ? null : `--allow-warning "${text}" names no warning: it must start with "WARNING:" and a word after it`;
}

/** Why an --engine name is refused, or null: one name, not empty, with no white space (ruling P6-R10). */
export function engineNameProblem(engine: string): string | null {
  return /^\S+$/.test(engine) ? null : `--engine "${engine}" is not an engine name: one word with no white space, e.g. ediabasd-zig`;
}

/**
 * Why bridge_health does not name exactly `engine`, or null when it does (ruling P6-R10): exactly
 * one line, after leading white space, starts with "Engine:" in any letter case, and it starts
 * `Engine: <engine> ` exactly. The server prints `Engine: NAME VERSION, libkline …`
 * (server/src/format.ts, formatBridgeHealth). Another engine, two Engine lines or none block.
 */
export function engineProblem(health: string, engine: string): string | null {
  const lines = health
    .split("\n")
    .map((l) => l.trimStart())
    .filter((l) => /^engine:/i.test(l));
  if (lines.length === 0) return `bridge_health names no engine (no "Engine:" line); --engine ${engine} was asked for`;
  if (lines.length > 1) return `bridge_health names ${lines.length} engines (${lines.join("; ")}); --engine ${engine} was asked for`;
  if (!lines[0]!.startsWith(`Engine: ${engine} `)) return `bridge_health's engine is not ${engine}: ${lines[0]}`;
  return null;
}

/**
 * Lines that block the call, failing closed on anything health does not plainly say is fine:
 * - a health that answered an error, with its first line (ruling P6-F6);
 * - a health with no text, or only blank lines (ruling P6-R7);
 * - a line that, after leading white space, starts with WARNING in any letter case (P6-R7),
 *   unless it starts with one of `allowWarnings`, compared exactly (ruling P6-F7: the start of
 *   the line, never a word inside it);
 * - a health that does not name exactly `engine` (engineProblem, ruling P6-R10), after the warnings.
 */
export function blockingLines(health: string, healthIsError: boolean, allowWarnings: string[], engine: string): string[] {
  if (healthIsError) return [health.split("\n")[0] || "bridge_health answered an error with no text"];
  if (health.trim() === "") return ["bridge_health said nothing"];
  const lines = health.split("\n").filter((line) => {
    const t = line.trimStart();
    return /^warning/i.test(t) && !allowWarnings.some((a) => t.startsWith(a));
  });
  const wrongEngine = engineProblem(health, engine);
  return wrongEngine === null ? lines : [...lines, wrongEngine];
}

/**
 * Tools whose answer writes each item as a line that is not indented: ediabas_vehicle_status, one
 * reading per line, `<label>: error: …` for one that failed (server/src/formatEdiabas.ts,
 * formatVehicle; trip F, open point 8).
 */
export const UNINDENTED_ITEM_TOOLS: ReadonlySet<string> = new Set(["ediabas_vehicle_status"]);

/**
 * The lines of a tool's answer where the server says an item did not read (ruling P6-R10): an
 * EDIABAS tool answers a failed item inside a result that is not an error, as an indented
 * `<label>: error: …` line (`[code] message`, or the text that stood in for the item), or
 * from a 0.17.0 server `<label>: no result returned` (server/src/formatEdiabas.ts, itemSection). For a tool in
 * UNINDENTED_ITEM_TOOLS the same line counts without its indent too; for every other tool only
 * the indented line does, as before.
 */
export function failedItems(text: string, tool?: string): string[] {
  const unindented = tool !== undefined && UNINDENTED_ITEM_TOOLS.has(tool);
  const pattern = unindented ? /^\s*[^\s:][^:]*: (error: |no result returned$)/ : /^\s+[^\s:][^:]*: (error: |no result returned$)/;
  return text.split("\n").filter((line) => pattern.test(line));
}

/** The one tool call gave no result; `health` is what bridge_health said before it. */
export class CallFailedError extends Error {
  health: string;
  constructor(message: string, health: string) {
    super(message);
    this.name = "CallFailedError";
    this.health = health;
  }
}

export async function callOnce(
  client: Pick<Client, "listTools" | "callTool">,
  tool: string,
  args: Record<string, unknown>,
  opts: { engine: string; healthTool?: string; allowWarnings?: string[] },
): Promise<CallOutcome> {
  const healthTool = opts.healthTool ?? "bridge_health";
  const allowWarnings = opts.allowWarnings ?? [];
  const nameProblem = engineNameProblem(opts.engine);
  if (nameProblem !== null) throw new Error(nameProblem);
  for (const a of allowWarnings) {
    const problem = allowanceProblem(a);
    if (problem !== null) throw new Error(problem);
  }
  const names = new Set((await client.listTools()).tools.map((t) => t.name));
  for (const name of [healthTool, tool]) {
    if (!names.has(name)) throw new Error(`the server has no tool ${name}`);
  }

  const h = (await client.callTool({ name: healthTool, arguments: {} })) as ToolResult;
  const health = textOf(h);
  const blockedBy = blockingLines(health, h.isError === true, allowWarnings, opts.engine);
  if (blockedBy.length > 0) return { health, blockedBy, result: null, isError: false };

  let r: ToolResult;
  try {
    r = (await client.callTool({ name: tool, arguments: args }, undefined, { timeout: CALL_TIMEOUT_MS })) as ToolResult;
  } catch (e) {
    const why = e instanceof Error ? e.message : String(e);
    throw new CallFailedError(
      `${tool} was called once and gave no result (${why}); the read may have reached the car: do not repeat it. It was not called again`,
      health,
    );
  }
  return { health, blockedBy: [], result: textOf(r), isError: r.isError === true };
}

/**
 * How the CLI starts the server: this checkout's built MCP server (server/dist) with this Node, given the
 * caller's whole environment (ruling P6-F5: without `env` the SDK passes only HOME, LOGNAME,
 * PATH, SHELL, TERM and USER, and the backend and engine the caller chose would be lost).
 */
export function serverParams(env: Record<string, string | undefined>, repo: string, node: string): StdioServerParameters {
  const whole: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) if (v !== undefined) whole[k] = v;
  return { command: node, args: [join(repo, "server", "dist", "index.js")], env: whole, stderr: "inherit" };
}
