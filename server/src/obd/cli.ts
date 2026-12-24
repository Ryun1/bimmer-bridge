import { errorText, invalidArguments, toBridgeError } from "../errors.js";
import { PRESET_NAMES, type PresetName } from "./presets.js";
import type { ObdActions } from "./tools.js";

const isPresetName = (s: string): s is PresetName => (PRESET_NAMES as readonly string[]).includes(s);

/**
 * bimmer-bridge-obdlog: the obd_* tools from a terminal (src/obdlog.ts is the entry). It prints
 * the same text as the tools; on failure the bracketed error on stderr and exit 1, on a usage
 * error the usage and exit 2.
 */

/** What the CLI says when the settings name no OBD reader. */
export function noReaderMessage(settingsName: string): string {
  return `No OBD reader is set: add "obdReader": {"kind": "spp", "path": "/dev/cu.<your reader>"} or {"kind": "ble", "name": "<your reader's name>"} to ${settingsName} (config.local.example.json shows the key).`;
}

export const USAGE = [
  "usage: bimmer-bridge-obdlog <command>",
  "  health [--full-vin]       the reader, the port voltage, the supported PIDs and the VIN (its last characters, or all of it)",
  "  read <pid…>               read 1-12 PIDs once, by key (rpm, coolant) or hex (0C)",
  "  dtcs                      the MIL, stored and pending codes and the freeze frame (codes only)",
  "  start [--preset P] [--label L] [--max-minutes N]",
  "                            start a log (preset drive, warmup, trims, coldstart or warmidle; default drive)",
  "  status                    the running log, or how the last one ended",
  "  stop                      stop the log and print its summary",
  "  list                      the log sessions, newest first",
  "  summary <session>         the summary of one session (a name from list)",
  "  export <session> [--out FILE]",
  "                            save a session as CSV, in the captures folder or as FILE (never over a file)",
  "  compare <a> <b>           the fuel trims of two sessions by engine speed and load (b minus a)",
].join("\n");

export interface CliIo {
  out: (text: string) => void;
  err: (text: string) => void;
}

class UsageError extends Error {}

function flags(args: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (let i = 0; i < args.length; i += 2) {
    const k = args[i];
    const v = args[i + 1];
    if (k === undefined || !["--preset", "--label", "--max-minutes"].includes(k) || v === undefined) throw new UsageError(`bad option ${k ?? ""}`);
    out[k] = v;
  }
  return out;
}

async function dispatch(argv: string[], actions: ObdActions): Promise<string> {
  const [cmd, ...rest] = argv;
  switch (cmd) {
    case "health":
      if (rest.length > 1 || (rest.length === 1 && rest[0] !== "--full-vin")) throw new UsageError("health takes --full-vin or nothing");
      return actions.health(rest.length === 1, "--full-vin");
    case "dtcs":
    case "status":
    case "stop":
    case "list":
      if (rest.length > 0) throw new UsageError(`${cmd} takes no arguments`);
      if (cmd === "dtcs") return actions.dtcs();
      if (cmd === "status") return actions.logStatus();
      if (cmd === "stop") return actions.logStop();
      return actions.logList(100);
    case "read":
      if (rest.length < 1 || rest.length > 12) throw new UsageError("read takes 1 to 12 PIDs");
      for (const p of rest) if (!/^[A-Za-z0-9_]{1,16}$/.test(p)) throw invalidArguments(`"${p.slice(0, 20)}" is not a PID key (rpm, coolant, …) or hex (0C).`);
      return actions.read(rest);
    case "start": {
      const f = flags(rest);
      const preset = f["--preset"];
      if (preset !== undefined && !isPresetName(preset)) throw new UsageError("--preset is drive, warmup, trims, coldstart or warmidle");
      const label = f["--label"];
      if (label !== undefined && label.length > 40) throw new UsageError("--label is at most 40 characters");
      const mm = f["--max-minutes"];
      const maxMinutes = mm === undefined ? undefined : Number(mm);
      if (maxMinutes !== undefined && (!Number.isInteger(maxMinutes) || maxMinutes < 1 || maxMinutes > 600)) throw new UsageError("--max-minutes is a whole number from 1 to 600");
      return actions.logStart({ preset, label, maxMinutes });
    }
    case "summary":
      if (rest.length !== 1 || rest[0] === undefined) throw new UsageError("summary takes one session name");
      return actions.logRead({ session: rest[0] });
    case "export": {
      const [session, opt, out] = rest;
      if (session === undefined || session.startsWith("--")) throw new UsageError("export takes a session name");
      if (rest.length !== 1 && (rest.length !== 3 || opt !== "--out" || out === undefined || out === "")) throw new UsageError("export takes a session name and --out FILE");
      return actions.logExport({ session, out });
    }
    case "compare": {
      const [a, b] = rest;
      if (rest.length !== 2 || a === undefined || b === undefined) throw new UsageError("compare takes two session names");
      return actions.logCompare({ a, b });
    }
    default:
      throw new UsageError(cmd === undefined ? "no command" : `unknown command ${cmd}`);
  }
}

/** Runs one command; returns the exit status. */
export async function runObdCli(argv: string[], actions: ObdActions, io: CliIo): Promise<number> {
  try {
    io.out(await dispatch(argv, actions));
    return 0;
  } catch (e) {
    if (e instanceof UsageError) {
      io.err(`bimmer-bridge-obdlog: ${e.message}\n${USAGE}`);
      return 2;
    }
    const err = toBridgeError(e);
    io.err(errorText(err.code, err.message));
    return 1;
  }
}
