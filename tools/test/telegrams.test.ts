// The telegram tool's parsing and comparison. Synthetic trace text in the format of the VM's
// IFH.trc (docs/history/results/m0-results.md section 4; the VM's IFH.trc.m0run1), and synthetic
// recordings in libkline's format (kline/src/recording.zig). No car data.
import { execFileSync } from "node:child_process";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { bestStart, compareExchanges, compareSessions, gapStats, parseIfhTrace, parseSessions, startCandidates, parseRecording, stripChecksum, timing, type Exchange, type RecSession } from "../telegrams-lib.ts";
import { startScript } from "../entry-mode.ts";
import { main } from "../telegrams.ts";

const CRLF = "\r\n";
const trace = (lines: string[]) => lines.join(CRLF) + CRLF;
const marker = (n: number) => `\t\t\t\t\t\t\t\t#@${n};P00002600h;#`;

describe("parseIfhTrace", () => {
  it("parses a SENDECUTEL block with no reply", () => {
    const t = trace([
      marker(116),
      "_STD     [        16] SENDECUTEL",
      marker(117),
      "_STD     [        16]  INPUT: 82 12 F1 1A 80 ",
      "_STD     [        16]   I -> D: 14 06 00 00 00 00 ",
      "_STD     [        16]   D -> I: 01 03 00 ",
      "_STD     [        16]   I -> D: 06 08 00 82 12 F1 1A 80 ",
      "_STD     [        32]   D -> I: 71 03 00 ",
      "_STD     [        32]  ERROR: IFH_0003",
      "_STD     [        32]  OUTPUT: --",
    ]);
    expect(parseIfhTrace(t)).toEqual([{ request: [0x82, 0x12, 0xf1, 0x1a, 0x80], response: null, error: "IFH_0003" }]);
  });

  it("parses a reply, and NO ERROR is no error", () => {
    const t = trace([
      "_STD     [         0] SENDECUTEL",
      "_STD     [         0]  INPUT: 82 12 F1 1A 80 ",
      "_STD     [        15]  ERROR: NO ERROR",
      "_STD     [        15]  OUTPUT: 82 F1 12 5A 80 5F ",
    ]);
    expect(parseIfhTrace(t)).toEqual([{ request: [0x82, 0x12, 0xf1, 0x1a, 0x80], response: [0x82, 0xf1, 0x12, 0x5a, 0x80, 0x5f], error: null }]);
  });

  it("joins INPUT continuation lines", () => {
    const t = trace([
      "_STD     [        47] SENDECUTEL",
      "_STD     [        47]  INPUT: 0D 01 00 00 80 25 00 00 F4 01 00 00 19 00 00 00 14 00 00 00 ",
      "_STD                          00 00 00 00 02 00 00 00 88 13 00 00 ",
      "_STD     [        47]   I -> D: 05 23 00 0D 01 00 00 80 25 00 00 F4 01 00 00 19 00 00 00 14 ",
      "_STD                            00 00 00 00 00 00 00 02 00 00 00 88 13 00 00 ",
      "_STD     [        48]  ERROR: NO ERROR",
      "_STD     [        48]  OUTPUT: 01 ",
      "_STD                           02 03 ",
    ]);
    const [x] = parseIfhTrace(t);
    expect(x!.request).toHaveLength(32);
    expect(x!.request.slice(-4)).toEqual([0x88, 0x13, 0x00, 0x00]);
    expect(x!.response).toEqual([1, 2, 3]);
  });

  it("skips other calls", () => {
    const t = trace([
      "_STD     [        47] SETECUCOMM",
      "_STD     [        47]  INPUT: 0F 01 00 00 ",
      "_STD     [        47]  ERROR: NO ERROR",
      "_STD     [        47]  OUTPUT: 06 ",
      "_STD     [        48] SENDECUTEL",
      "_STD     [        48]  INPUT: 82 12 F1 1A 80 ",
      "_STD     [        49]  ERROR: IFH_0003",
      "_STD     [        49]  OUTPUT: --",
      "_STD     [        50] STOPECUTELFREQUENT",
      "_STD     [        50]   I -> D: 0E 03 00 ",
    ]);
    expect(parseIfhTrace(t)).toHaveLength(1);
  });
});

describe("parseRecording", () => {
  const rec = (events: object[]) => events.map((e) => JSON.stringify(e)).join("\n") + "\n";

  it("recording: echo dropped, response kept, times measured", () => {
    const r = parseRecording(
      rec([
        { t_us: 0, op: "open", path: "/dev/cu.usbserial-X", latency: "1ms" },
        { t_us: 500, op: "concept", params: [271, 115200, 800, 20, 10, 2, 5000] },
        { t_us: 1000, op: "send", hex: "8212F11A801F" },
        { t_us: 2100, op: "recv", hex: "8212F11A801F" },
        { t_us: 9100, op: "recv", hex: "82F1125A" },
        { t_us: 9300, op: "recv", hex: "805F" },
        { t_us: 9900, op: "close" },
      ]),
    );
    expect(r.latency).toBe("1ms");
    expect(r.exchanges).toEqual([
      { request: [0x82, 0x12, 0xf1, 0x1a, 0x80, 0x1f], response: [0x82, 0xf1, 0x12, 0x5a, 0x80, 0x5f], error: null, tUs: 1000, echoUs: 1100, replyUs: 7000 },
    ]);
    expect(r.shortReads).toBe(0);
    expect(r.refused).toBe(0);
  });

  it("an echo split over two receives is still the echo", () => {
    const r = parseRecording(
      rec([
        { t_us: 1000, op: "send", hex: "8212F11A801F" },
        { t_us: 1500, op: "recv", hex: "8212F1" },
        { t_us: 2000, op: "recv", hex: "1A801F" },
        { t_us: 5000, op: "recv", hex: "82F1125A805F" },
      ]),
    );
    expect(r.exchanges[0]).toMatchObject({ response: [0x82, 0xf1, 0x12, 0x5a, 0x80, 0x5f], echoUs: 1000, replyUs: 3000 });
  });

  it("a send with no reply has a null response and no reply time", () => {
    const r = parseRecording(rec([{ t_us: 0, op: "open", path: "x", latency: "16ms" }, { t_us: 1000, op: "send", hex: "8212F11A801F" }, { t_us: 9000, op: "close" }]));
    expect(r.latency).toBe("16ms");
    expect(r.exchanges).toEqual([{ request: [0x82, 0x12, 0xf1, 0x1a, 0x80, 0x1f], response: null, error: null, tUs: 1000 }]);
  });

  it("a recv with a reason counts as a short read", () => {
    const r = parseRecording(
      rec([
        { t_us: 1000, op: "send", hex: "8212F11A801F" },
        { t_us: 2000, op: "recv", hex: "8212F11A801F" },
        { t_us: 60000, op: "recv", hex: "82F1", reason: "timeout" },
        { t_us: 61000, op: "refused", hex: "8312F114FFFF", reason: "gate" },
      ]),
    );
    expect(r.shortReads).toBe(1);
    expect(r.refused).toBe(1);
    expect(r.exchanges[0]!.response).toEqual([0x82, 0xf1]);
  });

  it("a recv that got no bytes counts as an empty receive, not a short read", () => {
    const r = parseRecording(
      rec([
        { t_us: 1000, op: "send", hex: "8257F11A8064" },
        { t_us: 120000, op: "recv", hex: "", want: 6, timeout_ms: 100, tel_end_ms: 10, start_us: 20000, reason: "timeout" },
        { t_us: 275000, op: "recv", hex: "8257F11A80649FF1", want: 300, timeout_ms: 100, tel_end_ms: 10, start_us: 121000, reason: "timeout" },
      ]),
    );
    expect(r.emptyReceives).toBe(1);
    expect(r.shortReads).toBe(1);
    expect(r.exchanges[0]).toMatchObject({ response: [0x9f, 0xf1], echoUs: 274000 });
  });

  it("ignores dsr events and the open event's v", () => {
    const events = [
      { t_us: 0, op: "open", path: "/dev/cu.usbserial-X", latency: "1ms", v: 2 },
      { t_us: 500, op: "dsr", on: true },
      { t_us: 1000, op: "send", hex: "8212F11A801F" },
      { t_us: 1500, op: "dsr", on: false },
      { t_us: 2100, op: "recv", hex: "8212F11A801F82F1125A805F", want: 12, timeout_ms: 120, tel_end_ms: 30, start_us: 1000 },
      { t_us: 9900, op: "close" },
    ];
    const withDsr = parseRecording(rec(events));
    const without = parseRecording(rec(events.filter((e) => e.op !== "dsr")));
    expect(withDsr.latency).toBe("1ms");
    expect(withDsr.exchanges).toHaveLength(1);
    expect(withDsr.exchanges[0]!.response).toEqual([0x82, 0xf1, 0x12, 0x5a, 0x80, 0x5f]);
    expect(withDsr).toEqual(without);
  });

  it("a line that is not an event is an error naming the line", () => {
    expect(() => parseRecording('{"t_us":0,"op":"open"}\nnot json\n')).toThrow(/line 2/);
  });
});

describe("stripChecksum", () => {
  it("drops a trailing 8-bit sum and leaves anything else", () => {
    expect(stripChecksum([0x82, 0x12, 0xf1, 0x1a, 0x80, 0x1f])).toEqual([0x82, 0x12, 0xf1, 0x1a, 0x80]);
    expect(stripChecksum([0x82, 0x12, 0xf1, 0x1a, 0x80])).toEqual([0x82, 0x12, 0xf1, 0x1a, 0x80]);
    expect(stripChecksum([])).toEqual([]);
  });
});

describe("compareExchanges", () => {
  const ex = (request: number[], response: number[] | null): Exchange => ({ request, response, error: null });
  const ident = [0x82, 0x12, 0xf1, 0x1a, 0x80];
  const reply = [0x82, 0xf1, 0x12, 0x5a, 0x80, 0x5f];

  it("checksum on one side only still matches", () => {
    const r = compareExchanges([ex(ident, reply)], [ex([...ident, 0x1f], reply)]);
    expect(r).toEqual({ matched: 1, firstDivergence: null });
  });

  it("first divergence names the index and both sides", () => {
    const extra = ex([0xb8, 0x12, 0xf1, 0x02, 0x1a, 0x80], null);
    const r = compareExchanges([ex(ident, reply), extra, ex(ident, reply)], [ex(ident, reply), ex(ident, reply)]);
    expect(r.matched).toBe(1);
    expect(r.firstDivergence).toEqual({ index: 1, vm: extra, native: ex(ident, reply) });
  });

  it("one side running out is a divergence with the other side null", () => {
    const r = compareExchanges([ex(ident, reply)], []);
    expect(r.firstDivergence).toEqual({ index: 0, vm: ex(ident, reply), native: null });
  });

  it("a differing reply diverges", () => {
    const r = compareExchanges([ex(ident, reply)], [ex(ident, null)]);
    expect(r.matched).toBe(0);
    expect(r.firstDivergence?.index).toBe(0);
  });
});

describe("startCandidates", () => {
  const ex = (request: number[], response: number[] | null): Exchange => ({ request, response, error: null });
  const ident = [0x82, 0x57, 0xf1, 0x1a, 0x80];
  const fs = [0x84, 0x57, 0xf1, 0x18, 0x02, 0xff, 0xff];

  it("lists the trace exchanges whose request is the recording's first, checksums aside", () => {
    const vm = [ex(fs, null), ex(ident, null), ex(fs, null), ex(ident, [1]), ex(fs, null)];
    expect(startCandidates(vm, [ex([...ident, 0x64], [1])])).toEqual([1, 3]);
  });

  it("none when the recording is empty or its first request never appears", () => {
    expect(startCandidates([ex(fs, null)], [])).toEqual([]);
    expect(startCandidates([ex(fs, null)], [ex(ident, null)])).toEqual([]);
  });

  it("comparing from a start skips the trace's earlier exchanges", () => {
    const vm = [ex(fs, null), ex(ident, [1]), ex(fs, [2])];
    const r = compareExchanges(vm, [ex(ident, [1]), ex(fs, [2])], 1);
    expect(r).toEqual({ matched: 2, firstDivergence: null });
  });

  it("a divergence after a start names the trace's own index", () => {
    const vm = [ex(fs, null), ex(ident, [1]), ex(fs, [2])];
    const r = compareExchanges(vm, [ex(ident, [1]), ex(fs, [3])], 1);
    expect(r.matched).toBe(1);
    expect(r.firstDivergence?.index).toBe(2);
  });
});

describe("stripChecksum, XOR", () => {
  it("drops a KWP2000* (0x010D) XOR checksum too", () => {
    // D_PGS on trip BC: B8 27 F1 02 1A 80, XOR F6 (the 8-bit sum would be 6C).
    expect(stripChecksum([0xb8, 0x27, 0xf1, 0x02, 0x1a, 0x80, 0xf6])).toEqual([0xb8, 0x27, 0xf1, 0x02, 0x1a, 0x80]);
  });

  it("an XOR-checked request matches the trace's, which has no checksum", () => {
    const ex = (request: number[]): Exchange => ({ request, response: null, error: null });
    const r = compareExchanges([ex([0xb8, 0x27, 0xf1, 0x02, 0x1a, 0x80])], [ex([0xb8, 0x27, 0xf1, 0x02, 0x1a, 0x80, 0xf6])]);
    expect(r.firstDivergence).toBeNull();
  });
});

describe("bestStart", () => {
  const ex = (request: number[], response: number[] | null): Exchange => ({ request, response, error: null });
  const a = [0x82, 0x12, 0xf1, 0x1a, 0x80];
  const b = [0x84, 0x12, 0xf1, 0x18, 0x02, 0xff, 0xff];

  it("picks the candidate with the longest matching run, not the last", () => {
    // The recording's first request appears at 0, 2 and 3; its read is the one at 2.
    const vm = [ex(a, [9]), ex(b, [8]), ex(a, [1]), ex(a, [1]), ex(b, [2])];
    expect(bestStart(vm, [ex(a, [1]), ex(a, [1]), ex(b, [2])])).toBe(2);
  });

  it("a tie goes to the later candidate (the newer session)", () => {
    const vm = [ex(a, [1]), ex(b, null), ex(a, [1])];
    expect(bestStart(vm, [ex(a, [1])])).toBe(2);
  });

  it("null when there is no candidate", () => {
    expect(bestStart([ex(b, null)], [ex(a, null)])).toBeNull();
  });
});

describe("timing", () => {
  it("timing stats: min, median, max", () => {
    const xs: Exchange[] = [1000, 3000, 2000].map((e, i) => ({ request: [1], response: [2], error: null, echoUs: e, replyUs: (i + 1) * 10_000 }));
    xs.push({ request: [1], response: null, error: null });
    expect(timing(xs)).toEqual({
      echo: { n: 3, minMs: 1, medianMs: 2, maxMs: 3 },
      reply: { n: 3, minMs: 10, medianMs: 20, maxMs: 30 },
    });
  });

  it("an even count takes the mean of the middle two, and none is n 0", () => {
    const xs: Exchange[] = [1000, 2000].map((e) => ({ request: [1], response: null, error: null, echoUs: e }));
    expect(timing(xs).echo).toEqual({ n: 2, minMs: 1, medianMs: 1.5, maxMs: 2 });
    expect(timing([]).reply).toEqual({ n: 0, minMs: 0, medianMs: 0, maxMs: 0 });
  });
});

// Recordings compared call by call (trip E task 1). Synthetic events in libkline's format
// (kline/src/recording.zig, kline/src/session.zig); no byte from a recording of the car.
const rec = (events: object[]) => events.map((e) => JSON.stringify(e)).join("\n") + "\n";
const session = (o: { send?: string; reply?: string; echoTimeout?: number; dsr?: boolean; t0?: number } = {}) => {
  const send = o.send ?? "8212F11A809F";
  const t = o.t0 ?? 0;
  return [
    { t_us: t, op: "open", path: "/dev/x", latency: "1ms", v: 2 },
    { t_us: t + 10, op: "concept", params: [271, 115200, 800, 20, 10, 2, 5000] },
    { t_us: t + 20, op: "line", baud: 115200, bits: 8, parity: "none" },
    { t_us: t + 30, op: "dtr", on: true },
    { t_us: t + 40, op: "rts", on: false },
    ...(o.dsr ? [{ t_us: t + 45, op: "dsr", on: true }] : []),
    { t_us: t + 50, op: "purge" },
    { t_us: t + 100, op: "send", hex: send },
    { t_us: t + 1600, op: "recv", hex: send, want: 6, timeout_ms: o.echoTimeout ?? 120, tel_end_ms: 30, start_us: t + 200 },
    { t_us: t + 25100, op: "recv", hex: o.reply ?? "82F1125A80", want: 5, timeout_ms: 820, tel_end_ms: 30, start_us: t + 1700 },
    { t_us: t + 90000, op: "close" },
  ];
};
// Parsed before each block rather than at load (P6-F20), so a missing export fails these cases only.
let one: RecSession[] = [];
const parseOne = () => {
  one = parseSessions(rec(session()));
};

describe("parseSessions", () => {
  beforeAll(parseOne);
  it("splits at each open and writes each call without its time", () => {
    expect(one).toHaveLength(1);
    expect(one[0]!.latency).toBe("1ms");
    expect(one[0]!.calls.map((c) => c.text)).toEqual([
      "concept 271,115200,800,20,10,2,5000", "line 115200 8 none", "dtr on", "rts off", "purge",
      "send 82 12 F1 1A 80 9F", "recv want 6 timeout 120 telEnd 30", "recv want 5 timeout 820 telEnd 30",
    ]);
    expect(one[0]!.calls[6]!.data).toBe("82 12 F1 1A 80 9F");
    expect(one[0]!.calls[5]!.tUs).toBe(100);
  });
  it("two sessions in one file are two sessions, and a session with no call is still one", () => {
    const empty = [{ t_us: 0, op: "open", path: "/dev/x", latency: "1ms" }, { t_us: 9, op: "close" }];
    expect(parseSessions(rec([...empty, ...session()])).map((s) => s.calls.length)).toEqual([0, 8]);
  });
  it("a failed receive carries its reason, and one from before receives had a want prints ?", () => {
    const s = parseSessions(rec([{ t_us: 0, op: "open" }, { t_us: 1, op: "recv", hex: "", want: 4, timeout_ms: 20, tel_end_ms: 20, start_us: 0, reason: "timeout" }, { t_us: 2, op: "recv", hex: "82F1" }]));
    expect(s[0]!.calls.map((c) => [c.text, c.data])).toEqual([["recv want 4 timeout 20 telEnd 20", " (timeout)"], ["recv want ? timeout ? telEnd ?", "82 F1"]]);
  });
  it("an event before any open is an error naming the line", () => {
    expect(() => parseSessions(rec([{ t_us: 0, op: "purge" }]))).toThrow(/line 1/);
  });

  // Beyond the brief: the rest of the call texts, and what is refused.
  it("break, interbyte, dsr, a replay open without latency", () => {
    const s = parseSessions(rec([
      { t_us: 0, op: "open", path: "replay", v: 2 },
      { t_us: 1, op: "break", on: true }, { t_us: 2, op: "break", on: false },
      { t_us: 3, op: "interbyte", ms: 0 }, { t_us: 4, op: "dsr", on: false },
    ]));
    expect(s[0]!.latency).toBeNull();
    expect(s[0]!.calls.map((c) => [c.text, c.data])).toEqual([["break on", ""], ["break off", ""], ["interbyte 0", ""], ["dsr", "off"]]);
  });
  it("refused and an unknown op are calls: every field but op, t_us and start_us, in the order recorded (P6-F9)", () => {
    const s = parseSessions(rec([
      { t_us: 0, op: "open" },
      { t_us: 7, op: "refused", hex: "8312F114FFFF", what: "send", reason: "frame", concept: 271 },
      { t_us: 8, op: "refused", what: "break", hex: "", reason: "ds2" },
      { t_us: 9, op: "wiggle", start_us: 3, b: 1, a: [2] },
      { t_us: 10, op: "wiggle" },
    ]));
    expect(s[0]!.calls.map((c) => [c.text, c.data])).toEqual([
      ['refused {"hex":"8312F114FFFF","what":"send","reason":"frame","concept":271}', ""],
      ['refused {"what":"break","hex":"","reason":"ds2"}', ""],
      ['wiggle {"b":1,"a":[2]}', ""],
      ["wiggle {}", ""],
    ]);
  });
  it("an op named like an object's own method is an unknown op, and a __proto__ field is kept", () => {
    const s = parseSessions('{"t_us":0,"op":"open"}\n{"t_us":1,"op":"toString","x":1}\n{"t_us":2,"op":"purge","__proto__":{"a":1}}\n');
    expect(s[0]!.calls.map((c) => c.text)).toEqual(['toString {"x":1}', 'purge {"__proto__":{"a":1}}']);
  });
  it("a field a known op does not read is kept in its text, so a newer recorder is compared, not skipped", () => {
    const s = parseSessions(rec([{ t_us: 0, op: "open" }, { t_us: 1, op: "send", hex: "01", pace: 5 }, { t_us: 2, op: "purge", what: "rx" }]));
    expect(s[0]!.calls.map((c) => c.text)).toEqual(['send 01 {"pace":5}', 'purge {"what":"rx"}']);
  });
  it("a line that is not JSON or not an event, an event after close, or a send that is not hex is an error naming the line", () => {
    expect(() => parseSessions('{"t_us":0,"op":"open"}\nnope\n')).toThrow("recording line 2 is not JSON");
    expect(() => parseSessions('{"t_us":0,"op":"open"}\n{"op":"purge"}\n')).toThrow("recording line 2 is not an event");
    // An op with a space could pass for a recv or dsr under requestsOnly.
    expect(() => parseSessions('{"t_us":0,"op":"open"}\n{"t_us":1,"op":"recv x"}\n')).toThrow("recording line 2 is not an event");
    expect(() => parseSessions(rec([{ t_us: 0, op: "open" }, { t_us: 1, op: "close" }, { t_us: 2, op: "purge" }]))).toThrow(/^recording line 3: /);
    expect(() => parseSessions(rec([{ t_us: 0, op: "open" }, { t_us: 1, op: "send", hex: "8G" }]))).toThrow(/^recording line 2: /);
    expect(() => parseSessions(rec([{ t_us: 0, op: "open" }, { t_us: 1, op: "recv", hex: "123" }]))).toThrow(/^recording line 2: /);
  });
  it("each session has its open's format version (v), 1 when the open has none; a v that is not a whole number from 1 is an error naming the line", () => {
    const s = parseSessions(rec([{ t_us: 0, op: "open", v: 3 }, { t_us: 1, op: "close" }, { t_us: 2, op: "open" }, { t_us: 3, op: "open", v: 2 }]));
    expect(s.map((x) => x.version)).toEqual([3, 1, 2]);
    for (const v of [0, 2.5, "3", null]) expect(() => parseSessions(rec([{ t_us: 0, op: "open", v }]))).toThrow(/^recording line 1: /);
  });
  it("a send's concept (format 3) is part of its text; its bytes-only text leaves out the concept and nothing else", () => {
    const s = parseSessions(rec([
      { t_us: 0, op: "open", v: 3 },
      { t_us: 1, op: "send", hex: "01", concept: 271 },
      { t_us: 2, op: "send", hex: "02", concept: null, pace: 5 },
      { t_us: 3, op: "send", hex: "03" },
      { t_us: 4, op: "refused", hex: "04", what: "send", reason: "frame", concept: 271 },
    ]));
    expect(s[0]!.calls.map((c) => [c.text, c.bytesOnly])).toEqual([
      ['send 01 {"concept":271}', "send 01"],
      ['send 02 {"concept":null,"pace":5}', 'send 02 {"pace":5}'],
      ["send 03", undefined],
      ['refused {"hex":"04","what":"send","reason":"frame","concept":271}', undefined],
    ]);
  });
  it("no lines is no session; CRLF lines parse", () => {
    expect(parseSessions("")).toEqual([]);
    expect(parseSessions('{"t_us":0,"op":"open"}\r\n{"t_us":1,"op":"purge"}\r\n')[0]!.calls.map((c) => c.text)).toEqual(["purge"]);
  });
});

describe("compareSessions", () => {
  beforeAll(parseOne);
  const all = { requestsOnly: false };
  it("the same calls returning the same bytes are the same", () => {
    expect(compareSessions(one, parseSessions(rec(session({ t0: 5000 }))), all)).toEqual({ sessions: { a: 1, b: 1 }, callsCompared: 8, firstCallDifference: null, dataDifferences: [], firstCloseDifference: null, unclosedOnBoth: 0, same: true });
  });
  it("a different send is the first call difference", () => {
    const r = compareSessions(one, parseSessions(rec(session({ send: "8212F11A81A0" }))), all);
    expect(r.same).toBe(false);
    expect(r.firstCallDifference).toEqual({ session: 0, index: 5, a: "send 82 12 F1 1A 80 9F", b: "send 82 12 F1 1A 81 A0" });
  });
  it("a different receive timeout is a call difference", () => {
    expect(compareSessions(one, parseSessions(rec(session({ echoTimeout: 100 }))), all).firstCallDifference).toEqual({ session: 0, index: 6, a: "recv want 6 timeout 120 telEnd 30", b: "recv want 6 timeout 100 telEnd 30" });
  });
  it("another reply is a data difference; with requestsOnly it is not looked at", () => {
    const other = parseSessions(rec(session({ reply: "82F1125A81" })));
    const r = compareSessions(one, other, all);
    expect(r.same).toBe(false);
    expect(r.dataDifferences).toEqual([{ session: 0, index: 7, call: "recv want 5 timeout 820 telEnd 30", a: "82 F1 12 5A 80", b: "82 F1 12 5A 81" }]);
    expect(compareSessions(one, other, { requestsOnly: true })).toMatchObject({ same: true, callsCompared: 6, dataDifferences: [] });
  });
  it("requestsOnly drops DSR reads too, so a recording from before they were written still compares", () => {
    const withDsr = parseSessions(rec(session({ dsr: true })));
    expect(compareSessions(one, withDsr, all).firstCallDifference).toEqual({ session: 0, index: 4, a: "purge", b: "dsr" });
    expect(compareSessions(one, withDsr, { requestsOnly: true }).same).toBe(true);
  });
  it("a side with one session more is not the same, and its first call faces null", () => {
    const r = compareSessions(one, parseSessions(rec([...session(), ...session()])), all);
    expect(r.sessions).toEqual({ a: 1, b: 2 });
    expect(r.same).toBe(false);
    expect(r.firstCallDifference).toEqual({ session: 1, index: 0, a: null, b: "concept 271,115200,800,20,10,2,5000" });
  });
  it("an extra session with no call is still a difference in count", () => {
    const r = compareSessions(one, parseSessions(rec([...session(), { t_us: 0, op: "open" }, { t_us: 1, op: "close" }])), all);
    expect(r).toMatchObject({ sessions: { a: 1, b: 2 }, firstCallDifference: null, same: false });
  });

  // P6-F1: a pass must have measured something.
  it("two sides with no session, or sessions with no call, are not the same", () => {
    expect(compareSessions([], [], all)).toEqual({ sessions: { a: 0, b: 0 }, callsCompared: 0, firstCallDifference: null, dataDifferences: [], firstCloseDifference: null, unclosedOnBoth: 0, same: false });
    const bare = parseSessions(rec([{ t_us: 0, op: "open" }, { t_us: 1, op: "close" }]));
    expect(compareSessions(bare, bare, all)).toMatchObject({ callsCompared: 0, same: false });
    // With requestsOnly, a session of receives alone leaves nothing to compare.
    const recvOnly = parseSessions(rec([{ t_us: 0, op: "open" }, { t_us: 1, op: "recv", hex: "01" }]));
    expect(compareSessions(recvOnly, recvOnly, { requestsOnly: true })).toMatchObject({ callsCompared: 0, same: false });
    expect(compareSessions(recvOnly, recvOnly, all).same).toBe(true);
  });
  it("one side empty faces the other's first call with null", () => {
    expect(compareSessions([], one, all)).toMatchObject({ sessions: { a: 0, b: 1 }, firstCallDifference: { session: 0, index: 0, a: null, b: "concept 271,115200,800,20,10,2,5000" }, same: false });
  });
  it("requestsOnly drops recv and dsr only: a refused, an interbyte or an unknown op is still compared", () => {
    const base = session();
    const withRefused = parseSessions(rec([...base.slice(0, -1), { t_us: 91000, op: "refused", hex: "01", what: "send", reason: "frame" }, base[base.length - 1]!]));
    expect(compareSessions(one, withRefused, { requestsOnly: true }).firstCallDifference).toEqual({ session: 0, index: 6, a: null, b: 'refused {"hex":"01","what":"send","reason":"frame"}' });
    const withInterbyte = parseSessions(rec([...base.slice(0, 5), { t_us: 45, op: "interbyte", ms: 0 }, ...base.slice(5)]));
    expect(compareSessions(one, withInterbyte, { requestsOnly: true }).same).toBe(false);
  });
  it("requestsOnly drops a dsr or recv that carries a field this tool does not know", () => {
    const base = session();
    const odd = parseSessions(rec([...base.slice(0, 5), { t_us: 45, op: "dsr", on: true, pin: 6 }, ...base.slice(5)]));
    expect(compareSessions(one, odd, { requestsOnly: true }).same).toBe(true);
  });
  // Fix round 1 (review Minor 1): whether a session reached its close is compared.
  it("a session that ended without its close differs from one that closed", () => {
    const s = session();
    const unclosed = parseSessions(rec(s.slice(0, -1)));
    expect(unclosed[0]!.closed).toBe(false);
    expect(one[0]!.closed).toBe(true);
    expect(compareSessions(one, unclosed, all)).toMatchObject({ callsCompared: 8, firstCallDifference: null, firstCloseDifference: { session: 0, a: true, b: false }, same: false });
    expect(compareSessions(one, unclosed, { requestsOnly: true })).toMatchObject({ firstCloseDifference: { session: 0, a: true, b: false }, same: false });
    // Ended at the next open: the first session of b is unclosed, the second closed.
    const atOpen = parseSessions(rec([...s.slice(0, -1), ...s]));
    expect(atOpen.map((x) => x.closed)).toEqual([false, true]);
    const twoClosed = parseSessions(rec([...s, ...s]));
    expect(compareSessions(twoClosed, atOpen, all)).toMatchObject({ firstCloseDifference: { session: 0, a: true, b: false }, same: false });
  });
  it("two sessions that both lack their close compare as before, and are counted", () => {
    const unclosed = parseSessions(rec(session().slice(0, -1)));
    expect(compareSessions(unclosed, unclosed, all)).toMatchObject({ firstCloseDifference: null, unclosedOnBoth: 1, same: true });
    expect(compareSessions(one, one, all).unclosedOnBoth).toBe(0);
  });
  it("a data difference before a call difference is kept; the comparison stops at the call difference", () => {
    const a = parseSessions(rec([...session(), ...session()]));
    const b = parseSessions(rec([...session({ reply: "82F1125A81" }), ...session({ send: "8212F11A81A0" })]));
    const r = compareSessions(a, b, all);
    expect(r.dataDifferences).toHaveLength(1);
    expect(r.firstCallDifference).toMatchObject({ session: 1, index: 5 });
    expect(r.callsCompared).toBe(13);
    expect(r.same).toBe(false);
  });
});

describe("gapStats", () => {
  it("is the time from the last receive to the next send in the same session", () => {
    const s = session();
    const second = [{ t_us: 47100, op: "send", hex: "8212F11A809F" }];
    const two = parseSessions(rec([...s.slice(0, -1), ...second, s[s.length - 1]!, ...session()]));
    expect(gapStats(two)).toEqual({ n: 1, minMs: 22, medianMs: 22, maxMs: 22 });
  });
  it("a receive in an earlier session, or before an earlier send, opens no gap", () => {
    const s = parseSessions(rec([
      { t_us: 0, op: "open" }, { t_us: 10, op: "recv", hex: "01" }, { t_us: 20, op: "close" },
      { t_us: 0, op: "open" }, { t_us: 1000, op: "send", hex: "01" }, { t_us: 2000, op: "send", hex: "01" }, { t_us: 3000, op: "recv", hex: "01" }, { t_us: 5500, op: "send", hex: "01" },
    ]));
    expect(gapStats(s)).toEqual({ n: 1, minMs: 2.5, medianMs: 2.5, maxMs: 2.5 });
    expect(gapStats([]).n).toBe(0);
  });
});

// The CLI through main (P6-F3): its exit code is the trip's tripwire.
describe("telegrams.ts recordings and timing", () => {
  let dir: string;
  let log: string[];
  let err: string[];
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "telegrams-recordings-"));
    log = [];
    err = [];
    vi.spyOn(console, "log").mockImplementation((m: string) => void log.push(m));
    vi.spyOn(console, "error").mockImplementation((m: string) => void err.push(m));
  });
  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(dir, { recursive: true, force: true });
  });
  const input = (name: string, events: object[] | string) => {
    const p = join(dir, name);
    writeFileSync(p, typeof events === "string" ? events : rec(events));
    return p;
  };

  it("the same recording is exit 0, with the counts and the All line", () => {
    const a = input("a.jsonl", session());
    const b = input("b.jsonl", session({ t0: 7000 }));
    expect(main(["recordings", a, "--with", b, "--labels", "net,zig"])).toBe(0);
    expect(log).toEqual(["net: 1 session, 8 calls; zig: 1 session, 8 calls.", "All 8 calls are the same, and so is everything they returned."]);
    expect(err).toEqual([]);
  });

  it("--requests leaves receives out and says so; labels default to a,b", () => {
    const a = input("a.jsonl", session());
    const b = input("b.jsonl", session({ reply: "82F1125A81", dsr: true }));
    expect(main(["recordings", a, "--with", b, "--requests"])).toBe(0);
    expect(log).toEqual(["a: 1 session, 8 calls; b: 1 session, 9 calls.", "All 6 line changes and sends are the same; receives and what they returned were not compared."]);
  });

  it("a different send is exit 1 with the first difference under both labels", () => {
    const a = input("a.jsonl", session());
    const b = input("b.jsonl", session({ send: "8212F11A81A0" }));
    expect(main(["recordings", a, "--with", b, "--labels", "net,zig"])).toBe(1);
    expect(log.join("\n")).not.toMatch(/^All /m);
    expect(log).toEqual([
      "net: 1 session, 8 calls; zig: 1 session, 8 calls.",
      "The calls differ at session 0, call 5:",
      "  net: send 82 12 F1 1A 80 9F",
      "  zig: send 82 12 F1 1A 81 A0",
    ]);
  });

  it("another reply is exit 1 with the data difference; past 20 they are counted", () => {
    const a = input("a.jsonl", session());
    const b = input("b.jsonl", session({ reply: "82F1125A81" }));
    expect(main(["recordings", a, "--with", b])).toBe(1);
    expect(log).toEqual([
      "a: 1 session, 8 calls; b: 1 session, 8 calls.",
      "1 call is the same call but returned something else:",
      "  session 0, call 7: recv want 5 timeout 820 telEnd 30",
      "    a: 82 F1 12 5A 80",
      "    b: 82 F1 12 5A 81",
    ]);

    log.length = 0;
    const many = (reply: string) => Array.from({ length: 22 }, (_, i) => session({ reply, t0: i })).flat();
    expect(main(["recordings", input("m1.jsonl", many("82F1125A80")), "--with", input("m2.jsonl", many("82F1125A81"))])).toBe(1);
    expect(log[1]).toBe("22 calls are the same call but returned something else:");
    expect(log.filter((l) => l.startsWith("  session "))).toHaveLength(20);
    expect(log.at(-1)).toBe("  … and 2 more.");
  });

  it("a session more on one side is exit 1, even when it has no call", () => {
    const a = input("a.jsonl", session());
    const b = input("b.jsonl", [...session(), { t_us: 0, op: "open" }, { t_us: 1, op: "close" }]);
    expect(main(["recordings", a, "--with", b])).toBe(1);
    expect(log).toEqual(["a: 1 session, 8 calls; b: 2 sessions, 8 calls.", "The sides have different numbers of sessions: a 1, b 2."]);
    log.length = 0;
    expect(main(["recordings", b, "--with", a, "--requests"])).toBe(1);
    expect(log[1]).toBe("The sides have different numbers of sessions: a 2, b 1.");
  });

  it("two empty sides, or sessions with no call, are exit 1 and never 'All 0 calls' (P6-F1)", () => {
    const e1 = input("e1.jsonl", "");
    const e2 = input("e2.jsonl", "");
    expect(main(["recordings", e1, "--with", e2])).toBe(1);
    expect(log).toEqual(["a: 0 sessions, 0 calls; b: 0 sessions, 0 calls.", "Nothing was compared: neither side has a session."]);
    log.length = 0;
    const bare = input("bare.jsonl", [{ t_us: 0, op: "open" }, { t_us: 1, op: "close" }]);
    expect(main(["recordings", bare, "--with", input("bare2.jsonl", [{ t_us: 0, op: "open" }, { t_us: 1, op: "close" }])])).toBe(1);
    expect(log).toEqual(["a: 1 session, 0 calls; b: 1 session, 0 calls.", "Nothing was compared: no session has a call."]);
    log.length = 0;
    const recvOnly = (n: string) => input(n, [{ t_us: 0, op: "open" }, { t_us: 1, op: "recv", hex: "01" }, { t_us: 2, op: "close" }]);
    expect(main(["recordings", recvOnly("recv.jsonl"), "--with", recvOnly("recv2.jsonl"), "--requests"])).toBe(1);
    expect(log[1]).toBe("Nothing was compared: no session has a line change or send.");
    log.length = 0;
    expect(main(["recordings", e1, "--with", input("one.jsonl", session())])).toBe(1);
    expect(log.join("\n")).not.toContain("All ");
  });

  it("several files on a side are joined in the order given, each parsed alone (P6-F10)", () => {
    const s1 = input("s1.jsonl", session());
    const s2 = input("s2.jsonl", session({ send: "8212F11A81A0" }));
    const both = input("both.jsonl", [...session(), ...session({ send: "8212F11A81A0" })]);
    expect(main(["recordings", s1, s2, "--with", both, "--labels", "first,second"])).toBe(0);
    expect(log).toEqual(["first: 2 sessions, 16 calls; second: 2 sessions, 16 calls.", "All 16 calls are the same, and so is everything they returned."]);
    log.length = 0;
    expect(main(["recordings", s2, s1, "--with", both])).toBe(1);
    expect(log[1]).toBe("The calls differ at session 0, call 5:");
    // A file without a last newline does not run into the next.
    log.length = 0;
    const tail = input("tail.jsonl", rec(session()).trimEnd());
    expect(main(["recordings", tail, s2, "--with", both])).toBe(0);
  });

  it("usage problems are exit 2 and compare nothing", () => {
    const a = input("a.jsonl", session());
    for (const argv of [
      ["recordings", a], ["recordings", a, "--with"], ["recordings", "--with", a], ["recordings"],
      ["recordings", a, "--with", a, "--labels", "net"], ["recordings", a, "--with", a, "--labels", "a,b,c"],
      ["recordings", a, "--with", a, "--labels"], ["recordings", a, "--with", a, "--labels", "net,"],
      ["recordings", a, "--with", a, "--labels", "a,b", "--labels", "a,b"], ["recordings", a, "--with", a, "--with", a],
      ["recordings", a, "--with", a, "--request"],
    ]) {
      expect(main(argv), argv.join(" ")).toBe(2);
    }
    expect(log).toEqual([]);
    expect(err.every((l) => l.startsWith("usage: "))).toBe(true);
  });

  // Final review Minor 6: two sides with one name could not be told apart (car-compare refuses it too).
  it("--labels with the same name twice is exit 2 and compares nothing", () => {
    const a = input("a.jsonl", session());
    const b = input("b.jsonl", session());
    expect(main(["recordings", a, "--with", b, "--labels", "net,net"])).toBe(2);
    expect(log).toEqual([]);
    expect(err.every((l) => l.startsWith("usage: "))).toBe(true);
  });

  it("a file that cannot be read or parsed is exit 2, naming the file and the line", () => {
    const a = input("a.jsonl", session());
    const bad = input("bad.jsonl", rec(session()) + "nope\n");
    expect(main(["recordings", a, "--with", input("a2.jsonl", session()), bad])).toBe(2);
    expect(err).toEqual([`telegrams: ${bad}: recording line 11 is not JSON`]);
    expect(log).toEqual([]);
    err.length = 0;
    const early = input("early.jsonl", [{ t_us: 0, op: "purge" }, ...session()]);
    expect(main(["recordings", early, "--with", a])).toBe(2);
    expect(err[0]).toMatch(new RegExp(`^telegrams: ${early}: recording line 1: `));
    err.length = 0;
    expect(main(["recordings", a, "--with", join(dir, "missing.jsonl")])).toBe(2);
    expect(err[0]).toContain("missing.jsonl");
  });

  // Fix round 1 (review Minor 4): a recording is never compared with itself.
  it("a file given on both sides is a usage error, through any spelling, link or hard link", () => {
    const a = input("a.jsonl", session());
    const other = input("other.jsonl", session());
    const link = join(dir, "link.jsonl");
    symlinkSync(a, link);
    const hard = join(dir, "hard.jsonl");
    linkSync(a, hard);
    // Not through join, which would tidy it: the same file, spelled another way.
    const spelled = `${dir}/./a.jsonl`;
    for (const argv of [
      ["recordings", a, "--with", a],
      ["recordings", a, "--with", spelled],
      ["recordings", other, a, "--with", link],
      ["recordings", a, "--with", other, hard, "--requests"],
    ]) {
      err.length = 0;
      expect(main(argv), argv.join(" ")).toBe(2);
      expect(err).toHaveLength(1);
      expect(err[0]).toMatch(/^telegrams: .* is on both sides .*: a recording is never compared with itself$/);
    }
    expect(log).toEqual([]);
  });

  // Fix round 1 (review Minor 1): a missing close.
  it("a session without its close on one side is exit 1 naming the session; on both, a pass that says so", () => {
    const s = session();
    const closed = input("closed.jsonl", s);
    const cut = input("cut.jsonl", s.slice(0, -1));
    expect(main(["recordings", closed, "--with", cut, "--labels", "net,zig"])).toBe(1);
    expect(log).toEqual(["net: 1 session, 8 calls; zig: 1 session, 8 calls.", "Session 0 reached its close on net but not on zig."]);
    log.length = 0;
    expect(main(["recordings", cut, "--with", input("cut2.jsonl", s.slice(0, -1)), "--labels", "net,zig"])).toBe(0);
    expect(log).toEqual([
      "net: 1 session, 8 calls; zig: 1 session, 8 calls.",
      "All 8 calls are the same, and so is everything they returned.",
      "1 session ended without its close on both sides: both recordings are incomplete.",
    ]);
    log.length = 0;
    const twoCut = (n: string) => input(n, [...s.slice(0, -1), ...s.slice(0, -1)]);
    expect(main(["recordings", twoCut("t1.jsonl"), "--with", twoCut("t2.jsonl"), "--requests"])).toBe(0);
    expect(log.at(-1)).toBe("2 sessions ended without their close on both sides: both recordings are incomplete.");
  });

  it("a recv's diagnostics (reads, reads_dropped, outq_start, inq_end, outq_end) are not compared: runs that differ only there are the same", () => {
    const withDiag = (reads: number[][], q: number | null) =>
      session().map((e) => (e.op === "recv" ? { ...e, reads, reads_dropped: reads.length, outq_start: q, inq_end: q, outq_end: null } : e));
    const a = input("a.jsonl", withDiag([[1500, 6]], 6));
    const b = input("b.jsonl", withDiag([[300, 3], [1500, 3]], 0));
    expect(main(["recordings", a, "--with", b, "--labels", "net,zig"])).toBe(0);
    expect(log.at(-1)).toBe("All 8 calls are the same, and so is everything they returned.");
    log.length = 0;
    expect(main(["recordings", a, "--with", input("plain.jsonl", session())])).toBe(0);
    log.length = 0;
    // Any other field a recv carries is still compared.
    const future = input("future.jsonl", session().map((e) => (e.op === "recv" ? { ...e, future: 1 } : e)));
    expect(main(["recordings", a, "--with", future])).toBe(1);
    expect(log[1]).toBe("The calls differ at session 0, call 6:");
  });

  // Trip F, P1: format 3 (PR #95) writes the concept in force on every send. A format 3 recording
  // compared with an older one compares a send by its bytes alone; between two format 3 ones the
  // concept stays part of the send. Decided per session pair, from each session's open.
  const format3 = (events: object[], concept: number | null = 271) =>
    events.map((e) => {
      const ev = e as { op: string };
      return ev.op === "open" ? { ...ev, v: 3 } : ev.op === "send" ? { ...ev, concept } : ev;
    });
  const opened = (events: object[], v: number | undefined) =>
    events.map((e) => ((e as { op: string }).op === "open" ? { ...e, v } : e));
  const CROSS = (la: string, va: string, lb: string, vb: string) =>
    `Recording formats differ (${la}: ${va}, ${lb}: ${vb}): each send is compared by its bytes alone, without the concept recorded since format 3.`;

  it("format 2 against format 3: sends are compared by their bytes alone, and one line says so naming both versions", () => {
    const a = input("a.jsonl", session());
    const b = input("b.jsonl", format3(session({ t0: 7000 })));
    expect(main(["recordings", a, "--with", b, "--requests", "--labels", "zig-e,zig-f"])).toBe(0);
    expect(log).toEqual([
      "zig-e: 1 session, 8 calls; zig-f: 1 session, 8 calls.",
      CROSS("zig-e", "format 2", "zig-f", "format 3"),
      "All 6 line changes and sends are the same; receives and what they returned were not compared.",
    ]);
    log.length = 0;
    // Either way round, without --requests too, and a format 1 recording (no v) is older as well.
    expect(main(["recordings", b, "--with", input("v1.jsonl", opened(session(), undefined))])).toBe(0);
    expect(log).toEqual([
      "a: 1 session, 8 calls; b: 1 session, 8 calls.",
      CROSS("a", "format 3", "b", "format 1"),
      "All 8 calls are the same, and so is everything they returned.",
    ]);
  });

  it("format 2 against format 3: a send whose bytes differ is still a difference, shown without the concept", () => {
    const a = input("a.jsonl", session());
    const b = input("b.jsonl", format3(session({ send: "8212F11A81A0" })));
    expect(main(["recordings", a, "--with", b, "--requests", "--labels", "zig-e,zig-f"])).toBe(1);
    expect(log).toEqual([
      "zig-e: 1 session, 8 calls; zig-f: 1 session, 8 calls.",
      CROSS("zig-e", "format 2", "zig-f", "format 3"),
      "The calls differ at session 0, call 5:",
      "  zig-e: send 82 12 F1 1A 80 9F",
      "  zig-f: send 82 12 F1 1A 81 A0",
    ]);
  });

  it("format 2 against format 3: only the send's concept is left out; any other field, and a refused's concept, still differ", () => {
    const a = input("a.jsonl", session());
    const future = input("future.jsonl", format3(session()).map((e) => ((e as { op: string }).op === "send" ? { ...e, pace: 5 } : e)));
    expect(main(["recordings", a, "--with", future, "--requests"])).toBe(1);
    expect(log.slice(2)).toEqual(["The calls differ at session 0, call 5:", "  a: send 82 12 F1 1A 80 9F", '  b: send 82 12 F1 1A 80 9F {"pace":5}']);
    log.length = 0;
    const refused = (concept?: number) => ({ t_us: 60, op: "refused", hex: "8312F114FFFF", what: "send", reason: "frame", ...(concept === undefined ? {} : { concept }) });
    const withRefused = (events: object[], r: object) => [...events.slice(0, -1), r, events.at(-1)!];
    const ra = input("ra.jsonl", withRefused(session(), refused()));
    const rb = input("rb.jsonl", withRefused(format3(session()), refused(271)));
    expect(main(["recordings", ra, "--with", rb, "--requests"])).toBe(1);
    expect(log[1]).toBe(CROSS("a", "format 2", "b", "format 3"));
    expect(log[2]).toBe("The calls differ at session 0, call 6:");
  });

  it("two format 3 recordings: the concept is part of the send, so a concept difference is reported, and no line about formats", () => {
    const a = input("a.jsonl", format3(session(), 271));
    expect(main(["recordings", a, "--with", input("same.jsonl", format3(session({ t0: 7000 }), 271)), "--requests"])).toBe(0);
    expect(log).toEqual(["a: 1 session, 8 calls; b: 1 session, 8 calls.", "All 6 line changes and sends are the same; receives and what they returned were not compared."]);
    log.length = 0;
    expect(main(["recordings", a, "--with", input("other.jsonl", format3(session(), 269)), "--requests", "--labels", "net,zig"])).toBe(1);
    expect(log).toEqual([
      "net: 1 session, 8 calls; zig: 1 session, 8 calls.",
      "The calls differ at session 0, call 5:",
      '  net: send 82 12 F1 1A 80 9F {"concept":271}',
      '  zig: send 82 12 F1 1A 80 9F {"concept":269}',
    ]);
  });

  it("two older recordings compare as before: a send's field is never left out, and no line about formats", () => {
    const a = input("a.jsonl", session());
    const b = input("b.jsonl", opened(session(), undefined).map((e) => ((e as { op: string }).op === "send" ? { ...e, concept: 271 } : e)));
    expect(main(["recordings", a, "--with", b, "--requests"])).toBe(1);
    expect(log).toEqual(["a: 1 session, 8 calls; b: 1 session, 8 calls.", "The calls differ at session 0, call 5:", "  a: send 82 12 F1 1A 80 9F", '  b: send 82 12 F1 1A 80 9F {"concept":271}']);
  });

  it("a file whose sessions differ in format: each session pair is decided by its own two opens, and the line counts the pairs", () => {
    // a: format 3 then format 2; b: format 3 twice. Pair 0 is compared whole, pair 1 by bytes.
    const a = input("a.jsonl", [...format3(session(), 271), ...session({ t0: 100000 })]);
    const b = input("b.jsonl", [...format3(session(), 271), ...format3(session({ t0: 100000 }), 269)]);
    expect(main(["recordings", a, "--with", b, "--requests"])).toBe(0);
    expect(log).toEqual([
      "a: 2 sessions, 16 calls; b: 2 sessions, 16 calls.",
      "Recording formats differ (a: formats 2 and 3, b: format 3) in 1 of 2 session pairs: in those, each send is compared by its bytes alone, without the concept recorded since format 3.",
      "All 12 line changes and sends are the same; receives and what they returned were not compared.",
    ]);
    log.length = 0;
    // A concept difference in the pair that is format 3 on both sides is still found.
    const c = input("c.jsonl", [...format3(session(), 269), ...format3(session({ t0: 100000 }), 269)]);
    expect(main(["recordings", a, "--with", c, "--requests"])).toBe(1);
    expect(log.slice(2)).toEqual(["The calls differ at session 0, call 5:", '  a: send 82 12 F1 1A 80 9F {"concept":271}', '  b: send 82 12 F1 1A 80 9F {"concept":269}']);
  });

  it("timing's last two columns: the first exchange's first read, and the queues its first receive saw", () => {
    const head = session().slice(0, 7);
    const late = input("late.jsonl", [
      ...head,
      { t_us: 120300, op: "recv", hex: "", want: 6, timeout_ms: 120, tel_end_ms: 30, start_us: 400, reason: "timeout", reads: [], outq_start: 6, inq_end: 0, outq_end: null },
      { t_us: 264000, op: "recv", hex: "8212F11A809F82F1125A80", want: 2048, timeout_ms: 120, tel_end_ms: 30, start_us: 120400, reason: "timeout", reads: [[234000, 6], [234050, 5]], inq_end: 0, outq_end: 0 },
      { t_us: 264100, op: "close" },
    ]);
    const onTime = input("ontime.jsonl", session().map((e) => (e.op === "recv" && e.want === 6 ? { ...e, reads: [[1300, 6]], outq_start: 0 } : e.op === "recv" ? { ...e, reads: [[25000, 5]] } : e)));
    const old = input("old.jsonl", session());
    expect(main(["timing", late, onTime, old])).toBe(0);
    const rows = log.map((l) => l.split("\t"));
    expect(rows[0]).toHaveLength(12);
    expect(rows[0]!.slice(10)).toEqual(["first read ms", "first receive's queues"]);
    // The send at 100 µs, the first read() with bytes at 234000.
    expect(rows[1]!.slice(10)).toEqual(["233.9", "unsent 6 at start; unread 0, unsent ? at end"]);
    expect(rows[2]!.slice(10)).toEqual(["1.2", "unsent 0 at start"]);
    expect(rows[3]!.slice(10)).toEqual(["-", "-"]);
  });

  it("timing has a tenth column, the gap from a reply to the next send; a file parseSessions refuses is an error, not '-'", () => {
    const s = session();
    const gap = input("gap.jsonl", [...s.slice(0, -1), { t_us: 47100, op: "send", hex: "8212F11A809F" }, s[s.length - 1]!]);
    const single = input("single.jsonl", session());
    expect(main(["timing", gap, single, input("cut.jsonl", session().slice(0, -1))])).toBe(0);
    expect(log).toHaveLength(4);
    expect(log[0]!.split("\t")).toHaveLength(12);
    expect(log[0]!.split("\t")[9]).toBe("gap ms min/median/max");
    expect(log[1]!.split("\t")[9]).toBe("22.0 / 22.0 / 22.0");
    expect(log[2]!.split("\t")[9]).toBe("-");

    log.length = 0;
    const early = input("early.jsonl", [{ t_us: 0, op: "purge" }, ...session()]);
    expect(main(["timing", single, early])).toBe(1);
    expect(log).toHaveLength(2);
    expect(err).toHaveLength(1);
    expect(err[0]).toMatch(new RegExp(`^telegrams: ${early}: recording line 1: `));
  });
});

// m3-results section 37, final review C Minor 1: a path that is not a regular file (a folder, a
// FIFO, a device) is refused, exit 2 with its path, before anything reads it: a FIFO read would
// wait for a writer for ever.
describe("telegrams.ts refuses a path that is not a regular file", () => {
  let dir: string;
  let err: string[];
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "telegrams-irregular-"));
    err = [];
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation((m: string) => void err.push(m));
  });
  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(dir, { recursive: true, force: true });
  });
  const good = () => {
    const p = join(dir, "good.jsonl");
    writeFileSync(p, rec(session()));
    return p;
  };
  const folder = () => {
    const p = join(dir, "folder.jsonl");
    mkdirSync(p);
    return p;
  };
  const fifo = () => {
    const p = join(dir, "fifo.jsonl");
    execFileSync("mkfifo", [p]);
    return p;
  };
  const trace = () => {
    const p = join(dir, "ifh.trc");
    writeFileSync(p, "");
    return p;
  };
  const refused = (p: string) => {
    expect(err.join("\n")).toContain(`${p}: not a regular file`);
  };

  it.each([["a folder", folder], ["a FIFO", fifo]])("%s given to compare, recordings, timing or split is exit 2 with its path", (_, make) => {
    const bad = make();
    const ok = good();
    expect(main(["compare", trace(), bad])).toBe(2);
    refused(bad);
    err.length = 0;
    expect(main(["compare", bad, ok])).toBe(2);
    refused(bad);
    err.length = 0;
    expect(main(["recordings", ok, "--with", bad])).toBe(2);
    refused(bad);
    err.length = 0;
    expect(main(["timing", ok, bad])).toBe(2);
    refused(bad);
    err.length = 0;
    const out = join(dir, "out");
    expect(main(["split", ok, bad, "--out", out])).toBe(2);
    refused(bad);
    expect(existsSync(out)).toBe(false);
  });
});

// Final review Important 3: the tripwire's half (recordings) must not exit 0 having compared
// nothing on a Node without import.meta.main (before 24.2). Each of trip E's three tools starts
// through entry-mode.ts's startScript, which refuses there (ruling P6-R4). A test cannot run a
// module as the script (vitest gives import.meta.main false), so the wiring is read from the
// sources and startScript's refusal is run on its own.
describe("trip E's tools start through startScript", () => {
  it.each([
    ["telegrams.ts", "../telegrams.ts"],
    ["car-compare.ts", "../car-compare.ts"],
    ["mcp-call.ts", "../mcp-call.ts"],
  ])("%s ends with startScript and reads no import.meta.main of its own", (name, rel) => {
    const text = readFileSync(new URL(rel, import.meta.url), "utf8");
    expect(text).not.toMatch(/import\.meta\.main/);
    expect(text.trimEnd().split("\n").at(-1)).toMatch(new RegExp(`^startScript\\(import\\.meta, "${name.replace(".", "\\.")}", `));
  });

  it("startScript run as the script on a Node without import.meta.main runs nothing and sets exit 1", () => {
    const dir = mkdtempSync(join(tmpdir(), "entry-"));
    const self = join(dir, "tool.ts");
    writeFileSync(self, "");
    const argv1 = process.argv[1];
    const exitCode = process.exitCode;
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    let ran = 0;
    let seen: unknown;
    let said: unknown[][] = [];
    try {
      process.argv[1] = self;
      startScript({ url: pathToFileURL(self).href } as ImportMeta, "tool.ts", async () => (ran++, 0));
      seen = process.exitCode;
      said = err.mock.calls.map((c) => [...c]);
    } finally {
      process.argv[1] = argv1!;
      process.exitCode = exitCode;
      err.mockRestore();
      rmSync(dir, { recursive: true, force: true });
    }
    expect(seen).toBe(1);
    expect(ran).toBe(0);
    expect(said).toEqual([["tool.ts needs Node 24.2 or later (import.meta.main); nothing was run"]]);
  });
});
