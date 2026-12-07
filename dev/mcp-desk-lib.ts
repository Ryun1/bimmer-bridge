/**
 * A list of tool calls through an MCP server, on a replay build only (plan 5, task 18). The CLI
 * is mcp-desk.ts. bridge_health is called first; nothing else is called unless it shows the
 * replay warning. Then each call once, in order, never repeated (the server tells a model to
 * repeat ediabas_sweep and ediabas_census "until done": this tool does not); a call that throws
 * stops the rest, which are recorded as skipped. The server start, the text of a result and the
 * per-call timeout are mcp-call-lib.ts's (trip E's one-call tool).
 */
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { REPLAY_WARNING } from "../mac-mcp/src/format.ts";
import { CALL_TIMEOUT_MS, textOf } from "./mcp-call-lib.ts";

export const HEALTH_TOOL = "bridge_health";

export interface Call {
  tool: string;
  args: Record<string, unknown>;
}

export interface CallRecord {
  tool: string;
  /** The tool's text; null when it was not called or gave no result. */
  text: string | null;
  isError: boolean;
  /** Why it was not called. */
  skipped?: string;
  /** Why a call that was made gave no result (it threw: a timeout, a lost server, a JSON-RPC error). */
  error?: string;
}

interface ToolResult {
  content?: unknown;
  isError?: unknown;
}

/**
 * True when a bridge_health text has a line that starts, at its first character, with the replay
 * warning (mac-mcp/src/format.ts, the cable line of a replay build). The words inside another line
 * (an engine's own field, a path, a holder line) do not count.
 */
export function isReplayHealth(text: string): boolean {
  return text.split("\n").some((line) => line.startsWith(REPLAY_WARNING));
}

/**
 * bridge_health first; nothing else is called unless it shows the replay warning. Then each call
 * once, in order; a call that throws stops the rest. A server without bridge_health or without a
 * tool of the list is refused before any call (thrown). The first record is bridge_health's.
 */
export async function runCalls(client: Pick<Client, "listTools" | "callTool">, calls: readonly Call[]): Promise<CallRecord[]> {
  const names = new Set((await client.listTools()).tools.map((t) => t.name));
  for (const name of [HEALTH_TOOL, ...calls.map((c) => c.tool)]) {
    if (!names.has(name)) throw new Error(`the server has no tool ${name}: nothing was called`);
  }

  const h = (await client.callTool({ name: HEALTH_TOOL, arguments: {} })) as ToolResult;
  const health = textOf(h);
  const records: CallRecord[] = [{ tool: HEALTH_TOOL, text: health, isError: h.isError === true }];
  let stop: string | null = null;
  if (h.isError === true) stop = `${HEALTH_TOOL} answered an error`;
  else if (!isReplayHealth(health)) stop = `${HEALTH_TOOL} did not show the replay warning ("${REPLAY_WARNING}" at the start of a line)`;

  for (const c of calls) {
    if (stop !== null) {
      records.push({ tool: c.tool, text: null, isError: false, skipped: stop });
      continue;
    }
    try {
      const r = (await client.callTool({ name: c.tool, arguments: c.args }, undefined, { timeout: CALL_TIMEOUT_MS })) as ToolResult;
      records.push({ tool: c.tool, text: textOf(r), isError: r.isError === true });
    } catch (e) {
      const why = e instanceof Error ? e.message : String(e);
      records.push({ tool: c.tool, text: null, isError: true, error: why });
      stop = `call ${records.length - 1} (${c.tool}) gave no result: ${why}`;
    }
  }
  return records;
}
