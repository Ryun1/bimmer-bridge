import { afterEach, describe, expect, it, vi } from "vitest";
import { BridgeError } from "../../src/errors.js";
import { ElmSession, UnsentError } from "../../src/obd/session.js";
import { FakeElm, KWP_0100, type FakeElmOptions, type FakeReply } from "./fakeElm.js";

/** An ISO 14230-4 frame from the engine ECU (0x10), spaces on, checksum right. */
function kwp(data: number[]): string {
  const bytes = [0x80 | data.length, 0xf1, 0x10, ...data];
  return [...bytes, bytes.reduce((a, b) => a + b, 0) & 0xff].map((b) => b.toString(16).toUpperCase().padStart(2, "0")).join(" ");
}

const INIT_LINES = ["ATZ", "ATI", "ATE0", "ATL0", "ATS1", "ATH1", "ATAT1", "ATSP0", "ATI", "0100", "ATDPN"];

async function codeOf(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    return e instanceof BridgeError ? e.code : `not a BridgeError: ${String(e)}`;
  }
  return "resolved";
}

afterEach(() => {
  vi.useRealTimers();
});

describe("ElmSession.init", () => {
  it("sends the init lines in order and returns the ELM, protocol kwp for ATDPN A5 and the DPN", async () => {
    const elm = new FakeElm({}, { protocol: "A5" });
    const s = new ElmSession(elm, { timeoutMs: 200 });
    await expect(s.init()).resolves.toEqual({ elm: "ELM327 v1.5", protocol: "kwp", dpn: "A5" });
    expect(elm.written).toEqual(INIT_LINES);
    expect(elm.overlapped).toEqual([]);
  });

  it("uses ATSP<n> from opts.protocol in place of ATSP0", async () => {
    const elm = new FakeElm({}, { protocol: "5" });
    const s = new ElmSession(elm, { timeoutMs: 200, protocol: "5" });
    await expect(s.init()).resolves.toEqual({ elm: "ELM327 v1.5", protocol: "kwp", dpn: "5" });
    expect(elm.written).toContain("ATSP5");
    expect(elm.written).not.toContain("ATSP0");
  });

  it("gives 0100 the first timeout (bus search), not the ordinary one", async () => {
    const elm = new FakeElm({}, { delayFor: { "0100": 80 } });
    const s = new ElmSession(elm, { timeoutMs: 30, firstTimeoutMs: 400 });
    await expect(s.init()).resolves.toMatchObject({ protocol: "kwp" });
  });

  it("gives ATZ the first timeout too: a reader whose first reply comes after 6 s passes init with the default timeouts", async () => {
    vi.useFakeTimers();
    const elm = new FakeElm({}, { delayFor: { ATZ: 6000 } });
    const s = new ElmSession(elm);
    const init = s.init();
    await vi.advanceTimersByTimeAsync(7000);
    await expect(init).resolves.toMatchObject({ elm: "ELM327 v1.5", protocol: "kwp" });
    expect(elm.written).toEqual(INIT_LINES);
  });

  it("a bus that does not answer 0100 is [obd_bus_init_failed]", async () => {
    const elm = new FakeElm({ "0100": "SEARCHING...\rUNABLE TO CONNECT" });
    const s = new ElmSession(elm, { timeoutMs: 200 });
    expect(await codeOf(s.init())).toBe("obd_bus_init_failed");
  });

  it("after init, OBD replies are parsed with the protocol from ATDPN", async () => {
    const elm = new FakeElm({ "010C": kwp([0x41, 0x0c, 0x1a, 0xf8]) });
    const s = new ElmSession(elm, { timeoutMs: 200 });
    await s.init();
    await expect(s.send("010C")).resolves.toEqual({ kind: "frames", frames: [{ source: 0x10, bytes: [0x41, 0x0c, 0x1a, 0xf8] }], searched: false });
  });
});

describe("ElmSession.send", () => {
  it("buffers to the prompt even when > comes in its own chunk", async () => {
    const elm = new FakeElm();
    const s = new ElmSession(elm, { timeoutMs: 200 });
    await expect(s.send("0100")).resolves.toEqual({
      kind: "frames",
      frames: [{ source: 0x10, bytes: [0x41, 0x00, 0xbe, 0x3e, 0xb8, 0x11] }],
      searched: true,
    });
    expect(KWP_0100).toBe(kwp([0x41, 0x00, 0xbe, 0x3e, 0xb8, 0x11]));
  });

  it("an empty frames reply is passed through unchanged", async () => {
    const elm = new FakeElm({ "010C": "garbage line" });
    const s = new ElmSession(elm, { timeoutMs: 200 });
    await expect(s.send("010C")).resolves.toEqual({ kind: "frames", frames: [], searched: false });
  });

  it("a refused line is [obd_line_refused] from the port, and nothing is written", async () => {
    const elm = new FakeElm();
    const s = new ElmSession(elm, { timeoutMs: 200 });
    expect(await codeOf(s.send("04"))).toBe("obd_line_refused");
    expect(elm.written).toEqual([]);
    // The queue goes on after a refusal.
    await expect(s.send("ATI")).resolves.toEqual({ kind: "text", lines: ["ELM327 v1.5"] });
  });

  it("no reply is [obd_timeout], and nothing is written to unstick the reader", async () => {
    const elm = new FakeElm({}, { silentFor: ["010C"] });
    const s = new ElmSession(elm, { timeoutMs: 30 });
    const t0 = Date.now();
    expect(await codeOf(s.send("010C"))).toBe("obd_timeout");
    // Generous: CI runners are loaded; the point is that it does not wait for a reply that never comes.
    expect(Date.now() - t0).toBeLessThan(2000);
    await new Promise((r) => setTimeout(r, 60));
    expect(elm.written).toEqual(["010C"]);
  });

  it("a reply that comes after the timeout is not returned to the next command (Review Focus 2)", async () => {
    const late = new FakeElm(
      { "010C": kwp([0x41, 0x0c, 0x1a, 0xf8]), "010D": kwp([0x41, 0x0d, 0x2a]) },
      // The late prompt (300 ms) lands inside the next command's wait for it (200 to 400 ms), with 100 ms either side.
      { delayFor: { "010C": 300 } },
    );
    const s = new ElmSession(late, { timeoutMs: 200 });
    expect(await codeOf(s.send("010C"))).toBe("obd_timeout");
    // Sent straight after the timeout, while the reader is still working on 010C.
    const next = await s.send("010D");
    expect(next).toEqual({ kind: "frames", frames: [{ source: 0x10, bytes: [0x41, 0x0d, 0x2a] }], searched: false });
    expect(late.written).toEqual(["010C", "010D"]);
    expect(late.overlapped).toEqual([]);
  });

  it("a late reply that already arrived before the next command is dropped too", async () => {
    const late = new FakeElm({ "010C": kwp([0x41, 0x0c, 0x1a, 0xf8]) }, { delayFor: { "010C": 100 } });
    const s = new ElmSession(late, { timeoutMs: 50 });
    expect(await codeOf(s.send("010C"))).toBe("obd_timeout");
    await new Promise((r) => setTimeout(r, 250));
    await expect(s.send("ATI")).resolves.toEqual({ kind: "text", lines: ["ELM327 v1.5"] });
    expect(late.written).toEqual(["010C", "ATI"]);
  });

  it("two concurrent sends are serialised: in order, never overlapping", async () => {
    const elm = new FakeElm({ ATI: "ELM327 v1.5", ATDP: "AUTO, ISO 14230-4 (KWP FAST)" }, { delayMs: 20 });
    const s = new ElmSession(elm, { timeoutMs: 200 });
    const [a, b] = await Promise.all([s.send("ATI"), s.send("ATDP")]);
    expect(a).toEqual({ kind: "text", lines: ["ELM327 v1.5"] });
    expect(b).toEqual({ kind: "text", lines: ["AUTO, ISO 14230-4 (KWP FAST)"] });
    expect(elm.written).toEqual(["ATI", "ATDP"]);
    expect(elm.overlapped).toEqual([]);
  });

  it("unsolicited output between commands is not read as the next reply", async () => {
    const elm = new FakeElm();
    const s = new ElmSession(elm, { timeoutMs: 200 });
    elm.push("LV RESET\r\r>");
    await expect(s.send("ATI")).resolves.toEqual({ kind: "text", lines: ["ELM327 v1.5"] });
  });

  it("a link that drops while a command waits is [obd_reader_unavailable] at once", async () => {
    const elm = new FakeElm({}, { silentFor: ["010C"] });
    const s = new ElmSession(elm, { timeoutMs: 5000 });
    const p = s.send("010C");
    setTimeout(() => elm.drop(), 10);
    const t0 = Date.now();
    expect(await codeOf(p)).toBe("obd_reader_unavailable");
    // Well short of the 5 s timeout; generous for a loaded CI runner.
    expect(Date.now() - t0).toBeLessThan(2500);
    expect(await codeOf(s.send("ATI"))).toBe("obd_reader_unavailable");
  });

  it("close() closes the port and fails later sends", async () => {
    const elm = new FakeElm();
    const s = new ElmSession(elm, { timeoutMs: 200 });
    s.close();
    expect(await codeOf(s.send("ATI"))).toBe("obd_reader_unavailable");
    expect(elm.written).toEqual([]);
  });
});

describe("ElmSession: a prompt that is owed", () => {
  const SPEED = { kind: "frames", frames: [{ source: 0x10, bytes: [0x41, 0x0d, 0x2a] }], searched: false };
  const SCRIPT = { "010C": "SEARCHING...\rUNABLE TO CONNECT", "010D": kwp([0x41, 0x0d, 0x2a]) };
  /** A session with the real timeouts (3 s a line, 12 s for a search) on fake time. */
  function rig(opts: FakeElmOptions, script: Record<string, FakeReply> = SCRIPT) {
    vi.useFakeTimers();
    const elm = new FakeElm(script, opts);
    const s = new ElmSession(elm);
    const t0 = performance.now();
    /** Sends and gives the reply or the error, and the fake ms since the start when it came. */
    const send = async (line: string) => {
      let out: { r?: unknown; e?: unknown; at: number } | null = null;
      s.send(line).then(
        (r) => (out = { r, at: performance.now() - t0 }),
        (e: unknown) => (out = { e, at: performance.now() - t0 }),
      );
      for (let i = 0; out === null && i < 4000; i++) await vi.advanceTimersByTimeAsync(10);
      return out as unknown as { r?: unknown; e?: unknown; at: number };
    };
    return { elm, s, send };
  }

  it("a search of 11 s: the lines after it wait and fail unsent, are no sign of a lost link, and the next one is answered", async () => {
    const { elm, s, send } = rig({ delayFor: { "010C": 11_000 } });
    expect((await send("010C")).e).toMatchObject({ code: "obd_timeout", message: expect.stringMatching(/did not answer 010C/) });
    for (let i = 0; i < 2; i++) {
      const { e } = await send("010D");
      expect(e).toBeInstanceOf(UnsentError);
      expect(e).toMatchObject({ code: "obd_timeout", message: expect.stringMatching(/010D was not sent/) });
    }
    expect(s.lost).toBe(false);
    expect(s.promptOwed).toBe(true);
    const { r, at } = await send("010D");
    expect(r).toEqual(SPEED);
    expect(at).toBeLessThan(11_200);
    expect(elm.written).toEqual(["010C", "010D"]);
    expect(elm.overlapped).toEqual([]);
    expect(s.promptOwed).toBe(false);
  });

  it("a search of 14 s is ended after 12 s with ATI, never with a request; its STOPPED is no answer and the next line gets its own", async () => {
    const { elm, s, send } = rig({ delayFor: { "010C": 14_000 } });
    await send("010C");
    await send("010D");
    await send("010D");
    const { r, at } = await send("010D");
    expect(r).toEqual(SPEED);
    expect(at).toBeGreaterThanOrEqual(12_000);
    expect(at).toBeLessThan(13_500);
    // The reader can lose the start of a line written while it works: what is left of 0104 is 04, clear codes.
    expect(elm.overlapped).toEqual(["ATI"]);
    expect(elm.written).toEqual(["010C", "ATI", "ATI", "010D"]);
    expect(s.lost).toBe(false);
  });

  it("the old line's prompt that crosses the ATI is not taken as the next line's answer", async () => {
    const { elm, send } = rig({ losePromptOf: ["010C", 1], delayFor: { ATI: 40 } });
    await send("010C");
    await send("010D");
    await send("010D");
    const next = send("010D");
    while (!elm.written.includes("ATI")) await vi.advanceTimersByTimeAsync(1);
    elm.push("41 0D FF\r\r>");
    expect((await next).r).toEqual(SPEED);
    // The answer that did not come first is not trusted: the ATI is asked again.
    expect(elm.written).toEqual(["010C", "ATI", "ATI", "010D"]);
    expect(elm.overlapped).toEqual([]);
  });

  it("a prompt lost once: the session recovers on the same link", async () => {
    const { elm, s, send } = rig({ losePromptOf: ["010C", 1] }, { ...SCRIPT, "010C": kwp([0x41, 0x0c, 0x0b, 0xb8]) });
    await send("010C");
    await send("010D");
    await send("010D");
    expect((await send("010D")).r).toEqual(SPEED);
    expect((await send("010C")).r).toMatchObject({ kind: "frames" });
    expect(s.lost).toBe(false);
    expect(elm.written).toEqual(["010C", "ATI", "010D", "010C"]);
  });

  it("a reader that never prompts again is lost after 15 s, and a later line fails at once, unsent", async () => {
    const { elm, s, send } = rig({ dieOn: "010C" });
    const at: number[] = [];
    while (!s.lost && at.length < 10) at.push((await send("010C")).at);
    expect(at).toHaveLength(4);
    expect(at[2]).toBeLessThan(9_100);
    expect(at[3]).toBeGreaterThanOrEqual(14_900);
    expect(at[3]).toBeLessThan(15_200);
    const last = await send("010D");
    expect(last.e).toBeInstanceOf(UnsentError);
    expect(last.at - (at[3] ?? 0)).toBeLessThan(50);
    expect(elm.written).toEqual(["010C", "ATI"]);
    // The longest send there is: the wait, the ATI, then the line itself.
    expect(s.longestSendMs).toBe(9_000);
  });
});

describe("ElmSession: in step with the reader", () => {
  const HEX = /^[0-9A-F]+$/;
  const PID = (pid: number, v: number) => kwp([0x41, pid, v]);
  const SCRIPT = { "0104": PID(0x04, 0x40), "0105": PID(0x05, 0x50), "010D": PID(0x0d, 0x2a), "010C": kwp([0x41, 0x0c, 0x0b, 0xb8]) };

  /** Runs `p` on fake time; its value, or its error. */
  async function settle(p: Promise<unknown>): Promise<unknown> {
    let out: { v: unknown } | null = null;
    p.then(
      (v) => (out = { v }),
      (v: unknown) => (out = { v }),
    );
    for (let i = 0; out === null && i < 20_000; i++) await vi.advanceTimersByTimeAsync(5);
    return (out as { v: unknown } | null)?.v;
  }
  /** Nothing hex was written over the reader's work, and it ran no hex line that was not written whole. */
  function safe(elm: FakeElm): void {
    expect(elm.overlapped.filter((l) => HEX.test(l))).toEqual([]);
    expect(elm.executed.filter((l) => HEX.test(l) && !elm.written.includes(l))).toEqual([]);
    expect(elm.executed).not.toContain("04");
  }
  const cuts = [0, 1, 2, 3, 99].flatMap((cut) => [0, 3, 20].map((cutDelayMs) => ({ cut, cutDelayMs })));

  it.each(cuts)("a new session on a reader still in the last one's search (cut $cut, after $cutDelayMs ms): no request until in step, then each answer is its own", async ({ cut, cutDelayMs }) => {
    vi.useFakeTimers();
    const elm = new FakeElm(SCRIPT, { delayMs: 5, delayFor: { "010C": (n) => (n === 1 ? 3_600_000 : 30) }, cut, cutDelayMs, linkMs: 5, worksOn: true });
    const old = new ElmSession(elm);
    expect(await settle(old.send("010C"))).toMatchObject({ code: "obd_timeout" });
    old.close();
    elm.relink();
    const s = new ElmSession(elm);
    expect(await settle(s.init())).toEqual({ elm: "ELM327 v1.5", protocol: "kwp", dpn: "A5" });
    for (const [line, pid] of [["0104", 0x04], ["0105", 0x05], ["010D", 0x0d], ["0104", 0x04]] as const) {
      expect(await settle(s.send(line))).toMatchObject({ kind: "frames", frames: [{ bytes: [0x41, pid, expect.any(Number)] }] });
    }
    safe(elm);
  });

  it.each(cuts)("the last session's ATZ still running (cut $cut, after $cutDelayMs ms): its banner is not taken for the new one's", async ({ cut, cutDelayMs }) => {
    vi.useFakeTimers();
    const elm = new FakeElm(SCRIPT, { delayMs: 5, delayFor: { ATZ: (n) => (n === 1 ? 12_100 : 1000) }, cut, cutDelayMs, linkMs: 5, worksOn: true });
    const old = new ElmSession(elm);
    expect(await settle(old.init())).toMatchObject({ code: "obd_timeout" });
    old.close();
    elm.relink();
    const s = new ElmSession(elm);
    expect(await settle(s.init())).toMatchObject({ elm: "ELM327 v1.5", protocol: "kwp" });
    expect(await settle(s.send("0104"))).toMatchObject({ frames: [{ bytes: [0x41, 0x04, 0x40] }] });
    // What is left of ATE0 can be E0, a request.
    expect(elm.overlapped).not.toContain("ATE0");
    safe(elm);
  });

  it("a reader that cannot be brought in step: [obd_reader_unavailable], no request written, and nothing on the close either", async () => {
    vi.useFakeTimers();
    // A lone CR runs the last line again, and that search never ends.
    const elm = new FakeElm(SCRIPT, { delayFor: { "010C": 3_600_000 }, cut: 3, linkMs: 5, worksOn: true });
    const old = new ElmSession(elm);
    await settle(old.send("010C"));
    old.close();
    elm.relink();
    const s = new ElmSession(elm);
    expect(await settle(s.init())).toMatchObject({ code: "obd_reader_unavailable", message: expect.stringMatching(/out of step/) });
    expect(s.promptOwed).toBe(true);
    expect(elm.written.filter((l) => HEX.test(l))).toEqual(["010C"]);
    safe(elm);
  });

  it("a setting the reader does not know (?) is let pass, after a look that it is that line's answer", async () => {
    const elm = new FakeElm({ ATAT1: "?" });
    const s = new ElmSession(elm, { timeoutMs: 60 });
    await expect(s.init()).resolves.toMatchObject({ elm: "ELM327 v1.5", protocol: "kwp" });
    expect(elm.written).toEqual(["ATZ", "ATI", "ATE0", "ATL0", "ATS1", "ATH1", "ATAT1", "ATI", "ATAT1", "ATSP0", "ATI", "0100", "ATDPN"]);
  });

  it("a setting answered out of step twice fails the open, with no request written", async () => {
    const elm = new FakeElm({ ATH1: "41 0C 0B B8" });
    const s = new ElmSession(elm, { timeoutMs: 60 });
    expect(await codeOf(s.init())).toBe("obd_reader_unavailable");
    expect(elm.written.filter((l) => HEX.test(l))).toEqual([]);
  });

  it.each([
    ["text around the name", "\r\rBT-OBD ready\rELM327 v2.2\r", "BT-OBD ready\rELM327 v2.2"],
    ["the recorded reader's", "\r\rELM327 v2.2", "ELM327 v2.2"],
    ["a clone with another name", "\rOBDII v1.5", "OBDII  v1.5"],
  ])("opens a reader whose banner has %s, and knows its answer to ATI again", async (_, ATZ, ATI) => {
    vi.useFakeTimers();
    const elm = new FakeElm({ ...SCRIPT, ATZ, ATI }, { losePromptOf: ["010C", 1] });
    const s = new ElmSession(elm);
    expect(await settle(s.init())).toMatchObject({ protocol: "kwp" });
    expect(elm.written).toEqual(INIT_LINES);
    await settle(s.send("010C"));
    await settle(s.send("0104"));
    await settle(s.send("0104"));
    expect(await settle(s.send("0104"))).toMatchObject({ frames: [{ bytes: [0x41, 0x04, 0x40] }] });
  });

  it.each([
    ["another PID's answer", PID(0x05, 0x50)],
    ["STOPPED", "STOPPED"],
    ["?", "?"],
  ])("after a request got %s, the next one is written only after a resync", async (_, wrong) => {
    const elm = new FakeElm({ ...SCRIPT, "0104": (n) => (n === 1 ? wrong : PID(0x04, 0x40)) });
    const s = new ElmSession(elm, { timeoutMs: 60 });
    await s.send("0104");
    await s.send("0104");
    expect(elm.written).toEqual(["0104", "ATI", "0104"]);
  });

  it("NO DATA and a bus error are a request's own answers: no resync", async () => {
    const elm = new FakeElm({ "0104": (n) => (n === 1 ? "NO DATA" : "BUS ERROR") });
    const s = new ElmSession(elm, { timeoutMs: 60 });
    for (let i = 0; i < 3; i++) await s.send("0104");
    expect(elm.written).toEqual(["0104", "0104", "0104"]);
  });

  it("a send that has to resync more than once stays within longestSendMs", async () => {
    vi.useFakeTimers();
    const elm = new FakeElm(SCRIPT, { delayFor: { "010C": 3_600_000 }, cut: 1, cutDelayMs: 20, linkMs: 5 });
    const s = new ElmSession(elm);
    await settle(s.send("010C"));
    let longest = 0;
    for (let i = 0; i < 3; i++) {
      const t = performance.now();
      await settle(s.send("0104"));
      longest = Math.max(longest, performance.now() - t);
    }
    expect(s.promptOwed).toBe(false);
    expect(longest).toBeLessThanOrEqual(s.longestSendMs);
    safe(elm);
  });
});

describe("ElmSession.volts", () => {
  it.each([
    ["12.6V", 12.6],
    ["12,4 V", 12.4],
    ["?", null],
    ["garbage", null],
  ])("ATRV %j → %j", async (text, volts) => {
    const elm = new FakeElm({ ATRV: text });
    const s = new ElmSession(elm, { timeoutMs: 200 });
    await expect(s.volts()).resolves.toBe(volts);
    expect(elm.written).toEqual(["ATRV"]);
  });
});
