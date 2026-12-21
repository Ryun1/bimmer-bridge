import { spawn as nodeSpawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadConfig } from "../../mac-mcp/src/config.ts";
import { NativeClient, type NativeHealth, type SpawnFn } from "../../mac-mcp/src/nativeClient.ts";
import { PolicyGuard, fileSha256 } from "../../mac-mcp/src/policy.ts";
import { collectAuditJobs, collectJobs, ecuMapModules, openBackend } from "../preflight-check.ts";

type Sessions = Parameters<typeof collectJobs>[0];
const set = (status: string) => ({ JOB_STATUS: status });
const read = (ecu: string, job: string, status: string) => ({ ecu, job, sets: [set(status)] });
const line = (tool: string, outcome: string, ecu: string, job: string) => `2026-11-23T10:00:00.000Z\t${tool}\t${outcome}\t12\tecu=${ecu}\tjob=${job}\n`;

describe("collectJobs", () => {
  it("takes the jobs seen OKAY in the sessions, upper-cased and deduplicated", () => {
    const sessions: Sessions = [{ reads: { a: read("n62_tue", "fs_lesen", "OKAY"), b: read("N62_TUE", "FS_LESEN", "OKAY") } }, { reads: { c: read("CAS", "IDENT", "OKAY") } }];
    expect(collectJobs(sessions, {}).sort()).toEqual(["CAS:IDENT", "N62_TUE:FS_LESEN"]);
  });

  it("leaves out a read whose sets are not all OKAY, or that has none", () => {
    const sessions: Sessions = [{ reads: { a: read("CAS", "IDENT", "ERROR_ECU_REJECTED"), b: { ecu: "CAS", job: "X", sets: [] }, c: { ecu: "CAS", job: "Y", sets: [set("OKAY"), set("ERROR")] } } }];
    expect(collectJobs(sessions, {})).toEqual([]);
  });

  it("takes last-reads.json by its ECU:JOB key, OKAY only", () => {
    const last = { "kgm_60:status_x": { current: { sets: [set("OKAY")] } }, "KGM_60:BAD": { current: { sets: [set("ERROR")] } } };
    expect(collectJobs([], last)).toEqual(["KGM_60:STATUS_X"]);
  });
});

describe("collectAuditJobs", () => {
  it("takes ok audit lines of the ediabas tools: paired for job(s), crossed for read_faults", () => {
    const lines = [
      line("ediabas_job", "ok", "CAS", "IDENT"),
      line("ediabas_jobs", "ok", "D_MOTOR,KGM_60", "IDENT,STATUS_WUP"),
      line("ediabas_read_faults", "ok", "CAS,KOMB60", "FS_LESEN,IS_LESEN"),
      line("ediabas_job", "telegram_not_allowed", "CAS", "REFUSED"),
      line("vm_health", "ok", "x", "y"),
      line("ediabas_vehicle_status", "ok", "(vehicle)", "STATUS_ZUENDUNG,voltages"),
    ];
    expect(collectAuditJobs(lines).sort()).toEqual(["CAS:FS_LESEN", "CAS:IDENT", "CAS:IS_LESEN", "D_MOTOR:IDENT", "KGM_60:STATUS_WUP", "KOMB60:FS_LESEN", "KOMB60:IS_LESEN"]);
  });

  it("leaves out a call that ended part-way in a final-class error (B15) or was cancelled, though its line carries frames=", () => {
    const withFrames = (tool: string, outcome: string, ecu: string, job: string) => line(tool, outcome, ecu, job).replace("\n", "\tframes=3\tframesSha=0123456789ab\n");
    const lines = [
      withFrames("ediabas_read_faults", "frame_refused", "CAS,KOMB60", "FS_LESEN"),
      withFrames("ediabas_jobs", "job_timeout", "D_MOTOR,KGM_60", "IDENT,STATUS_WUP"),
      withFrames("ediabas_jobs", "cancelled", "CAS", "IDENT"),
      withFrames("ediabas_job", "ok", "NVE_65", "IDENT"),
    ];
    expect(collectAuditJobs(lines)).toEqual(["NVE_65:IDENT"]);
  });

  it("drops the truncated tail of an audit line and unpaired entries", () => {
    const lines = [line("ediabas_jobs", "ok", "CAS,KGM_60,KOMB60", "IDENT,STATUS_WUP,STATUS_KL…"), line("ediabas_jobs", "ok", "CAS,KGM_60", "IDENT"), "garbage\n"];
    expect(collectAuditJobs(lines).sort()).toEqual(["CAS:IDENT", "KGM_60:STATUS_WUP"]);
  });

  it("leaves out what a session or last read proved OKAY, so the audit-only set is only the unproven", () => {
    const lines = [line("ediabas_jobs", "ok", "CAS,CAS", "IDENT,STATUS_WAKEUP_HISTORY")];
    const proven = collectJobs([{ reads: { a: read("CAS", "IDENT", "OKAY") } }], {});
    expect(collectAuditJobs(lines, proven)).toEqual(["CAS:STATUS_WAKEUP_HISTORY"]);
  });
});

describe("ecuMapModules", () => {
  it("lists the prg modules of the map's tables, not the interface, utility or groups", () => {
    const md = ["| Module | Name | R | C | D |", "|---|---|---|---|---|", "| Night | `NVE_65` (`prg`) | `NVE_65` | x | y |", "| G | `D_NVE` (`grp`) | z | z | z |", "| I | `TMODE` | `TMODE` | z | z |", "| U | `UTILITY` | n | z | z |", "| K | `KGM_60` (`prg`) | `KGM_60` | z | z |", "| N | `NVE_65` (`prg`) | `NVE_65` | z | z |"].join("\n");
    expect(ecuMapModules(md)).toEqual(["NVE_65", "KGM_60"]);
  });
});

// openBackend against the scripted stand-in for `ediabasd serve` (mac-mcp/test/fakeEdiabasd.ts).
// Never starts the real engine or opens a device. Every response is synthetic.
describe("openBackend", () => {
  const FAKE = fileURLToPath(new URL("../../mac-mcp/test/fakeEdiabasd.ts", import.meta.url));
  let dir: string;
  let logPath: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "preflight-check-"));
    logPath = join(dir, "log.jsonl");
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  /** Whole lines of the fake's log only. */
  function readLog(): { kind: "req" | "ans"; line?: string }[] {
    if (!existsSync(logPath)) return [];
    const text = readFileSync(logPath, "utf8");
    return text
      .slice(0, text.lastIndexOf("\n") + 1)
      .split("\n")
      .filter((l) => l.trim())
      .map((l) => JSON.parse(l) as { kind: "req" | "ans"; line?: string });
  }

  /** Runs the fake with Node in place of the binary; the binary's arguments are passed on. */
  function fakeSpawn(script: unknown[]): SpawnFn {
    return (_command, args, options) =>
      nodeSpawn(process.execPath, [FAKE, ...args], {
        ...options,
        env: { ...options.env, FAKE_EDIABASD_SCRIPT: JSON.stringify(script), FAKE_EDIABASD_LOG: logPath },
      });
  }

  const policy = PolicyGuard.load();
  const health: NativeHealth = {
    engine: "ediabasd-zig",
    version: "0.0.0",
    kline: "0.1.0",
    ecuPath: "/Users/test/ediabas-ecu/Ecu",
    cable: { state: "free", port: "/dev/cu.usbserial-X", latency: "1ms", holders: [] },
    policyVersion: policy.version,
    policySha256: policy.sha256,
    gate: { ruleVersion: 2, list: (fileSha256() ?? "").slice(0, 12), matches: true },
    latch: null,
    approvals: { pinned: 0, ignored: 0, entries: [], hash: "h0" },
  };
  const nativeConfig = loadConfig({ EDIABAS_BACKEND: "native", EDIABASD_PATH: "/fake/ediabasd" }, "/h").config;

  it("openBackend on native asks the engine's health once and stamps the cache as the server does", async () => {
    const b = await openBackend(nativeConfig, { log: () => {}, spawn: fakeSpawn([{ answer: { ok: true, result: { ...health, engine: "ediabasd-zig", version: "0.15.0" } } }]) });
    try {
      expect(b.client).toBeInstanceOf(NativeClient);
      expect(b.health.version).toBe("ediabasd-zig 0.15.0");
      expect(b.health.telegramsSha256).toBe(fileSha256());
      expect(readLog().filter((l) => l.kind === "req").map((l) => JSON.parse(l.line!).method)).toEqual(["health"]);
    } finally {
      b.close();
    }
  });

  it("openBackend on native with a config error starts nothing and says why", async () => {
    await expect(openBackend({ ...nativeConfig, backendError: "ediabasdPath is relative" }, { log: () => {}, spawn: fakeSpawn([]) })).rejects.toThrow(/ediabasdPath is relative/);
    expect(readLog()).toEqual([]);
  });

  it("a setting that asks for the VM backend is refused as the server refuses it, and starts nothing", async () => {
    const vm = loadConfig({ EDIABAS_BACKEND: "vm", EDIABASD_PATH: "/fake/ediabasd" }, "/h").config;
    await expect(openBackend(vm, { log: () => {}, spawn: fakeSpawn([]) })).rejects.toThrow(/removed after 0\.15\.0/);
    expect(readLog()).toEqual([]);
  });
});
