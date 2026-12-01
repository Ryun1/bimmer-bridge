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
    expect(r.text).toBe("sends $31 StartRoutineByLocalIdentifier (control; in the code, not seen sent)");
    expect(r.flagged).toBe(true);
  });

  it("names parameter 01 of a $30 request as report current state, and still flags it", () => {
    const r = sendsText(b64([...moveImm([0x84, 0x57, 0xf1, 0x30, 0x91, 0x01, 0x01]), ...xsend, ...eoj]));
    expect(r).toEqual({ text: "sends $30 InputOutputControlByLocalIdentifier (control, parameter 01 = report current state)", flagged: true });
  });

  it("does not name the parameter when a $30 request asks for something else or does not hold it", () => {
    const io = (p: number) => moveImm([0x84, 0x57, 0xf1, 0x30, 0x91, p, 0x01]);
    expect(sendsText(b64([...io(0x01), ...xsend, ...io(0x07), ...xsend, ...eoj])).text).toBe("sends $30 InputOutputControlByLocalIdentifier (control)");
    expect(sendsText(b64([...moveImm([0x82, 0x57, 0xf1, 0x30, 0x91]), ...xsend, ...eoj])).text).toBe("sends $30 InputOutputControlByLocalIdentifier (control)");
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

  it("says other sends were not determined when some resolved and some did not", () => {
    const one = sendsText(b64([...moveImm(R22), ...xsend, ...xsend.map((b, i) => (i === 3 ? 0x1e : b)), ...eoj]));
    expect(one).toEqual({ text: "sends $22 ReadDataByCommonIdentifier (read); 1 other send not determined", flagged: false });
    const two = sendsText(b64([...moveImm(R22), ...xsend, ...[0x2a, 0x11, 0x21, 0x1e], ...[0x2a, 0x11, 0x21, 0x1f], ...eoj]));
    expect(two.text).toBe("sends $22 ReadDataByCommonIdentifier (read); 2 other sends not determined");
  });

  it("finishes quickly on code that doubles a string or reads a 32-bit length", () => {
    const scat = [0x21, 0x11, 0x1d, 0x1d];
    const doubling = [...moveImm(R22), ...Array.from({ length: 60 }, () => scat).flat(), ...xsend, ...eoj];
    // move L0, 0xFFFFFFFF; move S1d, S1e[0, L0]
    const bigLen = [0x00, 0x47, 0x18, 0xff, 0xff, 0xff, 0xff, 0x00, 0x1d, 0x1d, 0x1e, 0x00, 0x00, 0x18, ...xsend, ...eoj];
    const t0 = Date.now();
    expect(typeof sendsText(b64(doubling)).text).toBe("string");
    expect(typeof sendsText(b64(bigLen)).text).toBe("string");
    expect(Date.now() - t0).toBeLessThan(2000);
  });
});
