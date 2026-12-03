import { describe, expect, it } from "vitest";
import { collectAuditJobs, collectJobs, ecuMapModules } from "../preflight-check.ts";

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
