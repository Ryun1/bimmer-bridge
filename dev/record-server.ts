#!/usr/bin/env node
/**
 * Recording MCP server (stdio): the production server from mac-mcp/src, with a `fetch` that
 * writes every agent exchange (except GET /hello, never request headers) into a folder.
 * Register it as the MCP command for a recording session (docs/development.md); the production
 * server has no recording code. stdout is the MCP channel: diagnostics go to stderr.
 *
 *   EDIABAS_RECORD_DIR=<folder outside the repo> \
 *     node --import ./dev/ts-resolve.mjs dev/record-server.ts
 *
 * (Node strips the types without a flag: erasableSyntaxOnly keeps mac-mcp/src strippable, and
 * ts-resolve.mjs handles its "./x.js" imports; no build and no extra dependency.)
 */
import { stderrLog } from "../mac-mcp/src/server.ts";

console.log = (...args: unknown[]) => console.error(...args);
console.info = (...args: unknown[]) => console.error(...args);

// It recorded the server's exchanges with the VM agent through `fetch`. The VM backend was removed
// after 0.15.0 and the server has no fetch any more, so there is nothing to record: it stops at
// once (release v0.15.0 has it). Plan 11 task 5 deletes this tool.
async function main(): Promise<void> {
  throw new Error("the VM backend was removed after 0.15.0 (release v0.15.0 has it): the server talks to no agent, so there is nothing to record");
}

main().catch((e: unknown) => {
  stderrLog(`fatal: ${e instanceof Error ? e.message : String(e)}`);
  process.exit(1);
});
