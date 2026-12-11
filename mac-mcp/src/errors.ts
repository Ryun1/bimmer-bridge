// A cut copy of part of this file is vm-watch/src/errors.ts (docs/development.md): a change to the shared part is made in both.
/**
 * Typed errors and the user-facing messages for them. Every message here is shown to the
 * user (through Claude) as the text of a failed tool call, so each says what to do.
 */

import type { Backend } from "./config.js";
import type { OlderSide } from "./versions.js";
import { hostPort } from "./vmAddress.js";

export const TOKEN_FIX =
  "Hand the VM's token to this Mac again: in the repo run python3 dev/serve.py --accept-token and paste the Install line it prints " +
  "into an Administrator Windows PowerShell in the VM (the installer never shows the token). Or set EDIABAS_AGENT_TOKEN in the server's environment.";

export const MESSAGES = {
  vmNotRunning: (vmName: string) => `The VM does not appear to be running. Start the '${vmName}' VM in UTM and log in.`,
  agentNotAnswering:
    "The VM is up but the agent is not answering. Log in to Windows (the agent starts at log-on), or re-run the installer.",
  unauthorized: "The agent rejected the token. The Keychain token does not match the VM's.",
  // With EDIABAS_AGENT_URL set the Keychain is never read (token.ts), so it cannot be to blame.
  unauthorizedOverride:
    "The agent at EDIABAS_AGENT_URL rejected the token. With EDIABAS_AGENT_URL set, the token comes from EDIABAS_AGENT_TOKEN " +
    "(the Keychain is never used for an address set by hand), and it does not match that agent's. " +
    "Set EDIABAS_AGENT_TOKEN to the token of the agent at that address, or unset EDIABAS_AGENT_URL to use the VM.",
  forbidden: "The agent refused this Mac's address (firewall or gateway check).",
  localNetworkBlocked:
    "This Mac could not reach the VM's address even though UTM's network is up. macOS may be blocking it: open System Settings > Privacy & Security > Local Network and allow 'node' (or answer the 'node would like to find devices on your local network' prompt with Allow), then ask again. If that is already allowed, the VM may still be starting: log in to Windows and try again.",
  noToken: `No agent token found. ${TOKEN_FIX}`,
  ediabasRequestLost:
    "The connection to the VM agent broke or timed out after this EDIABAS request may already have reached it, so the job may have run in the VM. " +
    "It was not sent again. Run vm_health to see whether the agent is still up; ask again only if the result is still needed.",
  engineRequestLost:
    "The native engine (ediabasd) exited or stopped answering after this request reached it, so the job may have run on the car. " +
    "It was not sent again. Run bridge_health to see the engine and cable; ask again only if the result is still needed.",
  ediabasBusy:
    "Another EDIABAS request is still running; this one was not sent. Wait for the other call's answer, then ask again once if the result is still needed.",
} as const;

/**
 * Codes this server produces itself. Agent errors use the agent's own `error.code`. Each is
 * listed in docs/tools.md "Errors" (test/errorCodesDoc.test.ts checks).
 */
export const LOCAL_ERROR_CODES = [
  "vm_not_running",
  "agent_not_answering",
  "ediabas_request_lost",
  "ediabas_busy",
  "engine_unavailable",
  "local_network_blocked",
  "unauthorized",
  "forbidden",
  "no_token",
  "wrong_service",
  "bad_response",
  "config_error",
  "invalid_arguments",
  "agent_outdated",
  "policy_unavailable",
  "policy_mismatch",
  "gate_mismatch",
  "variant_changed",
  "job_not_allowed",
  "job_would_latch",
  // On native, also this Mac's own refusal while the bridge is latched (macLatch.ts).
  "frame_refused",
  // On native, also this Mac's own check of what the engine says it sent (sentCheck.ts).
  "telegram_not_allowed",
  "telegram_check_unavailable",
  "internal_error",
] as const;

export type LocalErrorCode = (typeof LOCAL_ERROR_CODES)[number];

export class BridgeError extends Error {
  override readonly name = "BridgeError";
  /** Short machine-readable code; also the audit outcome. */
  readonly code: string;
  /** For a policy refusal: the rule that refused it (goes to the audit log). */
  rule: string | undefined;
  /** For an agent error: the agent's `details`, as sent (callers read what they need). */
  details: unknown;

  constructor(code: LocalErrorCode | string, message: string) {
    super(message);
    this.code = code;
  }
}

export function vmNotRunning(vmName: string, detail?: string): BridgeError {
  return new BridgeError("vm_not_running", MESSAGES.vmNotRunning(vmName) + (detail ? ` (${detail})` : ""));
}

export function agentNotAnswering(): BridgeError {
  return new BridgeError("agent_not_answering", MESSAGES.agentNotAnswering);
}

/** The agent's job policy file differs byte for byte from this Mac's. Nothing was sent to /ediabas/*. */
export function policyMismatch(agentSha256: string, macSha256: string, side: OlderSide = "unknown"): BridgeError {
  return new BridgeError(
    "policy_mismatch",
    `The agent's job policy (sha256 ${cleanText(agentSha256.slice(0, 12), 40)}) differs from this Mac's (${macSha256.slice(0, 12)}). ` +
      `They must carry the same policy/policy.json. ${updateHint(side)}`,
  );
}

/**
 * Native: the engine's job policy file differs from this Mac's. There is no VM agent to update:
 * the engine embeds the policy when it is built. Nothing was sent.
 */
export function enginePolicyMismatch(engine: string, engineSha256: string, macSha256: string): BridgeError {
  return new BridgeError(
    "policy_mismatch",
    `The engine's (${cleanText(engine, 40)}) job policy (sha256 ${cleanText(engineSha256.slice(0, 12), 40)}) differs from this Mac's (${macSha256.slice(0, 12)}). Nothing was sent. ` +
      "They must carry the same policy/policy.json: run dev/update-mac.sh (it rebuilds ediabasd) and restart Claude (Cmd+Q).",
  );
}

/**
 * Native: the engine's frame gate (libkline) is not built from this Mac's policy/telegrams.json,
 * or does not report its list (null), or the Mac could not read its own file (null). Nothing is sent.
 */
export function gateMismatch(engineList: string | null, macList: string | null): BridgeError {
  return new BridgeError(
    "gate_mismatch",
    `The engine's frame gate (list ${engineList ? cleanText(engineList, 40) : "not reported"}) is not built from this Mac's policy/telegrams.json ` +
      `(list ${macList ?? "unreadable"}). Nothing was sent. Run dev/update-mac.sh (it rebuilds ediabasd) and restart Claude. Do not retry.`,
  );
}

/**
 * A request that runs an EDIABAS job failed after it may have reached the agent. With `http`:
 * the address (which proved it is the agent in this call) answered a non-200 without the
 * agent's error shape, so whether the job ran is unknown.
 */
export function ediabasRequestLost(http?: { baseUrl: string; status: number }): BridgeError {
  if (http === undefined) return new BridgeError("ediabas_request_lost", MESSAGES.ediabasRequestLost);
  return new BridgeError(
    "ediabas_request_lost",
    `The agent's address (${hostPort(http.baseUrl)}) answered this EDIABAS request with HTTP ${http.status} but without the agent's error format, ` +
      "so it is not known whether the agent handled it: the job may have run in the VM. It was not sent again. " +
      "Run vm_health to see whether the agent is still up; ask again only if the result is still needed.",
  );
}

/**
 * The native engine exited or stopped answering during a request that runs a job. `latchedHint`,
 * when this Mac latched for it, replaces the "ask again" clause and ends the text.
 */
export function engineRequestLost(latchedHint?: string): BridgeError {
  if (latchedHint === undefined) return new BridgeError("ediabas_request_lost", MESSAGES.engineRequestLost);
  return new BridgeError("ediabas_request_lost", `${MESSAGES.engineRequestLost.replace(/; ask again only if the result is still needed\.$/, ".")} ${latchedHint}`);
}

/**
 * Native, the Mac's second check: a frame the engine says it sent is one this Mac's own telegram
 * rule refuses. `frame` is spaced hex, `concept` four hex digits; `stopped` says the bridge has
 * stopped and how it is cleared (macLatch.ts bridgeStoppedSentence). The result is not returned.
 */
export function sentFrameRefused(frame: string, concept: string, reason: string, stopped: string): BridgeError {
  return new BridgeError(
    "telegram_not_allowed",
    `This Mac's own telegram check refused a frame the engine says it sent: ${frame} under concept ${concept} (${cleanText(reason, 40)}). ` +
      `The job may have changed something on the car; its result is not shown. ${stopped} ` +
      "Never retry, and do not look for another job, ECU or tool; tell the user exactly what was refused. Do not run it yourself.",
  );
}

/** Native, the Mac's second check: the engine gave no usable record of what it sent (`why`). Latched as sentFrameRefused. */
export function sentRecordUnusable(why: string, stopped: string): BridgeError {
  return new BridgeError(
    "telegram_check_unavailable",
    `The engine did not say what it sent for this request (${why}), so this Mac could not check it; its result is not shown. ${stopped} ` +
      "Do not retry. Tell the user; only they can clear it. Do not run it yourself.",
  );
}

/** Native, before anything is sent: this Mac's telegram rule did not load, so the second check could not judge a job. Not latched. */
export function telegramRuleUnavailable(loadError: string): BridgeError {
  return new BridgeError(
    "telegram_check_unavailable",
    `This Mac's own telegram rule (policy/telegrams.json) did not load (${cleanText(loadError, 200)}), so it could not check what the engine sends. Nothing was sent. ` +
      "Tell the user: policy/telegrams.json in the Mac server's checkout must be put back as the checkout has it, then restart Claude. Do not retry.",
  );
}

/** Native, before anything is sent: the engine does not report what it sends (health has no `sentLog: 1`). */
export function engineWithoutSentLog(engine: string, version: string): BridgeError {
  return configError(
    `This engine (${cleanText(engine, 40)} ${cleanText(version, 40)}) does not report what it sends, so this Mac cannot check it. Nothing was sent. ` +
      "Tell the user to update the engine (dev/update-mac.sh) and restart Claude.",
  );
}

/** What engine_unavailable tells the user to check, for the job engine (ediabasdPath). */
export const ENGINE_UNAVAILABLE_HINT =
  "Run dev/update-mac.sh (it builds ediabasd), or check ediabasdPath in config.local.json (or EDIABASD_PATH); to go back to the .NET reference engine, ediabasdPath names dev/reference-engine.sh;";

/**
 * The native engine could not be started, or failed a request that cannot reach the car; the
 * text says which settings to check (ENGINE_UNAVAILABLE_HINT). `stderrLine` is the child's last
 * line on stderr when it exited before answering (a config error says what was wrong there);
 * without one the text is as it always was.
 */
export function engineUnavailable(binary: string, detail?: string, stderrLine?: string): BridgeError {
  const said = stderrLine ? cleanText(stderrLine, 300) : "";
  return new BridgeError(
    "engine_unavailable",
    `The native engine (ediabasd at ${cleanText(binary, 200)}) is not available${detail ? `: ${cleanText(detail, 300)}` : ""}${said ? ` (its last line on stderr: ${said})` : ""}. ` +
      `Nothing reached the car. ${ENGINE_UNAVAILABLE_HINT} ` +
      "run bridge_health. Do not retry in a loop.",
  );
}

/**
 * The engine binary is not the one dev/update-mac.sh pinned (enginePin.ts), so it was not started.
 * engine_unavailable, as an engine that will not start; the message is the pin check's own text.
 */
export function enginePinMismatch(message: string): BridgeError {
  return new BridgeError("engine_unavailable", cleanText(message, 800));
}

/** A tool's arguments were refused before anything was sent or read; the message says why. */
export function invalidArguments(message: string): BridgeError {
  return new BridgeError("invalid_arguments", message);
}

/** ediabasd answered in a shape this server does not expect. */
export function engineBadResponse(what: string): BridgeError {
  return new BridgeError("bad_response", `The native engine's response to ${what} did not match the expected format. ediabasd and this server may be different versions.`);
}

/**
 * ediabasd answered a request that runs a job (`job`, `jobs`) with ok, but in a form this server
 * cannot read (its schema, or another number of items): the job ran, and its result is lost.
 * ediabas_request_lost, so the model does not repeat it and the sweep and census stop for good
 * (carLoop.ts FINAL_CODES). A request that runs no job keeps engineBadResponse.
 */
export function engineAnswerUnreadable(what: string): BridgeError {
  return new BridgeError(
    "ediabas_request_lost",
    `The native engine answered this request (${what}) in a form this server cannot read, so the job ran on the car (in a batch, perhaps not every job) and its result is lost. ` +
      "ediabasd and this server may be different versions. It was not sent again. Do not repeat it unless the user asks; run bridge_health to see the engine's version.",
  );
}

/**
 * An error ediabasd answered, worded for the native backend: the engine, the cable on this Mac
 * and bridge_health, never the VM. A whole request's error and each item's in a jobs batch.
 */
export function engineError(code: string | undefined, message: string | undefined, details?: unknown, run = false): BridgeError {
  const safeCode = (code ? cleanText(code, 64).replace(/[^A-Za-z0-9_.-]/g, "_") : "") || "engine_error";
  const known = describeAgentError(safeCode, message, details, run, "native");
  // The engine's details, as sent, as agentError keeps the agent's (a group file's reason, for one).
  const e = new BridgeError(safeCode, known ?? `The native engine reported an error: ${safeCode} — ${message ? cleanText(message) : "(no message)"}.`);
  e.details = details;
  if (known) {
    const rule = detailString(details, "rule");
    if (rule) e.rule = cleanText(rule, 80);
  }
  return e;
}

/** A file read's refusal of a group file (.grp): the car decides which SGBD it stands for, so it has no file of its own. */
export function isGroupFile(e: unknown): boolean {
  return e instanceof BridgeError && e.code === "sgbd_unreadable" && detailString(e.details, "reason") === "group_file";
}

/** The reserved EDIABAS error numbers the native engine gives for libkline's reasons (NativeErrorCodes). */
const NATIVE_CODE_MIN = 9001;
const NATIVE_CODE_MAX = 9007;

function describeEngineError(code: string, message: string | undefined, details: unknown): string | null {
  const said = message ? ` The engine said: "${cleanText(message, 200)}".` : "";
  switch (code) {
    case "cable_not_found":
      return (
        "No K+DCAN cable is attached to this Mac. If the Windows VM has it, ask the user to untick it in UTM's USB menu so the Mac gets it back; " +
        "otherwise to plug it in. Run bridge_health to check (it says absent until then). Do not retry until the user says it is connected."
      );
    case "cable_in_use":
      return `Another program on this Mac holds the cable (another ediabasd or kline session).${said} Ask the user to close it, then ask again once. Do not retry in a loop.`;
    case "frame_refused":
      // latched: the bridge was latched before this call, and the engine's message says since when and how to clear it.
      if (detailsObject(details)?.latched === true) {
        return `${engineSaid(message, 'The bridge has stopped: every job is refused until the owner runs "ediabasd unlatch" in a terminal.')} Do not retry. Tell the user; only they can clear it. bridge_health shows the exact command. Do not run it yourself.`;
      }
      return (
        "The cable layer's frame gate refused a telegram that could write to the car or reconfigure the cable. Nothing more was sent, and the bridge has stopped: " +
        'every job is now refused until the owner runs "ediabasd unlatch" in a terminal. Earlier jobs in this request may already have run. ' +
        "Do not look for another job, ECU or tool; tell the user it was refused and what bridge_health shows. Do not run it yourself."
      );
    case "variant_changed":
      return `${engineSaid(message, "The group's variant changed since it was screened, so the job was not run.")} This is not a refusal: run the same call once more.`;
    case "telegram_check_unavailable":
      // On native the engine's own libkline is not the one it was built with (reason gate_mismatch).
      return `${engineSaid(message, "The engine's frame gate is not the one it was built with, so nothing was sent.")} Tell the user to run dev/update-mac.sh (it rebuilds ediabasd) and restart Claude (Cmd+Q); nothing can be read until then.`;
    default:
      return null;
  }
}

/** The engine's own message, cleaned and cut, or `fallback` when it sent none. */
function engineSaid(message: string | undefined, fallback: string): string {
  const said = message ? cleanText(message, 500) : "";
  return said || fallback;
}

/** The end of a batch item's variant_changed on native: the call's other items ran. */
export const VARIANT_CHANGED_ITEM =
  "This is not a refusal. The call's other jobs are not affected and are shown: do not send the whole call again. If this job's result is still needed, ask for it once more on its own (this ECU only).";

/**
 * One jobs item's error text on native (nativeClient runJobs): a whole request's text, except
 * variant_changed, whose other items ran, so re-sending the call would run them twice. The
 * engine's own "run the same call once more" (engine_runner.zig variant_changed_fmt) is taken out.
 */
export function engineItemErrorText(code: string | undefined, message: string | undefined, details?: unknown): string {
  if (code !== "variant_changed") return engineError(code, message, details, true).message;
  const said = message?.replace(/[:.]?\s*run the same call once more\.?/gi, ".");
  return `${engineSaid(said, "The group's variant changed since this job was screened, so it was not run.")} ${VARIANT_CHANGED_ITEM}`;
}

/** An EDIABAS request waited too long behind another one on this Mac and was never sent. */
export function ediabasBusy(): BridgeError {
  return new BridgeError("ediabas_busy", MESSAGES.ediabasBusy);
}

export function localNetworkBlocked(): BridgeError {
  return new BridgeError("local_network_blocked", MESSAGES.localNetworkBlocked);
}

/** `agentUrlOverride`: EDIABAS_AGENT_URL is set, so the token came from EDIABAS_AGENT_TOKEN. */
export function unauthorized(agentUrlOverride = false): BridgeError {
  return new BridgeError("unauthorized", agentUrlOverride ? MESSAGES.unauthorizedOverride : `${MESSAGES.unauthorized} ${TOKEN_FIX}`);
}

export function forbidden(): BridgeError {
  return new BridgeError("forbidden", MESSAGES.forbidden);
}

export function noToken(): BridgeError {
  return new BridgeError("no_token", MESSAGES.noToken);
}

export function wrongService(baseUrl: string): BridgeError {
  return new BridgeError(
    "wrong_service",
    `Something answered at ${hostPort(baseUrl)}, but it is not the bimmer-bridge agent. Check EDIABAS_AGENT_URL.`,
  );
}

/**
 * An address answered `/hello` as the agent but its proof did not match this Mac's token, so the
 * token was not sent there. `agentUrlOverride`: the token came from EDIABAS_AGENT_TOKEN.
 */
export function unprovenAgent(where: string, agentUrlOverride = false): BridgeError {
  const fix = agentUrlOverride
    ? "Either EDIABAS_AGENT_TOKEN is not the token of the agent at EDIABAS_AGENT_URL, or something else answers there. Set the right token, or unset EDIABAS_AGENT_URL to use the VM."
    : `Either the VM's token no longer matches the one on this Mac, or something else answers there. ${TOKEN_FIX}`;
  return new BridgeError("wrong_service", `The address ${where} answered as the bimmer-bridge agent but could not prove it holds this Mac's token, so the token was not sent there. ${fix}`);
}

export function badResponse(what: string): BridgeError {
  return new BridgeError("bad_response", `The agent's response to ${what} did not match the expected format. The agent and this server may be different versions.`);
}

/**
 * The agent answered a request that runs an EDIABAS job (`runsJob`) with 200, but in a form this
 * server cannot read, or with another number of items: it ran in the VM, and its result is lost.
 * ediabas_request_lost, as ediabasRequestLost's other cases.
 */
export function agentAnswerUnreadable(what: string): BridgeError {
  return new BridgeError(
    "ediabas_request_lost",
    `The agent answered this EDIABAS request (${what}) in a form this server cannot read, so it ran in the VM (in a batch, perhaps not every job) and its result is lost. ` +
      "The agent and this server may be different versions. It was not sent again. Do not repeat it unless the user asks; run vm_health to see both versions.",
  );
}

/**
 * The address, which proved it is the agent in this call, answered `what` with a non-200 that
 * is not in the agent's error shape: most likely the agent's web server refused the request
 * before the agent's code ran. For a request that runs no EDIABAS job.
 */
export function unexpectedStatus(what: string, baseUrl: string, status: number): BridgeError {
  return new BridgeError(
    "bad_response",
    `The agent's address (${hostPort(baseUrl)}) answered ${what} with HTTP ${status} but without the agent's error format: ` +
      "the agent's web server may have refused the request before the agent handled it, or another service may answer there now. " +
      "Run vm_health to check the agent; ask again once if the result is still needed.",
  );
}

export function configError(message: string): BridgeError {
  return new BridgeError("config_error", message);
}

/** Remove control characters and cap the length of text that came from the network. */
export function cleanText(s: string, max = 300): string {
  // eslint-disable-next-line no-control-regex
  const t = s.replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ").trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

export function agentError(
  status: number,
  code: string | undefined,
  message: string | undefined,
  details?: unknown,
  run = false,
): BridgeError {
  const safeCode = (code ? cleanText(code, 64).replace(/[^A-Za-z0-9_.-]/g, "_") : "") || `http_${status}`;
  const known = describeAgentError(safeCode, message, details, run);
  if (known) {
    const e = new BridgeError(safeCode, known);
    e.details = details;
    const rule = detailString(details, "rule");
    if (rule) e.rule = cleanText(rule, 80);
    return e;
  }
  const safeMessage = message ? cleanText(message) : "(no message)";
  return new BridgeError(safeCode, `The agent reported an error: ${safeCode} — ${safeMessage} (HTTP ${status}).`);
}

/** How the user restarts the agent, which clears a latch: the task first, Windows if that fails. */
export const RESTART_HINT =
  'in the VM, in Windows PowerShell as administrator: Stop-ScheduledTask "ediabas-bridge agent"; Start-ScheduledTask "ediabas-bridge agent" (or restart Windows in the VM)';

const AGENT_UPDATE =
  "The user needs to install the current agent build in the VM: run the Update line (start `python3 dev/serve.py` in the bimmer-bridge repo on the Mac and paste the Update line it prints into Windows PowerShell run as administrator in the VM; see docs/install.md).";
const MAC_UPDATE =
  "Quit Claude completely (Cmd+Q) and open it again so it starts the current server; if vm_health still shows the old version, run `dev/update-mac.sh` in the bimmer-bridge repo on the Mac first.";

/** What to do about a version difference, naming the side that is older. */
export function updateHint(side: OlderSide): string {
  if (side === "mac") return `The Mac server is the older side. ${MAC_UPDATE}`;
  if (side === "agent") return `The agent in the VM is the older side. ${AGENT_UPDATE}`;
  return `Update whichever side is older: for the Mac server, ${MAC_UPDATE.charAt(0).toLowerCase()}${MAC_UPDATE.slice(1)} For the agent in the VM, ${AGENT_UPDATE.charAt(0).toLowerCase()}${AGENT_UPDATE.slice(1)}`;
}

/** The agent has no such endpoint: it is an older build. */
export function agentOutdated(path: string): BridgeError {
  return new BridgeError(
    "agent_outdated",
    `The agent in the VM does not have this feature yet (it does not know ${cleanText(path, 80)}). ${updateHint("agent")} Do not retry until that is done.`,
  );
}

// ---------------------------------------------------------------------------
// Messages for the agent's error codes (docs/tools.md "Errors"). `details` may be absent
// (older agent) or null, so every field is optional and every message works without it.
// ---------------------------------------------------------------------------

function detailsObject(details: unknown): Record<string, unknown> | null {
  return details !== null && typeof details === "object" && !Array.isArray(details) ? (details as Record<string, unknown>) : null;
}

function detailString(details: unknown, key: string): string | null {
  const v = detailsObject(details)?.[key];
  return typeof v === "string" ? v : typeof v === "number" ? String(v) : null;
}

function detailNumber(details: unknown, key: string): number | null {
  const v = detailsObject(details)?.[key];
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

/** "NVE_65 FS_LESEN" from details, or a fallback. */
function ecuJob(details: unknown, fallback = "the job"): string {
  const ecu = detailString(details, "ecu");
  const job = detailString(details, "job");
  const parts = [ecu, job].filter((p): p is string => !!p).map((p) => cleanText(p, 80));
  return parts.length ? parts.join(" ") : fallback;
}

function processList(details: unknown): string | null {
  const ps = detailsObject(details)?.processes;
  if (!Array.isArray(ps) || ps.length === 0) return null;
  const names = ps.slice(0, 10).map((p) => {
    const o = detailsObject(p);
    const name = typeof o?.name === "string" ? cleanText(o.name, 60) : "?";
    return typeof o?.pid === "number" ? `${name} (pid ${o.pid})` : name;
  });
  return names.join(", ");
}

/**
 * EDIABAS's own name for an error ("IFH-0009"): from the text when it carries one, else from
 * the number. Numbering from EdiabasLib's ErrorCodes (IFH from 10, BIP 60, SYS 90, API 120,
 * NET 150), which matches every code seen at the desk (16 IFH-0006, 28 IFH-0018, 48 IFH-0038,
 * 13 IFH-0003, 100 SYS-0010).
 */
export function ediabasErrorId(n: number | null, text: string | null | undefined): string | null {
  const m = text ? /\b(IFH|BIP|SYS|API|NET)-(\d{4})\b/.exec(text) : null;
  if (m) return `${m[1]}-${m[2]}`;
  if (n === null) return null;
  // Each family runs up to the next one's base; IFH is 50 codes wide (IFH-0000 to IFH-0049).
  const families: [string, number, number][] = [["IFH", 10, 60], ["BIP", 60, 90], ["SYS", 90, 120], ["API", 120, 150], ["NET", 150, 250]];
  for (const [name, from, to] of families) {
    if (n >= from && n < to) return `${name}-${String(n - from).padStart(4, "0")}`;
  }
  return null;
}

/** What ediabas_vehicle_status can and cannot show about the car (rehearsal, 2026-11-22). */
const IGNITION_CHECK =
  "Ask the user whether the ignition is on: ediabas_vehicle_status shows the car is awake only through a configured voltage source " +
  "(its battery and KL30 readings come from the cable).";

/** Codes about the cable, the supply or the ignition rather than one ECU's answer. */
const CABLE_SIDE_CODES = new Set(["IFH-0002", "IFH-0003", "IFH-0006", "IFH-0038", "IFH-0007", "IFH-0015", "IFH-0037", "IFH-0016", "IFH-0032"]);

const ECU_OR_CAR = "Otherwise the ECU did not answer (ignition off, cable not plugged into the car, or that ECU is not fitted). ";

/**
 * Why an EDIABAS error happened and what to check, by EDIABAS's name for it. Codes marked
 * "desk" were seen on this setup; the others take EDIABAS's own meaning of the code, so the
 * advice stays with what the code says.
 */
function ediabasErrorAdvice(id: string | null, backend: Backend): string {
  if (backend === "native") {
    const native = nativeCableAdvice(id);
    if (native !== null) return native;
  }
  switch (id) {
    // Desk, 2026-11-21/22: every real SGBD after the cable was replugged into the Mac.
    case "IFH-0006":
      return (
        "The cable may not be attached to the VM: after it is unplugged and plugged back in, UTM does not hand it back by itself " +
        "(the user ticks it in UTM's USB menu). " + ECU_OR_CAR
      );
    // Desk, 2026-11-22: after the Mac slept, which hands USB devices back to the Mac.
    case "IFH-0038":
      return "The cable may not be attached to the VM: after the Mac sleeps, UTM hands it back to the Mac (the user ticks it in UTM's USB menu). " + ECU_OR_CAR;
    case "IFH-0002":
      return (
        "The cable itself did not answer, so nothing reached the car: check that it is firmly in the car's OBD port (it is powered from there) " +
        "and still ticked for the VM in UTM's USB menu. "
      );
    // Rehearsal, 2026-11-22: every job on E60, CAS, NVE_65 and D_MOTOR, cable in the VM, not in the car.
    case "IFH-0003":
      return (
        "The exchange with the cable failed, which points at the cable before the ECU: at the desk every job on a real SGBD or group file " +
        "gave this with the cable in the VM but not plugged into the car. Check that it is firmly in the car's OBD port and still ticked " +
        "for the VM in UTM's USB menu. If both are fine and the ignition is on, this module may not have answered; say so rather than retrying. "
      );
    case "IFH-0007":
    case "IFH-0015":
    case "IFH-0037":
      return (
        "The cable reports the battery voltage at the OBD port as wrong or low. Ask the user to check that a charger or support unit is on " +
        "and connected; reads on a low battery are unreliable, so stop reading the car until it is. "
      );
    case "IFH-0009":
      return (
        "The cable works but this ECU did not answer: the ignition is off, the module is not fitted, asleep or unpowered (fuse pulled or supply fault), or this SGBD does not match " +
        "the module fitted. Do not try other SGBDs at random; find the right one with ediabas_list_ecus. "
      );
    case "IFH-0010":
      return "The ECU's answer was disturbed: low battery voltage, a loose cable at the OBD port, or another tester on the bus. ";
    case "IFH-0016":
    case "IFH-0032":
      return "The cable sees the ignition (KL15) as off. Ask the user whether the ignition is on; every minute with it on counts toward the car session. ";
    // Desk, 2026-11-21: N62_TUE2, ME9N62_2, GS19D and SZL_60 with the ignition off.
    case "SYS-0010":
      return (
        "The SGBD could not start. Some files need the module to answer even to load or describe (seen at the desk with the ignition off); " +
        "with the ignition on, the module may not be fitted or may not match this file. "
      );
    default:
      return "This often means the ECU did not answer (ignition off, cable not plugged into the car, or that ECU is not fitted). ";
  }
}

/**
 * The cable-side EDIABAS codes on the native backend, where the cable is on this Mac and no VM
 * takes it; null for the codes whose advice names neither backend.
 */
function nativeCableAdvice(id: string | null): string | null {
  switch (id) {
    case "IFH-0006":
    case "IFH-0038":
      return (
        "The cable did not accept the command: check that it is plugged into this Mac and firmly in the car's OBD port, " +
        "and run bridge_health to see whether the engine finds it. " + ECU_OR_CAR
      );
    case "IFH-0002":
      return (
        "The cable itself did not answer, so nothing reached the car: check that it is firmly in the car's OBD port (it is powered from there) " +
        "and plugged into this Mac (bridge_health shows the cable). "
      );
    // 13, and the engines' echo mismatch (9007: IFH-0003 with no cable reason, whose own text
    // this replaces; docs/api.md). Twice at the car the first read after the cable was plugged in
    // gave it with everything in order (a late echo, cause not known): no cause is stated, and
    // the request may have reached the car, so it is not repeated unasked.
    case "IFH-0003":
      return (
        "The exchange with the cable failed: no valid echo of the request came back from the cable in time, or the send itself failed. " +
        "Check that its switch is set to K-line, the ignition is on, and the cable is firmly in the car's OBD port and plugged into this Mac (bridge_health shows the cable). " +
        "The first read after the cable is plugged in can fail this way with everything in order. " +
        "The request may have reached the car: tell the user, and do not repeat it unless the user asks. "
      );
    default:
      return null;
  }
}

/**
 * The user-facing message for a known error code, or null for codes without one, worded for the
 * backend that answered (`native`: the engine, the cable on this Mac, bridge_health). None
 * suggests a way around a refusal.
 */
export function describeAgentError(code: string, message: string | undefined, details: unknown, run = false, backend: Backend = "vm"): string | null {
  const native = backend === "native";
  // The native engine's own codes and reasons (9001-9007): the cable is on the Mac, not in the VM.
  const n = detailNumber(details, "errorCode");
  if (native || (n !== null && n >= NATIVE_CODE_MIN && n <= NATIVE_CODE_MAX)) {
    const own = describeEngineError(code, message, details);
    if (own) return own;
  }
  const who = native ? "engine" : "agent";
  const agentSaid = message ? ` The ${who} said: "${cleanText(message, 200)}".` : "";
  // The telegram check's own account (what was refused, when) is longer than most.
  const longSaid = message ? ` The ${who} said: "${cleanText(message, 500)}".` : "";
  switch (code) {
    // Only the native engine sends this. A whole request's text; nativeClient (and itemErrorText,
    // for an item without its text) words a batch item's itself (engineItemErrorText).
    case "variant_changed":
      return describeEngineError(code, message, details);
    case "job_not_allowed": {
      const rule = detailString(details, "rule");
      return (
        `The ${who} refused ${ecuJob(details)} under its job policy${rule ? ` (rule ${cleanText(rule, 80)})` : ""}. ` +
        "The bridge is read-only; do not look for another job, ECU or tool to do the same thing. Tell the user it was refused."
      );
    }
    case "job_needs_review": {
      // P5-R41, P5-R44: a job the Zig engine's file reader flags (EdiabasLib reads its
      // description otherwise) is refused whatever the agent config approves; the reference never
      // sends the key.
      if (detailsObject(details)?.screenDiffers === true) {
        return (
          `The ${who} did not run ${ecuJob(details)}: its description is written in a form this engine and EdiabasLib read differently, so it cannot be shown to be a read. ` +
          "No approval in reviewedJobs can change that, so do not ask the user to approve it: tell the user it was refused, and do not try to get the same reading another way."
        );
      }
      const description = detailString(details, "description");
      const matchedRaw = detailsObject(details)?.matched;
      const matched = Array.isArray(matchedRaw) ? matchedRaw.filter((m): m is string => typeof m === "string").map((m) => cleanText(m, 40)) : [];
      const why = !description?.trim()
        ? `the job has no description, so the ${who} cannot tell that it only reads`
        : matched.length === 0
          ? // Blank once descriptionScreen.ignore is applied, e.g. only "Jobbeschreibung".
            `its description has nothing in it but a label ("${cleanText(description, 300)}"), so the ${who} cannot tell that it only reads`
          : `its description suggests it may do more than read (matched: ${matched.join(", ")}). Description: "${cleanText(description, 300)}"`;
      return (
        `The ${who} did not run ${ecuJob(details)}: ${why}. ` +
        "The user decides whether this job is safe to run; do not try to get the same reading another way."
      );
    }
    case "cable_in_use": {
      const list = processList(details);
      return (
        `The diagnostic cable is in use${list ? ` by ${list}` : " by a BMW tool in the VM"}. ` +
        "Ask the user to close it, then ask again once. Do not retry in a loop."
      );
    }
    case "ecu_not_found": {
      const ecu = detailString(details, "ecu");
      const folder = native ? "the engine's Ecu folder (bridge_health shows which folder)" : "the VM's EDIABAS Ecu folder";
      return `There is no SGBD or group file${ecu ? ` named ${cleanText(ecu, 80)}` : ""} in ${folder}. Use ediabas_list_ecus to find the right name; never guess names.`;
    }
    case "job_not_found": {
      const ecu = detailString(details, "ecu");
      const job = detailString(details, "job");
      const what = ecu && job ? `${cleanText(ecu, 80)} has no job ${cleanText(job, 80)}.` : "The SGBD has no such job.";
      return `${what} Use ediabas_describe on that ECU to see its jobs; never guess names.`;
    }
    case "table_not_found": {
      const ecu = detailString(details, "ecu");
      const table = detailString(details, "job");
      const what = ecu && table ? `${cleanText(ecu, 80)} has no table ${cleanText(table, 80)}.` : "The SGBD has no such table.";
      return `${what} ediabas_describe with fromFile lists the file's tables; never guess names.`;
    }
    case "sgbd_unreadable": {
      const ecu = detailString(details, "ecu");
      const reason = detailString(details, "reason");
      if (reason === "group_file") {
        // On native only `table` on a group file reaches this: ediabas_describe answers a group through the engine's describe.
        if (native) {
          return (
            `${ecu ? cleanText(ecu, 80) : "That name"} is a group file: the car decides which SGBD it stands for, so it has no tables of its own. ` +
            "Read the table from the SGBD itself (ediabas_describe on the group names the variant, once a job has run on it at the car). Nothing was sent."
          );
        }
        return (
          `${ecu ? cleanText(ecu, 80) : "That name"} is a group file: the car decides which SGBD it stands for, so it cannot be read from the file. ` +
          "Describe the SGBD itself (find it with ediabas_list_ecus), or pass fromFile: false to describe it through EDIABAS, at the car with the module answering. Nothing was sent."
        );
      }
      return `The ${who} could not read ${ecu ? `${cleanText(ecu, 80)}'s` : "the"} SGBD file${reason ? ` (${cleanText(reason, 200)})` : ""}. Nothing was sent. Tell the user; do not retry.`;
    }
    case "ediabas_error": {
      const n = detailNumber(details, "errorCode");
      const text = detailString(details, "errorText");
      const said = `${n !== null ? `error ${n}` : ""}${n !== null && text ? ": " : ""}${text ? cleanText(text, 200) : ""}`;
      // The job ran and ended normally; only reading its results failed. Nothing points at the ECU or cable.
      if (detailsObject(details)?.resultsUnread === true) {
        return `The job finished but its results could not be read${said ? ` (EDIABAS ${said})` : ""}. Ask the user before trying again.`;
      }
      const what = n !== null || text ? said : cleanText(message ?? "no details", 200);
      const id = ediabasErrorId(n, text);
      // The cable, voltage and ignition codes are not settled by ediabas_vehicle_status: its battery
      // and KL30 readings come from the cable's own lines (rehearsal, 2026-11-22).
      const checkStatus = !(id !== null && CABLE_SIDE_CODES.has(id));
      // No IFH code comes from a wrong job name (EDIABAS gives SYS-0008 for that).
      const hint = run && !id?.startsWith("IFH-") ? " If the job name may be wrong, check it with ediabas_describe." : "";
      const next = checkStatus ? `${IGNITION_CHECK} Ask the user before trying again.` : "Ask the user before trying again.";
      return `EDIABAS reported ${what}. ${ediabasErrorAdvice(id, backend)}${next}${hint}`;
    }
    case "cable_not_found": {
      // EDIABAS error 28 (IFH-0018): seen at the desk on 2026-11-21 with the cable unplugged.
      // Not ediabas_error's "ECU did not answer": nothing reached the car at all.
      const n = detailNumber(details, "errorCode");
      const text = detailString(details, "errorText");
      const said = n !== null || text ? ` (EDIABAS ${n !== null ? `error ${n}` : ""}${n !== null && text ? ": " : ""}${text ? cleanText(text, 200) : ""})` : "";
      return (
        `EDIABAS could not initialise the diagnostic interface${said}: the K+DCAN cable is not connected to the VM. ` +
        "Even ediabas_describe needs it for a real SGBD. Ask the user to plug the cable into the Mac and pass it through to the " +
        "Windows VM in UTM. Do not retry until the user says it is connected."
      );
    }
    case "cable_unsupported":
      return "The serial device is not an FTDI FT232R K+DCAN cable (USB 0403:6001); only that cable is supported. Tell the user; do not retry.";
    case "cable_permission":
      return "No permission to open the cable. On Linux the user installs the udev rule from kline/README.md and replugs the cable. Do not retry until that is done.";
    case "frame_refused":
      return (
        "The cable layer's frame gate refused a telegram that could write to the car or reconfigure the cable, so the whole request failed and nothing more was sent. " +
        "The bridge is read-only; do not look for another job, ECU or tool to get the same reading. Tell the user it was refused."
      );
    case "needs_car":
      return "This is a group file: which variant it means is found only by asking the car. Run a job on it first (with the ignition on), then describe it. Ask the user before doing so.";
    case "ediabas_unavailable": {
      const reason = detailString(details, "reason");
      if (native && reason === "no_interpreter") {
        // A Zig engine built before it had the interpreter answers job and jobs so (docs/api.md, D1).
        return (
          "The engine that answered runs no jobs (no_interpreter): it is a Zig ediabasd built before it could run them. Nothing was sent. " +
          "The user runs dev/update-mac.sh and restarts Claude (Cmd+Q). Tell the user; do not retry."
        );
      }
      if (native) {
        return (
          `The native engine (ediabasd) could not start EDIABAS${reason ? ` (${cleanText(reason, 200)})` : ""}. ` +
          "Run bridge_health to see the engine, its Ecu folder and the cable; the user may need to check ecuPath in ediabasd's config. Do not retry in a loop."
        );
      }
      return `EDIABAS could not be started in the VM${reason ? ` (${cleanText(reason, 200)})` : ""}. Check vm_health (EDIABAS DLL); the user may need to check the EDIABAS installation in the VM.`;
    }
    case "telegram_not_allowed": {
      // The agent's check of EDIABAS's interface trace found a telegram (or a trace) it does not
      // allow, and has stopped using EDIABAS until it is restarted.
      const fn = detailString(details, "function");
      const concept = detailString(details, "concept");
      const frame = detailString(details, "frame");
      const reason = detailString(details, "reason");
      const what = [
        fn ? cleanText(fn, 40) : null,
        frame ? `telegram ${cleanText(frame, 120)}` : null,
        concept ? `concept ${cleanText(concept, 8)}` : null,
        reason ? `reason ${cleanText(reason, 40)}` : null,
      ]
        .filter((x) => x !== null)
        .join(", ");
      return (
        `The agent's telegram check refused what EDIABAS sent${what ? ` (${what})` : ""}.${longSaid} ` +
        `The agent now refuses every EDIABAS request until it is restarted (${RESTART_HINT}). ` +
        "Never retry, and do not look for another job, ECU or tool to do the same thing. Tell the user exactly what was refused; the user decides what happens next."
      );
    }
    case "telegram_check_unavailable": {
      const reason = detailString(details, "reason");
      return (
        `The agent's telegram check could not run${reason ? ` (${cleanText(reason, 200)})` : ""}.${longSaid} ` +
        "Tell the user: the check needs IfhTrace = 3 in the VM's EDIABAS.INI (C:\\EDIABAS\\BIN\\EDIABAS.INI, [Configuration]) and a full TracePath; " +
        "that file is the user's to edit, never yours. If the message says the agent refuses every EDIABAS request until it is restarted, the user also restarts Windows in the VM. " +
        "Do not retry until the user says it is fixed."
      );
    }
    case "job_timeout": {
      const s = detailNumber(details, "timeoutSeconds");
      return `The job did not finish${s !== null ? ` within ${s} s` : " in time"} and was stopped. The ECU may not be answering. ${IGNITION_CHECK} Ask the user before trying again.`;
    }
    case "window_not_found":
      return "No visible window in the VM matches that. Use vm_list_windows to see the window titles and handles, or ask for the desktop.";
    case "window_minimized": {
      const title = detailString(details, "title");
      return `The window${title ? ` "${cleanText(title, 80)}"` : ""} is minimised, and the bridge never restores windows. Ask the user to restore it in the VM, then ask again.`;
    }
    case "desktop_unavailable":
      return "The VM's screen cannot be captured: Windows is locked, showing a secure desktop, or nobody is logged in. Ask the user to log in to or unlock Windows, then ask again.";
    case "capture_busy":
      return "Another screenshot is still being taken in the VM; try again in a moment.";
    case "capture_failed":
      return "The window could not be captured (Windows failed to copy its image; this is not the lock screen). Try again once, or capture the desktop instead.";
    case "path_not_allowed": {
      const reason = detailString(details, "reason");
      return `That path is outside the folders the agent may read${reason ? ` (${cleanText(reason, 120)})` : ""}. Use vm_logs_list to see the allowed folders and files; do not try other spellings of the path.`;
    }
    case "file_not_found":
      return "There is no such file in the VM. Use vm_logs_list to see which log files exist.";
    case "not_run": {
      // The agent says why: its time budget, a BMW tool that started during the request, an
      // earlier job that ignored apiBreak, or an abandoned request. Pass that through.
      const why = message?.trim() ? `the ${who} said: "${cleanText(message, 200)}"` : `the ${who} did not start this job and gave no reason.`;
      // The native engine has no BMW tools beside it to start during a request.
      const tool = native ? "" : "If a BMW tool was opened in the VM, ask the user to close it before asking again. ";
      return `Not run: ${why} ${tool}If the time limit was reached, ask again for this ECU on its own. Do not retry in a loop.`;
    }
    case "bad_request": {
      const p = detailString(details, "parameter");
      return `The ${who} rejected the request as malformed${p ? ` (parameter ${cleanText(p, 60)})` : ""}.${agentSaid} Check the arguments.`;
    }
    default:
      return null;
  }
}

/** The text of a failed tool call: the code in brackets, then the message. */
export function errorText(code: string, message: string): string {
  return `[${code}] ${message}`;
}

/** Anything thrown that is not a BridgeError becomes a generic internal error (no stack). */
export function toBridgeError(e: unknown): BridgeError {
  if (e instanceof BridgeError) return e;
  const msg = e instanceof Error ? e.message : String(e);
  return new BridgeError("internal_error", `Internal error in the bimmer-bridge MCP server: ${cleanText(msg)}`);
}
