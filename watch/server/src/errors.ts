/**
 * Typed errors and the user-facing messages for them. Every message here is shown to the
 * user (through Claude) as the text of a failed tool call, so each says what to do.
 */

import { hostPort } from "./locate.js";

export const TOKEN_FIX =
  "Hand the VM's token to this Mac again: in the repo run python3 watch/deploy/serve.py --accept-token and paste the Install line it prints " +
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
} as const;

export class BridgeError extends Error {
  override readonly name = "BridgeError";
  /** Short machine-readable code. */
  readonly code: string;
  /** For an agent error: the agent's `details`, as sent (callers read what they need). */
  details: unknown;

  constructor(code: string, message: string) {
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
 * The address, which proved it is the agent in this call, answered `what` with a non-200 that
 * is not in the agent's error shape: most likely the agent's web server refused the request
 * before the agent's code ran.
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

/** A tool's arguments that its schema lets through but that do not fit together. */
export function invalidArguments(message: string): BridgeError {
  return new BridgeError("invalid_arguments", message);
}

/** Remove control characters and cap the length of text that came from the network. */
function cleanText(s: string, max = 300): string {
  // eslint-disable-next-line no-control-regex
  const t = s.replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ").trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

export function agentError(status: number, code: string | undefined, message: string | undefined, details?: unknown): BridgeError {
  const safeCode = (code ? cleanText(code, 64).replace(/[^A-Za-z0-9_.-]/g, "_") : "") || `http_${status}`;
  const known = describeAgentError(safeCode, message, details);
  if (known) {
    const e = new BridgeError(safeCode, known);
    e.details = details;
    return e;
  }
  const safeMessage = message ? cleanText(message) : "(no message)";
  return new BridgeError(safeCode, `The agent reported an error: ${safeCode} — ${safeMessage} (HTTP ${status}).`);
}

const AGENT_UPDATE =
  "The user needs to install the current agent build in the VM: run the Update line (start `python3 watch/deploy/serve.py` in the bimmer-bridge repo on the Mac and paste the Update line it prints into Windows PowerShell run as administrator in the VM; see docs/install.md).";

/** The agent has no such endpoint: it is an older build. */
export function agentOutdated(path: string): BridgeError {
  return new BridgeError(
    "agent_outdated",
    `The agent in the VM does not have this feature yet (it does not know ${cleanText(path, 80)}). The agent in the VM is the older side. ${AGENT_UPDATE} Do not retry until that is done.`,
  );
}

// ---------------------------------------------------------------------------
// Messages for the agent's error codes on the watch paths (docs/tools.md "Errors"). `details`
// may be absent (older agent) or null, so every field is optional and every message works
// without it.
// ---------------------------------------------------------------------------

function detailString(details: unknown, key: string): string | null {
  const o = details !== null && typeof details === "object" && !Array.isArray(details) ? (details as Record<string, unknown>) : null;
  const v = o?.[key];
  return typeof v === "string" ? v : typeof v === "number" ? String(v) : null;
}

/** The user-facing message for a known error code, or null for codes without one. */
function describeAgentError(code: string, message: string | undefined, details: unknown): string | null {
  switch (code) {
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
    case "bad_request": {
      const p = detailString(details, "parameter");
      const said = message ? ` The agent said: "${cleanText(message, 200)}".` : "";
      return `The agent rejected the request as malformed${p ? ` (parameter ${cleanText(p, 60)})` : ""}.${said} Check the arguments.`;
    }
    default:
      return null;
  }
}

/** A failed tool call's text: the code in brackets first, then the message. */
export function errorText(code: string, message: string): string {
  return `[${code}] ${message}`;
}

/** Anything thrown that is not a BridgeError becomes a generic internal error (no stack). */
export function toBridgeError(e: unknown): BridgeError {
  if (e instanceof BridgeError) return e;
  const msg = e instanceof Error ? e.message : String(e);
  return new BridgeError("internal_error", `Internal error in the bimmer-vm-watch MCP server: ${cleanText(msg)}`);
}
