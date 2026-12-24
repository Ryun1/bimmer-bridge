import { execFileSync, spawn } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { request as httpRequest, type ClientRequest } from "node:http";
import { createConnection, createServer, type AddressInfo, type Server, type Socket } from "node:net";
import { networkInterfaces, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AuditEntry } from "../../src/audit.js";
import { BridgeError } from "../../src/errors.js";
import { callTimeoutMs, ObdClient } from "../../src/obd/client.js";
import { Dashboard, type DashboardOptions } from "../../src/obd/dashboard.js";
import { readerLabel, startDaemon, type DaemonHandle, type DaemonOptions, type DaemonReader } from "../../src/obd/daemon.js";
import { defaultObdPolicyPath, loadObdPolicy } from "../../src/obd/policy.js";
import type { Port } from "../../src/obd/port.js";
import { MAX_LINE_BYTES, obdDir, parseDaemonConfig, PROTOCOL_VERSION, socketPath, type Response } from "../../src/obd/protocol.js";
import { FakeElm, KWP_0100, type FakeElmOptions, type FakeReply } from "./fakeElm.js";

const POLICY = loadObdPolicy(defaultObdPolicyPath());

/** An ISO 14230-4 frame from the engine module (0x12), spaces on, checksum right. */
function kwp(data: number[]): string {
  const bytes = [0x80 | data.length, 0xf1, 0x12, ...data];
  return [...bytes, bytes.reduce((a, b) => a + b, 0) & 0xff].map((b) => b.toString(16).toUpperCase().padStart(2, "0")).join(" ");
}
const RPM_800 = kwp([0x41, 0x0c, (800 * 4) >> 8, (800 * 4) & 0xff]);
const COOLANT_90 = kwp([0x41, 0x05, 90 + 40]);

const SCRIPT: Record<string, FakeReply> = {
  "010C": RPM_800,
  "0105": COOLANT_90,
  // MIL on, one stored code.
  "0101": kwp([0x41, 0x01, 0x81, 0x07, 0x65, 0x00]),
  // P0171, padded to three codes.
  "03": kwp([0x43, 0x01, 0x71, 0x00, 0x00, 0x00, 0x00]),
  "07": kwp([0x47, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]),
  "020200": kwp([0x42, 0x02, 0x00, 0x01, 0x71]),
  "020C00": kwp([0x42, 0x0c, 0x00, (1500 * 4) >> 8, (1500 * 4) & 0xff]),
};

let dir: string;
let elms: FakeElm[];
let audits: AuditEntry[];
let awake: { held: number; started: number };
let handles: DaemonHandle[];
let clients: ObdClient[];
let servers: Server[];

beforeEach(() => {
  // A short folder: a Unix socket path has a ~104-byte limit on macOS.
  dir = mkdtempSync(join(tmpdir(), "obdd-"));
  elms = [];
  audits = [];
  awake = { held: 0, started: 0 };
  handles = [];
  clients = [];
  servers = [];
});

afterEach(async () => {
  for (const c of clients) c.close();
  for (const h of handles) await h.close();
  for (const sv of servers) await new Promise((r) => sv.close(r));
  rmSync(dir, { recursive: true, force: true });
});

function opts(extra: Partial<DaemonOptions> = {}, script: Record<string, FakeReply> = SCRIPT): DaemonOptions {
  return {
    dataDir: dir,
    reader: { kind: "spp", path: "/dev/cu.FAKE-OBD" },
    policy: POLICY,
    warnBelowVolts: 12.2,
    idleExitMs: 60_000,
    openPort: async () => {
      const e = new FakeElm(script, { delayMs: 1 });
      elms.push(e);
      return e;
    },
    audit: async (e) => {
      audits.push(e);
    },
    keepAwake: () => {
      awake.held++;
      awake.started++;
      return { stop: () => void awake.held-- };
    },
    ...extra,
  };
}

async function daemon(extra: Partial<DaemonOptions> = {}, script?: Record<string, FakeReply>): Promise<DaemonHandle> {
  const h = await startDaemon(opts(extra, script));
  handles.push(h);
  return h;
}

async function client(): Promise<ObdClient> {
  const c = await ObdClient.connect({ dataDir: dir, spawnIfMissing: false });
  clients.push(c);
  return c;
}

/** One request on a raw socket, bypassing the client. */
function rawCall(req: object): Promise<Response> {
  return new Promise((resolve, reject) => {
    const s = createConnection(socketPath(dir));
    let buf = "";
    s.on("data", (d) => {
      buf += d.toString("utf8");
      const i = buf.indexOf("\n");
      if (i >= 0) {
        s.destroy();
        resolve(JSON.parse(buf.slice(0, i)) as Response);
      }
    });
    s.on("error", reject);
    s.write(`${JSON.stringify(req)}\n`);
  });
}

async function until(cond: () => boolean | Promise<boolean>, ms = 3000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await cond())) {
    if (Date.now() > end) throw new Error("timed out waiting");
    await new Promise((r) => setTimeout(r, 10));
  }
}

/** What a TCP connect to 127.0.0.1:`port` gives: "connected" or the error's code. */
function connectTo(host: string, port: number): Promise<string> {
  return new Promise((resolve) => {
    const s = createConnection(port, host);
    s.on("connect", () => {
      s.destroy();
      resolve("connected");
    });
    s.on("error", (e: NodeJS.ErrnoException) => resolve(e.code ?? "error"));
  });
}

const sessionLines = (name: string) =>
  readFileSync(join(dir, "obd-logs", `${name}.jsonl`), "utf8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l) as Record<string, unknown>);

interface StatusResult {
  running: boolean;
  session?: string;
  samples: number;
  pids: { pid: string; key: string; name: string; unit: string; ratePerSec: number; last?: { v: number; t: string } }[];
}

describe("obdlogd", () => {
  it("listens on a socket of mode 0600 in <dataDir>/obd", async () => {
    const h = await daemon();
    expect(h.listening).toBe(true);
    const st = statSync(socketPath(dir));
    expect(st.isSocket()).toBe(true);
    expect(st.mode & 0o777).toBe(0o600);
    expect(statSync(join(dir, "obd")).mode & 0o777).toBe(0o700);
  });

  it("answers two clients that connect at once", async () => {
    await daemon();
    const [a, b] = await Promise.all([client(), client()]);
    const [sa, sb] = await Promise.all([a.call<StatusResult>("logStatus"), b.call<StatusResult>("logStatus")]);
    expect(sa.running).toBe(false);
    expect(sb.running).toBe(false);
    expect(elms).toHaveLength(0);
  });

  it("a second daemon on the same dataDir resolves without listening while the first holds the lock", async () => {
    await daemon();
    const second = await daemon();
    expect(second.listening).toBe(false);
    // The first still answers.
    const c = await client();
    expect((await c.call<StatusResult>("logStatus")).running).toBe(false);
  });

  it("takes the lock again after the daemon that held it closed (a stale socket file is removed)", async () => {
    const first = await daemon();
    await first.close();
    const again = await daemon();
    expect(again.listening).toBe(true);
    expect((await (await client()).call<StatusResult>("logStatus")).running).toBe(false);
  });

  it("a lock left by a process that died does not block a new daemon", async () => {
    mkdirSync(join(dir, "obd"), { recursive: true });
    const lock = join(dir, "obd", "obdlogd.lock");
    if (process.platform === "darwin") {
      // An flock-style lock held by another process (O_EXLOCK = 0x20), then that process killed.
      const holder = spawn(
        process.execPath,
        ["-e", `const fs=require("fs");const c=fs.constants;fs.openSync(${JSON.stringify(lock)},c.O_RDWR|c.O_CREAT|0x20|c.O_NONBLOCK,0o600);console.log("held");setInterval(()=>{},1000);`],
        { stdio: ["ignore", "pipe", "inherit"] },
      );
      await new Promise<void>((resolve) => holder.stdout.once("data", () => resolve()));
      expect((await daemon()).listening).toBe(false);
      const gone = new Promise((r) => holder.once("exit", r));
      holder.kill("SIGKILL");
      await gone;
    } else {
      // Elsewhere a pid file: one naming a process that is gone is stale.
      writeFileSync(lock, "999999999\n");
    }
    expect((await daemon()).listening).toBe(true);
  });

  it("refuses a socket path that is too long for a Unix socket with config_error", async () => {
    const long = join(dir, "x".repeat(120));
    await expect(startDaemon({ ...opts(), dataDir: long })).rejects.toMatchObject({ code: "config_error" });
    await expect(ObdClient.connect({ dataDir: long, spawnIfMissing: false })).rejects.toMatchObject({ code: "config_error" });
  });

  it("a read during a log goes through the logger: values come back, the log goes on, no error line from the interleave", async () => {
    await daemon();
    const a = await client();
    const b = await client();
    const started = await a.call<{ session: string; pids: { key: string; weight: number }[] }>("logStart", { pids: ["rpm", "coolant"], label: "interleave" });
    expect(started.session).toMatch(/^\d{4}-\d\d-\d\dT\d{4}-interleave$/);
    expect(started.pids.map((p) => p.key)).toEqual(["rpm", "coolant"]);
    expect(awake.held).toBe(1);

    await until(async () => (await a.call<StatusResult>("logStatus")).samples >= 10);
    const read = await b.call<{ values: { key: string; value: number | null; unit: string }[] }>("read", { pids: ["rpm", "05"] });
    expect(read.values.map((v) => [v.key, v.value, v.unit])).toEqual([
      ["rpm", 800, "rpm"],
      ["coolant", 90, "°C"],
    ]);
    const before = (await a.call<StatusResult>("logStatus")).samples;
    await until(async () => (await a.call<StatusResult>("logStatus")).samples >= before + 10);

    const status = await b.call<StatusResult>("logStatus");
    expect(status.running).toBe(true);
    expect(status.session).toBe(started.session);
    const rpm = status.pids.find((p) => p.pid === "0C");
    expect(rpm).toMatchObject({ key: "rpm", name: "Engine speed", unit: "rpm" });
    expect(rpm?.last?.v).toBe(800);

    const stopped = await a.call<{ stopped: boolean; session: string; summary: string }>("logStop");
    expect(stopped.stopped).toBe(true);
    expect(typeof stopped.summary).toBe("string");
    expect(stopped.summary).toContain("interleave");
    expect(awake.held).toBe(0);

    // One reader connection for the whole log, read included; nothing written over a reply.
    expect(elms).toHaveLength(1);
    expect(elms[0]?.overlapped).toEqual([]);
    const lines = sessionLines(started.session);
    expect(lines.filter((l) => l.type === "error")).toEqual([]);
    expect(lines.at(-1)).toMatchObject({ type: "end", reason: "stopped by the user" });
    const header = lines[0] ?? {};
    expect(typeof header.started).toBe("string");
    expect(header).toMatchObject({
      type: "header",
      label: "interleave",
      preset: "custom",
      protocol: "kwp",
      reader: { path: "/dev/cu.FAKE-OBD", elm: "ELM327 v1.5", transport: "bt-spp" },
      voltageEverySec: 10,
      pids: [
        { pid: "0C", key: "rpm", name: "Engine speed", unit: "rpm", weight: 1 },
        { pid: "05", key: "coolant", name: "Coolant temperature", unit: "°C", weight: 1 },
      ],
    });
    // The session name is listSessions().name.
    expect(readdirSync(join(dir, "obd-logs"))).toEqual([`${started.session}.jsonl`]);

    expect(audits.map((e) => [e.tool, e.outcome])).toEqual([
      ["obdlogd:logStart", "ok"],
      ["obdlogd:read", "ok"],
      ["obdlogd:logStop", "ok"],
    ]);
  });

  it("a read while the log reconnects after a link drop answers obd_reader_unavailable at once; a read after the reconnect works", async () => {
    await daemon();
    const c = await client();
    await c.call("logStart", { pids: ["rpm"] });
    await until(async () => (await c.call<StatusResult>("logStatus")).samples >= 3);
    elms[0]?.drop("bluetooth link dropped");
    const t0 = Date.now();
    await expect(c.call("read", { pids: ["coolant"] })).rejects.toMatchObject({ code: "obd_reader_unavailable", message: expect.stringContaining("reconnecting") });
    // At once: not after the 1 s backoff or a 3 s line timeout (generous for a loaded CI runner).
    expect(Date.now() - t0).toBeLessThan(900);
    // The logger reconnects after its 1 s backoff; the queue is not stuck behind the refused read.
    // The gap line is written once the link is back.
    await until(async () => (await c.call<StatusResult & { gaps: number }>("logStatus")).gaps === 1, 4000);
    expect(elms).toHaveLength(2);
    const r = await c.call<{ values: { value: number | null }[] }>("read", { pids: ["coolant"] });
    expect(r.values[0]?.value).toBe(90);
    await c.call("logStop");
    expect(audits.filter((e) => e.tool === "obdlogd:read").map((e) => e.outcome)).toEqual(["obd_reader_unavailable", "ok"]);
  });

  it("a read that arrives while a log is ending, and one after it, run on the reader the log left open", async () => {
    await daemon();
    const a = await client();
    const b = await client();
    await a.call("logStart", { pids: ["rpm"] });
    await until(async () => (await a.call<StatusResult>("logStatus")).samples >= 3);
    const stop = a.call<{ stopped: boolean }>("logStop");
    // One read queued on the logger as it stops, one after its end line (the logger no longer runs).
    const early = b.call<{ values: { value: number | null }[] }>("read", { pids: ["coolant"] });
    await until(async () => (await b.call<StatusResult>("logStatus")).running === false);
    const late = await b.call<{ values: { value: number | null }[] }>("read", { pids: ["coolant"] });
    expect((await early).values[0]?.value).toBe(90);
    expect(late.values[0]?.value).toBe(90);
    expect((await stop).stopped).toBe(true);
    // Issue of 2026-12-20 and 2026-12-24: on classic Bluetooth a second open gets no answer.
    expect(elms).toHaveLength(1);
    expect(elms[0]?.written).not.toContain("ATPC");
    expect(audits.filter((e) => e.tool === "obdlogd:read").map((e) => e.outcome)).toEqual(["ok", "ok"]);
  });

  it("with no log, one-shot reads run on the daemon's own session, and logStart takes it over: the reader is opened once", async () => {
    await daemon();
    const c = await client();
    const r = await c.call<{ values: { key: string; value: number | null }[] }>("read", { pids: ["rpm"] });
    expect(r.values[0]?.value).toBe(800);
    await c.call("read", { pids: ["coolant"] });
    expect(elms).toHaveLength(1);
    const started = await c.call<{ session: string }>("logStart", { preset: "warmup" });
    await until(async () => (await c.call<StatusResult>("logStatus")).samples >= 3);
    expect(elms[0]?.written).not.toContain("ATPC");
    await c.call("logStop");
    expect(sessionLines(started.session)[0]).toMatchObject({ preset: "warmup" });
    // The log ended and left the reader open: a read, and a next log, need no new open.
    expect((await c.call<{ values: { value: number | null }[] }>("read", { pids: ["rpm"] })).values[0]?.value).toBe(800);
    await c.call("logStart", { pids: ["rpm"] });
    await c.call("logStop");
    expect(elms).toHaveLength(1);
    expect(elms[0]?.written).not.toContain("ATPC");
  });

  it("the reader a log left open is closed (ATPC) once it has not been used for a while, and by the recorder's own end", async () => {
    await daemon({ sessionIdleMs: 50 });
    const c = await client();
    await c.call("logStart", { pids: ["rpm"] });
    await c.call("logStop");
    await until(() => elms[0]?.written.at(-1) === "ATPC");
    for (const h of handles.splice(0)) await h.close();
    const h = await daemon();
    const d = await client();
    await d.call("logStart", { pids: ["rpm"] });
    await d.call("logStop");
    expect(elms[1]?.written).not.toContain("ATPC");
    await h.close();
    expect(elms[1]?.written.at(-1)).toBe("ATPC");
  });

  it("the recorder's end while a log is being stopped does not hang, and closes the reader", async () => {
    const h = await daemon();
    const c = await client();
    await c.call("logStart", { pids: ["rpm"] });
    void c.call("logStop").catch(() => {});
    await c.call("logStatus");
    await h.close();
    expect(elms[0]?.written.at(-1)).toBe("ATPC");
  });

  it("a log with a time limit: the status and the stop say how far it got", async () => {
    await daemon();
    const c = await client();
    await c.call("logStart", { pids: ["rpm"], maxMinutes: 4 });
    expect(await c.call("logStatus")).toMatchObject({ running: true, maxMinutes: 4 });
    const stopped = await c.call<{ elapsedMs: number; maxMinutes: number; summary: string }>("logStop");
    expect(stopped.maxMinutes).toBe(4);
    expect(stopped.elapsedMs).toBeLessThan(60_000);
    expect(stopped.summary).toMatch(/end: stopped by the user, at 00:0\d of 04:00/);
  });

  it("an spp reader that opens and says nothing: the fix is a new pairing, not to ask again; a ble one keeps the general words", async () => {
    const silent = { openPort: async () => new FakeElm({}, { silentFor: ["ATZ"] }), firstTimeoutMs: 60 };
    const h = await daemon(silent);
    const message = async () => (await rawCall({ v: PROTOCOL_VERSION, id: 1, op: "read", args: { pids: ["rpm"] } })) as { code?: string; message?: string };
    const spp = await message();
    expect(spp.code).toBe("obd_timeout");
    expect(spp.message).toContain("Forget the reader");
    expect(spp.message).toContain("1234");
    expect(spp.message).not.toContain("Ask again once");
    await h.close();
    await daemon({ ...silent, reader: { kind: "ble", name: "X", service: "FFF0", helperPath: "/nonexistent/obd-ble" } });
    const ble = await message();
    expect(ble.code).toBe("obd_timeout");
    expect(ble.message).toContain("Ask again once");
    expect(ble.message).not.toContain("Forget");
  });

  it("an spp reader that spoke and then timed out is not told to pair again", async () => {
    await daemon({ openPort: async () => new FakeElm({}, { silentFor: ["ATE0"] }), firstTimeoutMs: 200, lineTimeoutMs: 60 });
    const r = (await rawCall({ v: PROTOCOL_VERSION, id: 1, op: "read", args: { pids: ["rpm"] } })) as { ok: boolean; message?: string };
    expect(r.ok).toBe(false);
    expect(r.message).not.toContain("Forget");
  });

  it("a health read, then a log start: one open, one set-up, and the header names the reader as health did", async () => {
    await daemon();
    const c = await client();
    const health = await c.call<{ elm: string; protocol: string; dpn: string }>("health");
    const started = await c.call<{ session: string }>("logStart", { preset: "coldstart" });
    await until(async () => (await c.call<StatusResult>("logStatus")).samples >= 3);
    await c.call("logStop");
    expect(elms).toHaveLength(1);
    expect(elms[0]?.written.filter((l) => l === "ATZ")).toHaveLength(1);
    expect(sessionLines(started.session)[0]).toMatchObject({ reader: { elm: health.elm }, protocol: health.protocol, dpn: health.dpn });
  });

  describe("a log start on the open reader asks the car first", () => {
    /** After a health read (`init` and it ask `0100` once each), `later` are the next answers to `0100`; none left: no answer. */
    async function afterHealth(later: (string | null)[]) {
      const h = await daemon({}, { ...SCRIPT, "0100": (n) => (n <= 2 ? KWP_0100 : (later[n - 3] ?? null)) });
      const c = await client();
      await c.call("health");
      const from = elms[0]?.written.length ?? 0;
      const start = (preset = "coldstart") =>
        c.call<{ session: string }>("logStart", { preset }).then(
          () => "ok",
          (e: unknown) => (e as BridgeError).code,
        );
      return { h, c, start, asked: () => elms[0]?.written.slice(from) ?? [] };
    }
    const files = () => (existsSync(join(dir, "obd-logs")) ? readdirSync(join(dir, "obd-logs")) : []);

    it.each(["coldstart", "drive"])("the ignition is off since the health read: %s is obd_bus_init_failed, no file, and the reader stays open for the next start", async (preset) => {
      const { c, start, asked } = await afterHealth(["BUS INIT: ...ERROR", KWP_0100]);
      expect(await start(preset)).toBe("obd_bus_init_failed");
      expect(asked()).toEqual(["0100"]);
      expect(files()).toEqual([]);
      expect(awake.started).toBe(0);
      expect(await start(preset)).toBe("ok");
      await c.call("logStop");
      expect(elms).toHaveLength(1);
    });

    it("NO DATA, then data: the log starts", async () => {
      const { c, start, asked } = await afterHealth(["NO DATA", KWP_0100]);
      expect(await start()).toBe("ok");
      expect(asked().slice(0, 2)).toEqual(["0100", "0100"]);
      await c.call("logStop");
      expect(elms).toHaveLength(1);
    });

    it("a silent reader: the start passes its timeout on, and records nothing", async () => {
      const { start, asked } = await afterHealth([]);
      expect(await start()).toBe("obd_timeout");
      expect(asked()).toEqual(["0100"]);
      expect(files()).toEqual([]);
      expect(elms).toHaveLength(1);
    }, 20_000);

    it.each(["logStop", "close"])("%s during the check: the start does not become a log", async (how) => {
      const { h, c, start, asked } = await afterHealth([KWP_0100]);
      const elm = elms[0] as FakeElm;
      const push = elm.push.bind(elm);
      const held: string[] = [];
      elm.push = (text) => void held.push(text);
      const started = start();
      await until(() => asked().length === 1 && held.length === 2);
      const ended = how === "close" ? h.close() : c.call("logStop").then((r) => expect(r).toEqual({ stopped: false, starting: true }));
      if (how === "logStop") await ended;
      elm.push = push;
      for (const text of held) push(text);
      expect(await started).toBe(how === "close" ? "obd_no_daemon" : "cancelled");
      await ended;
      expect(files()).toEqual([]);
      expect(awake.started).toBe(0);
      expect(elms).toHaveLength(1);
    });
  });

  it("closes its own idle session with ATPC after sessionIdleMs", async () => {
    await daemon({ sessionIdleMs: 50 });
    const c = await client();
    await c.call("read", { pids: ["rpm"] });
    await until(() => elms[0]?.written.at(-1) === "ATPC");
    // The next read opens a new session.
    await c.call("read", { pids: ["rpm"] });
    expect(elms).toHaveLength(2);
  });

  it("refuses a read for a refused service from a crafted message: obd_line_refused, nothing written", async () => {
    await daemon();
    const r = await rawCall({ v: PROTOCOL_VERSION, id: 7, op: "read", args: { pids: ["rpm"], service: 4 } });
    expect(r).toMatchObject({ v: PROTOCOL_VERSION, id: 7, ok: false, code: "obd_line_refused" });
    expect(elms).toHaveLength(0);
    expect(audits).toEqual([expect.objectContaining({ tool: "obdlogd:read", outcome: "obd_line_refused", rule: "service_refused" })]);
  });

  it("never sends text from the socket: an unknown pid or a raw line is invalid_arguments, nothing written", async () => {
    await daemon();
    for (const args of [{ pids: ["0400"] }, { pids: ["04\r"] }, { line: "04" }, { pids: [] }]) {
      const r = await rawCall({ v: PROTOCOL_VERSION, id: 1, op: "read", args });
      expect(r).toMatchObject({ ok: false, code: "invalid_arguments" });
    }
    expect(elms).toHaveLength(0);
  });

  it("answers bad requests without closing: bad JSON, an unknown op, another protocol version", async () => {
    await daemon();
    expect(await rawCall({ v: PROTOCOL_VERSION, id: 2, op: "clear" })).toMatchObject({ id: 2, ok: false, code: "invalid_arguments" });
    expect(await rawCall({ v: 99, id: 3, op: "logStatus" })).toMatchObject({ v: PROTOCOL_VERSION, id: 3, ok: false, code: "obd_version_mismatch", running: false });
  });

  it("dtcs: MIL, stored and pending codes per source, the freeze frame; codes only", async () => {
    await daemon();
    const c = await client();
    const d = await c.call<{
      mil: boolean | null;
      count: number | null;
      stored: { source: string; codes: string[] }[];
      pending: { source: string; codes: string[] }[];
      freezeFrame: { dtc: string | null; values: { key: string; value: number | null }[] };
    }>("dtcs");
    expect(d.mil).toBe(true);
    expect(d.count).toBe(1);
    expect(d.stored).toEqual([{ source: "12", codes: ["P0171"] }]);
    expect(d.pending).toEqual([{ source: "12", codes: [] }]);
    expect(d.freezeFrame.dtc).toBe("P0171");
    expect(d.freezeFrame.values.find((v) => v.key === "rpm")?.value).toBe(1500);
    expect(JSON.stringify(d)).not.toMatch(/lean|mixture/i);
    expect(elms[0]?.written).not.toContain("04");
  });

  it("dtcs: the freeze frame stops at the first PID that times out; nothing more is asked", async () => {
    const silent = ["020300", "020400", "020500", "020600", "020700", "020800", "020900", "020B00", "020C00", "020D00", "020E00", "020F00", "021000", "021100"];
    await daemon({
      lineTimeoutMs: 100,
      openPort: async () => {
        const e = new FakeElm(SCRIPT, { delayMs: 1, silentFor: silent });
        elms.push(e);
        return e;
      },
    });
    const c = await client();
    const d = await c.call<{ freezeFrame: { dtc: string | null; values: unknown[]; incomplete?: boolean } }>("dtcs");
    expect(d.freezeFrame).toMatchObject({ dtc: "P0171", values: [], incomplete: true });
    const asked = (elms[0]?.written ?? []).filter((l) => /^02..00$/.test(l) && l !== "020200");
    expect(asked).toEqual(["020300"]);
  });

  describe("two modules answer, in the car's order: the gearbox (18), then the engine (12)", () => {
    const from = (source: number, data: number[]) => {
      const bytes = [0x80 | data.length, 0xf1, source, ...data];
      return [...bytes, bytes.reduce((a, b) => a + b, 0) & 0xff].map((b) => b.toString(16).toUpperCase().padStart(2, "0")).join(" ");
    };
    const both = (gearbox: number[], engine: number[]) => `${from(0x18, gearbox)}\r${from(0x12, engine)}`;
    const TWO: Record<string, FakeReply> = {
      "0100": both([0x41, 0x00, 0x80, 0x18, 0x00, 0x11], [0x41, 0x00, 0x98, 0x02, 0x20, 0x11]),
      "0101": both([0x41, 0x01, 0x00, 0x04, 0x00, 0x00], [0x41, 0x01, 0x82, 0x07, 0x61, 0x00]),
      "03": both([0x43, 0, 0, 0, 0, 0, 0], [0x43, 0x01, 0x28, 0x03, 0x00, 0, 0]),
      "07": "NO DATA",
      "020200": both([0x42, 0x02, 0x00, 0x00, 0x00], [0x42, 0x02, 0x00, 0x01, 0x28]),
      "020C00": both([0x42, 0x0c, 0x00, 0x00, 0x00], [0x42, 0x0c, 0x00, 0x17, 0x70]),
      // Only the gearbox answers this one: no value of the engine's freeze frame.
      "020D00": from(0x18, [0x42, 0x0d, 0x00, 0x30]),
      "010C": both([0x41, 0x0c, 0x00, 0x00], [0x41, 0x0c, 0x0b, 0xb8]),
    };

    interface Dtcs {
      mil: boolean | null;
      count: number | null;
      modules?: { source: string; mil: boolean; count: number }[];
      freezeFrame: { dtc: string | null; source?: string; values: { key: string; value: number | null }[] };
    }

    it("dtcs: the MIL is lit when any module says so, with each module's own; the freeze frame is the module's that has one", async () => {
      await daemon({}, TWO);
      const d = await (await client()).call<Dtcs>("dtcs");
      expect(d).toMatchObject({
        mil: true,
        count: 2,
        modules: [
          { source: "18", mil: false, count: 0 },
          { source: "12", mil: true, count: 2 },
        ],
      });
      expect(d.freezeFrame).toMatchObject({ dtc: "P0128", source: "12" });
      expect(d.freezeFrame.values.map((v) => [v.key, v.value])).toEqual([["rpm", 1500]]);
    });

    it("dtcs: no module with a freeze frame is none stored, and no answer to 01 01 is no MIL", async () => {
      await daemon({}, { ...TWO, "0101": "NO DATA", "020200": both([0x42, 0x02, 0x00, 0x00, 0x00], [0x42, 0x02, 0x00, 0x00, 0x00]) });
      const d = await (await client()).call<Dtcs>("dtcs");
      expect(d).toMatchObject({ mil: null, count: null, modules: [], freezeFrame: { dtc: null, values: [] } });
      expect("source" in d.freezeFrame).toBe(false);
    });

    it("read gives the engine's value, not the first module's", async () => {
      await daemon({}, TWO);
      const r = await (await client()).call<{ values: { value: number | null }[] }>("read", { pids: ["rpm"] });
      expect(r.values[0]?.value).toBe(750);
    });
  });

  it("a reader that stopped answering is closed (no ATPC written), so the next read opens afresh; what was not asked says so", async () => {
    let dead = "";
    await daemon({
      lineTimeoutMs: 50,
      firstTimeoutMs: 200,
      openPort: async () => {
        const opts: FakeElmOptions = { delayMs: 1 };
        if (elms.length === 0) Object.defineProperty(opts, "dieOn", { get: () => dead });
        const e = new FakeElm(SCRIPT, opts);
        elms.push(e);
        return e;
      },
    });
    const c = await client();
    const read = () => c.call<{ values: { value: number | null; status?: string }[] }>("read", { pids: ["rpm"] });
    expect((await read()).values[0]?.value).toBe(800);
    dead = "ATRV";
    // The voltage is the line that got no answer; the PID after it was never sent.
    expect((await read()).values[0]).toMatchObject({ value: null, status: "reader_busy" });
    for (let i = 0; i < 6 && elms.length === 1; i++) await read();
    expect(elms).toHaveLength(2);
    expect((await read()).values[0]?.value).toBe(800);
    expect(elms[0]?.written).not.toContain("ATPC");
    expect(elms[0]?.written.at(-1)).toBe("ATI");
  });

  it("a reader that stays out of step fails the open: the port is closed, and no request or ATPC was written", async () => {
    let closed = 0;
    await daemon({
      lineTimeoutMs: 50,
      firstTimeoutMs: 200,
      openPort: async () => {
        const e = new FakeElm({ ...SCRIPT, ATE0: "NO DATA" }, { delayMs: 1 });
        e.onClose(() => closed++);
        elms.push(e);
        return e;
      },
    });
    const c = await client();
    await expect(c.call("read", { pids: ["rpm"] })).rejects.toMatchObject({ code: "obd_reader_unavailable" });
    expect(closed).toBe(1);
    expect(elms[0]?.written.filter((l) => /^[0-9A-F]+$/.test(l) || l === "ATPC")).toEqual([]);
  });

  it.each([150, 230])("one bus search of %i ms (the search time is 200) keeps the recorder's session, and the next read gets its own value", async (ms) => {
    await daemon({
      lineTimeoutMs: 40,
      firstTimeoutMs: 200,
      openPort: async () => {
        const e = new FakeElm(SCRIPT, { delayFor: { "010C": (n) => (n === 1 ? ms : 1) } });
        elms.push(e);
        return e;
      },
    });
    const c = await client();
    const read = (pids: string[]) => c.call<{ values: { value: number | null; status?: string }[] }>("read", { pids });
    expect((await read(["rpm", "coolant"])).values.map((v) => v.status)).toEqual(["timeout", "reader_busy"]);
    let got: { value: number | null } | undefined;
    for (let i = 0; i < 6 && got?.value == null; i++) got = (await read(["rpm"])).values[0];
    expect(got?.value).toBe(800);
    expect(elms).toHaveLength(1);
    expect((elms[0]?.overlapped ?? []).filter((l) => l !== "ATI")).toEqual([]);
  });

  it("read and dtcs read the port voltage (ATRV) first, and return it", async () => {
    await daemon();
    const c = await client();
    const r = await c.call<{ volts: number | null }>("read", { pids: ["rpm"] });
    expect(r.volts).toBe(12.6);
    const w = elms[0]?.written ?? [];
    expect(w.slice(w.indexOf("ATDPN") + 1)).toEqual(["ATRV", "010C"]);
    const d = await c.call<{ volts: number | null }>("dtcs");
    expect(d.volts).toBe(12.6);
    expect(w.slice(w.lastIndexOf("010C") + 1, w.lastIndexOf("010C") + 3)).toEqual(["ATRV", "0101"]);
  });

  it("health: reader, ELM, protocol, volts, sources, supported PIDs by name, log state", async () => {
    await daemon();
    const c = await client();
    const h = await c.call<{
      reader: string;
      elm: string;
      protocol: string | null;
      volts: number | null;
      sources: string[];
      supported: { pid: string; key: string | null; name: string | null }[];
      vin: string | null;
      log: { running: boolean };
    }>("health");
    expect(h).toMatchObject({ reader: "/dev/cu.FAKE-OBD", elm: "ELM327 v1.5", protocol: "kwp", volts: 12.6, sources: ["10"], vin: null, log: { running: false } });
    expect(h.supported.map((p) => p.key)).toContain("rpm");
    expect(audits.map((e) => e.tool)).toEqual(["obdlogd:health"]);
  });

  it("logStop with no log running says so; logStart while one runs is obd_busy", async () => {
    await daemon();
    const c = await client();
    expect(await c.call("logStop")).toMatchObject({ stopped: false });
    await c.call("logStart", { pids: ["rpm"] });
    await expect(c.call("logStart", { pids: ["rpm"] })).rejects.toMatchObject({ code: "obd_busy" });
    await expect(c.call("shutdown")).rejects.toMatchObject({ code: "obd_busy" });
    await c.call("logStop");
  });

  it("logStart with an unavailable reader creates no session file and holds no keep-awake", async () => {
    await daemon({
      openPort: async () => {
        throw new BridgeError("obd_reader_unavailable", "switched off");
      },
    });
    const c = await client();
    await expect(c.call("logStart", { preset: "drive" })).rejects.toMatchObject({ code: "obd_reader_unavailable" });
    expect(existsSync(join(dir, "obd-logs")) ? readdirSync(join(dir, "obd-logs")) : []).toEqual([]);
    expect(awake.started).toBe(0);
  });

  it("exits after idleExitMs with no log and no client, and removes its socket", async () => {
    const h = await daemon({ idleExitMs: 80 });
    const c = await client();
    await c.call("logStatus");
    await new Promise((r) => setTimeout(r, 150));
    // A connected client keeps it up.
    expect(existsSync(socketPath(dir))).toBe(true);
    c.close();
    await h.done;
    expect(existsSync(socketPath(dir))).toBe(false);
  });

  it("close() while recording ends the log with an end line, releases the keep-awake and the lock", async () => {
    const h = await daemon();
    const c = await client();
    const { session } = await c.call<{ session: string }>("logStart", { pids: ["rpm"] });
    await until(async () => (await c.call<StatusResult>("logStatus")).samples >= 3);
    await h.close();
    expect(sessionLines(session).at(-1)).toMatchObject({ type: "end", reason: "obdlogd stopped" });
    expect(awake.held).toBe(0);
    expect(audits.map((e) => e.tool)).toContain("obdlogd:logEnd");
    expect(elms[0]?.written.at(-1)).toBe("ATPC");
    expect((await daemon()).listening).toBe(true);
  });

  it("does not exit for idleness while a log runs", async () => {
    const h = await daemon({ idleExitMs: 80 });
    const c = await client();
    await c.call("logStart", { pids: ["rpm"] });
    c.close();
    await new Promise((r) => setTimeout(r, 200));
    expect(existsSync(socketPath(dir))).toBe(true);
    const c2 = await client();
    await c2.call("logStop");
    c2.close();
    await h.done;
  });
});

describe("ObdClient", () => {
  it("with no daemon and spawnIfMissing false: obd_no_daemon", async () => {
    await expect(ObdClient.connect({ dataDir: dir, spawnIfMissing: false })).rejects.toMatchObject({ code: "obd_no_daemon" });
  });

  it("spawns the daemon when none answers, passing its config as one JSON argument", async () => {
    const spawned: string[] = [];
    const c = await ObdClient.connect({
      dataDir: dir,
      spawnIfMissing: true,
      daemonPath: "/x/obdlogd.js",
      daemonConfig: { dataDir: dir, reader: { kind: "spp", path: "/dev/cu.FAKE-OBD" }, policyPath: defaultObdPolicyPath() },
      spawn: (path, arg) => {
        spawned.push(path, arg);
        // Starts a little later, as a real process would.
        setTimeout(() => void daemon(), 200);
      },
    });
    clients.push(c);
    expect(spawned[0]).toBe("/x/obdlogd.js");
    expect(JSON.parse(spawned[1] ?? "")).toMatchObject({ dataDir: dir });
    expect((await c.call<StatusResult>("logStatus")).running).toBe(false);
  });

  it("gives up after 3 s when the spawned daemon never answers", async () => {
    const t0 = Date.now();
    await expect(
      ObdClient.connect({
        dataDir: dir,
        spawnIfMissing: true,
        daemonConfig: { dataDir: dir, reader: { kind: "spp", path: "/dev/cu.FAKE-OBD" }, policyPath: defaultObdPolicyPath() },
        spawn: () => {},
      }),
    ).rejects.toMatchObject({ code: "obd_no_daemon" });
    expect(Date.now() - t0).toBeGreaterThanOrEqual(2900);
  });

  const SPAWNING = {
    spawnIfMissing: true,
    daemonConfig: { dataDir: "", reader: { kind: "spp" as const, path: "/dev/cu.FAKE-OBD" }, policyPath: defaultObdPolicyPath() },
  };

  it("meets a recorder on its way out (its socket gone, its lock still held): a new one is started once the lock is free", async () => {
    let release: () => void = () => {};
    const old = await daemon({
      openPort: async () => {
        const elm = new FakeElm(SCRIPT, { delayMs: 1 });
        elms.push(elm);
        return {
          write: (l) => elm.write(l),
          onData: (cb) => elm.onData(cb),
          onClose: (cb) => elm.onClose(cb),
          close: () => elm.close(),
          released: new Promise<void>((r) => {
            release = r;
          }),
        };
      },
    });
    await (await client()).call("read", { pids: ["rpm"] });
    const closing = old.close();
    // Longer than a new recorder takes to find the lock held and exit.
    setTimeout(() => release(), 800);
    const c = await ObdClient.connect({ ...SPAWNING, dataDir: dir, spawn: () => void daemon() });
    clients.push(c);
    expect((await c.call<StatusResult>("logStatus")).running).toBe(false);
    await closing;
  });

  it("a recorder that drops the connection before it answers is on its way out too: another is started", async () => {
    const { server } = await fakeRecorder((s) => {
      server.close();
      s.destroy();
    });
    let spawns = 0;
    const c = await ObdClient.connect({
      ...SPAWNING,
      dataDir: dir,
      spawn: () => {
        spawns++;
        void daemon();
      },
    });
    clients.push(c);
    expect(spawns).toBe(1);
    expect((await c.call<StatusResult>("logStatus")).running).toBe(false);
  });

  describe("a recorder and a client of two versions of the bridge", () => {
    /** A client of this version that may start a recorder: the one it starts is of this version too. */
    const connectHere = (spawn: () => void) => ObdClient.connect({ ...SPAWNING, dataDir: dir, spawn }).then((c) => (clients.push(c), c));
    const mustNotSpawn = () => {
      throw new Error("must not spawn");
    };

    it("this version is not 0.17.0's (1): its recorder can say the check-engine light is off when it is on", () => {
      expect(PROTOCOL_VERSION).toBeGreaterThan(1);
    });

    it("an idle recorder of 0.17.0 is replaced once, and the next client uses the new one", async () => {
      const old = await daemon({ protocolVersion: 1 });
      let spawns = 0;
      const spawn = () => {
        spawns++;
        void daemon();
      };
      const c = await connectHere(spawn);
      await old.done;
      expect((await c.call<StatusResult>("logStatus")).running).toBe(false);
      await connectHere(spawn);
      expect(spawns).toBe(1);
    });

    it("two clients that meet an idle recorder of 0.17.0 at once both end on the new one", async () => {
      await daemon({ protocolVersion: 1 });
      const both = await Promise.all([connectHere(() => void daemon()), connectHere(() => void daemon())]);
      for (const c of both) expect((await c.call<StatusResult>("logStatus")).running).toBe(false);
      expect(handles.filter((h) => h.listening)).toHaveLength(2);
    });

    it("an old recorder that drops the connection in place of answering the shutdown has gone: a new one is started", async () => {
      const { server } = await fakeRecorder(
        (s) => s.write(`${JSON.stringify({ v: 1, id: 1, ok: false, code: "obd_version_mismatch", message: "", running: false })}\n`),
        (s) => {
          server.close();
          s.destroy();
        },
      );
      const c = await connectHere(() => void daemon());
      expect((await c.call<StatusResult>("logStatus")).running).toBe(false);
    });

    it("a log running in a recorder of 0.17.0 is left alone: obd_busy, how it ends and how to stop it", async () => {
      await daemon({ protocolVersion: 1 });
      const r = await rawCall({ v: 1, id: 1, op: "logStart", args: { pids: ["rpm"] } });
      expect(r.ok).toBe(true);
      for (let i = 0; i < 2; i++) {
        const e = await connectHere(mustNotSpawn).catch((x: unknown) => x);
        expect(e).toMatchObject({ code: "obd_busy" });
        const text = (e as Error).message;
        expect(text).toMatch(/recorder of an earlier version of the bridge/);
        expect(text).toMatch(/ends by itself at its time limit, or when the engine has been off for 10 minutes/);
        expect(text).toMatch(/obd_log_stop in a Claude session that was open before the update and has not been restarted/);
      }
      expect(await rawCall({ v: 1, id: 2, op: "logStatus" })).toMatchObject({ ok: true, result: { running: true } });
      // The session that started it can still stop it.
      expect(await rawCall({ v: 1, id: 3, op: "logStop" })).toMatchObject({ ok: true, result: { stopped: true } });
    });

    it("a client of 0.17.0 is told to restart Claude, in a code it neither replaces the recorder on nor takes for no recorder", async () => {
      await daemon();
      const idle = await rawCall({ v: 1, id: 1, op: "logStatus" });
      // 0.17.0 shuts an idle recorder down on obd_version_mismatch, and reads obd_no_daemon as "no log is running".
      expect(idle).toMatchObject({ v: PROTOCOL_VERSION, id: 1, ok: false, code: "obd_busy" });
      expect((idle as { message: string }).message).toMatch(/earlier version of the bridge.*restart Claude/);
      expect((idle as { message: string }).message).not.toMatch(/log is running/);

      await (await client()).call("logStart", { pids: ["rpm"] });
      const busy = await rawCall({ v: 1, id: 2, op: "logStatus" });
      expect(busy).toMatchObject({ ok: false, code: "obd_busy" });
      expect((busy as { message: string }).message).toMatch(/restart Claude.*An OBD log is running: it goes on/);
      expect(await rawCall({ v: 1, id: 3, op: "shutdown" })).toMatchObject({ ok: false, code: "obd_busy" });
      expect((await (await client()).call<StatusResult>("logStatus")).running).toBe(true);
      await (await client()).call("logStop");
    });
  });

  it("a daemon error comes back as a BridgeError with its code", async () => {
    await daemon();
    const c = await client();
    const e = await c.call("read", { pids: ["nope"] }).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(BridgeError);
    expect(e).toMatchObject({ code: "invalid_arguments" });
  });

  /** A stand-in recorder on the socket: answers the handshake (logStatus) as `hello` says, then calls `onOther` for any other request. */
  async function fakeRecorder(hello: (s: Socket) => void, onOther: (s: Socket, req: { id: number; op: string }) => void = () => {}): Promise<{ server: Server; closed: Promise<void> }> {
    mkdirSync(obdDir(dir), { recursive: true });
    let closedResolve: () => void = () => {};
    const closed = new Promise<void>((r) => {
      closedResolve = r;
    });
    const server = createServer((s) => {
      s.on("close", () => closedResolve());
      s.on("error", () => {});
      let buf = "";
      s.on("data", (d) => {
        buf += d.toString("utf8");
        let i: number;
        while ((i = buf.indexOf("\n")) >= 0) {
          const req = JSON.parse(buf.slice(0, i)) as { id: number; op: string };
          buf = buf.slice(i + 1);
          if (req.op === "logStatus") hello(s);
          else onOther(s, req);
        }
      });
    });
    await new Promise<void>((r) => server.listen(socketPath(dir), () => r()));
    servers.push(server);
    return { server, closed };
  }

  it("a call the recorder has not answered in time, on a live connection, says it is still busy: ask again shortly, not restart Claude", async () => {
    await fakeRecorder((s) => s.write(`${JSON.stringify({ v: PROTOCOL_VERSION, id: 1, ok: true, result: { running: false } })}\n`));
    const c = await client();
    const e = await c.call("dtcs", undefined, 150).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(BridgeError);
    expect(e).toMatchObject({ code: "obd_busy", message: expect.stringMatching(/still working on dtcs.*ask again shortly/i) });
    expect((e as Error).message).not.toMatch(/restart Claude/);
    // The recorder goes on with the op it was given: nothing says otherwise.
    expect((e as Error).message).not.toMatch(/nothing more was sent/i);
    expect((e as Error).message).toMatch(/goes on with it/);
  });

  it("gives dtcs and health a longer wait than the other ops (their freeze frame and PID scan take many lines)", () => {
    expect(callTimeoutMs("dtcs")).toBe(120_000);
    expect(callTimeoutMs("health")).toBe(120_000);
    expect(callTimeoutMs("read")).toBe(60_000);
    expect(callTimeoutMs("logStatus")).toBe(60_000);
  });

  it("a handshake answered with something that is not JSON closes the connection, so the recorder can exit when idle", async () => {
    const { closed } = await fakeRecorder((s) => s.write("this is not json\n"));
    await expect(ObdClient.connect({ dataDir: dir, spawnIfMissing: false })).rejects.toMatchObject({ code: "obd_no_daemon" });
    await expect(Promise.race([closed.then(() => "closed"), new Promise((r) => setTimeout(() => r("open"), 1000))])).resolves.toBe("closed");
  });

  it("a reply line over the size limit closes the connection", async () => {
    const { closed } = await fakeRecorder((s) => s.write("x".repeat(MAX_LINE_BYTES + 10)));
    await expect(ObdClient.connect({ dataDir: dir, spawnIfMissing: false })).rejects.toMatchObject({ code: "obd_no_daemon" });
    await expect(Promise.race([closed.then(() => "closed"), new Promise((r) => setTimeout(() => r("open"), 1000))])).resolves.toBe("closed");
  });
});

describe("the reader kinds", () => {
  const BLE: DaemonReader = { kind: "ble", name: "VEEPEAK", service: "FFF0", helperPath: "/opt/x/obd-ble" };
  const SPP: DaemonReader = { kind: "spp", path: "/dev/cu.FAKE-OBD" };

  /** A daemon on `reader` whose opener records what it was given. */
  async function readerDaemon(reader: DaemonReader): Promise<DaemonReader[]> {
    const opened: DaemonReader[] = [];
    await daemon({
      reader,
      openPort: async (r) => {
        opened.push(r);
        const e = new FakeElm(SCRIPT, { delayMs: 1 });
        elms.push(e);
        return e;
      },
    });
    return opened;
  }

  it("readerLabel: the device path for spp, '<name> (Bluetooth LE)' for ble", () => {
    expect(readerLabel(SPP)).toBe("/dev/cu.FAKE-OBD");
    expect(readerLabel(BLE)).toBe("VEEPEAK (Bluetooth LE)");
  });

  it("openPort is given the reader object: the ble one for a ble reader, the spp one for spp", async () => {
    const ble = await readerDaemon(BLE);
    await (await client()).call("read", { pids: ["rpm"] });
    expect(ble).toEqual([BLE]);
    for (const c of clients.splice(0)) c.close();
    for (const h of handles.splice(0)) await h.close();
    const spp = await readerDaemon(SPP);
    await (await client()).call("read", { pids: ["rpm"] });
    expect(spp).toEqual([SPP]);
  });

  it("health on a ble reader names it '<name> (Bluetooth LE)'", async () => {
    await readerDaemon(BLE);
    const h = await (await client()).call<{ reader: string }>("health");
    expect(h.reader).toBe("VEEPEAK (Bluetooth LE)");
  });

  it("a log on a ble reader writes a header reader of name, service, elm and transport bt-le", async () => {
    await readerDaemon(BLE);
    const c = await client();
    const started = await c.call<{ session: string }>("logStart", { pids: ["rpm"], label: "ble" });
    await c.call("logStop");
    const header = sessionLines(started.session)[0] ?? {};
    expect(header.reader).toEqual({ name: "VEEPEAK", service: "FFF0", elm: "ELM327 v1.5", transport: "bt-le" });
    expect(JSON.stringify(header)).not.toContain("undefined");
    expect(JSON.stringify(header)).not.toContain("/opt/x/obd-ble");
  });

  it("a log on an spp reader writes the header reader byte for byte as before", async () => {
    await readerDaemon(SPP);
    const c = await client();
    const started = await c.call<{ session: string }>("logStart", { pids: ["rpm"], label: "spp" });
    await c.call("logStop");
    const first = readFileSync(join(dir, "obd-logs", `${started.session}.jsonl`), "utf8").split("\n")[0] ?? "";
    expect(first).toContain(`"reader":{"path":"/dev/cu.FAKE-OBD","elm":"ELM327 v1.5","transport":"bt-spp"},"protocol":"kwp"`);
  });

  it("obdlogd's configuration takes a ble reader and refuses a reader that fits neither kind", () => {
    const base = { dataDir: "/d", policyPath: "/p/obd.json" };
    const parse = (reader: unknown) => parseDaemonConfig(JSON.stringify({ ...base, reader }));
    expect(parse(BLE).reader).toEqual(BLE);
    expect(parse({ ...BLE, protocol: "5" }).reader).toEqual({ ...BLE, protocol: "5" });
    expect(parse(SPP).reader).toEqual(SPP);
    for (const bad of [
      { kind: "ble", name: "VEEPEAK", service: "FFF0" },
      { kind: "ble", name: "VEEPEAK", service: "FFF0", helperPath: "obd-ble" },
      { kind: "ble", name: "", service: "FFF0", helperPath: "/x" },
      { kind: "ble", name: "A".repeat(41), service: "FFF0", helperPath: "/x" },
      { kind: "ble", name: "VEE\nPEAK", service: "FFF0", helperPath: "/x" },
      { kind: "ble", name: "VEEPEAK", service: "nonsense", helperPath: "/x" },
      { kind: "ble", name: "VEEPEAK", service: "FFF0", helperPath: "/x", path: "/dev/cu.X" },
      { kind: "spp", path: "/dev/cu.X", name: "VEEPEAK" },
      { kind: "spp", name: "VEEPEAK", service: "FFF0", helperPath: "/x" },
      { kind: "usb", path: "/dev/cu.X" },
      { path: "/dev/cu.X" },
    ]) {
      expect(() => parse(bad), JSON.stringify(bad)).toThrow(/obdlogd's configuration is not valid: reader/);
    }
  });
});

describe("one helper on the reader at a time", () => {
  /** A FakeElm behind a port whose `released` the test settles: a port that is released later than its close(). */
  function slowRelease(script: Record<string, FakeReply> = SCRIPT): { elm: FakeElm; port: Port; release: () => void } {
    let release: () => void = () => {};
    const released = new Promise<void>((r) => {
      release = r;
    });
    const elm = new FakeElm(script, { delayMs: 1 });
    const port: Port = {
      write: (l) => elm.write(l),
      onData: (cb) => elm.onData(cb),
      onClose: (cb) => elm.onClose(cb),
      close: () => elm.close(),
      released,
    };
    return { elm, port, release };
  }

  it("the next session opens only once the previous port's released has resolved", async () => {
    const releases: (() => void)[] = [];
    await daemon({
      sessionIdleMs: 50,
      openPort: async () => {
        const { elm, port, release } = slowRelease();
        elms.push(elm);
        releases.push(release);
        return port;
      },
    });
    const c = await client();
    await c.call("read", { pids: ["rpm"] });
    await until(() => elms[0]?.written.at(-1) === "ATPC");
    const next = c.call<{ values: { value: number | null }[] }>("read", { pids: ["rpm"] });
    // The first port is closed but not released: no second open.
    await new Promise((r) => setTimeout(r, 300));
    expect(elms).toHaveLength(1);
    releases[0]?.();
    expect((await next).values[0]?.value).toBe(800);
    expect(elms).toHaveLength(2);
    // The daemon's own close (afterEach) waits for its port's release too.
    for (const r of releases) r();
  });

  it("logStop during a reconnect's pending open returns without waiting for it; the late session is closed before the next one opens", async () => {
    let finishOpen: (p: FakeElm) => void = () => {};
    let opens = 0;
    await daemon({
      openPort: async () => {
        opens++;
        if (opens === 2) {
          // The reconnect's open: pending until the test lets it through.
          const e = await new Promise<FakeElm>((r) => {
            finishOpen = r;
          });
          elms.push(e);
          return e;
        }
        const e = new FakeElm(SCRIPT, { delayMs: 1 });
        elms.push(e);
        return e;
      },
    });
    const c = await client();
    await c.call("logStart", { pids: ["rpm"] });
    await until(async () => (await c.call<StatusResult>("logStatus")).samples >= 3);
    elms[0]?.drop("bluetooth link dropped");
    await until(() => opens === 2, 4000);
    const stopped = await c.call<{ stopped: boolean; endReason: string | null }>("logStop");
    expect(stopped).toMatchObject({ stopped: true, endReason: "stopped by the user" });
    // A one-shot now must wait for the late open: never two sessions on the reader.
    const read = c.call<{ values: { value: number | null }[] }>("read", { pids: ["rpm"] });
    await new Promise((r) => setTimeout(r, 300));
    expect(opens).toBe(2);
    const late = new FakeElm(SCRIPT, { delayMs: 1 });
    finishOpen(late);
    expect((await read).values[0]?.value).toBe(800);
    expect(opens).toBe(3);
    // The late session was set up and closed (ATPC) before the read's own session opened.
    expect(late.written.at(-1)).toBe("ATPC");
  });
});

describe("a log start in flight (issue #181)", () => {
  /** A daemon whose first open waits for `letIn`: with a port, or with an error. */
  async function heldDaemon(extra: Partial<DaemonOptions> = {}): Promise<{ h: DaemonHandle; opens: () => number; letIn: (e?: Error) => void }> {
    let opens = 0;
    let settle: (e?: Error) => void = () => {};
    const held = new Promise<Error | undefined>((r) => {
      settle = r;
    });
    const h = await daemon({
      openPort: async () => {
        opens++;
        if (opens === 1) {
          const failed = await held;
          if (failed !== undefined) throw failed;
        }
        const e = new FakeElm(SCRIPT, { delayMs: 1 });
        elms.push(e);
        return e;
      },
      ...extra,
    });
    return { h, opens: () => opens, letIn: (e) => settle(e) };
  }
  const logFiles = () => (existsSync(join(dir, "obd-logs")) ? readdirSync(join(dir, "obd-logs")) : []);
  /** The code a call rejects with (attached at once, so a rejection is never unhandled). */
  const codeOfCall = (p: Promise<unknown>) => p.then(() => "ok", (e: unknown) => (e as BridgeError).code);
  const outcomes = (tool: string) => audits.filter((e) => e.tool === tool).map((e) => e.outcome);

  it("close() while the reader is opening for a log: the start is refused, no session file, the reader closed (ATPC), no keep-awake, the lock free", async () => {
    const { h, opens, letIn } = await heldDaemon();
    const start = codeOfCall((await client()).call("logStart", { pids: ["rpm"] }));
    await until(() => opens() === 1);
    const closed = h.close();
    letIn();
    await closed;
    expect(await start).toBe("obd_no_daemon");
    expect(outcomes("obdlogd:logStart")).toEqual(["obd_no_daemon"]);
    expect(logFiles()).toEqual([]);
    expect(awake).toEqual({ held: 0, started: 0 });
    expect(elms).toHaveLength(1);
    expect(elms[0]?.written.at(-1)).toBe("ATPC");
    expect((await daemon()).listening).toBe(true);
  });

  it("close() while the reader is opening, and the open fails: the close finishes, no session file, and the audit line holds the reader's error", async () => {
    const { h, opens, letIn } = await heldDaemon();
    await client().then((c) => void codeOfCall(c.call("logStart", { pids: ["rpm"] })));
    await until(() => opens() === 1);
    const closed = h.close();
    letIn(new BridgeError("obd_reader_unavailable", "switched off"));
    await closed;
    expect(outcomes("obdlogd:logStart")).toEqual(["obd_reader_unavailable"]);
    expect(logFiles()).toEqual([]);
  });

  it("a logStart and a read that arrive once the recorder is closing never open the reader", async () => {
    const { h, opens, letIn } = await heldDaemon();
    const c = await client();
    void codeOfCall(c.call("logStart", { pids: ["rpm"] }));
    await until(() => opens() === 1);
    const closed = h.close();
    const late = [codeOfCall(c.call("logStart", { pids: ["coolant"] })), codeOfCall(c.call("read", { pids: ["rpm"] }))];
    // Both have reached the recorder: a status asked after them has been answered.
    await c.call("logStatus");
    letIn();
    await closed;
    expect(await Promise.all(late)).toEqual(["obd_no_daemon", "obd_no_daemon"]);
    expect(opens()).toBe(1);
    expect(logFiles()).toEqual([]);
  });

  it("close() while the live page is starting: no log, no session file, no listener left", async () => {
    let started: Dashboard | null = null;
    let go: () => void = () => {};
    const gate = new Promise<void>((r) => {
      go = r;
    });
    const h = await daemon({
      dashboard: {},
      startDashboard: async (o) => {
        started = await Dashboard.start(o);
        await gate;
        return started;
      },
    });
    const start = codeOfCall((await client()).call("logStart", { pids: ["rpm"] }));
    await until(() => started !== null);
    const closed = h.close();
    go();
    await closed;
    expect(await start).toBe("obd_no_daemon");
    expect(logFiles()).toEqual([]);
    expect(awake.started).toBe(0);
    expect(await connectTo("127.0.0.1", (started as Dashboard | null)?.port ?? 0)).toBe("ECONNREFUSED");
  });

  it("logStop while the reader is opening answers at once and cancels every start asked for; the next start works", async () => {
    const { opens, letIn } = await heldDaemon();
    const c = await client();
    const starts = [codeOfCall(c.call("logStart", { pids: ["rpm"] })), codeOfCall(c.call("logStart", { pids: ["coolant"] }))];
    await until(() => opens() === 1);
    expect(await c.call("logStop")).toEqual({ stopped: false, starting: true });
    // Stopped starts are no log on its way: another bridge version may replace this recorder.
    expect(await rawCall({ v: 99, id: 1, op: "logStatus" })).toMatchObject({ code: "obd_version_mismatch", running: false });
    expect(await c.call("logStop")).toEqual({ stopped: false });
    letIn();
    expect(await Promise.all(starts)).toEqual(["cancelled", "cancelled"]);
    expect(await c.call<StatusResult>("logStatus")).toMatchObject({ running: false });
    expect(opens()).toBe(1);
    expect(elms[0]?.written.at(-1)).toBe("ATPC");
    expect(logFiles()).toEqual([]);
    expect(awake.started).toBe(0);
    expect(audits.filter((e) => e.tool === "obdlogd:logStop").map((e) => [e.outcome, e.job])).toEqual([["ok", "(starting)"]]);

    const next = await c.call<{ session: string }>("logStart", { pids: ["rpm"] });
    expect(await c.call("logStop")).toMatchObject({ stopped: true, session: next.session });
  });

  it("a stopped start answers cancelled even when the reader then fails to open", async () => {
    const { opens, letIn } = await heldDaemon();
    const c = await client();
    const start = codeOfCall(c.call("logStart", { pids: ["rpm"] }));
    await until(() => opens() === 1);
    await c.call("logStop");
    letIn(new BridgeError("obd_reader_unavailable", "switched off"));
    expect(await start).toBe("cancelled");
  });

  it("logStop with a log running also cancels a start still waiting its turn", async () => {
    await daemon();
    const c = await client();
    const first = await c.call<{ session: string }>("logStart", { pids: ["rpm"] });
    // A read holds the queue, so the second start waits behind it while the stop is asked for.
    const read = codeOfCall(c.call("read", { pids: ["rpm"] }));
    const second = codeOfCall(c.call("logStart", { pids: ["coolant"] }));
    expect(await c.call("logStop")).toMatchObject({ stopped: true, session: first.session });
    expect(["cancelled", "obd_busy"]).toContain(await second);
    await read;
    expect(await c.call<StatusResult>("logStatus")).toMatchObject({ running: false, session: first.session });
    expect(logFiles()).toHaveLength(1);
  });

  it("logStop while an ended log is closing, with a new start behind it, names both", async () => {
    let release: () => void = () => {};
    const released = new Promise<void>((r) => {
      release = r;
    });
    await daemon({
      openPort: async () => {
        const e = new FakeElm(SCRIPT, { delayMs: 1 });
        elms.push(e);
        return Object.assign(e, { released });
      },
    });
    const c = await client();
    const first = await c.call<{ session: string }>("logStart", { pids: ["rpm"] });
    // It loses its link, is stopped while it waits to open a new one, and its port is slow to be released.
    elms[0]?.close();
    await until(async () => (await codeOfCall(c.call("read", { pids: ["rpm"] }))) === "obd_reader_unavailable");
    const ending = c.call("logStop");
    await until(async () => (await c.call<StatusResult>("logStatus")).running === false);
    const second = codeOfCall(c.call("logStart", { pids: ["coolant"] }));
    // It has reached the recorder: a status asked after it has been answered.
    await c.call("logStatus");
    const stop = c.call("logStop");
    await c.call("logStatus");
    release();
    expect(await ending).not.toHaveProperty("starting");
    expect(await stop).toMatchObject({ stopped: true, starting: true, session: first.session });
    expect(await second).toBe("cancelled");
    expect(elms).toHaveLength(1);
  });

  it("a start in flight counts as a log for another bridge version: running true, and its shutdown is obd_busy", async () => {
    const { opens, letIn } = await heldDaemon();
    const start = (await client()).call<{ session: string }>("logStart", { pids: ["rpm"] });
    await until(() => opens() === 1);
    expect(await rawCall({ v: 99, id: 1, op: "logStatus" })).toMatchObject({ ok: false, code: "obd_version_mismatch", running: true });
    expect(await rawCall({ v: 99, id: 2, op: "shutdown" })).toMatchObject({ ok: false, code: "obd_busy" });
    letIn();
    expect((await start).session).toMatch(/-custom$/);
    await (await client()).call("logStop");
  });
});

describe("a client that goes away changes nothing for the reader", () => {
  /** A daemon whose opens wait for `letIn`, and whose readers are slow to close. */
  async function slowDaemon(extra: Partial<DaemonOptions> = {}): Promise<{ opens: () => number; letIn: () => void }> {
    let opens = 0;
    let letIn: () => void = () => {};
    const held = new Promise<void>((r) => {
      letIn = r;
    });
    await daemon({
      openPort: async () => {
        opens++;
        await held;
        const e = new FakeElm(SCRIPT, { delayMs: 1, delayFor: { ATPC: 200 } });
        elms.push(e);
        return e;
      },
      ...extra,
    });
    return { opens: () => opens, letIn };
  }
  const read = async () => (await (await client()).call<{ values: { value: number | null }[] }>("read", { pids: ["rpm"] })).values[0]?.value;
  const leaves = (c: ObdClient, call: Promise<unknown>) => {
    call.catch(() => {});
    c.close();
  };

  it("while the reader opens for its read, and once it is open: the next client reads on the same session", async () => {
    const { opens, letIn } = await slowDaemon();
    const c = await client();
    const call = c.call("read", { pids: ["rpm"] });
    await until(() => opens() === 1);
    leaves(c, call);
    letIn();
    expect(await read()).toBe(800);
    expect(await read()).toBe(800);
    expect(opens()).toBe(1);
  });

  it("while the reader opens for its log, and while that log runs: the log starts, and goes on", async () => {
    const { opens, letIn } = await slowDaemon();
    const c = await client();
    const call = c.call("logStart", { pids: ["rpm"] });
    await until(() => opens() === 1);
    leaves(c, call);
    letIn();
    const other = await client();
    await until(async () => (await other.call<StatusResult>("logStatus")).samples >= 3);
    expect(await other.call("logStop")).toMatchObject({ stopped: true, endReason: "stopped by the user" });
    expect(opens()).toBe(1);
  });

  it("while the reader closes: the next open waits for the close", async () => {
    const { opens, letIn } = await slowDaemon({ sessionIdleMs: 20 });
    letIn();
    const c = await client();
    await c.call("read", { pids: ["rpm"] });
    await until(() => elms[0]?.written.at(-1) === "ATPC");
    c.close();
    let closed = false;
    elms[0]?.onClose(() => (closed = true));
    const next = read();
    await new Promise((r) => setTimeout(r, 50));
    expect([opens(), closed]).toEqual([1, false]);
    expect(await next).toBe(800);
    expect([opens(), closed]).toEqual([2, true]);
  });
});

describe("a ble reader end to end over the fake helper (the default opener, no openPort seam)", () => {
  let helperDir: string;
  let helper: string;
  let record: string;
  let saved: Record<string, string | undefined>;
  const ENV = ["FAKE_BLE_RECORD", "FAKE_BLE_COUNT", "FAKE_BLE_PID", "FAKE_BLE_SENT"] as const;

  beforeEach(() => {
    // A private copy of the fake, so its processes can be found by path.
    helperDir = mkdtempSync(join(tmpdir(), "obdd-ble-"));
    helper = join(helperDir, "obd-ble.mjs");
    copyFileSync(fileURLToPath(new URL("./fakeBleHelper.mjs", import.meta.url)), helper);
    chmodSync(helper, 0o755);
    record = join(helperDir, "record.hex");
    saved = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));
    for (const k of ENV) delete process.env[k];
    // The helper is started by the daemon's own opener: it inherits this process's environment.
    process.env.FAKE_BLE_RECORD = record;
    process.env.FAKE_BLE_COUNT = join(helperDir, "count");
  });
  afterEach(async () => {
    // The daemon first (it closes its session through the helper), then any helper left.
    for (const c of clients.splice(0)) c.close();
    for (const h of handles.splice(0)) await h.close();
    for (const k of ENV) {
      const v = saved[k];
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    for (const pid of helperPids()) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // Gone.
      }
    }
    rmSync(helperDir, { recursive: true, force: true });
  });

  /** Pids of running processes whose command line names this test's copy of the fake. */
  const helperPids = (): number[] =>
    execFileSync("ps", ["-A", "-ww", "-o", "pid=,args="], { encoding: "utf8" })
      .split("\n")
      .filter((l) => l.includes(helper))
      .map((l) => Number(l.trim().split(/\s+/, 1)[0]))
      .filter((n) => Number.isInteger(n) && n > 1);
  const recorded = () => Buffer.from(existsSync(record) ? readFileSync(record, "utf8") : "", "hex").toString("latin1");

  async function bleDaemon(name: string, extra: Partial<DaemonOptions> = {}): Promise<void> {
    const o = opts({ reader: { kind: "ble", name, service: "FFF0", helperPath: helper }, ...extra });
    delete o.openPort;
    handles.push(await startDaemon(o));
  }

  it("health runs through the helper (ATZ, ATE0, … first); the idle close sends ATPC and leaves no helper", { timeout: 15_000 }, async () => {
    await bleDaemon("scripted", { sessionIdleMs: 300 });
    const c = await client();
    const h = await c.call<{ reader: string; elm: string; protocol: string; volts: number }>("health");
    expect(h).toMatchObject({ reader: "scripted (Bluetooth LE)", elm: "ELM327 v1.5", protocol: "kwp", volts: 12.6 });
    expect(recorded().startsWith("ATZ\rATI\rATE0\rATL0\rATS1\rATH1\rATAT1\rATSP0\rATI\r0100\rATDPN\r")).toBe(true);
    // After sessionIdleMs the daemon closes its session: ATPC reaches the helper, then the helper goes.
    await until(() => recorded().endsWith("ATPC\r"), 10_000);
    await until(() => helperPids().length === 0, 10_000);
    expect(helperPids()).toEqual([]);
  });

  it("a log whose helper drops reconnects through a failed open; the session file has one gap line with lastError", { timeout: 15_000 }, async () => {
    await bleDaemon("scripted-drop");
    const c = await client();
    const started = await c.call<{ session: string }>("logStart", { pids: ["rpm"], label: "ble drop" });
    // The first helper drops at its 5th 010C; the second is "not found"; the third works.
    await until(async () => (await c.call<StatusResult & { gaps: number }>("logStatus")).gaps === 1, 12_000);
    await until(async () => (await c.call<StatusResult>("logStatus")).samples >= 6, 5000);
    const stopped = await c.call<{ stopped: boolean; endReason: string | null }>("logStop");
    expect(stopped).toMatchObject({ stopped: true, endReason: "stopped by the user" });
    const lines = sessionLines(started.session);
    const gaps = lines.filter((l) => l.type === "gap");
    expect(gaps).toEqual([
      expect.objectContaining({
        reason: expect.stringContaining("bluetooth link lost"),
        attempts: 2,
        lastError: expect.stringContaining("it was not found within 20 s"),
      }),
    ]);
    expect(lines.filter((l) => l.type === undefined && l.pid === "0C" && l.v === 800).length).toBeGreaterThanOrEqual(6);
    expect(lines.at(-1)).toMatchObject({ type: "end", reason: "stopped by the user", gaps: 1 });
    expect(readFileSync(join(helperDir, "count"), "utf8")).toBe("3");
    // The log leaves the reader open; the recorder's end closes it through the helper, and no helper is left.
    for (const h of handles.splice(0)) await h.close();
    expect(recorded().endsWith("ATPC\r")).toBe(true);
    expect(helperPids()).toEqual([]);
  });
});

describe("the live page (issue #45)", () => {
  type Ev = { event: string; data: Record<string, unknown> };
  interface Viewer {
    events: Ev[];
    until(pred: (evs: Ev[]) => boolean, ms?: number): Promise<void>;
    closed: Promise<void>;
  }
  const viewers: ClientRequest[] = [];
  afterEach(() => {
    for (const r of viewers.splice(0)) r.destroy();
  });

  /** Opens the page's event stream at `url` and parses its events as they come. */
  function view(url: string): Promise<Viewer> {
    const { port } = new URL(url);
    return new Promise((resolve, reject) => {
      const req = httpRequest({ host: "127.0.0.1", port: Number(port), path: "/events", headers: { Host: `127.0.0.1:${port}` }, agent: false }, (res) => {
        const events: Ev[] = [];
        let buf = "";
        let onClosed: () => void = () => {};
        const closed = new Promise<void>((r) => (onClosed = r));
        res.setEncoding("utf8");
        res.on("data", (c: string) => {
          buf += c;
          let at: number;
          while ((at = buf.indexOf("\n\n")) >= 0) {
            const fields = buf.slice(0, at).split("\n");
            buf = buf.slice(at + 2);
            const ev = fields.find((f) => f.startsWith("event: "));
            const data = fields.find((f) => f.startsWith("data: "));
            if (ev !== undefined && data !== undefined) events.push({ event: ev.slice(7), data: JSON.parse(data.slice(6)) as Record<string, unknown> });
          }
        });
        res.on("close", () => onClosed());
        res.on("error", () => onClosed());
        resolve({ events, closed, until: (pred, ms) => until(() => pred(events), ms) });
      });
      viewers.push(req);
      req.on("error", reject);
      req.end();
    });
  }

  const URL_RE = /^http:\/\/127\.0\.0\.1:\d{1,5}\/$/;
  const named = (evs: Ev[], name: string) => evs.filter((e) => e.event === name);

  it("a log's samples, failed readings and end arrive on the stream; dashboardUrl is in logStart and logStatus, after the end too", async () => {
    await daemon({ dashboard: {} }, { ...SCRIPT, "010D": "NO DATA" });
    const c = await client();
    const started = await c.call<{ session: string; dashboardUrl?: string }>("logStart", { pids: ["coolant", "speed"], label: "live" });
    expect(started.dashboardUrl).toMatch(URL_RE);
    const url = started.dashboardUrl ?? "";
    const port = Number(new URL(url).port);
    expect(audits.map((e) => [e.tool, e.outcome, e.job])).toEqual([
      ["obdlogd:dashboard", "ok", `127.0.0.1:${port}`],
      ["obdlogd:logStart", "ok", undefined],
    ]);

    const v = await view(url);
    await v.until((evs) => named(evs, "sample").length >= 5 && named(evs, "readfail").length >= 1);
    expect(v.events[0]).toEqual({ event: "hello", data: { v: 1, running: true } });
    expect(v.events[1]?.event).toBe("log");
    const header = sessionLines(started.session)[0] ?? {};
    expect(v.events[1]?.data).toEqual({
      session: started.session,
      label: "live",
      preset: "custom",
      started: header.started,
      reader: "cu.FAKE-OBD",
      protocol: "kwp",
      voltageEverySec: 10,
      pids: [
        { pid: "05", key: "coolant", name: "Coolant temperature", unit: "°C", weight: 1, min: 0, max: 130, warnAbove: 110 },
        { pid: "0D", key: "speed", name: "Vehicle speed", unit: "km/h", weight: 1, min: 0, max: 260 },
        { pid: "0C", key: "rpm", name: "Engine speed", unit: "rpm", weight: 0, min: 0, max: 7000 },
        { pid: "ATRV", key: "volts", name: "Voltage at the OBD port (ATRV)", unit: "V", weight: 0, min: 10, max: 16, warnBelow: 12.2 },
      ],
    });
    const coolant = named(v.events, "sample").find((e) => e.data.pid === "05");
    expect(coolant?.data).toMatchObject({ pid: "05", v: 90 });
    expect(Object.keys(coolant?.data ?? {}).sort()).toEqual(["lat", "m", "pid", "t", "v"]);
    // An error line goes out as readfail, without its type; no event is named error.
    expect(named(v.events, "readfail")[0]?.data).toEqual({ t: expect.any(String), m: expect.any(Number), pid: "0D", status: "no_data" });
    expect(named(v.events, "error")).toEqual([]);

    const status = await c.call<{ running: boolean; dashboardUrl?: string }>("logStatus");
    expect(status).toMatchObject({ running: true, dashboardUrl: url });
    await c.call("logStop");
    await v.until((evs) => named(evs, "end").length === 1);
    expect(named(v.events, "end")[0]?.data).toMatchObject({ reason: "stopped by the user" });
    expect(named(v.events, "end")[0]?.data).not.toHaveProperty("type");
    // Every line of the file after the header is on the stream, in the file's order.
    const fileKinds = sessionLines(started.session)
      .slice(1)
      .map((l) => (l.type === undefined ? "sample" : l.type === "error" ? "readfail" : String(l.type)));
    expect(v.events.slice(2).map((e) => e.event)).toEqual(fileKinds);
    // The log has ended; the page still shows it, so the address is still given.
    expect(await c.call<{ running: boolean; dashboardUrl?: string }>("logStatus")).toMatchObject({ running: false, dashboardUrl: url });
  });

  it("the page names an spp reader by its device's file name, never its folder; a ble reader by its label; the session header is unchanged", async () => {
    const home = "/var/folder-of-a-user/devices/cu.VEEPEAK";
    await daemon({ dashboard: {}, reader: { kind: "spp", path: home } });
    const c = await client();
    const spp = await c.call<{ session: string; dashboardUrl?: string }>("logStart", { pids: ["rpm"] });
    const v = await view(spp.dashboardUrl ?? "");
    await v.until((evs) => named(evs, "log").length === 1);
    expect(named(v.events, "log")[0]?.data.reader).toBe("cu.VEEPEAK");
    expect(JSON.stringify(v.events)).not.toContain("folder-of-a-user");
    await c.call("logStop");
    expect(sessionLines(spp.session)[0]?.reader).toMatchObject({ path: home });
    for (const cl of clients.splice(0)) cl.close();
    for (const h of handles.splice(0)) await h.close();

    await daemon({ dashboard: {}, reader: { kind: "ble", name: "VEEPEAK", service: "FFF0", helperPath: "/opt/x/obd-ble" } });
    const c2 = await client();
    const ble = await c2.call<{ dashboardUrl?: string }>("logStart", { pids: ["rpm"] });
    const v2 = await view(ble.dashboardUrl ?? "");
    await v2.until((evs) => named(evs, "log").length === 1);
    expect(named(v2.events, "log")[0]?.data.reader).toBe("VEEPEAK (Bluetooth LE)");
    await c2.call("logStop");
  });

  it("a dropped link shows link down, then the gap and link up", async () => {
    await daemon({ dashboard: {} });
    const c = await client();
    const { dashboardUrl } = await c.call<{ dashboardUrl?: string }>("logStart", { pids: ["rpm"] });
    const v = await view(dashboardUrl ?? "");
    await v.until((evs) => named(evs, "sample").length >= 3);
    elms[0]?.drop("bluetooth link dropped");
    await v.until((evs) => named(evs, "gap").length === 1 && named(evs, "link").length === 2, 5000);
    const order = v.events.map((e) => e.event);
    const down = order.indexOf("link");
    const up = order.lastIndexOf("link");
    const gap = order.indexOf("gap");
    expect(v.events[down]?.data).toMatchObject({ up: false, reason: expect.stringContaining("bluetooth link lost") });
    expect(v.events[up]?.data).toEqual({ up: true, t: expect.any(String) });
    for (const i of [down, up]) expect(new Date(String(v.events[i]?.data.t)).toISOString()).toBe(v.events[i]?.data.t);
    expect(down).toBeLessThan(gap);
    expect(down).toBeLessThan(up);
    expect(v.events[gap]?.data).toMatchObject({ reason: v.events[down]?.data.reason, attempts: 1 });
    // Samples go on after the reconnect.
    const after = named(v.events, "sample").length;
    await v.until((evs) => named(evs, "sample").length >= after + 3);
    await c.call("logStop");
  });

  it("the listener refuses a connect to any address of this Mac but 127.0.0.1", async () => {
    await daemon({ dashboard: {} });
    const c = await client();
    const { dashboardUrl } = await c.call<{ dashboardUrl?: string }>("logStart", { pids: ["rpm"] });
    const port = Number(new URL(dashboardUrl ?? "").port);
    expect(await connectTo("127.0.0.1", port)).toBe("connected");
    const addresses = Object.values(networkInterfaces())
      .flat()
      .filter((a) => a !== undefined && a.family === "IPv4" && !a.internal)
      .map((a) => a?.address ?? "");
    // A host with no non-internal IPv4 address (no network) has nothing to refuse: the loop is empty and the check holds vacuously.
    for (const address of addresses) expect(await connectTo(address, port), address).toBe("ECONNREFUSED");
    await c.call("logStop");
  });

  it("with no dashboard option there is no listener; with one there is none for health, read or dtcs", async () => {
    let starts = 0;
    const counting = { startDashboard: (o: DashboardOptions) => (starts++, Dashboard.start(o)) };
    await daemon(counting);
    const c = await client();
    const started = await c.call<Record<string, unknown>>("logStart", { pids: ["rpm"] });
    expect(started).not.toHaveProperty("dashboardUrl");
    expect(await c.call("logStatus")).not.toHaveProperty("dashboardUrl");
    await c.call("logStop");
    expect(starts).toBe(0);
    for (const cl of clients.splice(0)) cl.close();
    for (const h of handles.splice(0)) await h.close();

    await daemon({ dashboard: {}, ...counting });
    const c2 = await client();
    await c2.call("health");
    await c2.call("read", { pids: ["rpm"] });
    await c2.call("dtcs");
    expect(starts).toBe(0);
    expect(await c2.call("logStatus")).not.toHaveProperty("dashboardUrl");
    expect(audits.map((e) => e.tool)).not.toContain("obdlogd:dashboard");
  });

  it("a dashboard that cannot start does not stop the log; the next logStart tries again; a started one stays for every later log", async () => {
    const logs: string[] = [];
    let starts = 0;
    await daemon({
      dashboard: { port: 8_999 },
      log: (m) => logs.push(m),
      startDashboard: (o) => {
        starts++;
        expect(o.port).toBe(8_999);
        if (starts === 1) return Promise.reject(Object.assign(new Error("listen EADDRNOTAVAIL"), { code: "EADDRNOTAVAIL" }));
        return Dashboard.start({ ...o, port: undefined });
      },
    });
    const c = await client();
    const first = await c.call<{ session: string; dashboardUrl?: string }>("logStart", { pids: ["rpm"] });
    expect(first).not.toHaveProperty("dashboardUrl");
    await until(async () => (await c.call<StatusResult>("logStatus")).samples >= 3);
    expect(await c.call("logStatus")).not.toHaveProperty("dashboardUrl");
    expect(logs.some((l) => l.includes("dashboard") && l.includes("listen EADDRNOTAVAIL"))).toBe(true);
    await c.call("logStop");
    expect(sessionLines(first.session).at(-1)).toMatchObject({ type: "end", reason: "stopped by the user" });
    expect(audits.find((e) => e.tool === "obdlogd:dashboard")).toMatchObject({ outcome: "internal_error", job: "127.0.0.1:8999" });

    const second = await c.call<{ dashboardUrl?: string }>("logStart", { pids: ["rpm"] });
    expect(second.dashboardUrl).toMatch(URL_RE);
    await c.call("logStop");
    const third = await c.call<{ dashboardUrl?: string }>("logStart", { pids: ["coolant"] });
    expect(third.dashboardUrl).toBe(second.dashboardUrl);
    await c.call("logStop");
    expect(starts).toBe(2);
    expect(audits.filter((e) => e.tool === "obdlogd:dashboard").map((e) => e.outcome)).toEqual(["internal_error", "ok"]);
  });

  it("a start that has not come within the time limit counts as failed: the log starts without the page; the next logStart tries again", async () => {
    const logs: string[] = [];
    let starts = 0;
    await daemon({
      dashboard: {},
      dashboardStartTimeoutMs: 100,
      log: (m) => logs.push(m),
      startDashboard: (o) => {
        starts++;
        return starts === 1 ? new Promise<Dashboard>(() => {}) : Dashboard.start(o);
      },
    });
    const c = await client();
    const t0 = Date.now();
    const first = await c.call<Record<string, unknown>>("logStart", { pids: ["rpm"] });
    expect(Date.now() - t0).toBeLessThan(1500);
    expect(first).not.toHaveProperty("dashboardUrl");
    await until(async () => (await c.call<StatusResult>("logStatus")).samples >= 3);
    expect(logs.some((l) => l.includes("dashboard") && l.includes("did not start within 100 ms"))).toBe(true);
    expect(audits.find((e) => e.tool === "obdlogd:dashboard")).toMatchObject({ outcome: "internal_error" });
    await c.call("logStop");
    const second = await c.call<{ dashboardUrl?: string }>("logStart", { pids: ["rpm"] });
    expect(second.dashboardUrl).toMatch(URL_RE);
    await c.call("logStop");
    expect(starts).toBe(2);
  });

  it("a start that resolves after the time limit is closed, not kept", async () => {
    let late: Dashboard | null = null;
    let starts = 0;
    await daemon({
      dashboard: {},
      dashboardStartTimeoutMs: 100,
      startDashboard: async (o) => {
        starts++;
        const d = await Dashboard.start(o);
        if (starts === 1) {
          await new Promise((r) => setTimeout(r, 300));
          late = d;
        }
        return d;
      },
    });
    const c = await client();
    expect(await c.call("logStart", { pids: ["rpm"] })).not.toHaveProperty("dashboardUrl");
    await until(() => late !== null);
    const port = (late as Dashboard | null)?.port ?? 0;
    await until(async () => (await connectTo("127.0.0.1", port)) === "ECONNREFUSED");
    expect(await c.call("logStatus")).not.toHaveProperty("dashboardUrl");
    await c.call("logStop");
    // Not kept: the next logStart starts a listener of its own.
    const next = await c.call<{ dashboardUrl?: string }>("logStart", { pids: ["rpm"] });
    expect(next.dashboardUrl).toMatch(URL_RE);
    await c.call("logStop");
  });

  it("a new log replaces the old one on an open stream: log again, the ring emptied", async () => {
    await daemon({ dashboard: {} });
    const c = await client();
    const a = await c.call<{ session: string; dashboardUrl?: string }>("logStart", { pids: ["rpm"], label: "one" });
    await until(async () => (await c.call<StatusResult>("logStatus")).samples >= 3);
    await c.call("logStop");
    const b = await c.call<{ session: string }>("logStart", { pids: ["coolant"], label: "two" });
    await until(async () => (await c.call<StatusResult>("logStatus")).samples >= 3);
    const v = await view(a.dashboardUrl ?? "");
    await v.until((evs) => named(evs, "sample").length >= 1);
    expect(named(v.events, "log").map((e) => e.data.session)).toEqual([b.session]);
    expect(named(v.events, "end")).toEqual([]);
    await c.call("logStop");
  });

  it("listens on the configured port when it is free", async () => {
    const probe = createServer();
    await new Promise<void>((r) => probe.listen(0, "127.0.0.1", () => r()));
    const port = (probe.address() as AddressInfo).port;
    await new Promise<void>((r) => probe.close(() => r()));
    await daemon({ dashboard: { port } });
    const c = await client();
    const { dashboardUrl } = await c.call<{ dashboardUrl?: string }>("logStart", { pids: ["rpm"] });
    expect(dashboardUrl).toBe(`http://127.0.0.1:${port}/`);
    await c.call("logStop");
  });

  it("a viewer does not keep the recorder up: the idle exit closes the page and its streams", async () => {
    const h = await daemon({ dashboard: {}, idleExitMs: 100 });
    const c = await client();
    const { dashboardUrl } = await c.call<{ dashboardUrl?: string }>("logStart", { pids: ["rpm"] });
    const v = await view(dashboardUrl ?? "");
    await v.until((evs) => named(evs, "sample").length >= 1);
    await c.call("logStop");
    c.close();
    await h.done;
    await v.closed;
    expect(await connectTo("127.0.0.1", Number(new URL(dashboardUrl ?? "").port))).toBe("ECONNREFUSED");
  });

  it("shutdown while recording sends the end, then closes the page", async () => {
    const h = await daemon({ dashboard: {} });
    const c = await client();
    const { dashboardUrl } = await c.call<{ dashboardUrl?: string }>("logStart", { pids: ["rpm"] });
    const v = await view(dashboardUrl ?? "");
    await v.until((evs) => named(evs, "sample").length >= 1);
    await h.close();
    await v.closed;
    expect(named(v.events, "end").map((e) => e.data.reason)).toEqual(["obdlogd stopped"]);
    expect(await connectTo("127.0.0.1", Number(new URL(dashboardUrl ?? "").port))).toBe("ECONNREFUSED");
  });

  it("obdlogd's configuration takes dashboard {} or {port} and refuses a port out of range or another key", () => {
    const base = { dataDir: "/d", policyPath: "/p/obd.json", reader: { kind: "spp", path: "/dev/cu.X" } };
    const parse = (extra: object) => parseDaemonConfig(JSON.stringify({ ...base, ...extra }));
    expect(parse({}).dashboard).toBeUndefined();
    expect(parse({ dashboard: {} }).dashboard).toEqual({});
    expect(parse({ dashboard: { port: 8080 } }).dashboard).toEqual({ port: 8080 });
    for (const bad of [{ port: 80 }, { port: 65536 }, { port: 8080.5 }, { port: "8080" }, { host: "0.0.0.0" }, true]) {
      expect(() => parse({ dashboard: bad }), JSON.stringify(bad)).toThrow(/obdlogd's configuration is not valid: dashboard/);
    }
  });
});
