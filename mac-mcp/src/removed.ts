/** The last release whose bridge could use the Windows VM as a backend. */
export const LAST_VM_RELEASE = "0.15.0";
/** `what` names the setting: `"backend": "vm" in config.local.json`, `EDIABAS_BACKEND=vm`, `EDIABAS_AGENT_URL`. */
export function vmSettingRefusal(what: string): string {
  return `${what} asks for the VM backend, which was removed after ${LAST_VM_RELEASE}. This server reads the car through the cable on this machine. Remove that setting and restart the MCP server (restart Claude); to keep using the VM, install release v${LAST_VM_RELEASE}. Nothing was sent.`;
}
