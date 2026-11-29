import { describe, expect, it } from "vitest";
import { sendsText } from "../src/formatSends.js";

const moveImm = (b: number[]) => [0x00, 0x18, 0x1d, b.length & 0xff, b.length >> 8, ...b];
const xsend = [0x2a, 0x11, 0x21, 0x1d];
const eoj = [0x1d, 0x00];
const b64 = (bytes: number[]) => Buffer.from(bytes).toString("base64");
const R22 = [0x83, 0x12, 0xf1, 0x22, 0xf1, 0x90];
const R31 = [0x84, 0x12, 0xf1, 0x31, 0x01, 0x02, 0x03];

describe("sendsText", () => {
  it("names a sent read service and does not flag it", () => {
    expect(sendsText(b64([...moveImm(R22), ...xsend, ...eoj]))).toEqual({ text: "sends $22 ReadDataByCommonIdentifier (read)", flagged: false });
  });

  it("flags a $31 routine as control", () => {
    const r = sendsText(b64([...moveImm(R31), ...xsend, ...eoj]));
    expect(r.flagged).toBe(true);
    expect(r.text).toContain("StartRoutineByLocalIdentifier (control)");
  });

  it("lists several services worst first, once each", () => {
    const code = [...moveImm(R22), ...xsend, ...moveImm(R22), ...xsend, ...moveImm(R31), ...xsend, ...eoj];
    expect(sendsText(b64(code)).text).toBe("sends $31 StartRoutineByLocalIdentifier (control), $22 ReadDataByCommonIdentifier (read)");
  });

  it("marks a service only held as a constant", () => {
    const r = sendsText(b64([...moveImm(R31), ...eoj]));
    expect(r.text).toBe("sends $31 StartRoutineByLocalIdentifier (control) (in the code, not seen sent)");
    expect(r.flagged).toBe(true);
  });

  it("says nothing is shown for code with no request", () => {
    expect(sendsText(b64(eoj))).toEqual({ text: "sends nothing the code shows", flagged: false });
    expect(sendsText("")).toEqual({ text: "sends nothing the code shows", flagged: false });
  });

  it("says it is not determined when only unresolved sends are there", () => {
    expect(sendsText(b64([...xsend, ...eoj]))).toEqual({ text: "sends: not determined from the code", flagged: false });
  });

  it("says the code was not returned for null or missing code", () => {
    expect(sendsText(null)).toEqual({ text: "sends: code not returned", flagged: false });
    expect(sendsText(undefined).text).toBe("sends: code not returned");
  });
});
