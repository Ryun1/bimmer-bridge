// A cut copy of part of this file is watch/server/src/server.ts (docs/development.md): a change to the shared part is made in both.
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { AuditSink } from "./audit.js";
import { callScope, newCallState, type CallState, type FrameTally } from "./callState.js";
import { BridgeError, errorText, toBridgeError } from "./errors.js";
import { REPLAY_NOTICE } from "./format.js";
import { TEXT_BUDGET, fitText } from "./textBudget.js";

export type ToolOutput = string | { text: string; image: { data: string; mimeType: string } };

/** What the audit line records about an ediabas_* call. */
export interface AuditInfo {
  ecu?: string | undefined;
  job?: string | undefined;
}

/** What the pipeline needs to know of a tool (toolDef.ts gives it from the definition). */
export interface CallShape {
  name: string;
  /** The closing line of a result cut to the text budget: how to narrow this tool's call. */
  narrow?: string | undefined;
  /**
   * The place a call of this tool holds while it runs: a second call that needs the same place
   * (Claude Desktop gave up waiting and called again) is refused before anything, a health request
   * included, is sent. Undefined: any number at once.
   */
  exclusive?: string | undefined;
  /** The result ends with the car-session line. */
  sessionLine?: boolean | undefined;
}

export interface PipelineDeps {
  audit: AuditSink;
  log: (message: string) => void;
  /** The car-session line; null when no session is running. */
  sessionLine: () => string | null;
}

/** Runs one tool call: its call state, the one-call rule, the text budget, the error text and the audit line. */
export type RunCall = (tool: CallShape, body: (call: CallState) => Promise<ToolOutput>, info?: AuditInfo, signal?: AbortSignal) => Promise<CallToolResult>;

const DEFAULT_HINT = "Ask for less.";

/** The refusal of a second call for a place (CallShape.exclusive) `running` holds. */
function toolBusy(running: string): BridgeError {
  return new BridgeError(
    "ediabas_busy",
    `Another ${running} call is still running on this Mac; nothing was sent for this one. Wait for the other call's answer, then ask again once if the result is still needed.`,
  );
}

/**
 * The audit line's frames=, framesSha= and framesFailed= for a tally: nothing when no record was
 * judged; frames=? alone when one could not be read (its count is not known).
 */
function frameFields(t: FrameTally): { frames?: number | "?"; framesSha?: string; framesFailed?: number } {
  if (t.unreadable > 0) return { frames: "?" };
  if (t.records === 0) return {};
  return {
    frames: t.frames,
    ...(t.frames > 0 ? { framesSha: t.hash.digest("hex").slice(0, 12) } : {}),
    ...(t.failed > 0 ? { framesFailed: t.failed } : {}),
  };
}

export function createPipeline(d: PipelineDeps): RunCall {
  /** The places held now, each with the tool that holds it. */
  const running = new Map<string, string>();

  return async (tool, body, info, signal) => {
    const started = performance.now();
    let outcome = "ok";
    let rule: string | undefined;
    let result: CallToolResult;
    let footer: string | null = null;
    const call = newCallState(signal);
    /** The place this call holds until it ends; null when it needs none, or another call has it. */
    let held: string | null = null;
    // The car-session line is added after the cut, so it is always the last line. The approvals
    // notice goes first, except on an error: the model keys on an error's leading [code], so there
    // the notice follows the error text.
    const fit = (text: string, isError = false) => {
      const notice = call.notices.length > 0 ? call.notices.join("\n") : null;
      // Each notice is capped (approvalWatch NOTICE_MAX), so this stays well above 0; the floor is a backstop.
      const budget = Math.max(0, TEXT_BUDGET - (footer ? footer.length + 2 : 0) - (notice ? notice.length + 2 : 0));
      const t = fitText(text, tool.narrow ?? DEFAULT_HINT, budget);
      return (isError ? [t, notice, footer] : [notice, t, footer]).filter((x) => x !== null).join("\n\n");
    };
    try {
      if (tool.exclusive !== undefined) {
        const holder = running.get(tool.exclusive);
        if (holder !== undefined) throw toolBusy(holder);
        running.set(tool.exclusive, tool.name);
        held = tool.exclusive;
      }
      const out = await callScope.run(call, () => body(call));
      // A cancelled call that still answered (the loops stop between requests) is audited as cancelled.
      outcome = call.finalCode ?? (signal?.aborted === true ? "cancelled" : "ok");
      if (tool.sessionLine) footer = d.sessionLine();
      if (typeof out === "string") {
        result = { content: [{ type: "text", text: fit(out) }] };
      } else {
        result = {
          content: [
            { type: "image", data: out.image.data, mimeType: out.image.mimeType },
            { type: "text", text: fit(out.text) },
          ],
        };
      }
    } catch (e) {
      const err = toBridgeError(e);
      outcome = err.code;
      rule = err.rule;
      if (err.code === "internal_error") d.log(`${tool.name}: ${err.message}`);
      if (tool.sessionLine) footer = d.sessionLine();
      result = { isError: true, content: [{ type: "text", text: fit(errorText(err.code, err.message), true) }] };
    } finally {
      if (held !== null) running.delete(held);
    }
    try {
      await d.audit.record({ time: new Date(), tool: tool.name, outcome, durationMs: performance.now() - started, ...info, rule, ...frameFields(call.tally), approvalsChanged: call.notices.some((n) => n !== REPLAY_NOTICE) });
    } catch (e) {
      d.log(`warning: audit failed: ${e instanceof Error ? e.message : String(e)}`);
    }
    return result;
  };
}
