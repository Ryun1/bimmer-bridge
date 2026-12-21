#!/usr/bin/env node
/**
 * obdlogd, the OBD recorder (src/obd/daemon.ts). Started detached by a client (src/obd/client.ts)
 * with its configuration as one JSON argument; stdio is ignored, so it writes its own log to
 * `<dataDir>/obd/obdlogd.log`. Exits 0 at once when another obdlogd holds the lock, and after
 * five minutes with no log and no client.
 */
import { appendFileSync, mkdirSync } from "node:fs";
import { AuditLog } from "./audit.js";
import { startDaemon } from "./obd/daemon.js";
import { loadObdPolicy } from "./obd/policy.js";
import { daemonLogPath, obdDir, parseDaemonConfig } from "./obd/protocol.js";

let logPath: string | null = null;

function log(message: string): void {
  const line = `${new Date().toISOString()} [obdlogd ${process.pid}] ${message}\n`;
  if (logPath === null) {
    process.stderr.write(line);
    return;
  }
  try {
    appendFileSync(logPath, line, { mode: 0o600 });
  } catch {
    // Nowhere else to write: stdio is ignored.
  }
}

async function main(): Promise<void> {
  const cfg = parseDaemonConfig(process.argv[2]);
  mkdirSync(obdDir(cfg.dataDir), { recursive: true, mode: 0o700 });
  logPath = daemonLogPath(cfg.dataDir);
  const policy = loadObdPolicy(cfg.policyPath);
  const audit = cfg.auditLogPath === undefined ? undefined : new AuditLog(cfg.auditLogPath, { warn: log });
  const handle = await startDaemon({
    dataDir: cfg.dataDir,
    reader: cfg.reader,
    policy,
    warnBelowVolts: cfg.warnBelowVolts,
    idleExitMs: cfg.idleExitMs,
    ...(cfg.dashboard !== undefined ? { dashboard: cfg.dashboard } : {}),
    ...(audit !== undefined ? { audit: (e) => audit.record(e) } : {}),
    log,
  });
  if (!handle.listening) process.exit(0);

  let stopping = false;
  const stop = (why: string) => {
    if (stopping) return;
    stopping = true;
    log(`${why}; stopping`);
    void handle.close().finally(() => process.exit(0));
  };
  process.on("SIGTERM", () => stop("SIGTERM"));
  process.on("SIGINT", () => stop("SIGINT"));
  // Detached in its own session: a hangup is not for us.
  process.on("SIGHUP", () => {});
  await handle.done;
  process.exit(0);
}

process.on("uncaughtException", (e) => {
  log(`fatal: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}`);
  process.exit(1);
});

main().catch((e: unknown) => {
  log(`fatal: ${e instanceof Error ? e.message : String(e)}`);
  process.exit(1);
});
