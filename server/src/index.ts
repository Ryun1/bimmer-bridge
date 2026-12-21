#!/usr/bin/env node
// A cut copy of part of this file is watch/server/src/index.ts (docs/development.md): a change to the shared part is made in both.
/**
 * bimmer-bridge MCP server (stdio). stdout is the MCP channel: nothing else may write to it.
 * All diagnostics go to stderr.
 */
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { existsSync } from "node:fs";
import { DEFAULT_LOCAL_CONFIG_PATH, hostPathStyle, loadConfig, localConfigFile } from "./config.js";
import { createAppServer, stderrLog } from "./server.js";
import { defaultDeps } from "./deps.js";

// Belt and braces: anything that calls console.log must not corrupt the protocol stream.
console.log = (...args: unknown[]) => console.error(...args);
console.info = (...args: unknown[]) => console.error(...args);

async function main(): Promise<void> {
  // EDIABAS_LOCAL_CONFIG names another settings file than the checkout's config.local.json: an
  // installed bridge's bridge.json (its launcher sets it), or a test's (tools/test/startup.test.ts).
  const { config, warnings, fatal } = loadConfig(process.env, undefined, DEFAULT_LOCAL_CONFIG_PATH, hostPathStyle());
  // Before anything is written or started (a HOME that is not absolute, with a path left to it).
  if (fatal !== undefined) throw new Error(`${fatal} Then restart Claude. The server did not start.`);
  for (const w of warnings) stderrLog(`warning: ${w}`);
  // A first start (an installed bridge before its owner wrote anything): what to create, and where.
  // Neither is an error: the settings are optional, and the engine says the same when it is asked.
  const settings = localConfigFile(process.env, DEFAULT_LOCAL_CONFIG_PATH).path;
  if (settings !== undefined && !existsSync(settings)) {
    stderrLog(`settings: no file at ${settings}, so every setting has its default. To change one, create that file as one JSON object (config.local.example.json lists the keys).`);
  }
  if (config.backendError === undefined && config.ediabasdConfig !== undefined && !existsSync(config.ediabasdConfig)) {
    stderrLog(`engine config: no file at ${config.ediabasdConfig}: the engine cannot start until it exists. Create it with at least "ecuPath", the folder of the SGBD files, and "stateDir", an absolute folder for its latch and audit log (every car tool refuses without it).`);
  }

  const server = createAppServer(config, defaultDeps());

  const transport = new StdioServerTransport();
  await server.connect(transport);
  stderrLog("started (stdio)");

  // Once only: a host may close stdin and send a signal too.
  let closing = false;
  const shutdown = () => {
    if (closing) return;
    closing = true;
    void server.close().finally(() => process.exit(0));
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  // A host that just closes the server's stdin sends no signal; the engine must still be stopped.
  process.stdin.on("end", shutdown);
  process.stdin.on("close", shutdown);
}

main().catch((e: unknown) => {
  stderrLog(`fatal: ${e instanceof Error ? e.message : String(e)}`);
  process.exit(1);
});
