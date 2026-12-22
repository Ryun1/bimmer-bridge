import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import type { z } from "zod";
import type { SgbdFiles } from "./backend.js";
import type { AuditInfo, CallShape, RunCall, ToolOutput } from "./callPipeline.js";
import type { CallState } from "./callState.js";
import type { CarCall } from "./carCall.js";

/**
 * A tool as data. `reach` says how far it goes, and everything that follows from that is derived
 * here, not remembered by the tool: its annotations, the engine's health check, the one-call rule,
 * the car-session line, and what its handler is given.
 *
 * - `local`: this Mac's own files (and, for bridge_health and the log tools, the engine's health
 *   answer). Its handler is given nothing that reaches the engine's requests.
 * - `engine`: reads SGBD files through the engine; nothing goes to the car. `check` runs first (the
 *   policy's rules on the names: a refusal never leaves the Mac), then the health check.
 * - `car`: sends jobs, and only through its CarCall, which makes the checks itself.
 */
type Args<S extends z.ZodRawShape> = z.infer<z.ZodObject<S>>;

interface Common<S extends z.ZodRawShape> {
  name: string;
  title: string;
  description: string;
  /** The arguments; none: a tool without any. */
  input?: S;
  /** The closing line of a result cut to the text budget: how to narrow the call. */
  narrow?: string;
  /** What the audit line says of the call besides its name. */
  audit?(a: Args<S>): AuditInfo;
}

export interface LocalTool<S extends z.ZodRawShape> extends Common<S> {
  reach: "local";
  /** It changes a file of the owner's on this Mac (the car log), so it is not a read-only tool; nothing is sent. */
  writes?: true;
  run(a: Args<S>, c: LocalCtx): Promise<ToolOutput>;
}
export interface EngineTool<S extends z.ZodRawShape> extends Common<S> {
  reach: "engine";
  /** The refusals that need no engine, before its health is asked. */
  check(a: Args<S>): void;
  run(a: Args<S>, c: EngineCtx): Promise<ToolOutput>;
}
export interface CarTool<S extends z.ZodRawShape> extends Common<S> {
  reach: "car";
  /** The place a call holds while it runs (CallShape.exclusive), when tools share one; default the tool's own. */
  exclusive?: string;
  run(a: Args<S>, c: CarCtx): Promise<ToolOutput>;
}
export type ToolDef<S extends z.ZodRawShape> = LocalTool<S> | EngineTool<S> | CarTool<S>;

export interface LocalCtx {
  /** The call, for the engine's own health answer (engineGuard.ts observe); it reaches nothing. */
  readonly call: Readonly<CallState>;
}
export interface EngineCtx extends LocalCtx {
  readonly files: SgbdFiles;
}
export interface CarCtx extends EngineCtx {
  readonly car: CarCall;
  /** The MCP client's cancel of this call. */
  readonly signal: AbortSignal | undefined;
}

/** A tool whatever its arguments, as the server registers it. */
export type Tool = ToolDef<any>;

/** Checks a definition's handler against its own arguments, then forgets their types. */
export const tool = <S extends z.ZodRawShape>(def: ToolDef<S>): Tool => def;

export const READ_ONLY: ToolAnnotations = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };

/**
 * A tool that sends jobs to the car is not idempotent, so an MCP client does not send one again by
 * itself (a second call queues behind the first and runs every job again).
 */
function annotationsOf(t: Tool): ToolAnnotations {
  if (t.reach === "car") return { ...READ_ONLY, idempotentHint: false };
  if (t.reach === "local" && t.writes) return { ...READ_ONLY, readOnlyHint: false, idempotentHint: false };
  return READ_ONLY;
}

export interface ToolRuntime {
  run: RunCall;
  files: SgbdFiles;
  /** The health check before an `engine` tool's handler. */
  fileHealth: (call: CallState) => Promise<void>;
  carCall: (call: CallState) => CarCall;
}

export function registerTool(server: McpServer, t: Tool, rt: ToolRuntime): void {
  const shape: CallShape = { name: t.name, narrow: t.narrow, ...(t.reach === "car" ? { exclusive: t.exclusive ?? t.name, sessionLine: true } : {}) };
  const go = (a: Record<string, unknown>, signal: AbortSignal) =>
    rt.run(
      shape,
      async (call) => {
        switch (t.reach) {
          case "local":
            return t.run(a, { call });
          case "engine":
            t.check(a);
            await rt.fileHealth(call);
            return t.run(a, { call, files: rt.files });
          case "car":
            return t.run(a, { call, files: rt.files, car: rt.carCall(call), signal: call.signal });
        }
      },
      t.audit?.(a),
      // Only a car tool stops at a cancel: the others have nothing to hold back.
      t.reach === "car" ? signal : undefined,
    );
  const config = { title: t.title, description: t.description, annotations: { title: t.title, ...annotationsOf(t) } };
  if (t.input === undefined) server.registerTool(t.name, config, (extra) => go({}, extra.signal));
  else server.registerTool(t.name, { ...config, inputSchema: t.input as z.ZodRawShape }, (a, extra) => go(a, extra.signal));
}
