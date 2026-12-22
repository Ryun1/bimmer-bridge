import { afterEach, describe, expect, it, vi } from "vitest";
import { BridgeError } from "../../src/errors.js";
import { ElmSession } from "../../src/obd/session.js";
import { FakeElm, KWP_0100 } from "./fakeElm.js";

/** An ISO 14230-4 frame from the engine ECU (0x10), spaces on, checksum right. */
function kwp(data: number[]): string {
  const bytes = [0x80 | data.length, 0xf1, 0x10, ...data];
  return [...bytes, bytes.reduce((a, b) => a + b, 0) & 0xff].map((b) => b.toString(16).toUpperCase().padStart(2, "0")).join(" ");
}

const INIT_LINES = ["ATZ", "ATE0", "ATL0", "ATS1", "ATH1", "ATAT1", "ATSP0", "ATI", "0100", "ATDPN"];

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

describe("ElmSession: a line the reader is still working on", () => {
  // A bus search longer than the line's timeout and the next line's wait for its prompt together.
  const search = () => new FakeElm({ "010C": "SEARCHING...\rUNABLE TO CONNECT", "010D": kwp([0x41, 0x0d, 0x2a]) }, { delayFor: { "010C": 700 } });

  it("nothing is written over it: the next line is [obd_timeout] and unsent, and no STOPPED comes back as its answer", async () => {
    const elm = search();
    const s = new ElmSession(elm, { timeoutMs: 100 });
    expect(await codeOf(s.send("010C"))).toBe("obd_timeout");
    const e = await s.send("010D").catch((x: unknown) => x);
    expect(e).toMatchObject({ code: "obd_timeout", message: expect.stringMatching(/010D was not sent/) });
    expect(elm.written).toEqual(["010C"]);
    expect(elm.overlapped).toEqual([]);
    expect(s.timeoutsInARow).toBe(2);
  });

  it("the late prompt frees it: dropped without resetting the count, and the next line gets its own answer", async () => {
    const elm = search();
    const s = new ElmSession(elm, { timeoutMs: 100 });
    expect(await codeOf(s.send("010C"))).toBe("obd_timeout");
    expect(await codeOf(s.send("010D"))).toBe("obd_timeout");
    await new Promise((r) => setTimeout(r, 900));
    expect(s.timeoutsInARow).toBe(2);
    await expect(s.send("010D")).resolves.toEqual({ kind: "frames", frames: [{ source: 0x10, bytes: [0x41, 0x0d, 0x2a] }], searched: false });
    expect(s.timeoutsInARow).toBe(0);
    expect(elm.written).toEqual(["010C", "010D"]);
    expect(elm.overlapped).toEqual([]);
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
