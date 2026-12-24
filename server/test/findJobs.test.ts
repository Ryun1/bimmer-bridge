import { describe, expect, it } from "vitest";
import type { DescribeFileList } from "../src/apiTypes.js";
import { BridgeError, engineError } from "../src/errors.js";
import { findJobs } from "../src/findJobs.js";
import type { WouldRefuse } from "../src/formatEdiabas.js";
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
  wouldRefuse: WouldRefuse = () => null,
) {
  const reads: { ecu: string; detail?: boolean | undefined }[] = [];
  return {
    reads,
    deps: {
      wouldRefuse,
      policy: {
        checkShape: (ecu: string) => {
          if (!/^[A-Za-z0-9_]+$/.test(ecu)) throw new BridgeError("job_not_allowed", "refused");
        },
        evaluate: (r: { job: string }) => mac(r.job),
      },
      client: {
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
  it("a job whose code the telegram check would stop says so, and allowedOnly hides it", async () => {
    const jobs = [job("STATUS_MESSWERTE_OEL", { code: "bad" }), job("STATUS_FASTA6", { comment: "OEL", code: "ok" }), job("BOS_RESET_OEL", { code: "bad" })];
    const s = stub(
      () => list("N62_TUE", jobs),
      (name) => (name === "BOS_RESET_OEL" ? { allowed: false, rule: "deny.substring:RESET", screen: false } : { allowed: true, rule: "allow.pattern", screen: true }),
      (code) => (code === "bad" ? "sends $30 0E (InputOutputControlByLocalIdentifier); the telegram gate refuses it" : null),
    );
    const text = await findJobs(s.deps, ["N62_TUE"], ["OEL"], false);
    expect(text).toContain("STATUS_MESSWERTE_OEL  [1 term]  would be refused before sending: sends $30 0E (InputOutputControlByLocalIdentifier); the telegram gate refuses it");
    expect(text).toContain("STATUS_FASTA6  [1 term]  allowed (rule allow.pattern)");
    expect(text).toContain("BOS_RESET_OEL  [1 term]  refused (rule deny.substring:RESET)");
    const only = await findJobs(s.deps, ["N62_TUE"], ["OEL"], true);
    expect(only).toContain("(2 refused hidden)");
    expect(only).not.toContain("STATUS_MESSWERTE_OEL");
  });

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
    expect(s.reads).toEqual([{ ecu: "CAS_4", detail: true, code: true }]);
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
    expect(text).toContain("STATUS_FBD_C  [1 term]  allowed (rule allow.prefix:STATUS_); engine: needs review");
  });

  it("caps at 25 per ECU with the more line", async () => {
    const jobs = Array.from({ length: 30 }, (_, i) => job(`STATUS_FBD_${String(i).padStart(2, "0")}`));
    const text = await findJobs(stub(() => list("CAS_4", jobs)).deps, ["CAS_4"], ["FBD"], false);
    expect(text.split("\n").filter((l) => l.startsWith("  STATUS_FBD_"))).toHaveLength(25);
    expect(text).toContain("  … 5 more; add a term or narrow ecus");
  });

  it("an engine without detail falls back and names the engine, not the VM", async () => {
    const s = stub((q) => (q.detail ? engineError("bad_request", "unknown key", { parameter: "detail" }) : list("CAS_4", [job("STATUS_FBD", { comment: "x" })])));
    const text = await findJobs(s.deps, ["CAS_4"], ["FBD"], false);
    expect(s.reads).toEqual([{ ecu: "CAS_4", detail: true, code: true }, { ecu: "CAS_4", code: true }]);
    expect(text).toContain("results not searched: this ediabasd's describeFile has no detail (rebuild or reinstall the bridge so the server and the engine come from the same build, from a source checkout with scripts/update-mac.sh, and restart Claude with Cmd+Q)");
    expect(text).toContain("STATUS_FBD  [1 term]");
    expect(text).not.toContain("VM");
  });

  it("a result name is found and the per-ECU line names the SGBD file, not the VM", async () => {
    const s = stub(() => list("CAS_4", [job("STATUS_X", { results: [{ name: "STAT_FBD_WERT", type: "int", comment: "" }] })]));
    const text = await findJobs(s.deps, ["CAS_4"], ["FBD"], false);
    expect(s.reads).toEqual([{ ecu: "CAS_4", detail: true, code: true }]);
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
