#!/usr/bin/env node
/**
 * bimmer-bridge-obdlog: the obd_* tools from a terminal (src/obd/cli.ts). It reads the same
 * settings as the MCP server (config.local.json, or EDIABAS_LOCAL_CONFIG: an installed bridge's
 * launcher sets it) and talks to the same obdlogd recorder, which it starts when a command needs
 * the reader. Prints the tools' text; on failure the bracketed error on stderr and exit 1.
 */
import { DEFAULT_LOCAL_CONFIG_PATH, hostPathStyle, loadConfig } from "./config.js";
import { errorText } from "./errors.js";
import { runObdCli, USAGE } from "./obd/cli.js";
import { ObdActions } from "./obd/tools.js";

async function main(): Promise<number> {
  const argv = process.argv.slice(2);
  if (argv.length === 0 || argv[0] === "--help" || argv[0] === "-h") {
    process.stdout.write(`${USAGE}\n`);
    return argv.length === 0 ? 2 : 0;
  }
  const { config, warnings, fatal } = loadConfig(process.env, undefined, DEFAULT_LOCAL_CONFIG_PATH, hostPathStyle());
  if (fatal !== undefined) {
    process.stderr.write(`${errorText("config_error", fatal)}\n`);
    return 1;
  }
  for (const w of warnings) process.stderr.write(`warning: ${w}\n`);
  if (config.obdReader === undefined) {
    process.stderr.write(
      `${errorText("config_error", `No OBD reader is set: add "obdReader": {"kind": "spp", "path": "/dev/cu.<your reader>"} to ${config.settingsName} (config.local.example.json shows the key).`)}\n`,
    );
    return 1;
  }
  if (config.obdReader.kind === "ble") {
    process.stderr.write(`${errorText("config_error", `obdReader.kind "ble" (a Bluetooth LE reader) in ${config.settingsName} is not usable yet: nothing was sent. Use an "spp" reader for now.`)}\n`);
    return 1;
  }
  const actions = new ObdActions({
    dataDir: config.dataDir,
    reader: config.obdReader,
    warnBelowVolts: config.battery.warnBelowVolts,
    auditLogPath: config.auditLogPath,
  });
  return runObdCli(argv, actions, {
    out: (t) => process.stdout.write(`${t}\n`),
    err: (t) => process.stderr.write(`${t}\n`),
  });
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (e: unknown) => {
    process.stderr.write(`${errorText("internal_error", e instanceof Error ? e.message : String(e))}\n`);
    process.exitCode = 1;
  },
);
