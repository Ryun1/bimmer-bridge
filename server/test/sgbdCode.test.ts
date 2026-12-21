import { describe, expect, it } from "vitest";
import { analyseJob, worstKind } from "../src/sgbdCode.js";

/** `move S1d, "<bytes>"` then `xsend S0, S1d`-style code is overkill: constants alone show the kind. */
const moveImm = (bytes: number[]) => [0x00, 0x18, 0x1d, bytes.length & 0xff, bytes.length >> 8, ...bytes];
const filler = [0x1d, 0x00, 0x01, 0x10, 0x1d, 0x00];
const job = (bytes: number[]) => Buffer.from([...moveImm(bytes), ...filler]);

describe("analyseJob and worstKind", () => {
  it("reads a $22 request as a read", () => {
    const a = analyseJob(job([0x83, 0x12, 0xf1, 0x22, 0xf1, 0x90]));
    expect(a.constants).toHaveLength(1);
    expect(a.constants[0]!.service).toBe(0x22);
    expect(worstKind(a.constants)).toBe("read");
  });

  it("reads a $31 constant as control, worse than a read", () => {
    const a = analyseJob(Buffer.from([...moveImm([0x83, 0x12, 0xf1, 0x22, 0xf1, 0x90]), ...moveImm([0x84, 0x12, 0xf1, 0x31, 0x01, 0x02, 0x03]), ...filler]));
    expect(a.constants.map((t) => t.service)).toEqual([0x22, 0x31]);
    expect(worstKind(a.constants)).toBe("control");
    expect(worstKind([])).toBeNull();
  });

  it("reports the bytes of a send and which of them the replay knows", () => {
    // move S0, "83 12 F1 22 F1"; scat S0, B0 (never set, so unknown); xsend S1, S0
    const code = Buffer.from([...moveImm([0x83, 0x12, 0xf1, 0x22, 0xf1]).map((b, i) => (i === 2 ? 0x1c : b)), 0x21, 0x12, 0x1c, 0x00, 0x2a, 0x11, 0x1d, 0x1c, ...filler]);
    const a = analyseJob(code);
    expect(a.sent).toHaveLength(1);
    const t = a.sent[0]!;
    expect(t.bytes).toHaveLength(6);
    expect(t.known).toHaveLength(t.bytes.length);
    expect(t.bytes.slice(0, 5)).toEqual([0x83, 0x12, 0xf1, 0x22, 0xf1]);
    expect(t.known).toEqual([true, true, true, true, true, false]);
    expect(t.hex).toBe("83 12 F1 22 F1 00");
  });

  it("marks a send whose request has a string of unknown length appended", () => {
    // move S0, "84 57 F1 30 91 01 01"; S1 written by an opcode the replay does not follow; scat S0, S1; xsend S2, S0
    const head = moveImm([0x84, 0x57, 0xf1, 0x30, 0x91, 0x01, 0x01]).map((b, i) => (i === 2 ? 0x1c : b));
    const taintS1 = [0x30, 0x10, 0x1d];
    const a = analyseJob(Buffer.from([...head, ...taintS1, 0x21, 0x11, 0x1c, 0x1d, 0x2a, 0x11, 0x1e, 0x1c, ...filler]));
    expect(a.sent).toHaveLength(1);
    expect(a.sent[0]!.hex).toBe("84 57 F1 30 91 01 01");
    expect(a.sent[0]!.tailUnknown).toBe(true);
    // The same request without the appended string has a known length.
    expect(analyseJob(Buffer.from([...head, 0x2a, 0x11, 0x1e, 0x1c, ...filler])).sent[0]!.tailUnknown).toBe(false);
  });
});
