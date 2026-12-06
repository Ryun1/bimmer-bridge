// A cut copy of part of this file is vm-watch/src/index.ts (docs/development.md): a change to the shared part is made in both.
import { execFile as execFileCb, spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { networkInterfaces } from "node:os";
import { promisify } from "node:util";
import { awakeCommandFor, KeepAwake, watchAwakeChild } from "./keepAwake.js";
import type { AppDeps } from "./server.js";
import { stderrLog } from "./server.js";
import type { ExecFileFn } from "./vmAddress.js";

const execFileP = promisify(execFileCb);

/** Runs a program directly (no shell). */
const execFile: ExecFileFn = async (file, args, opts) => {
  const { stdout } = await execFileP(file, args, {
    timeout: opts.timeoutMs,
    encoding: "utf8",
    maxBuffer: 1024 * 1024,
    windowsHide: true,
  });
  return stdout;
};

/** The production system access for createAppServer (the real shell, files, network, stderr). */
export function defaultDeps(): AppDeps {
  const awake = awakeCommandFor(process.platform);
  const keepAwake = awake
    ? new KeepAwake(
        (cmd, args, onError) => {
          const child = spawn(cmd, args, { stdio: "ignore" });
          watchAwakeChild(child, cmd, onError); // a missing binary or a failing hold arrives here, not as a throw
          child.unref();
          return child;
        },
        stderrLog,
        Date.now,
        awake,
      )
    : undefined;
  if (keepAwake) {
    process.on("exit", () => keepAwake.stop());
    process.on("SIGTERM", () => keepAwake.stop());
  }
  return {
    ...(keepAwake ? { keepAwake } : {}),
    execFile,
    readFile: (path) => readFile(path, "utf8"),
    networkInterfaces,
    log: stderrLog,
  };
}
