import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Preflight, gateRefusal, judgeCode, nativeHealthStamp, preflightStamp, wouldLatchError, type PreflightVerdict } from "../src/preflight.js";
import { TelegramRule } from "../src/telegramRule.js";
import type { DescribeFileJob } from "../src/apiTypes.js";
import { createPreflight } from "../src/preflight.js";
import { ANALYSER_VERSION } from "../src/sgbdCode.js";

const rule = TelegramRule.load();

// BEST2 code, as sgbdCode.test.ts builds it: `move S0, "<bytes>"`, optionally `scat S0, B0`
// (B0 is never set, so its byte is unknown), then `xsend S1, S0`.
const moveS0 = (bytes: number[]) => [0x00, 0x18, 0x1c, bytes.length & 0xff, bytes.length >> 8, ...bytes];
const scatUnknown = [0x21, 0x12, 0x1c, 0x00];
const xsend = [0x2a, 0x11, 0x1d, 0x1c];
const filler = [0x1d, 0x00, 0x01, 0x10, 0x1d, 0x00];
const send = (bytes: number[], unknownTail = 0) => [...moveS0(bytes), ...Array(unknownTail).fill(scatUnknown).flat(), ...xsend];
const code = (...sends: number[][]) => Buffer.from([...sends.flat(), ...filler]);

const NVE_BORDNETZ = [0x84, 0x57, 0xf1, 0x30, 0x91, 0x01, 0x01];
const CAS_DIAGNOSE = [0x83, 0x40, 0xf1, 0x30, 0x01, 0x01];
const READ_IDENT = [0x82, 0x12, 0xf1, 0x1a, 0x80];
const READ_DTC = [0x84, 0x12, 0xf1, 0x18, 0x02, 0xff, 0xff];

/** An opcode whose first operand is a near imm32 (jump 0B, jz 10, etag 41): it goes `by` bytes from the next instruction. */
const near = (op: number, by: number) => {
  const at = Buffer.alloc(4);
  at.writeInt32LE(by);
  return [op, 0x70, ...at];
};
const JUMP = 0x0b;
const JZ = 0x10;
const eoj = [0x1d, 0x00];

describe("gateRefusal (ediabas_describe, ediabas_find_jobs)", () => {
  const b64 = (...sends: number[][]) => code(...sends).toString("base64");
  it("names the send the gate refuses; null for one it allows, for one it cannot read whole, and with no code", () => {
    expect(gateRefusal(rule, b64(send([0x83, 0x12, 0xf1, 0x30, 0x0f, 0x01])))).toBe("sends $30 0F (InputOutputControlByLocalIdentifier); the telegram gate refuses it");
    // The DME's oil job: `22 40 00`, then `30 0E 01`, a reviewed exact telegram.
    expect(gateRefusal(rule, b64(send([0x83, 0x12, 0xf1, 0x22, 0x40, 0x00]), send([0x83, 0x12, 0xf1, 0x30, 0x0e, 0x01])))).toBeNull();
    expect(gateRefusal(rule, b64(send([0x83, 0x12, 0xf1, 0x30, 0x0e, 0x07])))).toContain("$30 0E");
    // The DME's rear O2 sensors: only with 01, report current state.
    for (const id of [0x48, 0x45]) {
      expect(gateRefusal(rule, b64(send([0x83, 0x12, 0xf1, 0x30, id, 0x01])))).toBeNull();
      expect(gateRefusal(rule, b64(send([0x83, 0x12, 0xf1, 0x30, id, 0x07])))).toContain("InputOutputControlByLocalIdentifier");
    }
    expect(gateRefusal(rule, b64(send(READ_IDENT)))).toBeNull();
    expect(gateRefusal(rule, b64(send(NVE_BORDNETZ)))).toBeNull();
    expect(gateRefusal(rule, b64(send(READ_IDENT, 1)))).toBeNull();
    for (const none of [null, undefined, ""]) expect(gateRefusal(rule, none)).toBeNull();
  });
});

describe("judgeCode on code that jumps or cannot be followed", () => {
  const START_ROUTINE = moveS0([0x83, 0x12, 0xf1, 0x31, 0x01, 0x01]);
  const READ_LOCAL = moveS0([0x83, 0x12, 0xf1, 0x21, 0x01, 0x01]);

  it.each([["jump", JUMP], ["jz", JZ], ["etag", 0x41]])("a %s over the read's bytes to a shared send is never clear: the path taken starts a routine", (_name, op) => {
    const v = judgeCode(rule, Buffer.from([...START_ROUTINE, ...near(op, READ_LOCAL.length), ...READ_LOCAL, ...xsend, ...eoj]));
    expect(v.verdict).toBe("not_checked");
    expect(v.detail).toBe("1 send could not be read past a jump; the telegram gate may refuse it");
  });

  it("a backward jump makes its target's registers unknown too", () => {
    // S0 = the read; L: send; S0 = $31; jz L.
    const back = -(xsend.length + START_ROUTINE.length + 6);
    expect(judgeCode(rule, Buffer.from([...READ_LOCAL, ...xsend, ...START_ROUTINE, ...near(JZ, back), ...eoj])).verdict).toBe("not_checked");
  });

  it("a send whose request is built after the jump's target is still clear", () => {
    const v = judgeCode(rule, Buffer.from([...START_ROUTINE, ...near(JZ, 0), ...READ_LOCAL, ...xsend, ...eoj]));
    expect(v).toEqual({ verdict: "clear", detail: "1 request checked; the telegram gate allows each" });
  });

  it("a would_latch seen in code order stays would_latch behind a jump's target", () => {
    const v = judgeCode(rule, Buffer.from([...START_ROUTINE, ...near(JZ, 0), ...xsend, ...eoj]));
    expect(v).toEqual({ verdict: "would_latch", detail: "sends $31 01 (StartRoutineByLocalIdentifier); the telegram gate refuses it" });
  });

  it("a would_latch before code that cannot be followed stays would_latch", () => {
    expect(judgeCode(rule, Buffer.from([...START_ROUTINE, ...xsend, 0xff, 0x00])).verdict).toBe("would_latch");
  });

  // Every send is judged as BMW-FAST, though the gate allows this read under KWP2000* (010D). It
  // stays: the replay does not know which concept the job sets, and a job refused today must not
  // start to be sent on a guess about it. The error is on the side of blocking.
  it("a wholly known read framed for KWP2000* is would_latch", () => {
    const v = judgeCode(rule, Buffer.from([...moveS0([0xb8, 0x12, 0xf1, 0x02, 0x1a, 0x80]), ...xsend, ...eoj]));
    expect(v).toEqual({ verdict: "would_latch", detail: "sends $1A 80 (ReadECUIdentification); the telegram gate refuses it" });
  });

  const NOT_FOLLOWED = "its code could not be followed to its end";

  it("a subroutine that changes the request between its load and the send is never clear", () => {
    // S0 = the read; jtsr SUB; xsend; eoj; SUB: S0 = $31; ret.
    const v = judgeCode(rule, Buffer.from([...READ_LOCAL, ...near(0x0c, xsend.length + eoj.length), ...xsend, ...eoj, ...START_ROUTINE, 0x0d, 0x00]));
    expect(v).toEqual({ verdict: "not_checked", detail: NOT_FOLLOWED });
  });

  // One string-register or no operand each: S0 (0x1c) holds the read when the opcode runs.
  const S0 = [0x10, 0x1c];
  it.each([
    ["ergsysi", 0x95], ["iupdate", 0x97], ["irange", 0x98], ["iincpos", 0x99], ["tabseeku", 0x9a], ["fcomp", 0xa1], ["ppush", 0xa3],
    ["ppushflt", 0xa5], ["ppushy", 0xa7], ["tabsetex", 0xaa], ["generr", 0xac], ["waitex", 0xae],
  ])("%s only reads its first operand: the read after it is clear", (_name, op) => {
    expect(judgeCode(rule, Buffer.from([...READ_LOCAL, op, ...S0, ...xsend, ...eoj])).verdict).toBe("clear");
  });

  it.each([
    ["flt2fix", 0x96], ["flt2y4", 0x9b], ["flt2y8", 0x9c], ["y42flt", 0x9d], ["y82flt", 0x9e], ["ppop", 0xa4], ["ppopflt", 0xa6], ["ppopy", 0xa8],
    ["ufix2dez", 0xab], ["ticks", 0xad], ["ssize", 0xb5], ["tabcols", 0xb6], ["tabrows", 0xb7],
  ])("%s writes its first operand: a request in it is not known after, one loaded later is", (_name, op) => {
    expect(judgeCode(rule, Buffer.from([...READ_LOCAL, op, ...S0, ...xsend, ...eoj])).verdict).toBe("not_checked");
    expect(judgeCode(rule, Buffer.from([op, ...S0, ...READ_LOCAL, ...xsend, ...eoj])).verdict).toBe("clear");
  });

  it.each([
    ["plink", 0x9f], ["pcall", 0xa0], ["plinkv", 0xa2], ["pjtsr", 0xa9], ["xopen", 0xaf], ["xclose", 0xb0], ["xcloseex", 0xb1], ["xswitch", 0xb2],
    ["xsendex", 0xb3], ["xrecvex", 0xb4], ["no opcode", 0xb8],
  ])("%s ends the following", (_name, op) => {
    expect(judgeCode(rule, Buffer.from([...READ_LOCAL, ...xsend, op, 0x00, ...eoj]))).toEqual({ verdict: "not_checked", detail: NOT_FOLLOWED });
  });
  it.each([
    ["an unknown opcode before the send", [0xff, 0x00, ...START_ROUTINE, ...xsend, ...eoj]],
    ["an operand cut off by the end", [...READ_LOCAL, ...xsend, 0x00, 0x18, 0x1c, 0x09, 0x00, 0x83]],
    ["a last byte that is no instruction", [...READ_LOCAL, ...xsend, 0x1d]],
    ["code that runs off its end with no eoj", [...READ_LOCAL, ...xsend]],
    ["a jump past the end", [...READ_LOCAL, ...xsend, ...near(JZ, 100), ...eoj]],
    ["a jump into the middle of an instruction", [...near(JZ, 1), ...READ_LOCAL, ...xsend, ...eoj]],
    ["a jump to an address in a register", [...READ_LOCAL, ...xsend, JZ, 0x40, 0x18, ...eoj]],
    ["a jump into bytes that are no code", [...READ_LOCAL, ...xsend, ...near(JZ, 2), ...eoj, 0xf7, 0xf7]],
  ])("%s is not_checked", (_name, bytes) => {
    expect(judgeCode(rule, Buffer.from(bytes))).toEqual({ verdict: "not_checked", detail: NOT_FOLLOWED });
  });

  it("no code at all is not_checked", () => {
    expect(judgeCode(rule, Buffer.alloc(0))).toEqual({ verdict: "not_checked", detail: "its SGBD file gives no code for it" });
  });

  it("the file's padding after the last eoj, which nothing reaches, does not count", () => {
    expect(judgeCode(rule, Buffer.from([...READ_LOCAL, ...xsend, ...eoj, 0xf7, 0xf7, 0xf7])).verdict).toBe("clear");
    expect(judgeCode(rule, Buffer.from([...READ_LOCAL, ...xsend, ...eoj, 0x00, 0x00, 0x00])).verdict).toBe("clear");
  });

  it("a job that sends nothing is clear", () => {
    expect(judgeCode(rule, Buffer.from(eoj)).verdict).toBe("clear");
  });
});

describe("judgeCode", () => {
  it("NVE_65 STATUS_BORDNETZSPANNUNG 30 91 01 01 is clear", () => {
    expect(judgeCode(rule, code(send(READ_IDENT), send(NVE_BORDNETZ))).verdict).toBe("clear");
  });

  it("a 00 target is any reviewed address: 30 91 01 01 to 00 is clear", () => {
    expect(judgeCode(rule, code(send([0x84, 0x00, 0xf1, 0x30, 0x91, 0x01, 0x01]))).verdict).toBe("clear");
  });

  it("30 91 01 01 to an address with no entry is would_latch", () => {
    expect(judgeCode(rule, code(send([0x84, 0x40, 0xf1, 0x30, 0x91, 0x01, 0x01]))).verdict).toBe("would_latch");
  });

  it("CAS STATUS_CAS_DIAGNOSE 30 01 01 is would_latch", () => {
    const v = judgeCode(rule, code(send(READ_IDENT), send(CAS_DIAGNOSE)));
    expect(v.verdict).toBe("would_latch");
    expect(v.detail).toMatch(/\$30 01.*refuses/);
    expect(v.detail).toBe("sends $30 01 (InputOutputControlByLocalIdentifier); the telegram gate refuses it");
  });

  it("a $31 send is would_latch", () => {
    const v = judgeCode(rule, code(send([0x83, 0x12, 0xf1, 0x31, 0x2a, 0x01])));
    expect(v.verdict).toBe("would_latch");
    expect(v.detail).toBe("sends $31 2A (StartRoutineByLocalIdentifier); the telegram gate refuses it");
  });

  it("$30 with an unknown data byte that could match an exact entry is not_checked", () => {
    // 84 57 F1 30 91 01 ?? : the entry 30 91 01 01 for 57 matches when ?? is 01.
    const v = judgeCode(rule, code(send([0x84, 0x57, 0xf1, 0x30, 0x91, 0x01], 1)));
    expect(v.verdict).toBe("not_checked");
    expect(v.detail).toMatch(/\$30 91/);
  });

  it("$30 with an unknown data byte that no exact entry matches is would_latch", () => {
    const v = judgeCode(rule, code(send([0x84, 0x57, 0xf1, 0x30, 0x02, 0x01], 1)));
    expect(v.verdict).toBe("would_latch");
  });

  it("the default session with an unknown session byte is not_checked, not would_latch", () => {
    expect(judgeCode(rule, code(send([0x82, 0x12, 0xf1, 0x10], 1))).verdict).toBe("not_checked");
  });

  it("only reads is clear", () => {
    const v = judgeCode(rule, code(send(READ_IDENT), send(READ_DTC), send([0x82, 0x12, 0xf1, 0x10, 0x81])));
    expect(v.verdict).toBe("clear");
  });

  it("a read with an argument byte set at run time is not_checked, never clear", () => {
    expect(judgeCode(rule, code(send([0x83, 0x12, 0xf1, 0x22, 0xf1], 1))).verdict).toBe("not_checked");
  });

  it("a refused send outranks unreadable sends and unknown bytes", () => {
    const v = judgeCode(rule, code(send([0x84, 0x57, 0xf1, 0x30, 0x91, 0x01], 1), send([0x12, 0x05, 0x0b, 0x03]), send(CAS_DIAGNOSE)));
    expect(v.verdict).toBe("would_latch");
  });

  it("sends that could not be read make it not_checked with their count", () => {
    // DS2 telegrams are not request-shaped: the analyser counts them as unresolved.
    const v = judgeCode(rule, code(send(READ_IDENT), send([0x12, 0x05, 0x0b, 0x03]), send([0x12, 0x04, 0x00])));
    expect(v).toEqual({ verdict: "not_checked", detail: "2 sends could not be read" });
  });

  describe("a send whose header length the job completes at run time (lengthOk false)", () => {
    it("a $22 read is not_checked", () => {
      const v = judgeCode(rule, code(send([0x83, 0x12, 0xf1, 0x22])));
      expect(v.verdict).toBe("not_checked");
    });

    it("a $1A, a $21 (B8 form) and a $22 with an unknown byte are not_checked", () => {
      expect(judgeCode(rule, code(send([0x83, 0x12, 0xf1, 0x1a, 0x80]))).verdict).toBe("not_checked");
      expect(judgeCode(rule, code(send([0xb8, 0x12, 0xf1, 0x03, 0x21, 0x01]))).verdict).toBe("not_checked");
      expect(judgeCode(rule, code(send([0x84, 0x12, 0xf1, 0x22, 0xf1], 1))).verdict).toBe("not_checked");
    });

    it("30 91 01 01 to 57 under an 85 header is not_checked, not would_latch", () => {
      expect(judgeCode(rule, code(send([0x85, 0x57, 0xf1, 0x30, 0x91, 0x01, 0x01]))).verdict).toBe("not_checked");
      expect(judgeCode(rule, code(send([0x84, 0x57, 0xf1, 0x30, 0x91, 0x01]))).verdict).toBe("not_checked");
    });

    it("$31 is would_latch, and 30 01 01 to 40 is still would_latch", () => {
      const v = judgeCode(rule, code(send([0x85, 0x12, 0xf1, 0x31, 0x2a])));
      expect(v.verdict).toBe("would_latch");
      expect(v.detail).toBe("sends $31 2A (StartRoutineByLocalIdentifier); the telegram gate refuses it");
      expect(judgeCode(rule, code(send([0x85, 0x40, 0xf1, 0x30, 0x01, 0x01]))).verdict).toBe("would_latch");
    });
  });

  it("an argument string of unknown length appended to 30 91 01 01 is not_checked, never clear", () => {
    // move S0, "84 57 F1 30 91 01 01"; S1 written by an opcode the replay does not follow; scat S0, S1; xsend S1, S0
    const taintS1 = [0x30, 0x10, 0x1d];
    const scatS1 = [0x21, 0x11, 0x1c, 0x1d];
    const v = judgeCode(rule, Buffer.from([...moveS0(NVE_BORDNETZ), ...taintS1, ...scatS1, ...xsend, ...filler]));
    expect(v.verdict).toBe("not_checked");
    // Appended to 30 01 01, no reviewed entry can start that way: still would_latch.
    expect(judgeCode(rule, Buffer.from([...moveS0(CAS_DIAGNOSE), ...taintS1, ...scatS1, ...xsend, ...filler])).verdict).toBe("would_latch");
  });

  it("a rule that did not load is not_checked, never clear or would_latch", () => {
    const broken = TelegramRule.parse("{");
    expect(judgeCode(broken, code(send(READ_IDENT))).verdict).toBe("not_checked");
    expect(judgeCode(broken, code(send(CAS_DIAGNOSE))).verdict).toBe("not_checked");
  });
});

describe("Preflight", () => {
  let dir: string;
  let cachePath: string;
  let logs: string[];
  let calls: string[];
  const codes: Record<string, number[]> = {
    "NVE_65:STATUS_BORDNETZSPANNUNG": [...send(NVE_BORDNETZ), ...filler],
    "CAS:STATUS_CAS_DIAGNOSE": [...send(CAS_DIAGNOSE), ...filler],
  };
  const results = [{ name: "STAT_SPANNUNG_WERT", comment: "Bordnetzspannung" }];
  const describeStub = async (ecu: string, job: string) => {
    calls.push(`${ecu}:${job}`);
    const c = codes[`${ecu}:${job}`.toUpperCase()];
    return c === undefined ? null : { code: Buffer.from(c).toString("base64"), variant: ecu.toUpperCase(), results };
  };
  const make = (over: Partial<ConstructorParameters<typeof Preflight>[0]> = {}) =>
    new Preflight({ describe: describeStub, storedVariant: () => null, rule, cachePath, stamp: "0.14.0 abc", log: (m) => logs.push(m), ...over });

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "preflight-"));
    cachePath = join(dir, "preflight-cache.json");
    logs = [];
    calls = [];
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("judges the job's code and keeps the variant and results", async () => {
    const p = make();
    expect(await p.check("nve_65", "status_bordnetzspannung")).toEqual({ verdict: "clear", detail: expect.any(String), variant: "NVE_65", results });
    expect((await p.check("CAS", "STATUS_CAS_DIAGNOSE")).verdict).toBe("would_latch");
  });

  it("group name without stored variant is not_checked", async () => {
    const p = make();
    const v = await p.check("D_0012", "FS_LESEN");
    expect(v.verdict).toBe("not_checked");
    expect(v.results).toEqual([]);
    expect(calls).toEqual(["D_0012:FS_LESEN"]);
  });

  it("a group name falls back to the variant of the newest stored read", async () => {
    const p = make({ storedVariant: (ecu) => (ecu.toUpperCase() === "D_0057" ? "NVE_65" : null) });
    const v = await p.check("D_0057", "STATUS_BORDNETZSPANNUNG");
    expect(v.verdict).toBe("clear");
    expect(v.variant).toBe("NVE_65");
    expect(calls).toEqual(["D_0057:STATUS_BORDNETZSPANNUNG", "NVE_65:STATUS_BORDNETZSPANNUNG"]);
  });

  it("a describe that throws is logged, not_checked, and asked again next time", async () => {
    let n = 0;
    const p = make({ describe: async (ecu, job) => { n++; if (n === 1) throw new Error("agent down"); return describeStub(ecu, job); } });
    expect((await p.check("CAS", "STATUS_CAS_DIAGNOSE")).verdict).toBe("not_checked");
    expect(logs.join("\n")).toMatch(/agent down/);
    expect((await p.check("CAS", "STATUS_CAS_DIAGNOSE")).verdict).toBe("would_latch");
  });

  it("check() calls describe once per ECU:JOB", async () => {
    const p = make();
    expect(p.peek("NVE_65", "STATUS_BORDNETZSPANNUNG")).toBeUndefined();
    await p.check("NVE_65", "STATUS_BORDNETZSPANNUNG");
    await p.check("nve_65", "status_bordnetzspannung");
    await p.check("CAS", "STATUS_CAS_DIAGNOSE");
    await p.check("CAS", "STATUS_CAS_DIAGNOSE");
    await p.check("D_0012", "FS_LESEN");
    await p.check("D_0012", "FS_LESEN");
    expect(calls).toEqual(["NVE_65:STATUS_BORDNETZSPANNUNG", "CAS:STATUS_CAS_DIAGNOSE", "D_0012:FS_LESEN"]);
    expect(p.peek("nve_65", "status_bordnetzspannung")?.verdict).toBe("clear");
  });

  it("a code-less not_checked is checked again once a stored variant appears", async () => {
    let stored: string | null = null;
    const p = make({ storedVariant: () => stored });
    expect((await p.check("D_0057", "STATUS_BORDNETZSPANNUNG")).verdict).toBe("not_checked");
    stored = "NVE_65";
    expect((await p.check("D_0057", "STATUS_BORDNETZSPANNUNG")).verdict).toBe("clear");
  });

  it("cache survives a new Preflight with the same stamp and is dropped on a new stamp", async () => {
    await make().check("CAS", "STATUS_CAS_DIAGNOSE");
    const file = JSON.parse(readFileSync(cachePath, "utf8")) as { stamp: string; entries: Record<string, PreflightVerdict> };
    expect(file.stamp).toBe("0.14.0 abc");
    expect(file.entries["CAS:STATUS_CAS_DIAGNOSE"]?.verdict).toBe("would_latch");

    calls = [];
    const same = make();
    expect(same.peek("CAS", "STATUS_CAS_DIAGNOSE")?.verdict).toBe("would_latch");
    expect((await same.check("CAS", "STATUS_CAS_DIAGNOSE")).verdict).toBe("would_latch");
    expect(calls).toEqual([]);

    const fresh = make({ stamp: "0.14.1 abc" });
    expect(fresh.peek("CAS", "STATUS_CAS_DIAGNOSE")).toBeUndefined();
    await fresh.check("CAS", "STATUS_CAS_DIAGNOSE");
    expect(calls).toEqual(["CAS:STATUS_CAS_DIAGNOSE"]);
    expect(JSON.parse(readFileSync(cachePath, "utf8")).stamp).toBe("0.14.1 abc");
  });

  describe("a verdict's SGBD file (native) and a group's variant", () => {
    // What the Mac would hash for each file the engine names (a stand-in for sgbdFile.ts).
    let hashes: Record<string, string>;
    let jobCode: Record<string, number[]>;
    const describeFile = async (ecu: string, job: string) => {
      calls.push(`${ecu}:${job}`);
      const c = jobCode[`${ecu}:${job}`.toUpperCase()];
      return c === undefined ? null : { code: Buffer.from(c).toString("base64"), variant: ecu.toUpperCase(), results, file: `${ecu.toUpperCase()}.prg` };
    };
    const native = (over: Partial<ConstructorParameters<typeof Preflight>[0]> = {}) =>
      make({ describe: describeFile, fingerprint: (file) => hashes[file] ?? null, ...over });
    const saved = (key: string) => (JSON.parse(readFileSync(cachePath, "utf8")) as { entries: Record<string, unknown> }).entries[key];
    beforeEach(() => {
      hashes = { "CAS.prg": "aaa" };
      jobCode = { "CAS:STATUS_X": [...send(READ_IDENT), ...filler] };
    });

    it("a verdict is used while its file hashes the same, and judged again once it does not", async () => {
      expect((await native().check("CAS", "STATUS_X")).verdict).toBe("clear");
      expect(saved("CAS:STATUS_X")).toMatchObject({ verdict: "clear", file: "CAS.prg", sha256: "aaa" });
      const p = native();
      expect(await p.check("CAS", "STATUS_X")).toEqual({ verdict: "clear", detail: expect.any(String), variant: "CAS", results });
      expect(calls).toEqual(["CAS:STATUS_X"]);
      // A newer CAS.prg whose STATUS_X sends $30 01 01.
      hashes["CAS.prg"] = "bbb";
      jobCode["CAS:STATUS_X"] = [...send(CAS_DIAGNOSE), ...filler];
      expect(p.peek("CAS", "STATUS_X")).toBeUndefined();
      expect((await p.check("CAS", "STATUS_X")).verdict).toBe("would_latch");
      expect(calls).toEqual(["CAS:STATUS_X", "CAS:STATUS_X"]);
      expect(saved("CAS:STATUS_X")).toMatchObject({ verdict: "would_latch", sha256: "bbb" });
    });

    it("a verdict whose file the Mac cannot hash is returned and not kept", async () => {
      hashes = {};
      const p = native();
      expect((await p.check("CAS", "STATUS_X")).verdict).toBe("clear");
      expect((await p.check("CAS", "STATUS_X")).verdict).toBe("clear");
      expect(calls).toEqual(["CAS:STATUS_X", "CAS:STATUS_X"]);
      expect(() => readFileSync(cachePath, "utf8")).toThrow();
      expect(logs.join("\n")).toMatch(/CAS\.prg could not be read on this Mac/);
    });

    it("a group's verdict is keyed by its variant's file and by the variant", async () => {
      let stored = "CAS";
      const p = native({ storedVariant: (ecu) => (ecu.toUpperCase() === "D_CAS" ? stored : null) });
      expect((await p.check("D_CAS", "STATUS_X")).verdict).toBe("clear");
      expect(saved("D_CAS:STATUS_X")).toMatchObject({ variant: "CAS", file: "CAS.prg", sha256: "aaa", via: "CAS" });
      await p.check("D_CAS", "STATUS_X");
      expect(calls).toEqual(["D_CAS:STATUS_X", "CAS:STATUS_X"]);
      // The car now answers as CAS2, whose STATUS_X sends $30 01 01.
      stored = "CAS2";
      hashes["CAS2.prg"] = "ccc";
      jobCode["CAS2:STATUS_X"] = [...send(CAS_DIAGNOSE), ...filler];
      expect((await p.check("D_CAS", "STATUS_X")).verdict).toBe("would_latch");
      expect(calls.slice(2)).toEqual(["D_CAS:STATUS_X", "CAS2:STATUS_X"]);
    });

    it("without a fingerprint (the VM) a verdict carries no file and stands as before", async () => {
      const p = make({ describe: describeFile });
      await p.check("CAS", "STATUS_X");
      expect(saved("CAS:STATUS_X")).not.toHaveProperty("sha256");
      hashes["CAS.prg"] = "bbb";
      await p.check("CAS", "STATUS_X");
      expect(calls).toEqual(["CAS:STATUS_X"]);
    });

    it("an entry saved before file hashes loads: it stands on the VM, and on native is judged again", async () => {
      const old = { verdict: "clear", detail: "saved by an older server", variant: "CAS", results: [] };
      writeFileSync(cachePath, JSON.stringify({ stamp: "0.14.0 abc", entries: { "CAS:STATUS_X": old } }));
      const vm = make({ describe: describeFile });
      expect(vm.peek("CAS", "STATUS_X")?.detail).toBe("saved by an older server");
      expect((await vm.check("CAS", "STATUS_X")).detail).toBe("saved by an older server");
      expect(calls).toEqual([]);
      const p = native();
      expect(p.peek("CAS", "STATUS_X")).toBeUndefined();
      expect((await p.check("CAS", "STATUS_X")).detail).not.toBe("saved by an older server");
      expect(calls).toEqual(["CAS:STATUS_X"]);
      expect(saved("CAS:STATUS_X")).toMatchObject({ file: "CAS.prg", sha256: "aaa" });
    });

    it("drops an entry whose file, sha256 or via is not a string", async () => {
      const bad = { verdict: "clear", detail: "", variant: "CAS", results: [], via: 7 };
      writeFileSync(cachePath, JSON.stringify({ stamp: "0.14.0 abc", entries: { "CAS:STATUS_X": bad } }));
      expect(make().peek("CAS", "STATUS_X")).toBeUndefined();
    });
  });

  describe("another process writing the same cache (tools/preflight-check.ts warm)", () => {
    const entriesOf = () => (JSON.parse(readFileSync(cachePath, "utf8")) as { entries: Record<string, PreflightVerdict> }).entries;

    it("an entry the warm wrote survives the running server's save", async () => {
      const server = make();
      await make().check("CAS", "STATUS_CAS_DIAGNOSE");
      await server.check("NVE_65", "STATUS_BORDNETZSPANNUNG");
      expect(entriesOf()["CAS:STATUS_CAS_DIAGNOSE"]?.verdict).toBe("would_latch");
      expect(entriesOf()["NVE_65:STATUS_BORDNETZSPANNUNG"]?.verdict).toBe("clear");
    });

    it("a warm done after the server loaded is used on a miss, without asking the agent", async () => {
      const server = make();
      await make().check("CAS", "STATUS_CAS_DIAGNOSE");
      calls = [];
      expect((await server.check("CAS", "STATUS_CAS_DIAGNOSE")).verdict).toBe("would_latch");
      expect(calls).toEqual([]);
    });

    it("the server's own verdict wins over the file's for the same job", async () => {
      const server = make();
      await server.check("CAS", "STATUS_CAS_DIAGNOSE");
      const other = { verdict: "not_checked", detail: "written by another process", variant: "CAS", results: [] };
      writeFileSync(cachePath, JSON.stringify({ stamp: "0.14.0 abc", entries: { "CAS:STATUS_CAS_DIAGNOSE": other, "CAS:X": other } }));
      await server.check("NVE_65", "STATUS_BORDNETZSPANNUNG");
      expect(entriesOf()["CAS:STATUS_CAS_DIAGNOSE"]?.verdict).toBe("would_latch");
      expect(entriesOf()["CAS:X"]?.detail).toBe("written by another process");
    });

    it("a file written under another stamp is still ignored on a miss and dropped on save", async () => {
      const server = make();
      const other = { verdict: "clear", detail: "another stamp", variant: "CAS", results: [] };
      writeFileSync(cachePath, JSON.stringify({ stamp: "0.13.0 old", entries: { "CAS:STATUS_CAS_DIAGNOSE": other, "CAS:X": other } }));
      expect((await server.check("CAS", "STATUS_CAS_DIAGNOSE")).verdict).toBe("would_latch");
      expect(calls).toEqual(["CAS:STATUS_CAS_DIAGNOSE"]);
      const file = JSON.parse(readFileSync(cachePath, "utf8")) as { stamp: string; entries: Record<string, PreflightVerdict> };
      expect(file.stamp).toBe("0.14.0 abc");
      expect(Object.keys(file.entries)).toEqual(["CAS:STATUS_CAS_DIAGNOSE"]);
    });
  });

  it("does not save a not_checked that had no code", async () => {
    await make().check("D_0012", "FS_LESEN");
    expect(make().peek("D_0012", "FS_LESEN")).toBeUndefined();
  });

  it("an unreadable cache file is logged and treated as empty", async () => {
    writeFileSync(cachePath, "not json");
    const p = make();
    expect(p.peek("CAS", "STATUS_CAS_DIAGNOSE")).toBeUndefined();
    expect(logs.join("\n")).toMatch(/preflight-cache\.json/);
    expect((await p.check("CAS", "STATUS_CAS_DIAGNOSE")).verdict).toBe("would_latch");
  });

  it("a missing cache file is logged and treated as empty; a null cachePath stores nothing", async () => {
    const p = make();
    expect(logs.join("\n")).toMatch(/preflight-cache\.json/);
    await p.check("CAS", "STATUS_CAS_DIAGNOSE");
    const none = make({ cachePath: null });
    await none.check("CAS", "STATUS_CAS_DIAGNOSE");
    expect(calls).toEqual(["CAS:STATUS_CAS_DIAGNOSE", "CAS:STATUS_CAS_DIAGNOSE"]);
  });

  it("drops cache entries that are not verdicts", async () => {
    writeFileSync(cachePath, JSON.stringify({ stamp: "0.14.0 abc", entries: { "CAS:X": { verdict: "maybe", detail: "", variant: "", results: [] }, "CAS:Y": { verdict: "clear", detail: "", variant: "CAS", results: [] } } }));
    const p = make();
    expect(p.peek("CAS", "X")).toBeUndefined();
    expect(p.peek("CAS", "Y")?.verdict).toBe("clear");
  });
});

describe("the native stamp and createPreflight on native", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "preflight-native-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("the stamp names the engine, its version, the telegram hash and the Ecu folder; the VM's is as before", () => {
    const h = { engine: "ediabasd-zig", version: "0.15.0", ecuPath: "/Users/test/Ecu" };
    expect(preflightStamp(nativeHealthStamp(h, "ab".repeat(32)))).toBe(`agent ediabasd-zig 0.15.0; telegrams ${"ab".repeat(32)}; analyser ${ANALYSER_VERSION}; folder /Users/test/Ecu`);
    expect(preflightStamp(nativeHealthStamp({ ...h, ecuPath: "/Users/test/Ecu2" }, "ab".repeat(32)))).not.toBe(preflightStamp(nativeHealthStamp(h, "ab".repeat(32))));
    expect(preflightStamp({ version: "0.14.0", telegramsSha256: "AB" })).toBe(`agent 0.14.0; telegrams ab; analyser ${ANALYSER_VERSION}`);
  });

  it("the stamp names the Mac's analyser version, so a cache saved under analyser 1 is dropped under analyser 2", async () => {
    expect(Number.isInteger(ANALYSER_VERSION) && ANALYSER_VERSION >= 1).toBe(true);
    const h = nativeHealthStamp({ engine: "ediabasd-zig", version: "0.15.0" }, "ab".repeat(32));
    const cachePath = join(dir, "preflight-cache.json");
    const old = { verdict: "clear", detail: "analyser 1", variant: "CAS", results: [] };
    writeFileSync(cachePath, JSON.stringify({ stamp: preflightStamp(h, 1), entries: { "CAS:STATUS_X": old } }));
    let reads = 0;
    const describe = async () => {
      reads++;
      return { code: Buffer.from([...send(READ_IDENT), ...filler]).toString("base64"), variant: "CAS", results: [] };
    };
    const logs: string[] = [];
    const p = new Preflight({ describe, storedVariant: () => null, rule, cachePath, stamp: preflightStamp(h, 2), log: (m) => logs.push(m) });
    expect((await p.check("CAS", "STATUS_X")).detail).not.toBe("analyser 1");
    expect(reads).toBe(1);
    const file = JSON.parse(readFileSync(cachePath, "utf8")) as { stamp: string };
    expect(file.stamp).toBe(`agent ediabasd-zig 0.15.0; telegrams ${"ab".repeat(32)}; analyser 2`);
  });

  it("reads the file the engine named in the engine's folder, and asks again once it changes", async () => {
    const ecu = join(dir, "Ecu");
    mkdirSync(ecu);
    writeFileSync(join(ecu, "CAS.prg"), "first");
    let reads = 0;
    const client = {
      describeFileJob: async (q: { ecu: string; job: string }) => {
        reads++;
        return { ecu: q.ecu, job: q.job, variant: q.ecu, file: "CAS.prg", source: "file", results: [], code: Buffer.from([...send(READ_IDENT), ...filler]).toString("base64") } as unknown as DescribeFileJob;
      },
    };
    const health = nativeHealthStamp({ engine: "ediabasd-zig", version: "0.15.0", ecuPath: ecu }, "ab".repeat(32));
    const { preflight: p } = createPreflight({ client, snapshots: undefined, rule, dataDir: dir, health, log: () => {} });
    await p.check("CAS", "STATUS_X");
    await p.check("CAS", "STATUS_X");
    expect(reads).toBe(1);
    writeFileSync(join(ecu, "CAS.prg"), "second");
    await p.check("CAS", "STATUS_X");
    expect(reads).toBe(2);
  });
});

describe("a relative ecuPath", () => {
  it("logs once per stamp, naming the fix, not on every check; no verdict is kept", async () => {
    let reads = 0;
    const client = {
      describeFileJob: async (q: { ecu: string; job: string }) => {
        reads++;
        return { ecu: q.ecu, job: q.job, variant: q.ecu, file: "CAS.prg", source: "file", results: [], code: Buffer.from([...send(READ_IDENT), ...filler]).toString("base64") } as unknown as DescribeFileJob;
      },
    };
    const logs: string[] = [];
    const health = nativeHealthStamp({ engine: "ediabasd-zig", version: "0.15.0", ecuPath: "Ecu" }, "ab".repeat(32));
    const { preflight: p } = createPreflight({ client, snapshots: undefined, rule, dataDir: undefined, health, log: (m) => logs.push(m) });
    expect((await p.check("CAS", "STATUS_X")).verdict).toBe("clear");
    expect((await p.check("CAS", "STATUS_Y")).verdict).toBe("clear");
    expect(reads).toBe(2);
    expect(logs).toEqual([
      "pre-flight: the engine's ecuPath (Ecu) is not an absolute path, so this Mac cannot read its SGBD files and keeps no pre-flight verdict: each job's code is read again before every send. Make ecuPath absolute in the engine's config.",
    ]);
  });
});

describe("wouldLatchError", () => {
  it("names every item and says nothing was sent", () => {
    const e = wouldLatchError([
      { ecu: "CAS", job: "STATUS_CAS_DIAGNOSE", detail: "sends $30 01 (InputOutputControlByLocalIdentifier); the telegram gate refuses it" },
      { ecu: "KGM_60", job: "STEUERN_X", detail: "sends $31 2A (StartRoutineByLocalIdentifier); the telegram gate refuses it" },
    ]);
    expect(e.code).toBe("job_would_latch");
    expect(e.message).toMatch(/^not sent: /);
    expect(e.message).toContain("CAS STATUS_CAS_DIAGNOSE");
    expect(e.message).toContain("KGM_60 STEUERN_X");
    expect(e.message).toMatch(/The engine's frame gate would refuse this request and latch until the owner clears it \(ediabasd unlatch\)\.$/);
  });
});

describe("nativeHealthStamp", () => {
  it("the native stamp is the engine's name and version, so another engine starts another cache", () => {
    const zig = preflightStamp(nativeHealthStamp({ engine: "ediabasd-zig", version: "0.15.0" }, "ab".repeat(32)));
    const net = preflightStamp(nativeHealthStamp({ engine: "ediabasd-net", version: "0.1.0" }, "ab".repeat(32)));
    expect(zig).toBe(`agent ediabasd-zig 0.15.0; telegrams ${"ab".repeat(32)}; analyser ${ANALYSER_VERSION}`);
    expect(net).not.toBe(zig);
  });
});
