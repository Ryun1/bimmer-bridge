#!/usr/bin/env node
/**
 * bimmer-bridge-setup: the first-run setup and the install check (src/setup/cli.ts). It reads the
 * same settings as the MCP server (config.local.json, or EDIABAS_LOCAL_CONFIG: an installed
 * bridge's launcher sets it) and starts one program, `ediabasd health`.
 */
import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { runHealth } from "./setup/checks.js";
import { runSetup, terminalAsk } from "./setup/cli.js";

runSetup(process.argv.slice(2), {
  env: process.env,
  home: homedir(),
  cwd: process.cwd(),
  platform: process.platform,
  entry: realpathSync(fileURLToPath(import.meta.url)),
  node: process.execPath,
  ask: process.stdin.isTTY && process.stdout.isTTY ? terminalAsk(process.stdin, process.stdout) : undefined,
  health: runHealth,
  out: (t) => process.stdout.write(`${t}\n`),
  err: (t) => process.stderr.write(`${t}\n`),
}).then(
  (code) => {
    process.exitCode = code;
  },
  (e: unknown) => {
    process.stderr.write(`bimmer-bridge-setup: ${e instanceof Error ? e.message : String(e)}\n`);
    process.exitCode = 1;
  },
);
