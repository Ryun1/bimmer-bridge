#!/usr/bin/env node
/**
 * Pre-flight regression and warm-up (spec 2026-12-03-addendum-n8-n15, 1.3).
 *
 *   node --import ./dev/ts-resolve.mjs dev/preflight-check.ts regression|warm
 *
 * Uses the Mac config and the VM agent the way the MCP server does (AgentClient, the same
 * Preflight), but only reads SGBD files: nothing is sent to the car.
 *
 * regression: every ECU:JOB seen OKAY (stored sessions, last-reads.json, the audit log) plus the
 *   jobs ediabas_vehicle_status sends; prints the lines that are not `clear` and a count
 *   summary. Exits 1 on any would_latch: the pre-flight must never block a job that ran.
 * warm: the prg modules of skills/bimmer-bridge/references/ecu-map.md x FS_LESEN, IS_LESEN,
 *   FS_LESEN_DETAIL, IS_LESEN_DETAIL, IDENT, so the cache file is full before a car session.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { AgentClient } from "../mac-mcp/src/agentClient.ts";
import { DEFAULT_LOCAL_CONFIG_PATH, loadConfig } from "../mac-mcp/src/config.ts";
import { defaultDeps } from "../mac-mcp/src/deps.ts";
import { vehicleBatch } from "../mac-mcp/src/formatEdiabas.ts";
import { Preflight } from "../mac-mcp/src/preflight.ts";
import { SnapshotStore } from "../mac-mcp/src/snapshotStore.ts";
import { TelegramRule } from "../mac-mcp/src/telegramRule.ts";
import { TokenProvider } from "../mac-mcp/src/token.ts";

interface SeenRead {
  ecu?: string;
  job?: string;
  sets?: { JOB_STATUS?: unknown }[];
}

const okay = (sets: { JOB_STATUS?: unknown }[] | undefined): boolean => Array.isArray(sets) && sets.length > 0 && sets.every((s) => s?.JOB_STATUS === "OKAY");
const key = (ecu: string, job: string) => `${ecu.trim().toUpperCase()}:${job.trim().toUpperCase()}`;

/**
 * Every `ECU:JOB` seen OKAY, upper-cased, once. Sessions: `reads` entries whose sets are all
 * OKAY. last-reads.json: `ECU:JOB` keys whose current read is OKAY. Audit log: lines with
 * outcome `ok` of the ediabas tools; `ediabas_read_faults` is ECUs x jobs, the others pair the
 * lists by position; an entry cut by the log's length limit (an ellipsis) or without a partner
 * is dropped.
 */
export function collectJobs(sessions: { reads?: Record<string, SeenRead> }[], lastReads: Record<string, { current?: { sets?: { JOB_STATUS?: unknown }[] } }>, auditLines: string[]): string[] {
  const out = new Set<string>();
  for (const s of sessions) {
    for (const r of Object.values(s.reads ?? {})) {
      if (typeof r?.ecu === "string" && typeof r.job === "string" && okay(r.sets)) out.add(key(r.ecu, r.job));
    }
  }
  for (const [k, v] of Object.entries(lastReads)) {
    if (k.includes(":") && okay(v?.current?.sets)) out.add(k.toUpperCase());
  }
  for (const line of auditLines) {
    const f = line.replace(/\r?\n$/, "").split("\t");
    const tool = f[1] ?? "";
    if (f[2] !== "ok" || !/^ediabas_(job|jobs|read_faults)$/.test(tool)) continue;
    const field = (p: string) => f.find((x) => x.startsWith(p))?.slice(p.length);
    const ecus = field("ecu=")?.split(",");
    const jobs = field("job=")?.split(",");
    if (!ecus || !jobs) continue;
    const whole = (xs: string[]) => xs.filter((x) => x !== "" && !x.includes("…") && !x.startsWith("("));
    if (tool === "ediabas_read_faults") {
      for (const e of whole(ecus)) for (const j of whole(jobs)) out.add(key(e, j));
    } else {
      for (let i = 0; i < Math.min(ecus.length, jobs.length); i++) {
        const [e, j] = [ecus[i]!, jobs[i]!];
        if (whole([e, j]).length === 2) out.add(key(e, j));
      }
    }
  }
  return [...out];
}

/** The prg modules named in ecu-map.md's tables (not groups, the interface or UTILITY), once, in file order. */
export function ecuMapModules(markdown: string): string[] {
  const out: string[] = [];
  for (const line of markdown.split("\n")) {
    const m = /^\|[^|]*\|\s*`([A-Za-z0-9_]+)`\s*\(`prg`\)/.exec(line);
    if (m && !out.includes(m[1]!.toUpperCase())) out.push(m[1]!.toUpperCase());
  }
  return out;
}

const WARM_JOBS = ["FS_LESEN", "IS_LESEN", "FS_LESEN_DETAIL", "IS_LESEN_DETAIL", "IDENT"];

function readJson(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
}

async function main(): Promise<number> {
  const mode = process.argv[2];
  if (mode !== "regression" && mode !== "warm") {
    console.error("usage: node --import ./dev/ts-resolve.mjs dev/preflight-check.ts regression|warm");
    return 2;
  }
  const log = (m: string) => console.error(m);
  const { config, warnings } = loadConfig(process.env, undefined, DEFAULT_LOCAL_CONFIG_PATH);
  for (const w of warnings) log(`warning: ${w}`);
  const deps = defaultDeps();
  deps.keepAwake?.stop();
  const tokens = new TokenProvider({ execFile: deps.execFile, envToken: config.envToken, envOnly: config.agentUrl !== undefined, warn: log, service: config.keychainService, account: config.keychainAccount });
  const client = new AgentClient({ config, tokens, sources: { readFile: deps.readFile, execFile: deps.execFile, networkInterfaces: deps.networkInterfaces }, log });
  const health = await client.health();
  const rule = TelegramRule.load();
  const dataDir = config.dataDir;
  const snapshots = dataDir === undefined ? undefined : new SnapshotStore(join(dataDir, "sessions"), Date.now, log);
  const noCode = new Set(["sgbd_unreadable", "job_not_found", "ecu_not_found", "bad_request", "agent_outdated", "not_found"]);
  const preflight = new Preflight({
    describe: async (ecu, job) => {
      try {
        const d = await client.describeFileJob({ ecu, job });
        return { code: d.code ?? null, variant: d.variant ?? d.ecu, results: d.results.map((r) => ({ name: r.name, comment: r.comment ?? "" })) };
      } catch (e) {
        const code = (e as { code?: string }).code;
        if (code !== undefined && noCode.has(code)) return null;
        throw e;
      }
    },
    storedVariant: (ecu) => snapshots?.newestVariant(ecu) ?? null,
    rule,
    cachePath: dataDir === undefined ? null : join(dataDir, "preflight-cache.json"),
    stamp: `agent ${health.version}; telegrams ${health.telegramsSha256?.toLowerCase() ?? "unknown"}`,
    log,
  });

  let jobs: string[];
  if (mode === "regression") {
    const sessionDir = dataDir === undefined ? null : join(dataDir, "sessions");
    const sessions = sessionDir === null ? [] : readdirSync(sessionDir).filter((n) => n.endsWith(".json")).map((n) => readJson(join(sessionDir, n)) as { reads?: Record<string, SeenRead> } | null).filter((s) => s !== null);
    const last = config.historyPath === undefined ? null : readJson(config.historyPath);
    let audit: string[] = [];
    try {
      audit = readFileSync(config.auditLogPath, "utf8").split("\n");
    } catch {
      log(`warning: audit log ${config.auditLogPath} not readable`);
    }
    const set = new Set(collectJobs(sessions, (last ?? {}) as never, audit));
    // The vehicle_status batch exactly as server.ts sends it.
    for (const b of vehicleBatch(config.voltageSources)) set.add(key(b.ecu, b.job));
    jobs = [...set].sort();
  } else {
    const map = readFileSync(fileURLToPath(new URL("../skills/bimmer-bridge/references/ecu-map.md", import.meta.url)), "utf8");
    jobs = ecuMapModules(map).flatMap((e) => WARM_JOBS.map((j) => `${e}:${j}`));
  }

  const counts = { clear: 0, not_checked: 0, would_latch: 0 };
  for (const k of jobs) {
    const i = k.indexOf(":");
    const ecu = k.slice(0, i);
    const job = k.slice(i + 1);
    const v = await preflight.check(ecu, job);
    counts[v.verdict]++;
    if (v.verdict !== "clear") console.log(`${v.verdict}\t${k}\tvariant=${v.variant || "-"}\t${v.detail}`);
  }
  console.log(`${mode}: ${jobs.length} jobs: clear ${counts.clear}, not_checked ${counts.not_checked}, would_latch ${counts.would_latch}`);
  return counts.would_latch > 0 ? 1 : 0;
}

if (import.meta.main) {
  main().then(
    (c) => process.exit(c),
    (e: unknown) => {
      console.error(`error: ${e instanceof Error ? e.message : String(e)}`);
      process.exit(3);
    },
  );
}
