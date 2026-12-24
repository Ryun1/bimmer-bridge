import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CP1252_HIGH } from "../src/formatCommon.js";
import { DEFAULT_POLICY_PATH, DEFAULT_DENY_REASONS_PATH, loadDenyReasons, jobNotAllowed, DEFAULT_TELEGRAMS_PATH, PolicyGuard, evaluate, fileSha256, findDuplicateKey, findNonIntegerLiteral, parsePolicy } from "../src/policy.js";
import { BridgeError } from "../src/errors.js";

const REPO_POLICY = fileURLToPath(new URL("../../policy/policy.json", import.meta.url));
const CASES_PATH = fileURLToPath(new URL("../../policy/cases/policy-cases.json", import.meta.url));

interface Case {
  ecu: string;
  job: string;
  args?: string;
  results?: string;
  allowed: boolean;
  rule: string;
  screen: boolean;
  note?: string;
}

const policyText = readFileSync(REPO_POLICY, "utf8");
const policy = parsePolicy(policyText);
const cases = (JSON.parse(readFileSync(CASES_PATH, "utf8")) as { cases: Case[] }).cases;

describe("policy/cases/policy-cases.json (shared with the agent)", () => {
  it("has cases", () => {
    expect(cases.length).toBeGreaterThan(100);
  });

  it.each(cases.map((c, i) => [i, `${JSON.stringify(c.ecu)} ${JSON.stringify(c.job)}${c.note ? ` — ${c.note}` : ""}`, c] as const))(
    "case %i: %s",
    (_i, _name, c) => {
      const v = evaluate(policy, { ecu: c.ecu, job: c.job, args: c.args, results: c.results });
      expect(v).toEqual({ allowed: c.allowed, rule: c.rule, screen: c.screen });
    },
  );
});

const PARSE_CASES_PATH = fileURLToPath(new URL("../../policy/cases/policy-parse-cases.json", import.meta.url));
const parseCases = (JSON.parse(readFileSync(PARSE_CASES_PATH, "utf8")) as { cases: { name: string; valid: boolean; text: string }[] }).cases;

describe("policy/cases/policy-parse-cases.json (shared with the agent: both parsers accept and refuse the same texts)", () => {
  it("has both kinds", () => {
    expect(parseCases.some((c) => c.valid)).toBe(true);
    expect(parseCases.filter((c) => !c.valid).length).toBeGreaterThan(30);
  });

  it.each(parseCases.map((c, i) => [i, c.name, c] as const))("case %i: %s", (_i, _name, c) => {
    if (c.valid) {
      expect(() => parsePolicy(c.text)).not.toThrow();
    } else {
      expect(() => parsePolicy(c.text)).toThrow();
      const g = PolicyGuard.load("/x/policy.json", () => c.text);
      expect(g.version).toBeNull();
      expect(g.error).not.toBeNull();
    }
  });
});

describe("findDuplicateKey", () => {
  it.each([
    ['{"a":1,"b":2}', null],
    ['{"a":1,"a":2}', "a"],
    ['{"a":{"x":1},"b":{"x":2}}', null],
    ['{"a":[{"x":1},{"x":2}]}', null],
    ['{"a":[{"x":1,"x":2}]}', "x"],
    ['{"a":"\\"}{,\\"b\\":","b":1}', null],
    ['{"a":["a","a"]}', null],
    ['{"\\u0061":1,"a":2}', "a"],
    ['{"k":{"a":1},"k":2}', "k"],
    ['{}', null],
    ['[]', null],
  ] as const)("%s → %s", (text, dup) => {
    JSON.parse(text); // the cases are valid JSON
    expect(findDuplicateKey(text)).toBe(dup);
  });
});

describe("findNonIntegerLiteral (JSON.parse reads 3.0 as 3; the agent refuses it)", () => {
  it.each([
    ['{"version":3,"maxArgLength":10}', null],
    ['{"version":-0,"maxArgLength":0}', null],
    ['{"version":3.0}', "version"],
    ['{"version" : 3e0}', "version"],
    ['{"a":1,"maxArgLength":\n1E+1}', "maxArgLength"],
    ['{"\\u0076ersion":3.5}', "version"],
    ['{"allow":{"version":3.0}}', null],
    ['{"x":[{"version":3.0}],"version":3}', null],
    ['{"x":"\\"version\\":3.0","version":3}', null],
    ['{"version":"3.0"}', null],
    ['{"allow":{"byteArgs":{"FA":{"FA_STREAM2STRUCT":400}}}}', null],
    ['{"allow":{"byteArgs":{"FA":{"FA_STREAM2STRUCT":400.0}}}}', "allow.byteArgs.FA.FA_STREAM2STRUCT"],
    ['{"allow":{"restrictedEcus":{},"byteArgs":{"FA":{"INFO":1,"FA_STREAM2STRUCT":4e2}}}}', "allow.byteArgs.FA.FA_STREAM2STRUCT"],
    ['{"allow":{"byteArgs":{"FA":{"\\u0046A_X":4E+2}}}}', "allow.byteArgs.FA.FA_X"],
    ['{"allow":{"restrictedEcus":{"FA":{"X":4e2}}}}', null],
    ['{"byteArgs":{"FA":{"X":4e2}}}', null],
  ] as const)("%s → %s", (text, key) => {
    JSON.parse(text); // the cases are valid JSON
    expect(findNonIntegerLiteral(text)).toBe(key);
  });
});

describe("telegrams.json hash (compared with the agent's in vm_health)", () => {
  it("hashes the repo's policy/telegrams.json by default", () => {
    const path = fileURLToPath(new URL("../../policy/telegrams.json", import.meta.url));
    expect(DEFAULT_TELEGRAMS_PATH).toBe(path);
    expect(fileSha256()).toBe(createHash("sha256").update(readFileSync(path)).digest("hex"));
  });

  it("is null when the file cannot be read", () => {
    expect(
      fileSha256("/x/telegrams.json", () => {
        throw new Error("ENOENT");
      }),
    ).toBeNull();
  });
});

describe("policy loading", () => {
  it("resolves the repo's policy/policy.json by default", () => {
    expect(DEFAULT_POLICY_PATH).toBe(REPO_POLICY);
    const g = PolicyGuard.load();
    expect(g.error).toBeNull();
    expect(g.version).toBe(8);
    expect(g.revision).toMatch(/^2026-12-24: /);
  });

  it("reads descriptionScreen.ignore (the agent runs the screen; the Mac only validates it)", () => {
    expect(policy.version).toBe(8);
    expect(policy.screenIgnore).toEqual(["beschreibung", "umsetzer"]);
  });

  const failing: [string, () => string][] = [
    ["a missing file", () => {
      throw Object.assign(new Error("ENOENT: no such file or directory"), { code: "ENOENT" });
    }],
    ["invalid JSON", () => "{ not json"],
    ["a missing field", () => JSON.stringify({ ...JSON.parse(policyText), deny: undefined })],
    ["a wrong type", () => JSON.stringify({ ...JSON.parse(policyText), version: "1" })],
    ["an invalid pattern", () => JSON.stringify({ ...JSON.parse(policyText), namePattern: "([" })],
    ["an empty file", () => ""],
    ["no descriptionScreen.ignore", () => {
      const j = JSON.parse(policyText);
      delete j.descriptionScreen.ignore;
      return JSON.stringify(j);
    }],
    ["an upper-case ignore entry", () => {
      const j = JSON.parse(policyText);
      j.descriptionScreen.ignore = ["beschreibung", "Umsetzer"];
      return JSON.stringify(j);
    }],
    ["a duplicate ignore entry", () => {
      const j = JSON.parse(policyText);
      j.descriptionScreen.ignore = ["umsetzer", "umsetzer"];
      return JSON.stringify(j);
    }],
  ];

  it.each(failing)("fails closed on %s: every check refuses with policy_unavailable", (_name, read) => {
    const g = PolicyGuard.load("/x/policy.json", read);
    expect(g.version).toBeNull();
    expect(g.error).toContain("/x/policy.json");
    for (const fn of [
      () => g.require(),
      () => g.check({ ecu: "NVE_65", job: "FS_LESEN" }),
      () => g.evaluate({ ecu: "NVE_65", job: "IDENT" }),
      () => g.checkShape("NVE_65"),
    ]) {
      let err: unknown;
      try {
        fn();
      } catch (e) {
        err = e;
      }
      expect(err).toBeInstanceOf(BridgeError);
      expect((err as BridgeError).code).toBe("policy_unavailable");
      expect((err as BridgeError).message).toMatch(/so every EDIABAS tool refuses and nothing was sent\. The user needs to restore/);
      expect((err as BridgeError).message).not.toMatch(/VM/);
    }
  });
});

describe("PolicyGuard", () => {
  const g = PolicyGuard.fromPolicy(policy);

  it("check() throws job_not_allowed naming the rule, without suggesting a workaround", () => {
    try {
      g.check({ ecu: "NVE_65", job: "FS_LOESCHEN" });
      throw new Error("expected a refusal");
    } catch (e) {
      const err = e as BridgeError;
      expect(err.code).toBe("job_not_allowed");
      expect(err.rule).toBe("deny.substring:LOESCH");
      expect(err.message).toContain("deny.substring:LOESCH");
      expect(err.message).toMatch(/do not look for another/i);
    }
  });

  it("check() says a deny.ecuJobs refusal is a write despite the name, not a name rule", () => {
    try {
      g.check({ ecu: "ACSM60", job: "STATUS_ROC" });
      throw new Error("expected a refusal");
    } catch (e) {
      const err = e as BridgeError;
      expect(err.rule).toBe("deny.ecuJob");
      expect(err.message).toContain("rule deny.ecuJob: this job on this ECU sends a write service despite its name");
      expect(err.message).not.toContain("the job name marks it");
    }
  });

  it("refuses CAS STATUS_FBD_TELEGRAMM by the TELEGR substring (the skill says it is not available)", () => {
    expect(g.evaluate({ ecu: "CAS", job: "STATUS_FBD_TELEGRAMM" })).toMatchObject({ allowed: false, rule: "deny.substring:TELEGR" });
  });

  it("check() returns the verdict for an allowed job", () => {
    expect(g.check({ ecu: "NVE_65", job: "STATUS_X" })).toEqual({ allowed: true, rule: "allow.pattern", screen: true });
  });

  it("checkShape() checks names only: describing a denied job is allowed", () => {
    expect(() => g.checkShape("NVE_65", "FS_LOESCHEN")).not.toThrow();
    expect(() => g.checkShape("NVE_65")).not.toThrow();
    expect(() => g.checkShape("../TMODE")).toThrow(/shape\.ecu/);
    expect(() => g.checkShape("NVE_65", "FS_LESEN\n")).toThrow(/shape\.job/);
  });

  it("requires a full match even when the file's pattern is not anchored", () => {
    const p = parsePolicy(JSON.stringify({ ...JSON.parse(policyText), namePattern: "[A-Z_]{1,64}" }));
    expect(evaluate(p, { ecu: "NVE;X", job: "IDENT" }).rule).toBe("shape.ecu");
  });
});

describe("PolicyGuard.sha256", () => {
  it("is the SHA-256 of the exact bytes of the policy file", () => {
    const g = PolicyGuard.load();
    expect(g.sha256).toBe(createHash("sha256").update(readFileSync(DEFAULT_POLICY_PATH)).digest("hex"));
  });

  it("is null when the file did not load", () => {
    expect(PolicyGuard.load("/nonexistent/policy.json").sha256).toBeNull();
  });
});

describe("policy v7 and deny reasons", () => {
  const g = PolicyGuard.load();

  it("v7 refuses CAS latch and key-material jobs on every CAS name", () => {
    for (const ecu of ["CAS", "D_CAS", "CAS_RR"])
      for (const job of ["STATUS_WAKEUP_HISTORY", "STATUS_CAS_DIAGNOSE", "STATUS_EWS4_SK", "STATUS_ISN", "STATUS_SCHLUESSEL_DATEN"])
        expect(g.evaluate({ ecu, job })).toMatchObject({ allowed: false, rule: "deny.ecuJob" });
    expect(g.evaluate({ ecu: "CAS", job: "STATUS_TRSP_DATEN" }).allowed).toBe(true);
    expect(g.evaluate({ ecu: "NVE_65", job: "STATUS_PAIRING" }).allowed).toBe(false);
  });

  it("reason for a refused job comes from deny-reasons.json", () => {
    expect(g.reason("cas", "STATUS_WAKEUP_HISTORY")).toMatch(/\$31 2A.*latch/);
    expect(g.reason("NVE_65", "STATUS_PAIRING")).toMatch(/31 FA/);
    expect(g.reason("CAS", "STATUS_TRSP_DATEN")).toBeUndefined();
    expect(g.evaluate({ ecu: "CAS", job: "STATUS_ISN" })).toMatchObject({ reason: expect.stringMatching(/key secrets/) });
  });

  it("every job in every CAS-family deny list has a reason", () => {
    const reasons = loadDenyReasons(DEFAULT_DENY_REASONS_PATH);
    const v7 = ["STATUS_FBD_DATEN", "STATUS_HS_DATEN", "STATUS_WAKEUP_HISTORY", "STATUS_KL15_ABSCHALTUNG", "STATUS_CC_DATEN_ARG", "STATUS_FNDCOM_FUNKTION", "STATUS_CAS_DIAGNOSE", "STATUS_EWS4_SK", "STATUS_ISN", "STATUS_SCHLUESSEL_DATEN", "STATUS_MECHANISCHER_SCHLUESSELCODE", "STATUS_TRANSPONDER_PAGE", "STATUS_XTRSP_TEST_DATA"];
    const ecus = [...policy.denyEcuJobs].filter(([, jobs]) => v7.some((j) => jobs.has(j))).map(([ecu]) => ecu);
    expect(ecus).toEqual(expect.arrayContaining(["CAS", "CAS4", "CAS4_2", "D_0032", "D_RLS", "D_CAS"]));
    for (const ecu of ecus)
      for (const job of policy.denyEcuJobs.get(ecu)!) {
        if (!v7.includes(job)) continue;
        expect(reasons.has(`${ecu}:${job}`) || reasons.has(`*:${job}`), `${ecu} ${job}`).toBe(true);
      }
    expect(reasons.has("*:STATUS_PAIRING")).toBe(true);
    expect(reasons.get("*:STATUS_EWS4_SK")).toMatch(/STAT_EWS4_SERVER_SK, STAT_EWS4_CLIENT_SK in CAS\.prg; STAT_EWS4_TRSP_SK, STAT_EWS4_DMEDDE_SK in cas4\.prg/);
  });

  it("a bad reasons file logs and yields no reasons, policy still loads", () => {
    const dir = mkdtempSync(join(tmpdir(), "reasons-"));
    const bad = join(dir, "deny-reasons.json");
    writeFileSync(bad, "[]");
    expect(loadDenyReasons(bad).size).toBe(0);
    expect(loadDenyReasons(join(dir, "missing.json")).size).toBe(0);
    const guard = PolicyGuard.load(DEFAULT_POLICY_PATH, undefined, bad);
    expect(guard.error).toBeNull();
    expect(guard.reason("CAS", "STATUS_ISN")).toBeUndefined();
    expect(guard.evaluate({ ecu: "CAS", job: "STATUS_ISN" })).toEqual({ allowed: false, rule: "deny.ecuJob", screen: false });
  });

  it("jobNotAllowed with a reason ends with (rule deny.ecuJob: <reason>)", () => {
    const e = jobNotAllowed("CAS", "STATUS_ISN", "deny.ecuJob", "returns keys");
    expect(e.message).toContain("(rule deny.ecuJob: returns keys).");
    expect(() => g.check({ ecu: "CAS", job: "STATUS_ISN" })).toThrow(/\(rule deny\.ecuJob: returns immobiliser/);
  });
});

describe("policy version 8: allow.byteArgs (the vehicle-order decoder's byte argument)", () => {
  // The refusal text must be true for the decoder's byte argument too (it is shown in the "not stored" line).
  it("shape.args names both argument rules in one sentence", () => {
    const e = jobNotAllowed("FA", "FA_STREAM2STRUCT", "shape.args");
    expect(e.message).toContain(
      "(rule shape.args: the arguments are too long or have a character the bridge does not accept: for a job listed in allow.byteArgs, up to that many characters, each a Windows-1252 byte 0x01-0xFF; for every other job, printable ASCII up to maxArgLength).",
    );
  });

  const W1252_PATH = fileURLToPath(new URL("../../policy/cases/win1252-cases.json", import.meta.url));
  const bytes = (JSON.parse(readFileSync(W1252_PATH, "utf8")) as { bytes: { byte: string; cp: string }[] }).bytes;
  /** The characters .NET decodes Windows-1252 bytes 0x01-0xFF to. */
  const decoded = new Set(bytes.filter((b) => b.byte !== "00").map((b) => parseInt(b.cp, 16)));
  const decoder = (args: string) => evaluate(policy, { ecu: "FA", job: "FA_STREAM2STRUCT", args });

  it("makes FA a restricted ECU whose decoder takes up to 400 characters", () => {
    expect([...policy.restrictedEcus.get("FA")!]).toEqual(["INFO", "_JOBS", "_JOBCOMMENTS", "_ARGUMENTS", "_RESULTS", "_VERSIONINFO", "_TABLES", "_TABLE", "FA_STREAM2STRUCT"]);
    expect([...policy.byteArgs]).toEqual([["FA", new Map([["FA_STREAM2STRUCT", 400]])]]);
  });

  it("allows 400 characters and refuses 401 (shape.args)", () => {
    expect(decoder("A".repeat(400))).toEqual({ allowed: true, rule: "allow.ecu", screen: false });
    expect(decoder("\u00ff".repeat(400))).toEqual({ allowed: true, rule: "allow.ecu", screen: false });
    expect(decoder("A".repeat(401))).toEqual({ allowed: false, rule: "shape.args", screen: false });
    expect(decoder("")).toEqual({ allowed: true, rule: "allow.ecu", screen: false });
  });

  it("CP1252_HIGH is what policy/cases/win1252-cases.json decodes bytes 0x80-0x9F to", () => {
    const high = bytes.filter((b) => parseInt(b.byte, 16) >= 0x80 && parseInt(b.byte, 16) <= 0x9f).map((b) => String.fromCharCode(parseInt(b.cp, 16)));
    expect(high.join("")).toBe(CP1252_HIGH);
  });

  it("accepts exactly the 255 characters Windows-1252 decodes its non-zero bytes to", () => {
    expect(decoded.size).toBe(255);
    const wrong: string[] = [];
    for (let u = 0; u <= 0xffff; u++) {
      if (decoder(String.fromCharCode(u)).allowed !== decoded.has(u)) wrong.push(u.toString(16));
    }
    expect(wrong).toEqual([]);
    expect(decoder("\u{1F600}").rule).toBe("shape.args");
  });

  it("gives no other job, and no result filter, a byte argument", () => {
    expect(evaluate(policy, { ecu: "FA", job: "INFO", args: "A".repeat(201) }).rule).toBe("shape.args");
    expect(evaluate(policy, { ecu: "FA", job: "FA_STREAM2STRUCT", results: "A".repeat(201) }).rule).toBe("shape.results");
    expect(evaluate(policy, { ecu: "FA", job: "FA_STREAM2STRUCT", results: "\u00e4" }).rule).toBe("shape.results");
    expect(evaluate(policy, { ecu: "CAS", job: "C_FA_LESEN", args: "\u20ac" }).rule).toBe("shape.args");
    expect(evaluate(policy, { ecu: "E60", job: "FA_STREAM2STRUCT", args: "1" }).rule).toBe("ecu_restricted");
  });

  it("refuses a file whose byteArgs names a job outside its ECU's restricted list, naming the job", () => {
    const j = JSON.parse(policyText);
    j.allow.byteArgs.FA.FA_STREAM_FOR_ECU = 400;
    expect(() => parsePolicy(JSON.stringify(j))).toThrow(/FA_STREAM_FOR_ECU/);
    const g = PolicyGuard.load("/x/policy.json", () => JSON.stringify(j));
    expect(g.version).toBeNull();
    expect(g.error).toMatch(/FA_STREAM_FOR_ECU/);
  });

  it("still loads a version 7 file (no byteArgs): no job takes a byte argument", () => {
    const j = JSON.parse(policyText);
    delete j.allow.byteArgs;
    j.version = 7;
    const p = parsePolicy(JSON.stringify(j));
    expect(p.version).toBe(7);
    expect(p.byteArgs.size).toBe(0);
    expect(evaluate(p, { ecu: "FA", job: "FA_STREAM2STRUCT", args: "1;A" }).allowed).toBe(true);
    expect(evaluate(p, { ecu: "FA", job: "FA_STREAM2STRUCT", args: "\u00ff" }).rule).toBe("shape.args");
  });
});
