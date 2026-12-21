import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { BridgeError } from "../../src/errors.js";
import { buildRequest, defaultObdPolicyPath, judgeLine, loadObdPolicy, type ObdRequest } from "../../src/obd/policy.js";

const REPO_POLICY = fileURLToPath(new URL("../../../policy/obd.json", import.meta.url));
const CASES_PATH = fileURLToPath(new URL("../../../policy/cases/obd-cases.json", import.meta.url));

interface LineCase {
  line: string;
  allowed: boolean;
  reason: string | null;
  note?: string;
}
interface RequestCase {
  request: ObdRequest;
  line: string | null;
  reason: string | null;
  note?: string;
}
const cases = JSON.parse(readFileSync(CASES_PATH, "utf8")) as { lines: LineCase[]; requests: RequestCase[] };
const p = loadObdPolicy(REPO_POLICY);

const hex2 = (n: number) => n.toString(16).toUpperCase().padStart(2, "0");

function tempFile(text: string): string {
  const path = join(mkdtempSync(join(tmpdir(), "obd-policy-")), "obd.json");
  writeFileSync(path, text);
  return path;
}

function loadError(path: string): BridgeError {
  try {
    loadObdPolicy(path);
  } catch (e) {
    if (e instanceof BridgeError) return e;
    throw e;
  }
  throw new Error("loadObdPolicy did not throw");
}

describe("loadObdPolicy", () => {
  it("finds the repo's policy/obd.json from the module", () => {
    expect(defaultObdPolicyPath()).toBe(REPO_POLICY);
    expect(loadObdPolicy(defaultObdPolicyPath()).version).toBe(1);
  });

  it("refuses a missing file with policy_unavailable", () => {
    const e = loadError(join(mkdtempSync(join(tmpdir(), "obd-policy-")), "absent.json"));
    expect(e.code).toBe("policy_unavailable");
    expect(e.message).toContain("policy/obd.json");
  });

  it("refuses a file that is not JSON", () => {
    expect(loadError(tempFile("{ not json")).code).toBe("policy_unavailable");
  });

  it("refuses a file of the wrong shape", () => {
    const good = JSON.parse(readFileSync(REPO_POLICY, "utf8")) as Record<string, unknown>;
    const variants: unknown[] = [
      { ...good, version: 2 },
      { ...good, extra: true },
      { ...good, services: { ...(good.services as object), "4": { name: "x", pid: "none", responseCount: false } } },
      { ...good, services: { ...(good.services as object), "04": { name: "clear", pid: "none", responseCount: false } } },
      { ...good, at: { ...(good.at as object), exact: ["ATZ", "atz"] } },
      { ...good, at: { ...(good.at as object), exact: ["STI"] } },
      { ...good, st: { exact: ["ATZ"] } },
      { ...good, at: { ...(good.at as object), timeout: { prefix: "ATST", min: "FF", max: "19" } } },
      { ...good, services: { ...(good.services as object), "09": { name: "x", pid: ["0g"], responseCount: false } } },
    ];
    for (const v of variants) expect(loadError(tempFile(JSON.stringify(v))).code, JSON.stringify(v).slice(0, 120)).toBe("policy_unavailable");
  });
});

describe("judgeLine: what the pattern refuses on its own (written down, not changed)", () => {
  it.each([
    ["\uFF21TZ", "fullwidth A: only ASCII upper case, digits and @ pass", "malformed"],
    ["\uFF10\uFF11\uFF10\uFF23", "fullwidth digits", "malformed"],
    ["010C\n", "a trailing newline ($ is the end of the line, not before a final \\n)", "malformed"],
    ["010C\r", "a trailing CR (the transport adds the one CR)", "malformed"],
    ["atz", "lower case", "malformed"],
    ["Atz", "mixed case", "malformed"],
    [" ATZ", "a leading space", "malformed"],
    ["ATZ ", "a trailing space", "malformed"],
    [" 010C", "a leading space before a request", "malformed"],
    ["010C ", "a trailing space after a request", "malformed"],
    ["ATST123", "ATST with a 3-digit tail (two hex digits only)", "at_not_listed"],
    ["ATST1", "ATST with a 1-digit tail", "at_not_listed"],
  ])("%j is refused: %s", (line, _why, reason) => {
    expect(judgeLine(p, line)).toEqual({ allowed: false, reason });
  });

  it("the same lines in their plain form pass, so the refusals above are about the form", () => {
    for (const line of ["ATZ", "010C", "ATST19"]) expect(judgeLine(p, line), line).toEqual({ allowed: true });
  });
});

describe("judgeLine: policy/cases/obd-cases.json lines", () => {
  it.each(cases.lines)("$line", (c) => {
    const v = judgeLine(p, c.line);
    expect(v.allowed).toBe(c.allowed);
    expect(v.allowed ? null : v.reason).toBe(c.reason);
  });
});

describe("buildRequest: policy/cases/obd-cases.json requests", () => {
  it.each(cases.requests)("$request", (c) => {
    const r = buildRequest(p, c.request);
    if (c.line !== null) expect(r).toEqual({ line: c.line });
    else expect(r).toEqual({ refused: c.reason });
  });
});

describe("response counts", () => {
  it("the shipped policy refuses a response count: buildRequest({ service: 1, pid: 0x0c, responses: 1 }) is shape", () => {
    expect(buildRequest(p, { service: 1, pid: 0x0c, responses: 1 })).toEqual({ refused: "shape" });
    expect(buildRequest(p, { service: 2, pid: 0x00, frame: 0, responses: 1 })).toEqual({ refused: "shape" });
    for (const [id, rule] of Object.entries(p.services)) expect(rule.responseCount, id).toBe(false);
  });
});

describe("properties", () => {
  it("refuses every service other than 01/02/03/07/09, alone and with any PID byte", () => {
    const listed = new Set(["01", "02", "03", "07", "09"]);
    let checked = 0;
    for (let s = 0; s <= 0xff; s++) {
      if (listed.has(hex2(s))) continue;
      expect(judgeLine(p, hex2(s)).allowed, hex2(s)).toBe(false);
      for (let pid = 0; pid <= 0xff; pid++) {
        const line = hex2(s) + hex2(pid);
        if (judgeLine(p, line).allowed) expect.fail(`${line} passed`);
        checked++;
      }
    }
    expect(checked).toBe(251 * 256);
  });

  it("every line buildRequest makes passes judgeLine", () => {
    let built = 0;
    const pids: (number | undefined)[] = [undefined];
    for (let i = 0; i <= 0xff; i++) pids.push(i);
    for (let service = 0; service <= 0xff; service++)
      for (const pid of pids)
        for (const frame of [undefined, 0, 1])
          for (const responses of [undefined, 0, 1, 15, 16]) {
            const r = buildRequest(p, { service, pid, frame, responses });
            if ("line" in r) {
              built++;
              if (!judgeLine(p, r.line).allowed) expect.fail(`${JSON.stringify({ service, pid, frame, responses })} built ${r.line}, which the gate refuses`);
            }
          }
    // 01: 256 PIDs; 02: the same with frame 0; 03, 07; 09: 12 info types. No response count anywhere.
    expect(built).toBe(256 + 256 + 2 + 12);
  });

  it("no header, EEPROM, monitor or STN-setting command passes with any 0-4 hex digit tail", () => {
    const prefixes = ["ATSH", "ATPP", "ATWM", "ATSW", "ATCV", "AT@3", "ATMA", "ATSD", "STSL", "STP"];
    const tails: string[] = [""];
    for (let len = 1; len <= 4; len++) for (let n = 0; n < 16 ** len; n++) tails.push(n.toString(16).toUpperCase().padStart(len, "0"));
    for (const pre of prefixes)
      for (const t of tails) {
        const line = pre + t;
        if (judgeLine(p, line).allowed) expect.fail(`${line} passed`);
      }
  });
});
