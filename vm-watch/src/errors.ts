/**
 * Typed errors and the user-facing messages for them. Every message here is shown to the
 * user (through Claude) as the text of a failed tool call, so each says what to do.
 */

export const TOKEN_FIX =
  "Hand the VM's token to this Mac again: in the repo run python3 dev/serve.py --accept-token and paste the Install line it prints " +
  "into an Administrator Windows PowerShell in the VM (the installer never shows the token). Or set EDIABAS_AGENT_TOKEN in the server's environment.";

export const MESSAGES = {
  vmNotRunning: (vmName: string) => `The VM does not appear to be running. Start the '${vmName}' VM in UTM and log in.`,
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

export function noToken(): BridgeError {
  return new BridgeError("no_token", MESSAGES.noToken);
}

export function configError(message: string): BridgeError {
  return new BridgeError("config_error", message);
}
