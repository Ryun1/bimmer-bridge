import { describe, expect, it } from "vitest";
import type { DescribeFileList } from "../src/agentClient.js";
import { BridgeError, agentError } from "../src/errors.js";
import { findJobs } from "../src/findJobs.js";
import type { Verdict } from "../src/policy.js";

type J = DescribeFileList["jobs"][number];
const ok = { allowed: true, rule: "allow.prefix:STATUS_", review: "passed" };

function job(name: string, o: Partial<J> = {}): J {
  return { name, comment: null, verdict: ok, ...o };
}

function list(ecu: string, jobs: J[]): DescribeFileList {
  return { ecu, file: `${ecu}.prg`, source: "file", jobs, info: {}, tables: [] } as DescribeFileList;
}

function stub(
  read: (q: { ecu: string; detail?: boolean | undefined }) => DescribeFileList | Error,
  mac: (job: string) => Verdict = () => ({ allowed: true, rule: "allow.prefix:STATUS_", screen: true }),
  kind: "vm" | "native" = "vm",
) {
  const reads: { ecu: string; detail?: boolean | undefined }[] = [];
  return {
    reads,
    deps: {
      policy: {
        checkShape: (ecu: string) => {
          if (!/^[A-Za-z0-9_]+$/.test(ecu)) throw new BridgeError("job_not_allowed", "refused");
        },
        evaluate: (r: { job: string }) => mac(r.job),
      },
      client: {
        kind,
        describeFileJobs: async (q: { ecu: string; detail?: boolean | undefined }) => {
          reads.push(q);
          const r = read(q);
          if (r instanceof Error) throw r;
          return r;
        },
      },
    },
  };
}

describe("findJobs", () => {
  it("ranks by terms matched across name, comment, args and results", async () => {
    const s = stub(() =>
      list("CAS_4", [
        job("STATUS_FBD_FELDSTAERKE", {
          comment: "Feldstaerke der Antenne\nzweite Zeile",
          arguments: [{ name: "SCHLUESSEL_NR", type: "int" }],
          results: [{ name: "STAT_FBD", comment: "Wert" }, { name: "OTHER", comment: "x" }],
        }),
        job("STATUS_ANTENNE", { comment: "nichts" }),
        job("STATUS_OEL"),
        job("STATUS_A_FBD", { results: [{ name: "R", comment: "Funk" }] }),
      ]),
    );
    const text = await findJobs(s.deps, ["CAS_4"], ["fbd", "antenne", "schluessel", "funk"], false);
    expect(s.reads).toEqual([{ ecu: "CAS_4", detail: true }]);
    const lines = text.split("\n");
    expect(lines[0]).toContain("3 of 4 jobs match FBD, ANTENNE, SCHLUESSEL, FUNK");
    expect(lines[1]).toBe("  STATUS_FBD_FELDSTAERKE  [3 terms]  allowed (rule allow.prefix:STATUS_)");
    expect(lines[2]).toBe("    Feldstaerke der Antenne");
    expect(lines[3]).toBe("    args: SCHLUESSEL_NR (int)");
    expect(lines[4]).toBe("    matching results: STAT_FBD — Wert");
    expect(text.indexOf("STATUS_A_FBD")).toBeLessThan(text.indexOf("STATUS_ANTENNE"));
    expect(text).not.toContain("STATUS_OEL");
    expect(lines.at(-1)).toBe("  ediabas_describe CAS_4 job=<JOB> shows what a job sends.");
  });

  it("allowedOnly drops refused jobs and keeps needs-review", async () => {
    const s = stub(
      () =>
        list("CAS_4", [
          job("STATUS_FBD_A"),
          job("STEUERN_FBD_B"),
          job("STATUS_FBD_C", { verdict: { allowed: true, rule: "allow.prefix:STATUS_", review: "needs_review" } }),
        ]),
      (j) => (j.startsWith("STEUERN") ? { allowed: false, rule: "deny.substring:STEUER", screen: false } : { allowed: true, rule: "allow.prefix:STATUS_", screen: true }),
    );
    const all = await findJobs(s.deps, ["CAS_4"], ["FBD"], false);
    expect(all).toContain("STEUERN_FBD_B  [1 term]  refused (rule deny.substring:STEUER)");
    const text = await findJobs(s.deps, ["CAS_4"], ["FBD"], true);
    expect(text).not.toContain("STEUERN_FBD_B");
    expect(text).toContain("STATUS_FBD_A  [1 term]  allowed (rule allow.prefix:STATUS_)");
    expect(text).toContain("STATUS_FBD_C  [1 term]  allowed (rule allow.prefix:STATUS_); agent: needs review");
  });

  it("caps at 25 per ECU with the more line", async () => {
    const jobs = Array.from({ length: 30 }, (_, i) => job(`STATUS_FBD_${String(i).padStart(2, "0")}`));
    const text = await findJobs(stub(() => list("CAS_4", jobs)).deps, ["CAS_4"], ["FBD"], false);
    expect(text.split("\n").filter((l) => l.startsWith("  STATUS_FBD_"))).toHaveLength(25);
    expect(text).toContain("  … 5 more; add a term or narrow ecus");
  });

  it("an agent without detail falls back and says results were not searched", async () => {
    const s = stub((q) => (q.detail ? agentError(400, "bad_request", "unknown parameter", { parameter: "detail" }) : list("CAS_4", [job("STATUS_FBD", { comment: "x" })])));
    const text = await findJobs(s.deps, ["CAS_4"], ["FBD"], false);
    expect(s.reads).toEqual([{ ecu: "CAS_4", detail: true }, { ecu: "CAS_4" }]);
    expect(text).toContain("results not searched: the agent in the VM is older than 0.12.0 (run the Update line)");
    expect(text).toContain("STATUS_FBD  [1 term]");
  });

  it("on the VM, the per-ECU line names the SGBD file in the VM", async () => {
    const text = await findJobs(stub(() => list("CAS_4", [job("STATUS_FBD")])).deps, ["CAS_4"], ["FBD"], false);
    expect(text.split("\n")[0]).toBe("CAS_4: 1 of 1 jobs match FBD (read from the SGBD file in the VM; nothing sent to the car).");
  });

  it("on native, an engine without detail falls back and names the engine, not the VM", async () => {
    const s = stub((q) => (q.detail ? agentError(400, "bad_request", "unknown key", { parameter: "detail" }) : list("CAS_4", [job("STATUS_FBD", { comment: "x" })])), undefined, "native");
    const text = await findJobs(s.deps, ["CAS_4"], ["FBD"], false);
    expect(s.reads).toEqual([{ ecu: "CAS_4", detail: true }, { ecu: "CAS_4" }]);
    expect(text).toContain("results not searched: this ediabasd's describeFile has no detail (rebuild ediabasd from this checkout and restart Claude (Cmd+Q))");
    expect(text).not.toContain("update-mac.sh");
    expect(text).toContain("STATUS_FBD  [1 term]");
    expect(text).not.toContain("VM");
  });

  it("on native, a result name is found and the per-ECU line names the SGBD file, not the VM", async () => {
    const s = stub(() => list("CAS_4", [job("STATUS_X", { results: [{ name: "STAT_FBD_WERT", type: "int", comment: "" }] })]), undefined, "native");
    const text = await findJobs(s.deps, ["CAS_4"], ["FBD"], false);
    expect(s.reads).toEqual([{ ecu: "CAS_4", detail: true }]);
    expect(text).toContain("STATUS_X  [1 term]");
    expect(text).toContain("matching results: STAT_FBD_WERT");
    expect(text.split("\n")[0]).toBe("CAS_4: 1 of 1 jobs match FBD (read from the SGBD file; nothing sent to the car).");
    expect(text).not.toContain("VM");
  });

  it("refuses a bad ECU name before any read, and one ECU's error prints in its place", async () => {
    const s = stub(() => list("X", []));
    await expect(findJobs(s.deps, ["CAS_4", "bad name!"], ["FBD"], false)).rejects.toThrow();
    expect(s.reads).toHaveLength(0);
    const s2 = stub((q) => (q.ecu === "A" ? new BridgeError("ecu_not_found", "no A") : list("B", [job("STATUS_FBD")])));
    const text = await findJobs(s2.deps, ["A", "B"], ["FBD"], false);
    expect(text).toContain("[ecu_not_found] no A");
    expect(text).toContain("STATUS_FBD  [1 term]");
  });

  it("shows the reason after the Mac rule", async () => {
    const s = stub(() => list("CAS", [job("STATUS_ISN")]), () => ({ allowed: false, rule: "deny.ecuJob", screen: false, reason: "returns keys" }));
    const text = await findJobs(s.deps, ["CAS"], ["ISN"], false);
    expect(text).toContain("refused (rule deny.ecuJob: returns keys)");
  });
});
