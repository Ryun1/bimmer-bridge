import { describe, expect, it } from "vitest";
import { decodeDtcs, decodeVin, parseVolts, protocolFromDpn, supportedPids } from "../../src/obd/decode.js";
import { PIDS, pidByKey } from "../../src/obd/pids.js";
import type { Frame } from "../../src/obd/reply.js";

const ascii = (s: string) => [...s].map((c) => c.charCodeAt(0));

describe("supportedPids (spike §5 #13)", () => {
  it("decodes BE 3E B8 11 from base 0x00 exactly", () => {
    expect(supportedPids(0x00, [0xbe, 0x3e, 0xb8, 0x11])).toEqual([
      0x01, 0x03, 0x04, 0x05, 0x06, 0x07, 0x0b, 0x0c, 0x0d, 0x0e, 0x0f, 0x11, 0x13, 0x14, 0x15, 0x1c, 0x20,
    ]);
  });
  it("does not list 0x10 for that bitmap", () => {
    expect(supportedPids(0x00, [0xbe, 0x3e, 0xb8, 0x11])).not.toContain(0x10);
  });
  it("offsets by the base", () => {
    expect(supportedPids(0x20, [0x80, 0x00, 0x00, 0x01])).toEqual([0x21, 0x40]);
  });
});

describe("PID table", () => {
  const decode = (key: string, b: number[]) => {
    const def = pidByKey(key);
    if (!def) throw new Error(`no PID ${key}`);
    return def.decode(b);
  };
  it("0C 1A F8 is 1726 rpm", () => expect(decode("0C", [0x1a, 0xf8])).toBe(1726));
  it("05 7B is 83 °C", () => expect(decode("05", [0x7b])).toBe(83));
  it("06 80 is 0 %", () => expect(decode("06", [0x80])).toBe(0));
  it("10 01 90 is 4.0 g/s", () => expect(decode("10", [0x01, 0x90])).toBe(4.0));
  it("0D 32 is 50 km/h", () => expect(decode("0D", [0x32])).toBe(50));

  it("finds by key, by hex and by 0x hex, case ignored", () => {
    expect(pidByKey("rpm")?.pid).toBe(0x0c);
    expect(pidByKey("RPM")?.pid).toBe(0x0c);
    expect(pidByKey("0c")?.pid).toBe(0x0c);
    expect(pidByKey("0x0C")?.pid).toBe(0x0c);
    expect(pidByKey("coolant")?.unit).toBe("°C");
    expect(pidByKey("nope")).toBeUndefined();
    expect(pidByKey("FF")).toBeUndefined();
  });

  it("covers the PIDs the plan lists, with unique PIDs and keys", () => {
    const want = [
      0x01, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08, 0x09, 0x0b, 0x0c, 0x0d, 0x0e, 0x0f, 0x10, 0x11, 0x13, 0x14, 0x15, 0x16,
      0x17, 0x18, 0x19, 0x1a, 0x1b, 0x1c, 0x1f, 0x21, 0x24, 0x25, 0x26, 0x27, 0x28, 0x29, 0x2a, 0x2b, 0x2f, 0x33, 0x42,
      0x46,
    ];
    const pids = PIDS.map((p) => p.pid);
    for (const w of want) expect(pids).toContain(w);
    expect(new Set(pids).size).toBe(pids.length);
    expect(new Set(PIDS.map((p) => p.key)).size).toBe(PIDS.length);
    for (const k of ["rpm", "coolant", "iat", "stft_b1", "ltft_b1", "stft_b2", "ltft_b2", "maf", "load", "throttle", "timing", "speed", "o2_b1s1", "o2_b2s1"]) {
      expect(pidByKey(k), k).toBeDefined();
    }
    for (const p of PIDS) expect(p.key).toMatch(/^[a-z][a-z0-9_]*$/);
  });

  it("the other J1979 formulas", () => {
    expect(decode("load", [0xff])).toBe(100);
    expect(decode("ltft_b2", [0x00])).toBe(-100);
    expect(decode("timing", [0x80])).toBe(0);
    expect(decode("iat", [0x28])).toBe(0);
    expect(decode("o2_b1s1", [0xc8, 0x80])).toBe(1);
    expect(decode("o2_b2s1", [0x64, 0xff])).toBe(0.5);
    expect(decode("map", [0x65])).toBe(101);
    expect(decode("run_time", [0x01, 0x00])).toBe(256);
    expect(decode("ecu_volts", [0x31, 0x2a])).toBe(12.586);
    expect(decode("ambient", [0x3c])).toBe(20);
    expect(decode("lambda_b1s1", [0x80, 0x00, 0x80, 0x00])).toBe(1);
  });
});

describe("decodeDtcs (spike §5 #6)", () => {
  it("K-line: 43 + three codes per frame, 0000 padding skipped", () => {
    const frames: Frame[] = [{ source: 0x10, bytes: [0x43, 0x01, 0x71, 0x00, 0x00, 0x00, 0x00] }];
    expect(decodeDtcs(frames, "iso9141")).toEqual([{ source: 0x10, codes: ["P0171"] }]);
  });
  it("K-line: several frames and sources, grouped by source", () => {
    const frames: Frame[] = [
      { source: 0x10, bytes: [0x43, 0x01, 0x71, 0x01, 0x74, 0x43, 0x01] },
      { source: 0x12, bytes: [0x43, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00] },
      { source: 0x10, bytes: [0x43, 0x81, 0x23, 0xc1, 0x00, 0x00, 0x00] },
    ];
    expect(decodeDtcs(frames, "kwp")).toEqual([
      { source: 0x10, codes: ["P0171", "P0174", "C0301", "B0123", "U0100"] },
      { source: 0x12, codes: [] },
    ]);
  });
  it("CAN: the count byte is not decoded as a code", () => {
    const frames: Frame[] = [{ source: 0x7e8, bytes: [0x43, 0x01, 0x01, 0x71] }];
    expect(decodeDtcs(frames, "can")).toEqual([{ source: 0x7e8, codes: ["P0171"] }]);
  });
  it("pending codes (47) decode the same way; negative replies are skipped", () => {
    const frames: Frame[] = [
      { source: 0x10, bytes: [0x47, 0x03, 0x00, 0x00, 0x00, 0x00, 0x00] },
      { source: 0x12, bytes: [0x7f, 0x07, 0x11] },
    ];
    expect(decodeDtcs(frames, "iso9141")).toEqual([{ source: 0x10, codes: ["P0300"] }]);
  });
});

describe("decodeVin (spike §5 #7)", () => {
  const vin = "WBASYNTH0TEST1234";
  const b = ascii(vin);
  const kframe = (seq: number, data: number[]): Frame => ({ source: 0x10, bytes: [0x49, 0x02, seq, ...data] });
  it("K-line: five frames out of order, the first padded, give the VIN", () => {
    const frames = [
      kframe(3, b.slice(5, 9)),
      kframe(1, [0, 0, 0, ...b.slice(0, 1)]),
      kframe(5, b.slice(13, 17)),
      kframe(2, b.slice(1, 5)),
      kframe(4, b.slice(9, 13)),
    ];
    expect(decodeVin(frames)).toBe(vin);
  });
  it("CAN: one reassembled frame 49 02 01 + 17 bytes", () => {
    expect(decodeVin([{ source: 0x7e8, bytes: [0x49, 0x02, 0x01, ...b] }])).toBe(vin);
  });
  it("a missing frame is null", () => {
    expect(decodeVin([kframe(1, [0, 0, 0, ...b.slice(0, 1)]), kframe(2, b.slice(1, 5))])).toBeNull();
  });
  it("no 49 02 frames is null", () => {
    expect(decodeVin([{ source: 0x10, bytes: [0x7f, 0x09, 0x12] }])).toBeNull();
  });
});

describe("parseVolts (spike §5 #11)", () => {
  it.each(["12.6V", "12.6 V", "12,6V", " 12.6V "])("%j is 12.6", (t) => expect(parseVolts(t)).toBe(12.6));
  it("two decimals", () => expect(parseVolts("13.85V")).toBe(13.85));
  it.each(["", "?", "OK", "12.6", "V", "abcV"])("%j is null", (t) => expect(parseVolts(t)).toBeNull());
});

describe("protocolFromDpn", () => {
  it.each([
    ["A3", "iso9141"],
    ["3", "iso9141"],
    ["A4", "kwp"],
    ["A5", "kwp"],
    ["4", "kwp"],
    ["5", "kwp"],
    ["6", "can"],
    ["9", "can"],
    ["A6", "can"],
    ["A9", "can"],
    [" a5 ", "kwp"],
  ])("%j is %s", (dpn, want) => expect(protocolFromDpn(dpn)).toBe(want));
  it.each(["1", "A2", "0", "AA", "B", "", "?", "A55"])("%j is null", (dpn) => expect(protocolFromDpn(dpn)).toBeNull());
});
