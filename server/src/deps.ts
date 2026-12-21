// A cut copy of part of this file is watch/server/src/index.ts (docs/development.md): a change to the shared part is made in both.
import { spawn } from "node:child_process";
import { awakeCommandFor, KeepAwake, watchAwakeChild } from "./keepAwake.js";
import type { AppDeps } from "./server.js";
import { stderrLog } from "./server.js";

/** The production system access for createAppServer (keeping the Mac awake, stderr). */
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
    log: stderrLog,
  };
}
