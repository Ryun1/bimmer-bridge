import { describe, expect, it } from "vitest";
import { answers, ENGINE_MODULE, parseReply, preferEngine } from "../../src/obd/reply.js";

const hex2 = (n: number) => n.toString(16).toUpperCase().padStart(2, "0");

/** A K-line frame line with its checksum (sum of the bytes mod 256), spaces on (ATS1). */
function kline(bytes: number[]): string {
  const cs = bytes.reduce((a, b) => a + b, 0) & 0xff;
  return [...bytes, cs].map(hex2).join(" ");
}
/** ISO 9141-2 reply from `src`. */
const iso = (src: number, data: number[]) => kline([0x48, 0x6b, src, ...data]);
/** ISO 14230-4 reply from `src` (format byte 0x80 + length). */
const kwp = (src: number, data: number[]) => kline([0x80 | data.length, 0xf1, src, ...data]);

describe("parseReply: AT/ST replies are text (spike §5 #1)", () => {
  it("ATDPN answering A5 is text, not a frame", () => {
    expect(parseReply("ATDPN", "A5\r\r", null)).toEqual({ kind: "text", lines: ["A5"] });
  });
  it("ST lines are text too", () => {
    expect(parseReply("STI", "STN1110 v4.0.1\r", "kwp")).toEqual({ kind: "text", lines: ["STN1110 v4.0.1"] });
  });
  it("OK is text", () => {
    expect(parseReply("ATH1", "OK\r", null)).toEqual({ kind: "text", lines: ["OK"] });
  });
});

describe("parseReply: SEARCHING and BUS INIT (spike §5 #4)", () => {
  const data = iso(0x10, [0x41, 0x0c, 0x1a, 0xf8]);
  it("strips SEARCHING... on its own line and marks searched", () => {
    expect(parseReply("010C", `SEARCHING...\r${data}\r`, "iso9141")).toEqual({
      kind: "frames",
      frames: [{ source: 0x10, bytes: [0x41, 0x0c, 0x1a, 0xf8] }],
      searched: true,
    });
  });
  it("strips SEARCHING... in front of the data on the same line", () => {
    const r = parseReply("010C", `SEARCHING...${data}\r`, "iso9141");
    expect(r).toEqual({ kind: "frames", frames: [{ source: 0x10, bytes: [0x41, 0x0c, 0x1a, 0xf8] }], searched: true });
  });
  it("strips BUS INIT: ...OK on its own line and in front of the data", () => {
    const own = parseReply("010C", `BUS INIT: ...OK\r${data}\r`, "kwp");
    const front = parseReply("010C", `BUS INIT: ...OK${data}\r`, "kwp");
    for (const r of [own, front]) {
      expect(r).toEqual({ kind: "frames", frames: [{ source: 0x10, bytes: [0x41, 0x0c, 0x1a, 0xf8] }], searched: false });
    }
  });
  it("BUS INIT: ...ERROR is a bus_init_error status", () => {
    expect(parseReply("0100", "BUS INIT: ...ERROR\r", null)).toEqual({
      kind: "status",
      status: "bus_init_error",
      text: "BUS INIT: ...ERROR",
      searched: false,
    });
  });
  it("SEARCHING... then UNABLE TO CONNECT is unable_to_connect, searched", () => {
    expect(parseReply("0100", "SEARCHING...\rUNABLE TO CONNECT\r", null)).toEqual({
      kind: "status",
      status: "unable_to_connect",
      text: "UNABLE TO CONNECT",
      searched: true,
    });
  });
});

describe("parseReply: headers and checksum (spike §5 #5)", () => {
  it("two sources answering 0100 give two frames", () => {
    const raw = `${iso(0x10, [0x41, 0x00, 0xbe, 0x3e, 0xb8, 0x11])}\r${iso(0x1a, [0x41, 0x00, 0x80, 0x00, 0x00, 0x00])}\r`;
    expect(parseReply("0100", raw, "iso9141")).toEqual({
      kind: "frames",
      frames: [
        { source: 0x10, bytes: [0x41, 0x00, 0xbe, 0x3e, 0xb8, 0x11] },
        { source: 0x1a, bytes: [0x41, 0x00, 0x80, 0x00, 0x00, 0x00] },
      ],
      searched: false,
    });
  });
  it("a frame with a bad checksum is dropped", () => {
    const good = iso(0x10, [0x41, 0x0d, 0x32]);
    const bad = "48 6B 12 41 0D 32 00";
    const r = parseReply("010D", `${bad}\r${good}\r`, "iso9141");
    expect(r).toEqual({ kind: "frames", frames: [{ source: 0x10, bytes: [0x41, 0x0d, 0x32] }], searched: false });
  });
  it("KWP frames (8x F1 src) are parsed, with and without spaces", () => {
    const spaced = kwp(0x12, [0x41, 0x05, 0x7b]);
    const tight = spaced.replace(/ /g, "");
    for (const line of [spaced, tight]) {
      expect(parseReply("0105", `${line}\r`, "kwp")).toEqual({
        kind: "frames",
        frames: [{ source: 0x12, bytes: [0x41, 0x05, 0x7b] }],
        searched: false,
      });
    }
  });
  it("protocol null still parses K-line frames by their header", () => {
    expect(parseReply("0100", `${kwp(0x10, [0x41, 0x0d, 0x00])}\r`, null)).toEqual({
      kind: "frames",
      frames: [{ source: 0x10, bytes: [0x41, 0x0d, 0x00] }],
      searched: false,
    });
  });
  it("CAN 11-bit single frames drop the length byte", () => {
    expect(parseReply("0100", "7E8 06 41 00 BE 3E B8 11\r7E9064100800000 00\r", "can")).toEqual({
      kind: "frames",
      frames: [
        { source: 0x7e8, bytes: [0x41, 0x00, 0xbe, 0x3e, 0xb8, 0x11] },
        { source: 0x7e9, bytes: [0x41, 0x00, 0x80, 0x00, 0x00, 0x00] },
      ],
      searched: false,
    });
  });
});

describe("parseReply: CAN multi-frame (minimal)", () => {
  it("joins a first frame and its consecutive frames, cut to the announced length", () => {
    const raw = "7E8 10 14 49 02 01 57 42 41\r7E8 21 53 59 4E 54 48 30 54\r7E8 22 45 53 54 31 32 33 34\r";
    const r = parseReply("0902", raw, "can");
    expect(r).toEqual({
      kind: "frames",
      frames: [{ source: 0x7e8, bytes: [0x49, 0x02, 0x01, ...[..."WBASYNTH0TEST1234"].map((c) => c.charCodeAt(0))] }],
      searched: false,
    });
  });
  it("cuts the padding of the last consecutive frame", () => {
    expect(parseReply("0904", "7E8 10 08 49 04 01 41 42 43\r7E8 21 44 45 00 00 00 00 00\r", "can")).toEqual({
      kind: "frames",
      frames: [{ source: 0x7e8, bytes: [0x49, 0x04, 0x01, 0x41, 0x42, 0x43, 0x44, 0x45] }],
      searched: false,
    });
  });
  it("drops a message whose consecutive frames are missing", () => {
    expect(parseReply("0902", "7E8 10 14 49 02 01 57 42 41\r", "can")).toEqual({ kind: "frames", frames: [], searched: false });
  });
});

describe("parseReply: line ends, NUL, prompt chunks (spike §5 #8)", () => {
  const data = iso(0x10, [0x41, 0x0d, 0x32]);
  const want = { kind: "frames", frames: [{ source: 0x10, bytes: [0x41, 0x0d, 0x32] }], searched: false };
  it("CR, CRLF and LF line ends all split", () => {
    expect(parseReply("010D", `${data}\r`, "iso9141")).toEqual(want);
    expect(parseReply("010D", `\r\n${data}\r\n\r\n`, "iso9141")).toEqual(want);
    expect(parseReply("010D", `${data}\n`, "iso9141")).toEqual(want);
  });
  it("NUL bytes are dropped", () => {
    expect(parseReply("010D", `\0${data}\0\r\0`, "iso9141")).toEqual(want);
  });
  it("text lines split on CRLF as well", () => {
    expect(parseReply("ATI", "\r\nELM327 v1.5\r\n", null)).toEqual({ kind: "text", lines: ["ELM327 v1.5"] });
  });
});

describe("parseReply: echo (spike §5 #9)", () => {
  it("strips the echo of an AT line and the blank lines before the banner", () => {
    expect(parseReply("ATZ", "ATZ\r\r\rELM327 v1.5\r", null)).toEqual({ kind: "text", lines: ["ELM327 v1.5"] });
  });
  it("compares the echo without spaces and case", () => {
    expect(parseReply("ATSP0", "at sp 0\rOK\r", null)).toEqual({ kind: "text", lines: ["OK"] });
  });
  it("strips the echo of an OBD line", () => {
    const data = iso(0x10, [0x41, 0x0d, 0x32]);
    expect(parseReply("010D", `010D\r${data}\r`, "iso9141")).toEqual({
      kind: "frames",
      frames: [{ source: 0x10, bytes: [0x41, 0x0d, 0x32] }],
      searched: false,
    });
  });
});

describe("parseReply: negative response (spike §5 #10)", () => {
  it("7F 01 12 is kept as a frame whose first byte is 0x7F", () => {
    expect(parseReply("0142", `${iso(0x10, [0x7f, 0x01, 0x12])}\r`, "iso9141")).toEqual({
      kind: "frames",
      frames: [{ source: 0x10, bytes: [0x7f, 0x01, 0x12] }],
      searched: false,
    });
  });
});

describe("parseReply: statuses (spike §5 #12)", () => {
  it("? is unknown_command, for AT and OBD lines", () => {
    expect(parseReply("ATAT1", "?\r", null)).toEqual({ kind: "status", status: "unknown_command", text: "?", searched: false });
    expect(parseReply("010C1", "?\r", "kwp")).toEqual({ kind: "status", status: "unknown_command", text: "?", searched: false });
  });
  it.each([
    ["NO DATA", "no_data"],
    ["STOPPED", "stopped"],
    ["BUS BUSY", "bus_busy"],
    ["BUS ERROR", "bus_error"],
    ["FB ERROR", "fb_error"],
    ["DATA ERROR", "data_error"],
    ["BUFFER FULL", "buffer_full"],
    ["CAN ERROR", "can_error"],
    ["LV RESET", "low_voltage_reset"],
    ["ACT ALERT", "activity_alert"],
    ["ERR94", "internal_error"],
  ])("%s is %s", (text, status) => {
    expect(parseReply("010C", `${text}\r`, "iso9141")).toEqual({ kind: "status", status, text, searched: false });
  });
  it("a status anywhere in the reply wins over frames", () => {
    const data = iso(0x10, [0x41, 0x0d, 0x32]);
    expect(parseReply("010D", `${data}\rBUFFER FULL\r`, "iso9141")).toEqual({
      kind: "status",
      status: "buffer_full",
      text: "BUFFER FULL",
      searched: false,
    });
  });
  it("an empty OBD reply is no frames", () => {
    expect(parseReply("010D", "\r\r", "iso9141")).toEqual({ kind: "frames", frames: [], searched: false });
  });
});

describe("answers: every module's answer keeps its source", () => {
  // The car's own 0101 and 0120 replies (2026-12-20): the gearbox module 18 first, then the engine module 12.
  const mil = parseReply("0101", "86 F1 18 41 01 00 04 00 00 D5\r86 F1 12 41 01 00 07 61 00 33\r\r", "kwp");

  it("gives each matching answer with its source, in the order they came", () => {
    expect(answers(mil, { service: 0x01, pid: 0x01 })).toEqual([
      { source: 0x18, data: [0x00, 0x04, 0x00, 0x00] },
      { source: 0x12, data: [0x00, 0x07, 0x61, 0x00] },
    ]);
  });

  it("leaves out another PID, another service, a refusal and another frame number", () => {
    expect(answers(mil, { service: 0x01, pid: 0x0c })).toEqual([]);
    expect(answers(mil, { service: 0x02, pid: 0x01 })).toEqual([]);
    const refused = parseReply("0140", "86 F1 18 41 40 40 00 00 00 50\r83 F1 12 7F 01 12 18\r\r", "kwp");
    expect(answers(refused, { service: 0x01, pid: 0x40 })).toEqual([{ source: 0x18, data: [0x40, 0x00, 0x00, 0x00] }]);
    const frames = parseReply("020200", [kwp(0x18, [0x42, 0x02, 0x01, 0x01, 0x71]), kwp(0x12, [0x42, 0x02, 0x00, 0x01, 0x28])].join("\r"), "kwp");
    expect(answers(frames, { service: 0x02, pid: 0x02, frame: 0x00 })).toEqual([{ source: 0x12, data: [0x01, 0x28] }]);
  });

  it("a status or text reply has no answers", () => {
    expect(answers(parseReply("0101", "NO DATA\r", "kwp"), { service: 0x01, pid: 0x01 })).toEqual([]);
    expect(answers(parseReply("ATI", "ELM327 v2.2\r", "kwp"), { service: 0x01, pid: 0x01 })).toEqual([]);
  });

  it("preferEngine: the engine's answer when it gave one long enough, else the first that is", () => {
    const gearbox = { source: 0x18, data: [1, 2] };
    const engine = { source: ENGINE_MODULE, data: [3, 4] };
    expect(preferEngine([gearbox, engine], 2)).toBe(engine);
    expect(preferEngine([gearbox, { source: ENGINE_MODULE, data: [3] }], 2)).toBe(gearbox);
    expect(preferEngine([gearbox], 2)).toBe(gearbox);
    expect(preferEngine([], 1)).toBeUndefined();
  });
});
