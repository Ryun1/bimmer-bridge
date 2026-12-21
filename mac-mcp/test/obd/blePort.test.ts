import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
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
  let port: Port | undefined;

  const opts = (name: string, extra: Partial<OpenBleOptions> = {}): OpenBleOptions => ({
    helperPath: FAKE,
    name,
    service: "FFF0",
    env: { FAKE_BLE_RECORD: record, FAKE_BLE_PID: pidFile },
    ...extra,
  });
  const recorded = () => (existsSync(record) ? readFileSync(record, "utf8") : "");
  /** The helper's pid, or NaN until the fake has written it (never 0: kill(0) would signal our own group). */
  const helperPid = () => {
    const n = existsSync(pidFile) ? Number(readFileSync(pidFile, "utf8").trim()) : NaN;
    return Number.isInteger(n) && n > 1 ? n : NaN;
  };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "bleport-"));
    record = join(dir, "record.hex");
    pidFile = join(dir, "helper.pid");
  });
  afterEach(() => {
    port?.close();
    port = undefined;
    const pid = helperPid();
    if (Number.isInteger(pid) && alive(pid)) process.kill(pid, "SIGKILL");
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
    expect(e.message).toBe(PREFIX("VEEPEAK") + `the helper ${missing} is not there. Build it (from a source checkout: dev/update-mac.sh).`);
  });

  it("a helper that is not executable is 'not there' too", async () => {
    const e = await errOf(openBlePort(policy, opts("VEEPEAK", { helperPath: defaultObdPolicyPath() })));
    expect(e.code).toBe("obd_reader_unavailable");
    expect(e.message).toContain("is not there. Build it");
  });

  it("silent: no ready within scan + margin rejects within 2 s, and the helper is gone", async () => {
    const t0 = Date.now();
    const e = await errOf(openBlePort(policy, opts("silent", { scanTimeoutMs: 200, readyMarginMs: 200 })));
    expect(Date.now() - t0).toBeLessThan(2000);
    expect(e.code).toBe("obd_reader_unavailable");
    expect(e.message).toBe(PREFIX("silent") + "no answer from the helper within 0.4 s.");
    const pid = helperPid();
    expect(Number.isInteger(pid)).toBe(true);
    await until(() => !alive(pid));
    expect(alive(pid)).toBe(false);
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

  it("close(): onClose('closed') once, the helper exits, and write after close is [obd_reader_unavailable]", async () => {
    const p = await openBlePort(policy, opts("VEEPEAK"));
    const whys: string[] = [];
    p.onClose((w) => whys.push(w));
    const pid = helperPid();
    expect(alive(pid)).toBe(true);
    p.close();
    p.close();
    expect(whys).toEqual(["closed"]);
    await until(() => !alive(pid));
    expect(alive(pid)).toBe(false);
    await sleep(100);
    expect(whys).toEqual(["closed"]);
    expect((await errOf(() => p.write("ATI"))).code).toBe("obd_reader_unavailable");
  });

  it("a helper killed with SIGTERM while scanning: the open rejects once with [obd_reader_unavailable], well before the scan timeout", async () => {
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
    await until(() => Number.isInteger(helperPid()));
    await sleep(100);
    process.kill(helperPid(), "SIGTERM");
    const e = await opening;
    expect(Date.now() - t0).toBeLessThan(4000);
    expect(e instanceof BridgeError && e.code).toBe("obd_reader_unavailable");
    expect((e as BridgeError).message).toContain(PREFIX("silent") + "the helper ended");
    await sleep(100);
    expect([rejections, resolutions]).toEqual([1, 0]);
  });
});
