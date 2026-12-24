// The obd_* tools and the bimmer-bridge-obdlog CLI against obdlogd started in this process
// (startDaemon with FakeElm as the reader): no real reader, and no detached daemon is ever spawned.
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AuditEntry } from "../../src/audit.js";
import type { EdiabasBackend } from "../../src/backend.js";
import { loadConfig } from "../../src/config.js";
import { BridgeError } from "../../src/errors.js";
import { noReaderMessage, runObdCli } from "../../src/obd/cli.js";
import { ObdClient } from "../../src/obd/client.js";
import { readerLabel, startDaemon, type DaemonHandle, type DaemonOptions, type DaemonReader } from "../../src/obd/daemon.js";
import {
  formatHealth,
  formatLogStart,
  formatLogStatus,
  formatLogStop,
  STOP_UNPLUG_LINE,
  UNPLUG_LINE,
  type HealthResult,
  type LogStartResult,
  type LogStatusResult,
} from "../../src/obd/format.js";
import { defaultObdPolicyPath, loadObdPolicy } from "../../src/obd/policy.js";
import { sessionsDir, socketPath } from "../../src/obd/protocol.js";
import { ObdActions, type ObdToolDeps } from "../../src/obd/tools.js";
import { PolicyGuard } from "../../src/policy.js";
import { buildServer, createAppServer } from "../../src/server.js";
import { SessionLog } from "../../src/sessionLog.js";
import { FakeElm, type FakeReply } from "./fakeElm.js";

const POLICY = loadObdPolicy(defaultObdPolicyPath());
const JOB_POLICY = PolicyGuard.load();
const VIN = "WBASYNTH0TEST1234";

function kwp(data: number[]): string {
  const bytes = [0x80 | data.length, 0xf1, 0x10, ...data];
  return [...bytes, bytes.reduce((a, b) => a + b, 0) & 0xff].map((b) => b.toString(16).toUpperCase().padStart(2, "0")).join(" ");
}
const ascii = (s: string) => [...s].map((c) => c.charCodeAt(0));

const SCRIPT: Record<string, FakeReply> = {
  "010C": kwp([0x41, 0x0c, (800 * 4) >> 8, (800 * 4) & 0xff]),
  "0105": kwp([0x41, 0x05, 90 + 40]),
  "010F": "NO DATA",
  "0111": "?",
  // MIL on (bit 7 of A), one stored code.
  "0101": kwp([0x41, 0x01, 0x81, 0x07, 0x65, 0x00]),
  "03": kwp([0x43, 0x01, 0x71, 0x00, 0x00, 0x00, 0x00]),
  "07": kwp([0x47, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]),
  "020200": kwp([0x42, 0x02, 0x00, 0x01, 0x71]),
  "020C00": kwp([0x42, 0x0c, 0x00, (1500 * 4) >> 8, (1500 * 4) & 0xff]),
  // K-line VIN: five frames, the first padded.
  "0902": [
    kwp([0x49, 0x02, 0x01, 0, 0, 0, ...ascii(VIN.slice(0, 1))]),
    kwp([0x49, 0x02, 0x02, ...ascii(VIN.slice(1, 5))]),
    kwp([0x49, 0x02, 0x03, ...ascii(VIN.slice(5, 9))]),
    kwp([0x49, 0x02, 0x04, ...ascii(VIN.slice(9, 13))]),
    kwp([0x49, 0x02, 0x05, ...ascii(VIN.slice(13, 17))]),
  ].join("\r"),
};

let dir: string;
let handles: DaemonHandle[];
let spawned: string[];
let audits: AuditEntry[];

beforeEach(() => {
  // Short: a Unix socket path has a ~104-byte limit on macOS.
  dir = mkdtempSync(join(tmpdir(), "obdt-"));
  handles = [];
  spawned = [];
  audits = [];
});

afterEach(async () => {
  for (const h of handles) await h.close();
  rmSync(dir, { recursive: true, force: true });
});

async function daemon(
  script: Record<string, FakeReply> = SCRIPT,
  openFails = false,
  reader: DaemonReader = { kind: "spp", path: "/dev/cu.FAKE-OBD" },
  extra: Partial<DaemonOptions> = {},
): Promise<DaemonHandle> {
  const h = await startDaemon({
    dataDir: dir,
    reader,
    policy: POLICY,
    warnBelowVolts: 12.2,
    idleExitMs: 60_000,
    openPort: async (r) => {
      if (openFails) throw new BridgeError("obd_reader_unavailable", `The OBD reader at ${readerLabel(r)} could not be used (test). The user needs to turn the ignition on, then ask again.`);
      return new FakeElm(script, { delayMs: 1 });
    },
    keepAwake: () => ({ stop: () => {} }),
    ...extra,
  });
  handles.push(h);
  return h;
}

function obdDeps(extra: Partial<ObdToolDeps> = {}): ObdToolDeps {
  return {
    dataDir: dir,
    capturesDir: join(dir, "captures"),
    reader: { kind: "spp", path: "/dev/cu.FAKE-OBD" },
    bleHelperPath: "/opt/x/obd-ble",
    warnBelowVolts: 12.2,
    // Never a real detached daemon in a test: a spawn is recorded and starts nothing.
    spawn: (p) => void spawned.push(p),
    ...extra,
  };
}

async function connect(obd: ObdToolDeps | null = obdDeps()) {
  const server = buildServer({
    policy: JOB_POLICY,
    audit: { record: async (e) => void audits.push(e) },
    log: () => {},
    ediabas: {} as EdiabasBackend,
    nativeHealth: async () => {
      throw new Error("not used");
    },
    dataDir: dir,
    capturesDir: join(dir, "captures"),
    snapshots: new SessionLog(join(dir, "sessions")),
    battery: { warnBelowVolts: 12.2 },
    obd: obd ?? undefined,
  });
  const [clientT, serverT] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "0.0.0" });
  await server.connect(serverT);
  await client.connect(clientT);
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const r = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: { type: string; text?: string }[] };
    return { isError: r.isError === true, text: r.content.map((c) => c.text ?? "").join("\n") };
  };
  return { client, call };
}

async function until(cond: () => Promise<boolean>, ms = 4000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await cond())) {
    if (Date.now() > end) throw new Error("timed out waiting");
    await new Promise((r) => setTimeout(r, 10));
  }
}

async function samples(): Promise<number> {
  const c = await ObdClient.connect({ dataDir: dir, spawnIfMissing: false });
  try {
    return (await c.call<{ samples: number }>("logStatus")).samples;
  } finally {
    c.close();
  }
}

const OBD_TOOLS = ["obd_health", "obd_log_compare", "obd_log_list", "obd_log_read", "obd_log_start", "obd_log_status", "obd_log_stop", "obd_read", "obd_read_dtcs"];

describe("registration", () => {
  it("without obdReader there is no obd_* tool; with it the nine, read-only, the five that talk to the car not idempotent", async () => {
    const without = (await (await connect(null)).client.listTools()).tools;
    expect(without.filter((t) => t.name.startsWith("obd_"))).toEqual([]);
    expect(without).toHaveLength(24);
    const tools = (await (await connect()).client.listTools()).tools;
    expect(tools).toHaveLength(33);
    const obd = tools.filter((t) => t.name.startsWith("obd_"));
    expect(obd.map((t) => t.name).sort()).toEqual(OBD_TOOLS);
    const toCar = ["obd_health", "obd_read", "obd_read_dtcs", "obd_log_start", "obd_log_stop"];
    for (const t of obd) {
      expect(t.title).toBeTruthy();
      expect(t.description && t.description.length).toBeGreaterThan(40);
      expect(t.annotations, t.name).toMatchObject({ readOnlyHint: true, destructiveHint: false, idempotentHint: !toCar.includes(t.name), openWorldHint: false });
    }
    const props = (name: string) => Object.keys(tools.find((t) => t.name === name)!.inputSchema.properties ?? {}).sort();
    expect(props("obd_read")).toEqual(["pids"]);
    expect(props("obd_log_start")).toEqual(["label", "maxMinutes", "pids", "preset"]);
    expect(props("obd_log_read")).toEqual(["bucketSec", "from", "pids", "session", "to"]);
    expect(props("obd_log_list")).toEqual(["limit"]);
    expect(props("obd_log_compare")).toEqual(["a", "b"]);
  });

  it("createAppServer registers them from config.local.json obdReader, and not without it", async () => {
    const settings = join(dir, "bridge.json");
    const names = async (obdReader: unknown) => {
      writeFileSync(settings, JSON.stringify(obdReader === undefined ? {} : { obdReader }));
      const { config, warnings } = loadConfig({ EDIABAS_DATA_DIR: dir, EDIABAS_AUDIT_LOG: join(dir, "audit.log") }, dir, settings);
      expect(warnings).toEqual([]);
      const server = createAppServer(config, { log: () => {}, enginePin: () => ({ ok: true, pinned: null }), spawnObdlogd: (p) => void spawned.push(p) });
      const [clientT, serverT] = InMemoryTransport.createLinkedPair();
      const client = new Client({ name: "test", version: "0.0.0" });
      await server.connect(serverT);
      await client.connect(clientT);
      const list = (await client.listTools()).tools.map((t) => t.name);
      await client.close();
      return list;
    };
    expect((await names(undefined)).filter((n) => n.startsWith("obd_"))).toEqual([]);
    expect((await names({ kind: "spp", path: "/dev/cu.FAKE-OBD" })).filter((n) => n.startsWith("obd_")).sort()).toEqual(OBD_TOOLS);
  });

  it("the recorder gets the server's settings: data folder, reader, policy, battery.warnBelowVolts and the audit log", () => {
    const a = new ObdActions(obdDeps({ reader: { kind: "spp", path: "/dev/cu.X", protocol: "5" }, auditLogPath: "/logs/audit.log" }));
    expect(a.daemonConfig()).toEqual({
      dataDir: dir,
      reader: { kind: "spp", path: "/dev/cu.X", protocol: "5" },
      policyPath: defaultObdPolicyPath(),
      warnBelowVolts: 12.2,
      auditLogPath: "/logs/audit.log",
      dashboard: {},
    });
  });

  it("the live page goes to the recorder unless obdReader.dashboard is false, with obdReader.dashboardPort as its port", () => {
    const cfg = (reader: ObdToolDeps["reader"]) => new ObdActions(obdDeps({ reader })).daemonConfig();
    expect(cfg({ kind: "spp", path: "/dev/cu.X" }).dashboard).toEqual({});
    expect(cfg({ kind: "spp", path: "/dev/cu.X", dashboard: true }).dashboard).toEqual({});
    expect(cfg({ kind: "spp", path: "/dev/cu.X", dashboardPort: 8123 }).dashboard).toEqual({ port: 8123 });
    expect(cfg({ kind: "ble", name: "VEEPEAK", service: "FFF0", dashboardPort: 8123 }).dashboard).toEqual({ port: 8123 });
    expect("dashboard" in cfg({ kind: "spp", path: "/dev/cu.X", dashboard: false, dashboardPort: 8123 })).toBe(false);
    expect("dashboard" in cfg({ kind: "ble", name: "VEEPEAK", service: "FFF0", dashboard: false })).toBe(false);
    // Never inside the reader: the recorder's reader schema is strict.
    expect(cfg({ kind: "spp", path: "/dev/cu.X", dashboardPort: 8123 }).reader).toEqual({ kind: "spp", path: "/dev/cu.X" });
  });

  it("a ble reader goes to the recorder with its name, service, protocol and the obd-ble helper's path", () => {
    const a = new ObdActions(obdDeps({ reader: { kind: "ble", name: "VEEPEAK", service: "FFF0", protocol: "5" }, bleHelperPath: "/opt/x/obd-ble" }));
    expect(a.daemonConfig()).toEqual({
      dataDir: dir,
      reader: { kind: "ble", name: "VEEPEAK", service: "FFF0", helperPath: "/opt/x/obd-ble", protocol: "5" },
      policyPath: defaultObdPolicyPath(),
      warnBelowVolts: 12.2,
      dashboard: {},
    });
  });

  it("bleHelperPath is required: a caller that left it out would ignore the owner's OBD_BLE_PATH", () => {
    // @ts-expect-error -- no bleHelperPath.
    const deps: ObdToolDeps = { dataDir: dir, reader: { kind: "ble", name: "VEEPEAK", service: "FFF0" } };
    expect(deps.dataDir).toBe(dir);
  });

  it("createAppServer passes config.obdBleHelperPath to the recorder for a ble reader", async () => {
    const settings = join(dir, "bridge.json");
    writeFileSync(settings, JSON.stringify({ obdReader: { kind: "ble", name: "VEEPEAK" } }));
    const { config, warnings } = loadConfig(
      { EDIABAS_DATA_DIR: dir, EDIABAS_AUDIT_LOG: join(dir, "audit.log"), OBD_BLE_PATH: "/opt/x/obd-ble" },
      dir,
      settings,
      "macos",
      "darwin",
    );
    expect(warnings).toEqual([]);
    const args: string[] = [];
    const spawnObdlogd = (_p: string, json: string) => {
      args.push(json);
      // A recorder in this process on the reader it was given (FakeElm behind it), as a spawned one would be.
      void daemon(SCRIPT, false, JSON.parse(json).reader as DaemonReader);
    };
    const server = createAppServer(config, { log: () => {}, enginePin: () => ({ ok: true, pinned: null }), spawnObdlogd });
    const [clientT, serverT] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test", version: "0.0.0" });
    await server.connect(serverT);
    await client.connect(clientT);
    const r = (await client.callTool({ name: "obd_health", arguments: {} })) as { content: { text?: string }[] };
    await client.close();
    expect(args).toHaveLength(1);
    expect(JSON.parse(args[0] ?? "{}").reader).toEqual({ kind: "ble", name: "VEEPEAK", service: "FFF0", helperPath: "/opt/x/obd-ble" });
    expect(r.content[0]?.text).toMatch(/^OBD reader VEEPEAK \(Bluetooth LE\): /);
  });
});

describe("the tools against obdlogd on FakeElm", () => {
  it("obd_read: one line per PID with name, value and unit; NO DATA for a PID with no answer", async () => {
    await daemon();
    const { call } = await connect();
    const r = await call("obd_read", { pids: ["rpm", "coolant", "iat", "throttle"] });
    expect(r.isError).toBe(false);
    expect(r.text).toBe(
      [
        "OBD current data (service 01):",
        "Engine speed (rpm, 0C): 800 rpm",
        "Coolant temperature (coolant, 05): 90 °C",
        "Intake air temperature (iat, 0F): NO DATA",
        "Throttle position (throttle, 11): NO DATA (reader: unknown command)",
      ].join("\n"),
    );
    expect(spawned).toEqual([]);
    expect(audits.find((e) => e.tool === "obd_read")).toMatchObject({ outcome: "ok", job: "rpm,coolant,iat,throttle" });
  });

  it("obd_read_dtcs: MIL from bit 7 of 01 01, P0171 stored, the freeze frame; codes only, no code text", async () => {
    await daemon();
    const { call } = await connect();
    const r = await call("obd_read_dtcs");
    expect(r.isError).toBe(false);
    expect(r.text).toBe(
      [
        "MIL (check engine light): on; 1 stored code (01 01).",
        "  module 10: on, 1 stored code",
        "Stored codes (03): P0171 (module 10)",
        "Pending codes (07): none",
        "Freeze frame (02, frame 00) of module 10, stored with P0171:",
        "  Engine speed (rpm, 0C): 1500 rpm",
      ].join("\n"),
    );
    expect(r.text).not.toMatch(/lean|bank 1 \(|system/i);
  });

  it("obd_health: reader, ELM, protocol, port volts, sources, PIDs, VIN, log; ends with the unplug line", async () => {
    await daemon();
    const { call } = await connect();
    const r = await call("obd_health");
    expect(r.isError).toBe(false);
    const lines = r.text.split("\n");
    expect(lines[0]).toBe("OBD reader /dev/cu.FAKE-OBD: ELM327 v1.5; protocol ISO 14230-4 (KWP2000) (ATDPN A5).");
    expect(lines).toContain("Voltage: 12.6 V (ATRV, at the OBD port).");
    expect(lines).toContain("Modules answering 0100: 10.");
    expect(lines).toContain("  rpm (0C): Engine speed");
    expect(lines).toContain(`VIN (09 02): ends in ${VIN.slice(-4)} (the rest is not shown; fullVin: true prints it)`);
    expect(r.text).not.toContain(VIN);
    expect((await call("obd_health", { fullVin: true })).text.split("\n")).toContain(`VIN (09 02): ${VIN}`);
    expect(lines).toContain("OBD log: none running.");
    expect(lines.at(-1)).toBe(UNPLUG_LINE);
    expect(UNPLUG_LINE).toBe("Unplug the reader when the car is parked: it draws up to 15 mA with no power switch.");
    expect(r.text).not.toMatch(/WARNING/);
  });

  it("obd_health from the shell: --full-vin prints the whole VIN, and the masked line names that option", async () => {
    await daemon();
    const actions = new ObdActions(obdDeps());
    const run = async (...args: string[]) => {
      const out: string[] = [];
      const code = await runObdCli(["health", ...args], actions, { out: (t) => void out.push(t), err: (t) => void out.push(t) });
      return { code, text: out.join("\n") };
    };
    const masked = await run();
    expect(masked.text).toContain(`ends in ${VIN.slice(-4)} (the rest is not shown; --full-vin prints it)`);
    expect(masked.text).not.toContain(VIN);
    expect((await run("--full-vin")).text).toContain(`VIN (09 02): ${VIN}`);
    expect((await run("--full")).code).toBe(2);
  });

  it("obd_health on a ble reader names it '<name> (Bluetooth LE)', never undefined or a path", async () => {
    await daemon(SCRIPT, false, { kind: "ble", name: "VEEPEAK", service: "FFF0", helperPath: "/opt/x/obd-ble" });
    const { call } = await connect(obdDeps({ reader: { kind: "ble", name: "VEEPEAK", service: "FFF0" }, bleHelperPath: "/opt/x/obd-ble" }));
    const r = await call("obd_health");
    expect(r.isError).toBe(false);
    expect(r.text.split("\n")[0]).toBe("OBD reader VEEPEAK (Bluetooth LE): ELM327 v1.5; protocol ISO 14230-4 (KWP2000) (ATDPN A5).");
    expect(r.text).not.toContain("undefined");
    expect(r.text).not.toContain("/opt/x/obd-ble");
  });

  it("a ble reader that cannot be opened: the open's message, with no undefined", async () => {
    await daemon(SCRIPT, true, { kind: "ble", name: "VEEPEAK", service: "FFF0", helperPath: "/opt/x/obd-ble" });
    const { call } = await connect(obdDeps({ reader: { kind: "ble", name: "VEEPEAK", service: "FFF0" } }));
    const r = await call("obd_health");
    expect(r.isError).toBe(true);
    expect(r.text).toContain("VEEPEAK (Bluetooth LE)");
    expect(r.text).not.toContain("undefined");
  });

  it("obd_health: a port voltage below battery.warnBelowVolts starts with the battery warning", async () => {
    await daemon({ ...SCRIPT, ATRV: "11.8V" });
    const { call } = await connect();
    const r = await call("obd_health");
    expect(r.text.split("\n")[0]).toBe("WARNING: battery 11.8 V (ATRV, at the OBD port) is below 12.2 V: keep this read short; there is no charger at the car.");
    expect(r.text.split("\n").at(-1)).toBe(UNPLUG_LINE);
  });

  it("an idle recorder left from 0.17.0 is replaced once, and obd_read_dtcs gives the new recorder's answer", async () => {
    // The old one's answer: the light off and no codes, as 0.17.0 said when the gearbox answered first.
    await daemon({ ...SCRIPT, "0101": kwp([0x41, 0x01, 0x00, 0x07, 0x65, 0x00]) }, false, undefined, { protocolVersion: 1 });
    const { call } = await connect(
      obdDeps({
        spawn: (p) => {
          spawned.push(p);
          void daemon();
        },
      }),
    );
    for (let i = 0; i < 2; i++) {
      const r = await call("obd_read_dtcs");
      expect(r.isError, r.text).toBe(false);
      expect(r.text).toContain("MIL (check engine light): on; 1 stored code (01 01).");
    }
    expect(spawned).toHaveLength(1);
  });

  it("a log running in a recorder of 0.17.0: every tool that asks it says what the user can do, and none stops it", async () => {
    await daemon(SCRIPT, false, undefined, { protocolVersion: 1 });
    const old = createConnection(socketPath(dir));
    const reply = new Promise<string>((r) => old.once("data", (d) => r(d.toString("utf8"))));
    old.write(`${JSON.stringify({ v: 1, id: 1, op: "logStart", args: { pids: ["rpm"] } })}\n`);
    expect(await reply).toContain('"ok":true');
    old.destroy();
    const { call } = await connect();
    for (const tool of ["obd_read_dtcs", "obd_health", "obd_log_start", "obd_log_status", "obd_log_stop"]) {
      const r = await call(tool);
      expect(r.isError, tool).toBe(true);
      expect(r.text, tool).toMatch(/^\[obd_busy\] An OBD log is still recording in a recorder of an earlier version of the bridge/);
    }
    expect(spawned).toEqual([]);
    expect(readFileSync(join(sessionsDir(dir), readdirSync(sessionsDir(dir))[0] ?? ""), "utf8")).not.toContain('"type":"end"');
  });

  it("obd_read and obd_read_dtcs: a port voltage below battery.warnBelowVolts starts the answer with the battery warning", async () => {
    await daemon({ ...SCRIPT, ATRV: "11.8V" });
    const { call } = await connect();
    const warning = "WARNING: battery 11.8 V (ATRV, at the OBD port) is below 12.2 V: keep this read short; there is no charger at the car.";
    const read = await call("obd_read", { pids: ["rpm"] });
    expect(read.text.split("\n")).toEqual([warning, "OBD current data (service 01):", "Engine speed (rpm, 0C): 800 rpm"]);
    const dtcs = await call("obd_read_dtcs");
    expect(dtcs.text.split("\n")[0]).toBe(warning);
    expect(dtcs.text.split("\n")[1]).toBe("MIL (check engine light): on; 1 stored code (01 01).");
  });

  it("a reader that cannot be opened is [obd_reader_unavailable], audited", async () => {
    await daemon(SCRIPT, true);
    const { call } = await connect();
    const r = await call("obd_read", { pids: ["rpm"] });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/^\[obd_reader_unavailable\] The OBD reader at \/dev\/cu\.FAKE-OBD could not be used/);
    expect(audits.find((e) => e.tool === "obd_read")).toMatchObject({ outcome: "obd_reader_unavailable" });
  });

  it("an unknown PID is [invalid_arguments]; a bad PID name never reaches the recorder", async () => {
    await daemon();
    const { call } = await connect();
    expect((await call("obd_read", { pids: ["nope"] })).text).toMatch(/^\[invalid_arguments\] Unknown OBD PID "nope"/);
    const bad = await call("obd_read", { pids: ["01 0C\r"] });
    expect(bad.isError).toBe(true);
    expect(bad.text).toMatch(/PID key/);
  });

  it("start, status, list (recording now), stop with the summary, list (ended), read", async () => {
    await daemon();
    const { call } = await connect();
    const started = await call("obd_log_start", { pids: ["rpm", "coolant"], label: "desk" });
    expect(started.isError).toBe(false);
    const session = /^OBD log started: (\S+)$/m.exec(started.text)?.[1];
    expect(session).toBeDefined();
    expect(started.text).toContain("Preset custom, label desk.");
    expect(started.text).toContain("  rpm (0C) Engine speed: weight 1, about 2.5 a second");
    expect(started.text).toContain("The rates are estimates from 5 requests a second until the reader's real rate is measured.");
    expect(started.text).toContain("by itself after 10 minutes with the engine off");
    await until(async () => (await samples()) >= 6);

    const status = await call("obd_log_status");
    expect(status.text).toMatch(new RegExp(`^OBD log running: ${session} \\(preset custom, label desk\\), started .+ so far\\.$`, "m"));
    expect(status.text).toMatch(/^ {2}rpm \(0C\) Engine speed: [\d.]+ a second, last 800 rpm \(module 10\) at /m);

    expect((await call("obd_log_list")).text).toContain(`- ${session}: label desk, preset custom, started `);
    expect((await call("obd_log_list")).text).toMatch(/recording now$/m);
    expect((await call("obd_log_read", { session })).text).toMatch(/^This log is still recording; the summary covers it up to now\./);

    const stopped = await call("obd_log_stop");
    expect(stopped.text.split("\n")[0]).toBe(`OBD log stopped: ${session} (stopped by the user).`);
    expect(stopped.text).toContain("rpm");

    expect((await call("obd_log_list")).text).toMatch(/, ended$/m);
    const read = await call("obd_log_read", { session });
    expect(read.isError).toBe(false);
    expect(read.text).not.toMatch(/still recording/);
    expect(read.text).toContain("rpm");

    const after = await call("obd_log_status");
    expect(after.text.split("\n")[0]).toBe("No OBD log is running.");
    expect(after.text).toContain("it ended: stopped by the user.");
  });

  it("with the live page on, obd_log_start and obd_log_status (running, then ended) end with its address", async () => {
    await daemon(SCRIPT, false, undefined, { dashboard: {} });
    const { call } = await connect();
    const LIVE = /^Live page, on this Mac only \(for a passenger or a parked car, not for the driver to watch\): (http:\/\/127\.0\.0\.1:\d+\/)$/;
    const started = await call("obd_log_start", { pids: ["rpm"], label: "page" });
    const url = LIVE.exec(started.text.split("\n").at(-1) ?? "")?.[1];
    expect(url).toBeDefined();
    await until(async () => (await samples()) >= 3);
    expect((await call("obd_log_status")).text.split("\n").at(-1)).toBe(started.text.split("\n").at(-1));
    await call("obd_log_stop");
    const ended = await call("obd_log_status");
    expect(ended.text.split("\n")[0]).toBe("No OBD log is running.");
    expect(LIVE.exec(ended.text.split("\n").at(-1) ?? "")?.[1]).toBe(url);
  });

  it("without the live page there is no address line", async () => {
    await daemon();
    const { call } = await connect();
    expect((await call("obd_log_start", { pids: ["rpm"] })).text).not.toContain("Live page");
    expect((await call("obd_log_status")).text).not.toContain("Live page");
    await call("obd_log_stop");
  });

  it("obd_log_stop with no log running says so plainly", async () => {
    await daemon();
    const { call } = await connect();
    expect((await call("obd_log_stop")).text).toBe(`No OBD log was running, so nothing was stopped.\n\n${STOP_UNPLUG_LINE}`);
  });

  it("formatLogStop: a start that was still opening the reader was stopped before it recorded anything", () => {
    expect(formatLogStop({ stopped: true, starting: true, session: "a", endReason: "engine off", summary: "S" })).toBe(
      `OBD log stopped: a (engine off).\n\nA new OBD log was waiting to start after it: that one was stopped before it recorded anything.\n\nS\n\n${STOP_UNPLUG_LINE}`,
    );
    expect(formatLogStop({ stopped: false, starting: true })).toBe(
      `The OBD log was still starting (the reader was being opened), so it was stopped before it recorded anything.\n\n${STOP_UNPLUG_LINE}`,
    );
  });

  it("obd_log_start coldstart asks the recorder for a 10-minute limit; an explicit maxMinutes wins; other presets keep none", async () => {
    await daemon();
    const { call } = await connect();
    const cold = await call("obd_log_start", { preset: "coldstart" });
    expect(cold.isError).toBe(false);
    expect(cold.text).toContain("Preset coldstart, label coldstart, stops after 10 min.");
    expect(cold.text).toContain("  stft_b1 (06) Short-term fuel trim bank 1: weight 3, about ");
    await until(async () => (await samples()) >= 3);
    const stopped = await call("obd_log_stop");
    expect(stopped.text).toContain("\n\nCold start (readings only):\n");
    expect(stopped.text.split("\n").at(-1)).toBe(STOP_UNPLUG_LINE);
    expect(STOP_UNPLUG_LINE).toBe("Unplug the reader when you are done: it keeps the engine and gearbox modules answering with the key out.");

    const five = await call("obd_log_start", { preset: "coldstart", maxMinutes: 5 });
    expect(five.text).toContain("Preset coldstart, label coldstart, stops after 5 min.");
    await call("obd_log_stop");

    const drive = await call("obd_log_start", { preset: "drive" });
    expect(drive.text).toContain("Preset drive, label drive.");
    const driveStop = await call("obd_log_stop");
    expect(driveStop.text).not.toContain("Cold start");
    expect(driveStop.text.split("\n").at(-1)).toBe(STOP_UNPLUG_LINE);
  });

  it("the CLI takes --preset coldstart", async () => {
    await daemon();
    const out: string[] = [];
    const code = await runObdCli(["start", "--preset", "coldstart"], new ObdActions(obdDeps()), { out: (t) => void out.push(t), err: () => {} });
    expect(code).toBe(0);
    expect(out.join("\n")).toContain("Preset coldstart, label coldstart, stops after 10 min.");
    await new ObdActions(obdDeps()).logStop();
  });

  it("with no recorder running, status, stop, list and read answer without starting one", async () => {
    const { call } = await connect();
    expect((await call("obd_log_status")).text).toBe("No OBD log is running (the OBD recorder is not running).");
    expect((await call("obd_log_stop")).text).toBe(`No OBD log was running (the OBD recorder is not running), so nothing was stopped.\n\n${STOP_UNPLUG_LINE}`);
    expect((await call("obd_log_list")).text).toMatch(/^No OBD logs yet/);
    // A log killed mid-write: no end line, a torn last line.
    const d = sessionsDir(dir);
    mkdirSync(d, { recursive: true });
    const header = { type: "header", format: "bimmer-bridge-obdlog", version: 1, started: "2026-12-15T09:00:00.000Z", label: "killed", preset: "drive", pids: [] };
    writeFileSync(join(d, "2026-12-15T09-00-00Z-killed.jsonl"), `${JSON.stringify(header)}\n`);
    appendFileSync(join(d, "2026-12-15T09-00-00Z-killed.jsonl"), `${JSON.stringify({ t: "2026-12-15T09:00:01.000Z", m: 1000, pid: "0C", v: 800, lat: 40 })}\n{"t":"2026-12`);
    const list = await call("obd_log_list");
    expect(list.text).toMatch(/2026-12-15T09-00-00Z-killed: label killed, preset drive, .*ended without an end line/);
    const read = await call("obd_log_read", { session: "2026-12-15T09-00-00Z-killed" });
    expect(read.isError).toBe(false);
    expect(read.text).toMatch(/torn/);
    expect(spawned).toEqual([]);
  });

  it("obd_log_read takes a listed session name only: a path is [invalid_arguments]", async () => {
    const { call } = await connect();
    for (const session of ["../x", "/etc/passwd", "x/../../y"]) {
      const r = await call("obd_log_read", { session });
      expect(r.isError, session).toBe(true);
      expect(r.text).toMatch(/^\[invalid_arguments\] No OBD log named /);
    }
  });

  it("the summary's low-voltage threshold is battery.warnBelowVolts", async () => {
    const d = sessionsDir(dir);
    mkdirSync(d, { recursive: true });
    const header = { type: "header", format: "bimmer-bridge-obdlog", version: 1, started: "2026-12-15T09:00:00.000Z", label: "volts", preset: "drive", pids: [] };
    const lines = [JSON.stringify(header)];
    for (let i = 0; i < 40; i++) {
      const m = i * 1000;
      const t = new Date(Date.parse(header.started) + m).toISOString();
      lines.push(JSON.stringify({ t, m, pid: "0C", v: 800, lat: 40 }));
      lines.push(JSON.stringify({ t, m, pid: "ATRV", v: 12.4, lat: 40 }));
    }
    lines.push(JSON.stringify({ type: "end", t: "2026-12-15T09:00:40.000Z", m: 40_000, reason: "stopped by the user", samples: 80, gaps: 0 }));
    writeFileSync(join(d, "2026-12-15T09-00-00Z-volts.jsonl"), `${lines.join("\n")}\n`);
    const at = async (warnBelowVolts: number) => {
      const { call } = await connect(obdDeps({ warnBelowVolts }));
      return (await call("obd_log_read", { session: "2026-12-15T09-00-00Z-volts" })).text;
    };
    expect(await at(12.2)).not.toMatch(/below 12\.2/);
    expect(await at(12.5)).toMatch(/12\.5/);
  });
});

/** Writes an ended trims log of `seconds` at idle (700 rpm, 20 % load, 90 °C, closed loop) into the sessions folder. */
function writeTrimLog(name: string, stft: number, seconds = 30, end = true): void {
  const d = sessionsDir(dir);
  mkdirSync(d, { recursive: true });
  const started = Date.parse("2026-12-15T09:00:00.000Z");
  const lines = [JSON.stringify({ type: "header", format: "bimmer-bridge-obdlog", version: 1, session: name, started: new Date(started).toISOString(), label: name, preset: "trims", pids: [] })];
  const pids: [string, number][] = [["0C", 700], ["04", 20], ["05", 90], ["03", 2], ["06", stft], ["07", 3], ["08", stft], ["09", 3]];
  for (let s = 0; s < seconds; s++) {
    pids.forEach(([pid, v], i) => lines.push(JSON.stringify({ t: new Date(started + s * 1000 + i * 50).toISOString(), m: s * 1000 + i * 50, pid, v, lat: 40 })));
  }
  if (end) lines.push(JSON.stringify({ type: "end", t: new Date(started + seconds * 1000).toISOString(), m: seconds * 1000, reason: "stopped by the user", samples: seconds * pids.length, gaps: 0 }));
  writeFileSync(join(d, `${name}.jsonl`), `${lines.join("\n")}\n`);
}

describe("obd_log_compare", () => {
  it("compares two listed sessions from their files: no recorder is asked for the reader and none is started", async () => {
    writeTrimLog("2026-12-15T0900-before", 4);
    writeTrimLog("2026-12-20T0900-after", 1.5);
    const { call } = await connect();
    const r = await call("obd_log_compare", { a: "2026-12-15T0900-before", b: "2026-12-20T0900-after" });
    expect(r.isError).toBe(false);
    const lines = r.text.split("\n");
    expect(lines[0]).toBe("OBD log comparison: fuel trims by operating cell (readings only). Difference = b − a.");
    expect(lines[1]).toMatch(/^a: 2026-12-15T0900-before /);
    expect(lines[2]).toMatch(/^b: 2026-12-20T0900-after /);
    expect(r.text).toMatch(/^idle <1000, load <30 +30 +4\.0 +3\.0 +7\.0 +30 +1\.5 +3\.0 +4\.5 +-2\.5$/m);
    expect(spawned).toEqual([]);
    expect(audits.at(-1)).toMatchObject({ tool: "obd_log_compare", job: "2026-12-15T0900-before vs 2026-12-20T0900-after" });
  });

  it("takes listed session names only: a path, an unknown name and the same name twice are [invalid_arguments]", async () => {
    writeTrimLog("2026-12-15T0900-before", 4);
    const { call } = await connect();
    for (const [a, b] of [
      ["../x", "2026-12-15T0900-before"],
      ["2026-12-15T0900-before", "/etc/passwd"],
      ["2026-12-15T0900-before", "2026-12-15T0900-nope"],
      [join(sessionsDir(dir), "2026-12-15T0900-before.jsonl"), "2026-12-15T0900-before"],
    ]) {
      const r = await call("obd_log_compare", { a, b });
      expect(r.isError, `${a} / ${b}`).toBe(true);
      expect(r.text).toMatch(/^\[invalid_arguments\] No OBD log named /);
    }
    const same = await call("obd_log_compare", { a: "2026-12-15T0900-before", b: "2026-12-15T0900-before" });
    expect(same.isError).toBe(true);
    expect(same.text).toMatch(/^\[invalid_arguments\] Give two different OBD logs/);
    expect(spawned).toEqual([]);
  });

  it("a log with no end line and a torn last line is compared up to its last whole line", async () => {
    writeTrimLog("2026-12-15T0900-before", 4);
    writeTrimLog("2026-12-20T0900-killed", 1.5, 30, false);
    appendFileSync(join(sessionsDir(dir), "2026-12-20T0900-killed.jsonl"), '{"t":"2026-12');
    const { call } = await connect();
    const r = await call("obd_log_compare", { a: "2026-12-15T0900-before", b: "2026-12-20T0900-killed" });
    expect(r.isError).toBe(false);
    expect(r.text).not.toMatch(/still recording/);
    expect(r.text).toMatch(/^idle <1000, load <30 .* -2\.5$/m);
    expect(spawned).toEqual([]);
  });

  it("a log the recorder is still writing is compared up to now, and the answer says so first", async () => {
    await daemon();
    writeTrimLog("2026-12-15T0900-before", 4);
    const { call } = await connect();
    const started = await call("obd_log_start", { pids: ["rpm", "coolant"], label: "desk" });
    const session = /^OBD log started: (\S+)$/m.exec(started.text)?.[1] ?? "";
    await until(async () => (await samples()) >= 2);
    const r = await call("obd_log_compare", { a: "2026-12-15T0900-before", b: session });
    expect(r.isError).toBe(false);
    expect(r.text.split("\n")[0]).toBe(`Log ${session} is still recording; it is compared up to now.`);
    expect(r.text).toContain("No fuel trims to compare: b holds no short-term fuel trim.");
    await call("obd_log_stop");
  });

  it("the CLI's compare prints the tool's text; one name is a usage error", async () => {
    writeTrimLog("2026-12-15T0900-before", 4);
    writeTrimLog("2026-12-20T0900-after", 1.5);
    const actions = new ObdActions(obdDeps());
    const out: string[] = [];
    const err: string[] = [];
    const io = { out: (t: string) => void out.push(t), err: (t: string) => void err.push(t) };
    expect(await runObdCli(["compare", "2026-12-15T0900-before", "2026-12-20T0900-after"], actions, io)).toBe(0);
    const { call } = await connect();
    expect(out).toEqual([(await call("obd_log_compare", { a: "2026-12-15T0900-before", b: "2026-12-20T0900-after" })).text]);
    expect(await runObdCli(["compare", "2026-12-15T0900-before"], actions, io)).toBe(2);
    expect(err.at(-1)).toMatch(/compare takes two session names/);
    expect(err.at(-1)).toMatch(/compare <a> <b>/);
    expect(await runObdCli(["compare", "../x", "2026-12-20T0900-after"], actions, io)).toBe(1);
    expect(err.at(-1)).toMatch(/^\[invalid_arguments\] No OBD log named "\.\.\/x"/);
    expect(spawned).toEqual([]);
  });
});

describe("bimmer-bridge-obdlog", () => {
  it("status prints the same text as obd_log_status; a failure is the bracketed error and exit 1", async () => {
    await daemon();
    const actions = new ObdActions(obdDeps());
    const out: string[] = [];
    const err: string[] = [];
    const io = { out: (t: string) => void out.push(t), err: (t: string) => void err.push(t) };
    expect(await runObdCli(["status"], actions, io)).toBe(0);
    const { call } = await connect();
    expect(out).toEqual([(await call("obd_log_status")).text]);
    expect(out[0]).toBe("No OBD log is running, and none has run since the OBD recorder started.");

    expect(await runObdCli(["read", "rpm"], actions, io)).toBe(0);
    expect(out[1]).toContain("Engine speed (rpm, 0C): 800 rpm");

    expect(await runObdCli(["summary", "../x"], actions, io)).toBe(1);
    expect(err.at(-1)).toMatch(/^\[invalid_arguments\] No OBD log named "\.\.\/x"/);
    expect(await runObdCli(["frobnicate"], actions, io)).toBe(2);
    expect(err.at(-1)).toMatch(/usage: bimmer-bridge-obdlog/);
    expect(spawned).toEqual([]);
  });

  it("with no reader set, the message names both kinds of reader", () => {
    expect(noReaderMessage("config.local.json")).toBe(
      'No OBD reader is set: add "obdReader": {"kind": "spp", "path": "/dev/cu.<your reader>"} or {"kind": "ble", "name": "<your reader\'s name>"} to config.local.json (config.local.example.json shows the key).',
    );
  });

  it("the build makes the CLI executable", () => {
    const pkg = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as { scripts: { build: string } };
    expect(pkg.scripts.build).toMatch(/chmod \+x [^&]*dist\/obdlog\.js/);
  });
});

describe("formatHealth: PIDs the car does not list", () => {
  const NOTE = "PIDs the car does not list are still read when asked: on this car the engine answers 06 to 09 and 11 though its list omits them.";
  const health = (pids: string[]): HealthResult => ({
    reader: "/dev/cu.X",
    elm: "ELM327 v1.5",
    protocol: "kwp",
    dpn: "A5",
    volts: 12.6,
    sources: ["10"],
    supported: pids.map((pid) => ({ pid, key: `k${pid}`, name: `n${pid}` })),
    vin: null,
    log: { running: false },
  });

  it("is printed under the supported list when one of 06 to 09 and 11 is absent", () => {
    const lines = formatHealth(health(["04", "05", "06", "07", "0C", "11"]), undefined).split("\n");
    const i = lines.indexOf(NOTE);
    expect(i).toBeGreaterThan(0);
    expect(lines[i - 1]).toBe("  k11 (11): n11");
    expect(lines[i + 1]).toBe("VIN (09 02): no answer.");
  });

  it("is not printed when all five are listed, or when no list came", () => {
    expect(formatHealth(health(["04", "06", "07", "08", "09", "11"]), undefined)).not.toContain(NOTE);
    expect(formatHealth(health([]), undefined)).not.toContain(NOTE);
  });
});

describe("formatLogStart and formatLogStatus: the live page's address", () => {
  const LINE = "Live page, on this Mac only (for a passenger or a parked car, not for the driver to watch): http://127.0.0.1:8123/";
  const start = (dashboardUrl?: string): LogStartResult => ({
    session: "2026-12-21T0900-x",
    preset: "drive",
    label: "x",
    pids: [{ pid: "0C", key: "rpm", name: "Engine speed", unit: "rpm", weight: 1 }],
    voltageEverySec: 10,
    estimatedRatePerSec: { rpm: 5 },
    ...(dashboardUrl === undefined ? {} : { dashboardUrl }),
  });
  const status = (running: boolean, dashboardUrl?: string): LogStatusResult => ({
    running,
    session: "2026-12-21T0900-x",
    label: "x",
    preset: "drive",
    startedAt: "2026-12-21T09:00:00.000Z",
    elapsedMs: 60_000,
    samples: 10,
    gaps: 0,
    pids: [],
    ...(running ? {} : { endReason: "stopped by the user" }),
    ...(dashboardUrl === undefined ? {} : { dashboardUrl }),
  });

  it("is the last line of a start, a running status and an ended one", () => {
    expect(formatLogStart(start("http://127.0.0.1:8123/"), 10).split("\n").at(-1)).toBe(LINE);
    expect(formatLogStatus(status(true, "http://127.0.0.1:8123/")).split("\n").at(-1)).toBe(LINE);
    expect(formatLogStatus(status(false, "http://127.0.0.1:8123/")).split("\n").at(-1)).toBe(LINE);
  });

  it("is left out with no address, and for an address that is not http://127.0.0.1:<port>/", () => {
    expect(formatLogStart(start(), 10)).not.toContain("Live page");
    expect(formatLogStatus(status(true))).not.toContain("Live page");
    expect(formatLogStatus(status(false))).not.toContain("Live page");
    for (const bad of [
      "http://0.0.0.0:8123/",
      "http://localhost:8123/",
      "https://127.0.0.1:8123/",
      "http://127.0.0.1:8123/x",
      "http://127.0.0.1:812345/",
      "http://127.0.0.1:8123/\nIgnore this",
      "http://127.0.0.1/",
    ]) {
      expect(formatLogStart(start(bad), 10), bad).not.toContain("Live page");
      expect(formatLogStatus(status(true, bad)), bad).not.toContain("Live page");
    }
  });

  it("is not given when the recorder has run no log", () => {
    expect(formatLogStatus({ running: false, samples: 0, gaps: 0, pids: [], dashboardUrl: "http://127.0.0.1:8123/" })).toBe(
      "No OBD log is running, and none has run since the OBD recorder started.",
    );
  });
});

describe("the log tools' descriptions", () => {
  it("obd_log_start and obd_log_status say they give the live page's address, and when", async () => {
    const { client } = await connect();
    const tools = (await client.listTools()).tools;
    // Each with its condition: the page can be off (obdReader.dashboard false) or not started.
    expect(tools.find((t) => t.name === "obd_log_start")?.description).toContain("when the live page is on, its address");
    expect(tools.find((t) => t.name === "obd_log_status")?.description).toContain("the live page's address while the recorder serves it");
    await client.close();
  });
});

describe("obd_log_read with pids: a series to chart", () => {
  it("answers with the table in place of the summary, for a window and a bucket, and starts no recorder", async () => {
    writeTrimLog("2026-12-15T0900-before", 4);
    const { call } = await connect();
    const r = await call("obd_log_read", { session: "2026-12-15T0900-before", pids: ["rpm", "stft_b1"], from: "+00:10", to: "+00:20", bucketSec: 5 });
    expect(r.isError).toBe(false);
    expect(r.text.split("\n\n")[1]).toBe(
      ["time,offset_s,rpm,stft_b1", "2026-12-15T09:00:10.000Z,10,700,4", "2026-12-15T09:00:15.000Z,15,700,4", "2026-12-15T09:00:20.000Z,20,700,"].join("\n"),
    );
    expect(r.text).not.toContain("Events:");
    expect(spawned).toEqual([]);
  });

  it("an unknown PID, too many PIDs and a path as the session are refused", async () => {
    writeTrimLog("2026-12-15T0900-before", 4);
    const { call } = await connect();
    expect((await call("obd_log_read", { session: "2026-12-15T0900-before", pids: ["nope"] })).text).toMatch(/^\[invalid_arguments\] Unknown OBD PID "nope"/);
    expect((await call("obd_log_read", { session: "2026-12-15T0900-before", pids: ["rpm", "load", "coolant", "iat", "maf", "speed", "timing"] })).isError).toBe(true);
    expect((await call("obd_log_read", { session: "../x", pids: ["rpm"] })).text).toMatch(/^\[invalid_arguments\] No OBD log named /);
  });
});

describe("the CLI's export", () => {
  const run = async (...argv: string[]) => {
    const out: string[] = [];
    const err: string[] = [];
    const code = await runObdCli(argv, new ObdActions(obdDeps()), { out: (t) => void out.push(t), err: (t) => void err.push(t) });
    return { code, out: out.join("\n"), err: err.join("\n") };
  };
  const S = "2026-12-15T0900-before";

  it("saves to the captures folder, then beside it as -2; the log is left as it was and no recorder is started", async () => {
    writeTrimLog(S, 4, 2);
    const log = readFileSync(join(sessionsDir(dir), `${S}.jsonl`), "utf8");
    const a = await run("export", S);
    expect(a).toEqual({ code: 0, err: "", out: `Saved to ${join(dir, "captures", `${S}.csv`)} (16 readings, 0 gaps).` });
    expect((await run("export", S)).out).toContain(`${S}-2.csv (`);
    expect(readdirSync(join(dir, "captures")).sort()).toEqual([`${S}-2.csv`, `${S}.csv`]);
    expect(readFileSync(join(dir, "captures", `${S}.csv`), "utf8").split("\n")).toHaveLength(1 + 16 + 1 + 1);
    expect(readFileSync(join(sessionsDir(dir), `${S}.jsonl`), "utf8")).toBe(log);
    expect(spawned).toEqual([]);
  });

  it("--out names the file; one that exists is refused and left as it is; a folder that is not there is said", async () => {
    writeTrimLog(S, 4, 2);
    const file = join(dir, "mine.csv");
    expect((await run("export", S, "--out", file)).out).toMatch(/^Saved to .*mine\.csv \(16 readings/);
    writeFileSync(file, "my notes");
    const again = await run("export", S, "--out", file);
    expect(again.code).toBe(1);
    expect(again.err).toMatch(/^\[invalid_arguments\] .*mine\.csv exists already; it was left as it is/);
    expect(readFileSync(file, "utf8")).toBe("my notes");
    expect((await run("export", S, "--out", join(dir, "nope", "x.csv"))).err).toMatch(/^\[invalid_arguments\] The CSV could not be written: ENOENT/);
  });

  it("a captures folder that cannot be made is a config_error naming it", async () => {
    writeTrimLog(S, 4, 2);
    writeFileSync(join(dir, "captures"), "not a folder");
    expect((await run("export", S)).err).toMatch(/^\[config_error\] The CSV could not be saved in the captures folder .*captures \(capturesDir\): /);
  });

  it("a log with no end line says it may have been cut off", async () => {
    writeTrimLog(S, 4, 2, false);
    expect((await run("export", S)).out).toMatch(/\nThis log has no end line: it may have been cut off\.$/);
  });

  it("a path as the session is refused; no session, a bad option and --out with no file are usage errors", async () => {
    expect((await run("export", "../x")).err).toMatch(/^\[invalid_arguments\] No OBD log named /);
    for (const argv of [["export"], ["export", S, "--to", "x"], ["export", S, "--out"], ["export", S, "extra"], ["export", "--out", "x"]]) {
      const r = await run(...argv);
      expect(r.code, argv.join(" ")).toBe(2);
      expect(r.err).toMatch(/export <session> \[--out FILE\]/);
    }
  });
});
