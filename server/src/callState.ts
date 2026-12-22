import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, type Hash } from "node:crypto";

/** One tool call's tally of the frames the second check was shown (the audit line's frames= and framesSha=). */
export interface FrameTally {
  /** Records read; records it could not read. */
  records: number;
  unreadable: number;
  /** Frames listed as sent (hashed), and as failed or cancelled. */
  frames: number;
  failed: number;
  hash: Hash;
}

/**
 * One tool call, whole: the one cancel signal, the one notice list and the one "final error seen",
 * for its handler's context (toolDef.ts), its CarCall and the engine's hooks alike. Made by the
 * pipeline (callPipeline.ts) and gone with the call.
 */
export interface CallState {
  /**
   * What the call's health checks announced (the approvals watch, a replay engine), each once, in
   * order: first in a result, after the text of an error. Only added to (`announce`): the watch
   * reports a change once, so a later check of the same call must not clear it.
   */
  readonly notices: string[];
  /** The MCP client's cancel of this call; undefined for a tool that sends nothing to the car. */
  readonly signal: AbortSignal | undefined;
  /**
   * The first final-class code a request of the call ended with (carLoop.ts FINAL_CODES), else
   * null. CarCall sets it and sends nothing after it; it is the audit outcome of a call whose
   * answer is not an error.
   */
  finalCode: string | null;
  /** A job line of this call has been written. */
  sentAny: boolean;
  /** sentChecker adds to it. */
  readonly tally: FrameTally;
}

export function newCallState(signal?: AbortSignal): CallState {
  return { notices: [], signal, finalCode: null, sentAny: false, tally: { records: 0, unreadable: 0, frames: 0, failed: 0, hash: createHash("sha256") } };
}

/** Adds a notice to the call's result, unless the call has it already. */
export function announce(call: CallState, notice: string | null): void {
  if (notice !== null && !call.notices.includes(notice)) call.notices.push(notice);
}

/** The tool call whose request is being written or answered: the engine's hooks (engineHealth.ts) are not handed it. */
export const callScope = new AsyncLocalStorage<CallState>();
