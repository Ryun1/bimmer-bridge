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
});
