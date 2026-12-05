#!/usr/bin/env node
/**
 * bimmer-vm-watch MCP server (stdio): the five vm_* tools, which only look at the Windows VM.
 * stdout is the MCP channel: nothing else may write to it. All diagnostics go to stderr. It writes
 * no audit file: the agent in the VM audits every request it answers.
 */
import { execFile as execFileCb } from "node:child_process";
import { readFile } from "node:fs/promises";
import { networkInterfaces } from "node:os";
import { promisify } from "node:util";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { WatchClient } from "./client.js";
import { DEFAULT_LOCAL_CONFIG_PATH, loadWatchConfig } from "./config.js";
import type { ExecFileFn } from "./locate.js";
import { buildWatchServer, stderrLog } from "./server.js";
import { TokenProvider } from "./token.js";

// Belt and braces: anything that calls console.log must not corrupt the protocol stream.
console.log = (...args: unknown[]) => console.error(...args);
console.info = (...args: unknown[]) => console.error(...args);

const execFileP = promisify(execFileCb);

/** Runs a program directly, with no shell (the Keychain read and plutil). */
const execFile: ExecFileFn = async (file, args, opts) => {
  const { stdout } = await execFileP(file, args, {
    timeout: opts.timeoutMs,
    encoding: "utf8",
    maxBuffer: 1024 * 1024,
    windowsHide: true,
  });
  return stdout;
};

async function main(): Promise<void> {
  const { config, warnings } = loadWatchConfig(process.env, undefined, DEFAULT_LOCAL_CONFIG_PATH);
  for (const w of warnings) stderrLog(`warning: ${w}`);

  const tokens = new TokenProvider({
    execFile,
    envToken: config.envToken,
    // An overridden agent URL gets EDIABAS_AGENT_TOKEN only, never the Keychain's token.
    envOnly: config.agentUrl !== undefined,
    warn: stderrLog,
    service: config.keychainService,
    account: config.keychainAccount,
  });
  const log = (m: string) => stderrLog(tokens.redact(m));
  const client = new WatchClient({
    config,
    tokens,
    sources: { readFile: (path) => readFile(path, "utf8"), execFile, networkInterfaces },
    log,
  });
  const server = buildWatchServer({ client, redact: (t) => tokens.redact(t), log });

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
  process.stdin.on("end", shutdown);
  process.stdin.on("close", shutdown);
}

main().catch((e: unknown) => {
  stderrLog(`fatal: ${e instanceof Error ? e.message : String(e)}`);
  process.exit(1);
});
