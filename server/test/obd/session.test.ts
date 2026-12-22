import { afterEach, describe, expect, it, vi } from "vitest";
import { BridgeError } from "../../src/errors.js";
import { ElmSession, UnsentError, type ElmSessionOptions } from "../../src/obd/session.js";
import { FakeElm, KWP_0100, type FakeElmOptions, type FakeReply } from "./fakeElm.js";

/** An ISO 14230-4 frame from the engine ECU (0x10), spaces on, checksum right. */
function kwp(data: number[]): string {
  const bytes = [0x80 | data.length, 0xf1, 0x10, ...data];
  return [...bytes, bytes.reduce((a, b) => a + b, 0) & 0xff].map((b) => b.toString(16).toUpperCase().padStart(2, "0")).join(" ");
}

const INIT_LINES = ["ATZ", "ATI", "ATE0", "ATL0", "ATS1", "ATH1", "ATAT1", "ATSP0", "ATI", "0100", "ATDPN"];

/** A session as `init` leaves it, without the lines `init` writes: a new one writes no request before it has made sure of the reader. */
function used(port: FakeElm, opts?: ElmSessionOptions): ElmSession {
  const s = new ElmSession(port, opts);
  (s as unknown as { step: string }).step = "in step";
  return s;
}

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
    await vi.advanceTimersByTimeAsync(8000);
    await expect(init).resolves.toMatchObject({ elm: "ELM327 v1.5", protocol: "kwp" });
    expect(elm.written).toEqual(INIT_LINES);
  });

  it("a bus that does not answer 0100 is [obd_bus_init_failed]", async () => {
    const elm = new FakeElm({ "0100": "SEARCHING...\rUNABLE TO CONNECT" });
    const s = new ElmSession(elm, { timeoutMs: 200 });
    expect(await codeOf(s.init())).toBe("obd_bus_init_failed");
  });

  it("the reader restarts as init asks its name: the banner has that name too, and 0100 does not go out on it", async () => {
    vi.useFakeTimers();
    const elm = new FakeElm({}, { delayMs: 40, linkMs: 5, cut: 2 });
    const write = elm.write.bind(elm);
    elm.write = (line) => {
      if (line === "ATI" && elm.written.at(-1) === "ATSP0") elm.restart({ bootMs: 30, searchMs: 50 });
      write(line);
    };
    const done = new ElmSession(elm).init().catch(() => {});
    await vi.runAllTimersAsync();
    await done;
    expect(elm.written).toContain("0100");
    expect(elm.overlapped).toEqual([]);
  });

  it("after init, OBD replies are parsed with the protocol from ATDPN", async () => {
    const elm = new FakeElm({ "010C": kwp([0x41, 0x0c, 0x1a, 0xf8]) });
    const s = new ElmSession(elm, { timeoutMs: 200 });
    await s.init();
    await expect(s.send("010C")).resolves.toEqual({ kind: "frames", frames: [{ source: 0x10, bytes: [0x41, 0x0c, 0x1a, 0xf8] }], searched: false });
  });
});

describe("ElmSession.findCar", () => {
  /** A session set up with the car there; `later` are the answers to `0100` after that. */
  async function open(later: (string | null)[], opts: FakeElmOptions = {}) {
    const elm = new FakeElm({ "0100": (n) => (n === 1 ? KWP_0100 : (later[n - 2] ?? null)) }, opts);
    const s = new ElmSession(elm, { timeoutMs: 60, firstTimeoutMs: 200 });
    await s.init();
    const from = elm.written.length;
    return { s, asked: () => elm.written.slice(from) };
  }

  it.each([
    ["data", [KWP_0100], "resolved", 1],
    ["data after a new bus search", [`SEARCHING...\r${KWP_0100}`], "resolved", 1],
    ["BUS INIT error", ["BUS INIT: ...ERROR"], "obd_bus_init_failed", 1],
    ["UNABLE TO CONNECT", ["UNABLE TO CONNECT"], "obd_bus_init_failed", 1],
    ["NO DATA, then data", ["NO DATA", KWP_0100], "resolved", 2],
    ["NO DATA, then BUS INIT error", ["NO DATA", "BUS INIT: ...ERROR"], "obd_bus_init_failed", 2],
    ["NO DATA twice", ["NO DATA", "NO DATA"], "obd_bus_init_failed", 2],
  ])("%s", async (_, later, code, asks) => {
    const { s, asked } = await open(later);
    expect(await codeOf(s.findCar())).toBe(code);
    expect(asked()).toEqual(Array(asks).fill("0100"));
    expect([s.lost, s.promptOwed]).toEqual([false, false]);
  });

  it("has the first timeout: a new bus search takes longer than a line", async () => {
    const { s } = await open([KWP_0100], { delayFor: { "0100": 120 } });
    expect(await codeOf(s.findCar())).toBe("resolved");
  });

  it("no answer is [obd_timeout], and nothing more is written", async () => {
    const { s, asked } = await open([]);
    expect(await codeOf(s.findCar())).toBe("obd_timeout");
    expect(asked()).toEqual(["0100"]);
  });
});

describe("ElmSession.send", () => {
  it("buffers to the prompt even when > comes in its own chunk", async () => {
    const elm = new FakeElm();
    const s = used(elm, { timeoutMs: 200 });
    await expect(s.send("0100")).resolves.toEqual({
      kind: "frames",
      frames: [{ source: 0x10, bytes: [0x41, 0x00, 0xbe, 0x3e, 0xb8, 0x11] }],
      searched: true,
    });
    expect(KWP_0100).toBe(kwp([0x41, 0x00, 0xbe, 0x3e, 0xb8, 0x11]));
  });

  it("an empty frames reply is passed through unchanged", async () => {
    const elm = new FakeElm({ "010C": "garbage line" });
    const s = used(elm, { timeoutMs: 200 });
    await expect(s.send("010C")).resolves.toEqual({ kind: "frames", frames: [], searched: false });
  });

  it("a refused line is [obd_line_refused] from the port, and nothing is written", async () => {
    const elm = new FakeElm();
    const s = used(elm, { timeoutMs: 200 });
    expect(await codeOf(s.send("04"))).toBe("obd_line_refused");
    expect(elm.written).toEqual([]);
    // The queue goes on after a refusal.
    await expect(s.send("ATI")).resolves.toEqual({ kind: "text", lines: ["ELM327 v1.5"] });
  });

  it("no reply is [obd_timeout], and nothing is written to unstick the reader", async () => {
    const elm = new FakeElm({}, { silentFor: ["010C"] });
    const s = used(elm, { timeoutMs: 30 });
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
    const s = used(late, { timeoutMs: 200 });
    expect(await codeOf(s.send("010C"))).toBe("obd_timeout");
    // Sent straight after the timeout, while the reader is still working on 010C.
    const next = await s.send("010D");
    expect(next).toEqual({ kind: "frames", frames: [{ source: 0x10, bytes: [0x41, 0x0d, 0x2a] }], searched: false });
    expect(late.written).toEqual(["010C", "010D"]);
    expect(late.overlapped).toEqual([]);
  });

  it("a late reply that already arrived before the next command is dropped too", async () => {
    const late = new FakeElm({ "010C": kwp([0x41, 0x0c, 0x1a, 0xf8]) }, { delayFor: { "010C": 100 } });
    const s = used(late, { timeoutMs: 50 });
    expect(await codeOf(s.send("010C"))).toBe("obd_timeout");
    await new Promise((r) => setTimeout(r, 250));
    await expect(s.send("ATI")).resolves.toEqual({ kind: "text", lines: ["ELM327 v1.5"] });
    expect(late.written).toEqual(["010C", "ATI"]);
  });

  it("two concurrent sends are serialised: in order, never overlapping", async () => {
    const elm = new FakeElm({ ATI: "ELM327 v1.5", ATDP: "AUTO, ISO 14230-4 (KWP FAST)" }, { delayMs: 20 });
    const s = used(elm, { timeoutMs: 200 });
    const [a, b] = await Promise.all([s.send("ATI"), s.send("ATDP")]);
    expect(a).toEqual({ kind: "text", lines: ["ELM327 v1.5"] });
    expect(b).toEqual({ kind: "text", lines: ["AUTO, ISO 14230-4 (KWP FAST)"] });
    expect(elm.written).toEqual(["ATI", "ATDP"]);
    expect(elm.overlapped).toEqual([]);
  });

  it("unsolicited output between commands is not read as the next reply", async () => {
    const elm = new FakeElm();
    const s = used(elm, { timeoutMs: 200 });
    elm.push("LV RESET\r\r>");
    await expect(s.send("ATI")).resolves.toEqual({ kind: "text", lines: ["ELM327 v1.5"] });
  });

  it("a link that drops while a command waits is [obd_reader_unavailable] at once", async () => {
    const elm = new FakeElm({}, { silentFor: ["010C"] });
    const s = used(elm, { timeoutMs: 5000 });
    const p = s.send("010C");
    setTimeout(() => elm.drop(), 10);
    const t0 = Date.now();
    expect(await codeOf(p)).toBe("obd_reader_unavailable");
    // Well short of the 5 s timeout; generous for a loaded CI runner.
    expect(Date.now() - t0).toBeLessThan(2500);
    expect(await codeOf(s.send("ATI"))).toBe("obd_reader_unavailable");
  });

  it("a session that was not set up writes no request before the reader has given its name", async () => {
    const elm = new FakeElm({ "010C": kwp([0x41, 0x0c, 0x1a, 0xf8]) });
    const s = new ElmSession(elm, { timeoutMs: 60 });
    expect(s.promptOwed).toBe(true);
    await expect(s.send("010C")).resolves.toMatchObject({ kind: "frames", frames: [{ bytes: [0x41, 0x0c, 0x1a, 0xf8] }] });
    expect(elm.written).toEqual(["ATI", "010C"]);
  });

  it("close() closes the port and fails later sends", async () => {
    const elm = new FakeElm();
    const s = used(elm, { timeoutMs: 200 });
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
    const s = used(elm);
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
    expect(at).toBeLessThan(14_000);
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

  it("a reader that never prompts again is lost after 18 s, and a later line fails at once, unsent", async () => {
    const { elm, s, send } = rig({ dieOn: "010C" });
    const at: number[] = [];
    while (!s.lost && at.length < 10) at.push((await send("010C")).at);
    expect(at).toHaveLength(4);
    expect(at[2]).toBeLessThan(9_100);
    expect(at[3]).toBeGreaterThanOrEqual(17_900);
    expect(at[3]).toBeLessThan(18_200);
    const last = await send("010D");
    expect(last.e).toBeInstanceOf(UnsentError);
    expect(last.at - (at[3] ?? 0)).toBeLessThan(50);
    expect(elm.written).toEqual(["010C", "ATI", "ATI"]);
    // The longest send there is: the wait, the resync (two timeouts), then the line itself.
    expect(s.longestSendMs).toBe(12_000);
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
    const old = used(elm);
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
    const old = used(elm);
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
    const s = used(elm, { timeoutMs: 60 });
    await s.send("0104");
    await s.send("0104");
    expect(elm.written).toEqual(["0104", "ATI", "0104"]);
  });

  it.each([
    ["nothing", ""],
    ["the reader's banner", "\r\rELM327 v2.2"],
    ["OK", "OK"],
    ["a voltage", "12.6V"],
    ["a protocol number", "A5"],
    ["other text", "garbage line"],
    ["an internal error", "ERR94"],
    ["LV RESET", "LV RESET"],
  ])("a request that got %s has not had its answer: a resync comes before the next one", async (_, wrong) => {
    const elm = new FakeElm({ ...SCRIPT, "0104": (n) => (n === 1 ? wrong : PID(0x04, 0x40)) });
    const s = used(elm, { timeoutMs: 60 });
    await s.send("0104");
    expect(s.promptOwed).toBe(true);
    await s.send("0104");
    expect(elm.written).toEqual(["0104", "ATI", "0104"]);
  });

  it.each([
    ["its frame", PID(0x04, 0x40)],
    ["its frame after a search", `SEARCHING...\r${PID(0x04, 0x40)}`],
    ["a frame with a bad checksum", "83 F1 12 41 04 40 00"],
    ["a refusal of its service", kwp([0x7f, 0x01, 0x12])],
    ["NO DATA", "NO DATA"],
    ["UNABLE TO CONNECT", "SEARCHING...\rUNABLE TO CONNECT"],
    ["BUS INIT: ERROR", "BUS INIT: ...ERROR"],
    ["BUS ERROR", "BUS ERROR"],
    ["BUS BUSY", "BUS BUSY"],
    ["FB ERROR", "FB ERROR"],
    ["DATA ERROR", "83 F1 12 41 04 40 00 <DATA ERROR"],
    ["BUFFER FULL", "BUFFER FULL"],
    ["CAN ERROR", "CAN ERROR"],
  ])("%s is a request's own answer: no resync", async (_, answer) => {
    const elm = new FakeElm({ "0104": answer });
    const s = used(elm, { timeoutMs: 60 });
    for (let i = 0; i < 3; i++) await s.send("0104");
    expect(elm.written).toEqual(["0104", "0104", "0104"]);
  });

  describe("a reader that says something of its own accord", () => {
    const LINES = ["010C", "0104", "010D", "0104"];
    /** A session in use on a reader that drops two characters of a line written while it works: of 0104, 04 is left. */
    async function inUse(script: Record<string, FakeReply> = {}, delayFor: Record<string, number> = {}) {
      vi.useFakeTimers();
      const elm = new FakeElm({ ...SCRIPT, ...script }, { delayMs: 20, delayFor, cut: 2, cutDelayMs: 3, linkMs: 5 });
      const s = new ElmSession(elm);
      expect(await settle(s.init())).toMatchObject({ protocol: "kwp" });
      const poll = async () => {
        for (const line of LINES) await s.send(line).catch(() => {});
      };
      return { elm, s, poll };
    }

    it("no restart: a healthy log is never resynced", async () => {
      const { elm, poll } = await inUse();
      const before = elm.written.length;
      await settle(poll());
      await settle(poll());
      expect(elm.written.slice(before)).toEqual([...LINES, ...LINES]);
      safe(elm);
    });

    it("it restarts as a request is on its way: the banner is not that request's answer", async () => {
      const { elm, s, poll } = await inUse();
      const p = poll();
      elm.restart({ bootMs: 500, searchMs: 4000 });
      await settle(p);
      expect(elm.overlapped.length).toBeGreaterThan(0);
      safe(elm);
      expect(await settle(s.send("0104"))).toMatchObject({ frames: [{ bytes: [0x41, 0x04, 0x40] }] });
    });

    it("it restarts while idle, and the write falls between the banner and its prompt", async () => {
      const { elm, s, poll } = await inUse();
      elm.restart({ bootMs: 20, splitMs: 30, searchMs: 4000 });
      // It reaches the reader at 23 ms.
      await vi.advanceTimersByTimeAsync(18);
      await settle(poll());
      expect(elm.overlapped.length).toBeGreaterThan(0);
      safe(elm);
      expect(await settle(s.send("0104"))).toMatchObject({ frames: [{ bytes: [0x41, 0x04, 0x40] }] });
    });

    it("a resync's second name comes only after the next request went out: it is not that request's answer", async () => {
      let elm: FakeElm | null = null;
      let slow = false;
      let asked = 0;
      const late = (ms: number) => void setTimeout(() => elm?.push("ELM327 v1.5\r\r>"), ms);
      const rig = await inUse({
        "0105": "STOPPED",
        ATI: () => {
          if (!slow || ++asked > 2) return "ELM327 v1.5";
          // Two names, both late: the first answers the second ATI, the second comes over a second after it.
          late(asked === 1 ? 800 : 1700);
          return asked === 1 ? "?" : null;
        },
      }, { "010C": 4000 });
      elm = rig.elm;
      slow = true;
      await settle(rig.s.send("0105"));
      await settle(rig.poll());
      expect(rig.elm.overlapped.length).toBeGreaterThan(0);
      safe(rig.elm);
    });

    it("an OK left over comes before a request's answer", async () => {
      const { elm, s, poll } = await inUse({ "010C": kwp([0x41, 0x0c, 0x0b, 0xb8]) });
      const p = poll();
      await vi.advanceTimersByTimeAsync(1);
      elm.push("OK\r\r>");
      await settle(p);
      safe(elm);
      expect(await settle(s.send("0104"))).toMatchObject({ frames: [{ bytes: [0x41, 0x04, 0x40] }] });
    });
  });

  describe("a prompt after a timeout, or between two lines", () => {
    const SCRIPT_SLOW = { ...SCRIPT, "010C": kwp([0x41, 0x0c, 0x0b, 0xb8]) };
    /** A session in use, with the real timeouts, on a reader that drops `cut` characters of a line written while it works. */
    async function inUse(cut = 2, opts: FakeElmOptions = {}) {
      vi.useFakeTimers();
      const elm = new FakeElm(SCRIPT_SLOW, { delayMs: 20, cut, cutDelayMs: 3, linkMs: 5, ...opts });
      const s = new ElmSession(elm);
      expect(await settle(s.init())).toMatchObject({ protocol: "kwp" });
      return { elm, s, from: elm.written.length };
    }
    const boots = [2_800, 3_500, 5_000, 8_000, 11_900, 12_300, 14_000].flatMap((bootMs) => [0, 40].flatMap((splitMs) => [1, 2, 3].map((cut) => ({ bootMs, splitMs, cut }))));

    it.each(boots)("a restarted reader's banner after $bootMs ms (its prompt $splitMs ms later, cut $cut) is not the late answer of the request that still has to run", async ({ bootMs, splitMs, cut }) => {
      const { elm, s } = await inUse(cut);
      elm.restart({ bootMs, splitMs, searchMs: 5000 });
      for (const line of ["010C", "0104", "010D", "0104", "0104", "0104"]) await settle(s.send(line));
      expect(elm.overlapped).toContain("ATI");
      safe(elm);
      expect(s.lost).toBe(false);
      expect(await settle(s.send("0104"))).toMatchObject({ frames: [{ bytes: [0x41, 0x04, 0x40] }] });
    });

    it.each([
      ["while the next line waits for it", 0],
      ["before the next line", 2000],
    ])("a late answer that is the request's own, %s: the next line goes at once, with no ATI", async (_, idleMs) => {
      const { elm, s, from } = await inUse(2, { delayFor: { "010C": 4000 } });
      expect(await settle(s.send("010C"))).toMatchObject({ code: "obd_timeout" });
      expect(s.promptOwed).toBe(true);
      await vi.advanceTimersByTimeAsync(idleMs);
      expect(await settle(s.send("0104"))).toMatchObject({ frames: [{ bytes: [0x41, 0x04, 0x40] }] });
      expect(elm.written.slice(from)).toEqual(["010C", "0104"]);
      safe(elm);
    });

    it("the late answer of an AT line is judged too: the voltage is its own, a banner is not", async () => {
      for (const [late, written] of [["12.6V", ["ATRV", "0104"]], ["ELM327 v1.5", ["ATRV", "ATI", "0104"]]] as const) {
        vi.useFakeTimers();
        const elm = new FakeElm({ ...SCRIPT, ATRV: late }, { delayFor: { ATRV: 4000 } });
        const s = used(elm);
        expect(await settle(s.send("ATRV"))).toMatchObject({ code: "obd_timeout" });
        await settle(s.send("0104"));
        expect(elm.written).toEqual(written);
      }
    });

    it.each([
      ["a banner and its prompt", "\r\rELM327 v1.5\r\r>"],
      ["a prompt alone", ">"],
      ["a request's answer", `${PID(0x04, 0x40)}\r\r>`],
      ["text whose prompt has not come", "\r\rELM327 v1.5\r\r"],
    ])("between two lines, %s: a resync comes before the next request", async (_, text) => {
      const { elm, s, from } = await inUse();
      await settle(s.send("0104"));
      elm.push(text);
      expect(s.promptOwed).toBe(true);
      expect(await settle(s.send("0105"))).toMatchObject({ frames: [{ bytes: [0x41, 0x05, 0x50] }] });
      expect(elm.written.slice(from)).toEqual(["0104", "ATI", "0105"]);
    });

    it("a second prompt in the same chunk as an answer belongs to no line", async () => {
      vi.useFakeTimers();
      const elm = new FakeElm({ ...SCRIPT, "0104": (n) => (n === 1 ? `${PID(0x04, 0x40)}\r\r>\r\rELM327 v1.5` : PID(0x04, 0x40)) });
      const s = used(elm);
      await settle(s.send("0104"));
      await settle(s.send("0104"));
      expect(elm.written).toEqual(["0104", "ATI", "0104"]);
    });

    it("line breaks and NULs between two lines are nothing said", async () => {
      const { elm, s, from } = await inUse();
      await settle(s.send("0104"));
      elm.push("\r\n\0 ");
      await settle(s.send("0105"));
      expect(elm.written.slice(from)).toEqual(["0104", "0105"]);
    });

    it.each(["?", ""])("an AT line that got %j has not surely had its answer: no request before a resync", async (ATRV) => {
      const elm = new FakeElm({ ...SCRIPT, ATRV });
      const s = used(elm, { timeoutMs: 60 });
      await expect(s.volts()).resolves.toBeNull();
      await s.send("0104");
      expect(elm.written).toEqual(["ATRV", "ATI", "0104"]);
    });

    it("a resync in a session has two timeouts: a reader that hears only the second ATI keeps it", async () => {
      vi.useFakeTimers();
      const elm = new FakeElm({ ...SCRIPT, "0105": "STOPPED" }, { losePromptOf: ["ATI", 1] });
      const s = used(elm);
      await settle(s.send("0105"));
      expect(await settle(s.send("0104"))).toMatchObject({ frames: [{ bytes: [0x41, 0x04, 0x40] }] });
      expect(elm.written).toEqual(["0105", "ATI", "ATI", "0104"]);
      expect(s.lost).toBe(false);
    });
  });

  describe("a reader that has restarted and lost its settings", () => {
    const SETTINGS = ["ATE0", "ATL0", "ATS1", "ATH1", "ATAT1"];
    async function inUse(script: Record<string, FakeReply> = {}, opts: FakeElmOptions = {}) {
      vi.useFakeTimers();
      const elm = new FakeElm({ ...SCRIPT, ...script }, { delayMs: 5, linkMs: 5, cut: 2, ...opts });
      const s = new ElmSession(elm);
      expect(await settle(s.init())).toMatchObject({ protocol: "kwp" });
      let again = 0;
      s.onSetUpAgain = () => again++;
      return { elm, s, from: elm.written.length, again: () => again };
    }

    it("is set up again on the same link, before the next request, with the protocol it had found", async () => {
      const { elm, s, from, again } = await inUse();
      elm.restart({ bootMs: 100, searchMs: 50 });
      await vi.advanceTimersByTimeAsync(300);
      expect(await settle(s.send("0104"))).toMatchObject({ frames: [{ bytes: [0x41, 0x04, 0x40] }] });
      expect(elm.written.slice(from)).toEqual(["ATI", ...SETTINGS, "ATSP5", "ATI", "0104"]);
      expect(again()).toBe(1);
      expect(await settle(s.send("0105"))).toMatchObject({ frames: [{ bytes: [0x41, 0x05, 0x50] }] });
      expect(elm.written.slice(from).at(-1)).toBe("0105");
      expect(elm.written.slice(from)).toHaveLength(10);
      safe(elm);
    });

    it("is noticed by its echo when nothing else it said arrived", async () => {
      const { elm, s, from } = await inUse({ "0104": (n) => (n === 1 ? "NO DATA" : PID(0x04, 0x40)) });
      const push = elm.push.bind(elm);
      elm.push = () => {};
      elm.restart({ bootMs: 10, searchMs: 10 });
      await vi.advanceTimersByTimeAsync(50);
      elm.push = push;
      await settle(s.send("0104"));
      expect(s.promptOwed).toBe(true);
      expect(await settle(s.send("0104"))).toMatchObject({ frames: [{ bytes: [0x41, 0x04, 0x40] }] });
      expect(elm.written.slice(from)).toEqual(["0104", "ATI", ...SETTINGS, "ATSP5", "ATI", "0104"]);
    });

    it("restarts again while it is set up: from the start again, and no request before the end", async () => {
      let elm: FakeElm | null = null;
      let restarted = false;
      const rig = await inUse({
        ATS1: () => {
          if (elm !== null && !restarted) {
            restarted = true;
            elm.restart({ bootMs: 200, searchMs: 50 });
            return null;
          }
          return "OK";
        },
      });
      elm = rig.elm;
      elm.restart({ bootMs: 100, searchMs: 50 });
      await vi.advanceTimersByTimeAsync(300);
      expect(await settle(rig.s.send("0104"))).toMatchObject({ frames: [{ bytes: [0x41, 0x04, 0x40] }] });
      expect(elm.written.slice(-8)).toEqual([...SETTINGS, "ATSP5", "ATI", "0104"]);
      expect(rig.again()).toBe(1);
      safe(elm);
    });

    /** Restarted, and up again: the next send sets it up. */
    async function restarted(elm: FakeElm): Promise<void> {
      elm.restart({ bootMs: 100, searchMs: 50 });
      await vi.advanceTimersByTimeAsync(300);
    }

    it("a stray OK in the set-up leaves it a line behind: that shows at ATI, before any request", async () => {
      let elm: FakeElm | null = null;
      const rig = await inUse({ ATSP5: () => (elm?.push("OK\r\r>"), "OK") }, { delayFor: { ATSP5: 40 } });
      elm = rig.elm;
      await restarted(elm);
      expect(await settle(rig.s.send("0104"))).toMatchObject({ frames: [{ bytes: [0x41, 0x04, 0x40] }] });
      expect(elm.overlapped).toEqual(["ATI"]);
      safe(elm);
    });

    it("restarts as its set-up asks the name: the banner has that name too, and no request goes out on it", async () => {
      const { elm, s, from } = await inUse({}, { delayFor: { ATI: 40 } });
      const write = elm.write.bind(elm);
      let armed = true;
      elm.write = (line) => {
        if (armed && line === "ATI" && elm.written.at(-1) === "ATSP5") {
          armed = false;
          elm.restart({ bootMs: 30, searchMs: 50 });
        }
        write(line);
      };
      await restarted(elm);
      expect(await settle(s.send("0104"))).toMatchObject({ frames: [{ bytes: [0x41, 0x04, 0x40] }] });
      expect(armed).toBe(false);
      expect(elm.overlapped).toEqual([]);
      expect(elm.written.slice(from).filter((l) => l === "ATE0")).toHaveLength(2);
    });

    it("a setting it does not know (?) is let pass again", async () => {
      const { elm, s } = await inUse({ ATAT1: "?" });
      elm.restart({ bootMs: 100, searchMs: 50 });
      await vi.advanceTimersByTimeAsync(300);
      expect(await settle(s.send("0104"))).toMatchObject({ frames: [{ bytes: [0x41, 0x04, 0x40] }] });
      expect(s.lost).toBe(false);
    });

    it("has no time left for all its settings in one send: the next send gives it the rest, and the link is kept", async () => {
      // Slow only after the restart: each setting takes most of its second.
      let slow = false;
      const { elm, s, from, again } = await inUse({}, { delayFor: Object.fromEntries([...SETTINGS, "ATSP5", "ATI"].map((l) => [l, () => (slow ? 900 : 5)])) });
      slow = true;
      elm.restart({ bootMs: 100, searchMs: 50 });
      await vi.advanceTimersByTimeAsync(300);
      expect(await settle(s.send("0104"))).toMatchObject({ code: "obd_timeout", message: expect.stringMatching(/restarted by itself.*0104 was not sent/) });
      expect([s.lost, again()]).toEqual([false, 0]);
      expect(await settle(s.send("0104"))).toMatchObject({ frames: [{ bytes: [0x41, 0x04, 0x40] }] });
      expect(elm.written.slice(from).filter((l) => l !== "ATI")).toEqual([...SETTINGS, "ATSP5", "0104"]);
      expect(again()).toBe(1);
    });

    it("is closed before it has all its settings: ATPC goes out, and no more settings", async () => {
      const { elm, s, from } = await inUse();
      elm.restart({ bootMs: 100, searchMs: 50 });
      await vi.advanceTimersByTimeAsync(300);
      await settle(s.send("ATPC"));
      expect(elm.written.slice(from)).toEqual(["ATI", "ATPC"]);
    });

    it("cannot be set up again: the session is lost once a send got no setting further, and no request was written", async () => {
      const { elm, s, from, again } = await inUse({ ATH1: (n) => (n === 1 ? "OK" : "STOPPED") });
      elm.restart({ bootMs: 100, searchMs: 50 });
      await vi.advanceTimersByTimeAsync(300);
      for (const lost of [false, true]) {
        const t = performance.now();
        expect(await settle(s.send("0104"))).toBeInstanceOf(UnsentError);
        expect(performance.now() - t).toBeLessThanOrEqual(s.longestSendMs);
        expect(s.lost).toBe(lost);
      }
      expect(again()).toBe(0);
      expect(elm.written.slice(from).filter((l) => HEX.test(l))).toEqual([]);
    });
  });

  it("after a first ATI that failed, the name has to be followed by the longer pause too", async () => {
    vi.useFakeTimers();
    const elm = new FakeElm({ ...SCRIPT, "0105": "STOPPED", ATI: (n) => (n === 1 ? "?" : "ELM327 v1.5") });
    const s = used(elm);
    await settle(s.send("0105"));
    const next = s.send("0104");
    while (elm.written.filter((l) => l === "ATI").length < 2) await vi.advanceTimersByTimeAsync(5);
    await vi.advanceTimersByTimeAsync(900);
    expect(elm.written).not.toContain("0104");
    expect(await settle(next)).toMatchObject({ frames: [{ bytes: [0x41, 0x04, 0x40] }] });
  });

  it("a reader with a name the bridge does not know: the error quotes it, and does not say to unplug it", async () => {
    vi.useFakeTimers();
    const elm = new FakeElm({ ATZ: "\r\rVgate iCar", ATI: `Vgate iCar\u0007 ${"x".repeat(200)}` });
    const s = new ElmSession(elm);
    const e = (await settle(s.init())) as BridgeError;
    expect(e).toMatchObject({ code: "obd_reader_unavailable", message: expect.stringMatching(/"Vgate iCar.*" to ATI.*does not know.*ELM327/) });
    expect(e.message).not.toMatch(/out of step|unplug|\u0007/);
    expect(e.message.length).toBeLessThan(400);
    expect(elm.written.filter((l) => HEX.test(l))).toEqual([]);
  });

  it.each(["OK", "41 0C 0B B8", "12.6V", ""])("a reader that answers ATI with %j is out of step, not of an unknown name", async (ATI) => {
    vi.useFakeTimers();
    const s = new ElmSession(new FakeElm({ ATI }));
    expect(await settle(s.init())).toMatchObject({ code: "obd_reader_unavailable", message: expect.stringMatching(/out of step/) });
  });

  it("a send that has to resync more than once stays within longestSendMs", async () => {
    vi.useFakeTimers();
    const elm = new FakeElm(SCRIPT, { delayFor: { "010C": 3_600_000 }, cut: 1, cutDelayMs: 20, linkMs: 5 });
    const s = used(elm);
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
    const s = used(elm, { timeoutMs: 200 });
    await expect(s.volts()).resolves.toBe(volts);
    expect(elm.written).toEqual(["ATRV"]);
  });
});
