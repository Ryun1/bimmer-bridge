import { execFileSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { BridgeError } from "../../src/errors.js";
import { openBlePort, type OpenBleOptions } from "../../src/obd/blePort.js";
import { defaultObdPolicyPath, loadObdPolicy } from "../../src/obd/policy.js";
import type { Port } from "../../src/obd/port.js";

const policy = loadObdPolicy(defaultObdPolicyPath());

/** The fake obd-ble helper (helper-contract.md); its behaviour comes from --name. */
const FAKE = fileURLToPath(new URL("./fakeBleHelper.mjs", import.meta.url));

async function errOf(p: Promise<unknown> | (() => unknown)): Promise<BridgeError> {
  try {
    await (typeof p === "function" ? p() : p);
  } catch (e) {
    if (e instanceof BridgeError) return e;
    throw new Error(`not a BridgeError: ${String(e)}`);
  }
  throw new Error("resolved");
}

const until = async (cond: () => boolean, ms = 3000) => {
  const end = Date.now() + ms;
  while (!cond() && Date.now() < end) await new Promise((r) => setTimeout(r, 5));
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

const PREFIX = (name: string) => `The OBD reader "${name}" (Bluetooth LE) cannot be used: `;

describe("openBlePort over the fake obd-ble helper", () => {
  let dir: string;
  let record: string;
  let pidFile: string;
  let sentFile: string;
  /** A private copy of the fake, so its processes can be found by path without its help. */
  let helper: string;
  let port: Port | undefined;

  const opts = (name: string, extra: Partial<OpenBleOptions> = {}): OpenBleOptions => ({
    helperPath: helper,
    name,
    service: "FFF0",
    env: { FAKE_BLE_RECORD: record, FAKE_BLE_PID: pidFile, FAKE_BLE_SENT: sentFile },
    ...extra,
  });
  const recorded = () => (existsSync(record) ? readFileSync(record, "utf8") : "");
  /** The helper's pid, or NaN until the fake has written it (never 0: kill(0) would signal our own group). */
  const helperPid = () => {
    const n = existsSync(pidFile) ? Number(readFileSync(pidFile, "utf8").trim()) : NaN;
    return Number.isInteger(n) && n > 1 ? n : NaN;
  };
  /**
   * Pids of every running process whose command line names this test's copy of the fake: found
   * from the process table, so a helper killed before it could write its pid file still counts
   * (or is seen to be gone). `ps -A -ww -o pid=,args=` works on macOS and Linux.
   */
  const helperPids = (): number[] =>
    execFileSync("ps", ["-A", "-ww", "-o", "pid=,args="], { encoding: "utf8" })
      .split("\n")
      .filter((l) => l.includes(helper))
      .map((l) => Number(l.trim().split(/\s+/, 1)[0]))
      .filter((n) => Number.isInteger(n) && n > 1);

  // One copy for the file (macOS checks a new executable on its first runs: one copy keeps that to
  // once). The tests run one at a time and afterEach kills any helper left, so a process found by
  // this path belongs to the running test.
  let helperDir: string;
  beforeAll(() => {
    helperDir = mkdtempSync(join(tmpdir(), "bleport-helper-"));
    helper = join(helperDir, "obd-ble.mjs");
    copyFileSync(FAKE, helper);
    chmodSync(helper, 0o755);
  });
  afterAll(() => {
    rmSync(helperDir, { recursive: true, force: true });
  });

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "bleport-"));
    record = join(dir, "record.hex");
    pidFile = join(dir, "helper.pid");
    sentFile = join(dir, "sent.ms");
  });
  afterEach(() => {
    port?.close();
    port = undefined;
    for (const pid of helperPids()) if (alive(pid)) process.kill(pid, "SIGKILL");
    rmSync(dir, { recursive: true, force: true });
  });

  it("ATI reaches the helper as 41 54 49 0d, and onData's chunks join to the answer", async () => {
    port = await openBlePort(policy, opts("VEEPEAK"));
    const chunks: string[] = [];
    port.onData((c) => chunks.push(c.toString("latin1")));
    port.write("ATI");
    await until(() => chunks.join("") === "ELM327 v2.2\r\r>");
    expect(recorded()).toBe("4154490d");
    expect(chunks.join("")).toBe("ELM327 v2.2\r\r>");
  });

  it("04 is [obd_line_refused] and nothing reaches the helper", async () => {
    port = await openBlePort(policy, opts("VEEPEAK"));
    expect((await errOf(() => port!.write("04"))).code).toBe("obd_line_refused");
    await sleep(100);
    expect(recorded()).toBe("");
    // The link still works, and only the allowed line arrived.
    const chunks: string[] = [];
    port.onData((c) => chunks.push(c.toString("latin1")));
    port.write("ATRV");
    await until(() => chunks.join("") === "12.2V\r\r>");
    expect(recorded()).toBe("415452560d");
  });

  it.each([
    ["notfound", "it was not found within 20 s. Is it plugged in and lit? It takes one connection at a time: close the phone's OBD app or turn the phone's Bluetooth off."],
    ["denied", "Bluetooth is not allowed for the app that started the bridge. Allow it in System Settings > Privacy & Security > Bluetooth."],
    ["off", "Bluetooth is off on this Mac. Turn it on."],
    ["wrongkind", "its Bluetooth LE side is not the expected kind: no service FFF0; found 180A, 180F"],
  ])("%s: [obd_reader_unavailable] with the text for its exit code", async (name, text) => {
    const e = await errOf(openBlePort(policy, opts(name)));
    expect(e.code).toBe("obd_reader_unavailable");
    expect(e.message).toBe(PREFIX(name) + text);
  });

  it("the not-found text names the scan timeout it was given", async () => {
    const e = await errOf(openBlePort(policy, opts("notfound", { scanTimeoutMs: 1500 })));
    expect(e.message).toContain("it was not found within 1.5 s.");
  });

  it("a helper that is not there: [obd_reader_unavailable] naming the build step", async () => {
    const missing = join(dir, "obd-ble");
    const e = await errOf(openBlePort(policy, opts("VEEPEAK", { helperPath: missing })));
    expect(e.code).toBe("obd_reader_unavailable");
    expect(e.message).toBe(PREFIX("VEEPEAK") + `the helper ${missing} is not there. Build it (from a source checkout: scripts/update-mac.sh).`);
  });

  it("a helper that is not executable is 'not there' too", async () => {
    const e = await errOf(openBlePort(policy, opts("VEEPEAK", { helperPath: defaultObdPolicyPath() })));
    expect(e.code).toBe("obd_reader_unavailable");
    expect(e.message).toContain("is not there. Build it");
  });

  it("silent: no ready within scan + margin rejects within 2 s, and the helper is gone", { timeout: 15_000 }, async () => {
    const t0 = Date.now();
    const e = await errOf(openBlePort(policy, opts("silent", { scanTimeoutMs: 200, readyMarginMs: 200 })));
    expect(Date.now() - t0).toBeLessThan(2000);
    expect(e.code).toBe("obd_reader_unavailable");
    expect(e.message).toBe(PREFIX("silent") + "no answer from the helper within 0.4 s.");
    // Found by path in the process table: a fake that was killed before it wrote its pid file
    // (a slow Node start) counts the same as one that ran.
    await until(() => helperPids().length === 0, 5000);
    expect(helperPids()).toEqual([]);
  });

  it("a ready line one byte over the 4096-byte cap is ignored: the open times out", async () => {
    // Long enough for a slow Node start to write the line well before the open gives up, so the
    // timeout proves the line was read and ignored, not that it never came.
    const e = await errOf(openBlePort(policy, opts("overcap", { scanTimeoutMs: 800, readyMarginMs: 200 })));
    const gaveUp = Date.now();
    expect(e.code).toBe("obd_reader_unavailable");
    expect(e.message).toBe(PREFIX("overcap") + "no answer from the helper within 1 s.");
    expect(existsSync(sentFile)).toBe(true);
    expect(Number(readFileSync(sentFile, "utf8"))).toBeLessThan(gaveUp - 100);
  });

  it("a ready line of exactly 4096 bytes is read: the port opens", async () => {
    port = await openBlePort(policy, opts("atcap"));
    const whys: string[] = [];
    port.onClose((w) => whys.push(w));
    port.close();
    expect(whys).toEqual(["closed"]);
  });

  it("a last stderr line without a newline is still read: its end reason is the message", async () => {
    const e = await errOf(openBlePort(policy, opts("nonewline")));
    expect(e.code).toBe("obd_reader_unavailable");
    expect(e.message).toBe(PREFIX("nonewline") + "the last line had no newline");
  });

  it("garbage on stderr (non-JSON, a 100 000-byte line, JSON that is not an event) is skipped and the port opens", async () => {
    port = await openBlePort(policy, opts("garbage"));
    const chunks: string[] = [];
    port.onData((c) => chunks.push(c.toString("latin1")));
    port.write("ATI");
    await until(() => chunks.join("") === "ELM327 v2.2\r\r>");
    expect(chunks.join("")).toBe("ELM327 v2.2\r\r>");
  });

  it("drop: onClose fires once with the end reason, and a later write is [obd_reader_unavailable]", async () => {
    const p = await openBlePort(policy, opts("drop"));
    port = p;
    const whys: string[] = [];
    p.onClose((w) => whys.push(w));
    try {
      p.write("ATI");
    } catch (e) {
      expect(e instanceof BridgeError && e.code).toBe("obd_reader_unavailable");
    }
    await until(() => whys.length > 0);
    await sleep(100);
    expect(whys).toEqual(["the link dropped: the reader went away"]);
    expect((await errOf(() => p.write("ATRV"))).code).toBe("obd_reader_unavailable");
    p.close();
    expect(whys).toHaveLength(1);
  });

  it("dies: onClose fires once without any write, and nothing is thrown uncaught", async () => {
    const uncaught: unknown[] = [];
    const onUncaught = (e: unknown) => uncaught.push(e);
    process.on("uncaughtException", onUncaught);
    process.on("unhandledRejection", onUncaught);
    try {
      const p = await openBlePort(policy, opts("dies"));
      port = p;
      const whys: string[] = [];
      p.onClose((w) => whys.push(w));
      await until(() => whys.length > 0);
      await sleep(100);
      expect(whys).toEqual(["the link dropped: the reader went away"]);
      expect((await errOf(() => p.write("ATI"))).code).toBe("obd_reader_unavailable");
      await sleep(50);
      expect(uncaught).toEqual([]);
    } finally {
      process.off("uncaughtException", onUncaught);
      process.off("unhandledRejection", onUncaught);
    }
  });

  it("close(): onClose('closed') once, the helper exits, and write after close is [obd_reader_unavailable]", { timeout: 15_000 }, async () => {
    const p = await openBlePort(policy, opts("VEEPEAK"));
    const whys: string[] = [];
    p.onClose((w) => whys.push(w));
    // The fake writes its pid file before `ready`, so it is there once the open resolved.
    const pid = helperPid();
    expect(alive(pid)).toBe(true);
    expect(helperPids()).toEqual([pid]);
    p.close();
    p.close();
    expect(whys).toEqual(["closed"]);
    await until(() => helperPids().length === 0, 5000);
    expect(helperPids()).toEqual([]);
    // Gone from the table by its command line, it can still be a zombie until Node reaps it.
    await until(() => !alive(pid), 5000);
    expect(alive(pid)).toBe(false);
    await sleep(100);
    expect(whys).toEqual(["closed"]);
    expect((await errOf(() => p.write("ATI"))).code).toBe("obd_reader_unavailable");
  });

  it("released resolves only once the helper process is gone (one that ignores the end of its input lives until SIGTERM)", { timeout: 15_000 }, async () => {
    const p = await openBlePort(policy, opts("lingers", { killAfterMs: 500 }));
    port = p;
    expect(p.released).toBeInstanceOf(Promise);
    const pid = helperPid();
    expect(alive(pid)).toBe(true);
    let done = false;
    void p.released?.then(() => {
      done = true;
    });
    p.close();
    // stdin has ended, but this helper does not go on that: released waits for it.
    await sleep(200);
    expect(alive(pid)).toBe(true);
    expect(done).toBe(false);
    await p.released;
    expect(alive(pid)).toBe(false);
    expect(helperPids()).toEqual([]);
  });

  it("released resolves after a helper that exits on the end of its input has gone, and on a drop", { timeout: 15_000 }, async () => {
    const a = await openBlePort(policy, opts("VEEPEAK"));
    const pidA = helperPid();
    a.close();
    await a.released;
    expect(alive(pidA)).toBe(false);
    const b = await openBlePort(policy, opts("dies"));
    port = b;
    await b.released;
    expect(alive(helperPid())).toBe(false);
  });

  it.each([
    ["usage", ` It said: unknown option --service`],
    ["usageplain", ""],
  ])("%s: exit 64 says the helper does not accept the bridge's arguments, with its reason when it gave one", async (name, said) => {
    const e = await errOf(openBlePort(policy, opts(name)));
    expect(e.code).toBe("obd_reader_unavailable");
    expect(e.message).toBe(PREFIX(name) + `the helper ${helper} does not accept the bridge's arguments. Rebuild it (from a source checkout: scripts/update-mac.sh).${said}`);
  });

  it("a helper killed with SIGTERM while scanning: the open rejects once with [obd_reader_unavailable], well before the scan timeout", { timeout: 15_000 }, async () => {
    let rejections = 0;
    let resolutions = 0;
    const t0 = Date.now();
    const opening = openBlePort(policy, opts("silent", { scanTimeoutMs: 5000 })).then(
      (p) => {
        resolutions++;
        p.close();
        return null;
      },
      (e: unknown) => {
        rejections++;
        return e;
      },
    );
    // The test can only kill the fake once it has said who it is: wait for that, bounded and generous
    // (a cold Node start on a loaded machine), well inside the open's own 8 s budget.
    await until(() => Number.isInteger(helperPid()), 5000);
    const pid = helperPid();
    expect(Number.isInteger(pid)).toBe(true);
    await sleep(100);
    process.kill(pid, "SIGTERM");
    const e = await opening;
    expect(Date.now() - t0).toBeLessThan(4000);
    expect(e instanceof BridgeError && e.code).toBe("obd_reader_unavailable");
    expect((e as BridgeError).message).toContain(PREFIX("silent") + "the helper ended");
    await sleep(100);
    expect([rejections, resolutions]).toEqual([1, 0]);
  });
});
