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
   * texts, or the first line of a health that answered an error. When there are any, the tool
   * was not called.
   */
  blockedBy: string[];
  /** The tool's text; null when it was not called. */
  result: string | null;
  isError: boolean;
}

interface ToolResult {
  content?: unknown;
  isError?: unknown;
}

/** The text items of a tool result, one per line. */
function textOf(r: ToolResult): string {
  if (!Array.isArray(r.content)) return "";
  return r.content
    .filter((c): c is { type: "text"; text: string } => typeof c === "object" && c !== null && c.type === "text" && typeof c.text === "string")
    .map((c) => c.text)
    .join("\n");
}

/**
 * Lines that block the call. A WARNING line (leading spaces ignored) blocks unless it starts with
 * one of `allowWarnings` (ruling P6-F7: the start of the line, never a word inside it). A health
 * that answered an error blocks with its first line (ruling P6-F6).
 */
export function blockingLines(health: string, healthIsError: boolean, allowWarnings: string[]): string[] {
  if (healthIsError) return [health.split("\n")[0] || "bridge_health answered an error with no text"];
  return health.split("\n").filter((line) => {
    const t = line.trimStart();
    return t.startsWith("WARNING") && !allowWarnings.some((a) => a !== "" && t.startsWith(a));
  });
}

export async function callOnce(
  client: Pick<Client, "listTools" | "callTool">,
  tool: string,
  args: Record<string, unknown>,
  opts: { healthTool?: string; allowWarnings?: string[] } = {},
): Promise<CallOutcome> {
  const healthTool = opts.healthTool ?? "bridge_health";
  const names = new Set((await client.listTools()).tools.map((t) => t.name));
  for (const name of [healthTool, tool]) {
    if (!names.has(name)) throw new Error(`the server has no tool ${name}`);
  }

  const h = (await client.callTool({ name: healthTool, arguments: {} })) as ToolResult;
  const health = textOf(h);
  const blockedBy = blockingLines(health, h.isError === true, opts.allowWarnings ?? []);
  if (blockedBy.length > 0) return { health, blockedBy, result: null, isError: false };

  let r: ToolResult;
  try {
    r = (await client.callTool({ name: tool, arguments: args }, undefined, { timeout: CALL_TIMEOUT_MS })) as ToolResult;
  } catch (e) {
    const why = e instanceof Error ? e.message : String(e);
    throw new Error(`${tool} was called once and gave no result (${why}); it was not called again`);
  }
  return { health, blockedBy: [], result: textOf(r), isError: r.isError === true };
}

/**
 * How the CLI starts the server: this checkout's built mac-mcp with this Node, given the
 * caller's whole environment (ruling P6-F5: without `env` the SDK passes only HOME, LOGNAME,
 * PATH, SHELL, TERM and USER, and the backend and engine the caller chose would be lost).
 */
export function serverParams(env: Record<string, string | undefined>, repo: string, node: string): StdioServerParameters {
  const whole: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) if (v !== undefined) whole[k] = v;
  return { command: node, args: [join(repo, "mac-mcp", "dist", "index.js")], env: whole, stderr: "inherit" };
}
