import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_EDIABASD_PATH, DEFAULT_LOCAL_CONFIG_PATH, DEFAULT_OBD_BLE_PATH, hostPathStyle, loadConfig, localConfigFile, voltageSourceErrors } from "../src/config.js";
import { PINNED_ENGINE_PATH } from "../src/enginePin.js";
import { PolicyGuard } from "../src/policy.js";
import { LAST_VM_RELEASE, vmSettingRefusal } from "../src/removed.js";

describe("loadConfig", () => {
  it("uses the documented defaults when nothing is set", () => {
    const { config, warnings } = loadConfig({}, "/Users/test");
    expect(config).toEqual({
      auditLogPath: "/Users/test/Library/Logs/ediabas-bridge/audit.log",
      historyPath: "/Users/test/Library/Application Support/ediabas-bridge/last-reads.json",
      dataDir: "/Users/test/Library/Application Support/ediabas-bridge",
      capturesDir: "/Users/test/Library/Application Support/ediabas-bridge/captures",
      ownerStore: true,
      odometerOffsets: {},
      battery: {},
      expectedSilent: [],
      pinNotes: {},
      voltageSources: [],
      backendError: undefined,
      ediabasdPath: DEFAULT_EDIABASD_PATH,
      ediabasdConfig: "/Users/test/.config/bimmer-bridge/config.json",
      preflight: "enforce",
      preflightExceptions: [],
      trendCodes: [],
      moduleLabels: {},
      settingsName: "config.local.json",
      optionChecks: [],
      obdBleHelperPath: DEFAULT_OBD_BLE_PATH,
    });
    expect(warnings).toEqual([]);
  });

  it("EDIABAS_BACKEND=native is accepted and changes nothing", () => {
    const { config, warnings } = loadConfig({ EDIABAS_BACKEND: "native" }, "/h");
    expect(config).toEqual(loadConfig({}, "/h").config);
    expect(warnings).toEqual([]);
  });

  describe("the engine's config is always named", () => {
    it("with no ediabasdConfig it is the engines' default: an absolute XDG_CONFIG_HOME, else ~/.config", () => {
      expect(loadConfig({ EDIABAS_BACKEND: "native" }, "/h").config.ediabasdConfig).toBe("/h/.config/bimmer-bridge/config.json");
      expect(loadConfig({ EDIABAS_BACKEND: "native", XDG_CONFIG_HOME: "/xdg" }, "/h").config.ediabasdConfig).toBe("/xdg/bimmer-bridge/config.json");
    });

    it("a relative or blank XDG_CONFIG_HOME is ignored, as the engines ignore it", () => {
      expect(loadConfig({ EDIABAS_BACKEND: "native", XDG_CONFIG_HOME: "conf" }, "/h").config.ediabasdConfig).toBe("/h/.config/bimmer-bridge/config.json");
      expect(loadConfig({ EDIABAS_BACKEND: "native", XDG_CONFIG_HOME: "" }, "/h").config.ediabasdConfig).toBe("/h/.config/bimmer-bridge/config.json");
    });

    it("with neither an absolute XDG_CONFIG_HOME nor an absolute home there is none (the engine reports its own error)", () => {
      expect(loadConfig({ EDIABAS_BACKEND: "native" }, "").config.ediabasdConfig).toBeUndefined();
    });
  });

  it("EDIABASD_PATH sets the engine's path", () => {
    expect(loadConfig({ EDIABASD_PATH: "~/bin/ediabasd" }, "/h").config.ediabasdPath).toBe("/h/bin/ediabasd");
  });

  it("the default engine is this checkout's Zig build, the one the engine pin guards", () => {
    expect(DEFAULT_EDIABASD_PATH).toBe(join(import.meta.dirname, "..", "..", "ediabasd", "zig-out", "bin", "ediabasd"));
    expect(DEFAULT_EDIABASD_PATH).toBe(PINNED_ENGINE_PATH);
    expect(loadConfig({}, "/h").config.ediabasdPath).toBe(DEFAULT_EDIABASD_PATH);
  });

  it("EDIABASD_DESCRIBE_PATH is retired: a warning, and nothing reads it", () => {
    const { config, warnings } = loadConfig({ EDIABAS_BACKEND: "native", EDIABASD_DESCRIBE_PATH: "/zig/ediabasd" }, "/h");
    expect(warnings).toEqual(["EDIABASD_DESCRIBE_PATH is no longer used: the one engine (EDIABASD_PATH, else ediabasdPath) answers every request. Unset it."]);
    expect(config).not.toHaveProperty("describeEnginePath");
    expect(config.backendError).toBeUndefined();
    expect(loadConfig({ EDIABASD_DESCRIBE_PATH: "zig/ediabasd" }, "/h").warnings).toEqual(warnings);
    expect(loadConfig({ EDIABAS_BACKEND: "native", EDIABASD_DESCRIBE_PATH: "  " }, "/h").warnings).toEqual([]);
  });

  it("config.local.example.json copied as is changes nothing", () => {
    const example = join(import.meta.dirname, "..", "..", "config.local.example.json");
    const { config, warnings } = loadConfig({}, "/Users/test", example);
    expect(warnings).toEqual([]);
    expect(config).toEqual(loadConfig({}, "/Users/test").config);
  });

  it("reads every variable", () => {
    const { config } = loadConfig({ EDIABAS_AUDIT_LOG: "~/x/audit.log", EDIABAS_HISTORY_FILE: "~/x/last-reads.json" }, "/Users/test");
    expect(config.auditLogPath).toBe("/Users/test/x/audit.log");
    expect(config.historyPath).toBe("/Users/test/x/last-reads.json");
  });

  it("always keeps previous reads: a leftover EDIABAS_AGENT_URL beside native turns nothing off", () => {
    const store = "/Users/test/Library/Application Support/ediabas-bridge/last-reads.json";
    expect(loadConfig({}, "/Users/test").config.historyPath).toBe(store);
    expect(loadConfig({ EDIABAS_AGENT_URL: "http://127.0.0.1:8765", EDIABAS_BACKEND: "native" }, "/Users/test").config.historyPath).toBe(store);
    expect(loadConfig({ EDIABAS_AGENT_URL: "  " }, "/Users/test").config.historyPath).toBe(store);
  });
});

describe("a HOME that is empty or not absolute (B6)", () => {
  const ALL = { EDIABAS_DATA_DIR: "/srv/bb/data", EDIABAS_AUDIT_LOG: "/srv/bb/audit.log", EDIABAS_HISTORY_FILE: "/srv/bb/last-reads.json", XDG_CONFIG_HOME: "/srv/bb/xdg" };
  const fatal = (home: string) =>
    `HOME ${home === "" ? "is empty" : `is "${home}"`}, not an absolute path, so the paths this server keeps its files at would be relative to the folder it was started in: ` +
    "set EDIABAS_DATA_DIR, EDIABAS_AUDIT_LOG, EDIABAS_HISTORY_FILE and ediabasdConfig in config.local.json (or XDG_CONFIG_HOME) to absolute paths, or start it with HOME set.";

  it.each([["rel"], [""]])("HOME %j with no path set: the server must not start, and the line names HOME and each setting, the engine's config included", (home) => {
    const r = loadConfig({}, home);
    expect(r.fatal).toBe(fatal(home));
  });

  it.each([["rel"], [""]])("HOME %j with every path set absolutely: it starts, with those paths", (home) => {
    const r = loadConfig(ALL, home);
    expect(r.fatal).toBeUndefined();
    expect(r.config).toMatchObject({
      dataDir: "/srv/bb/data",
      auditLogPath: "/srv/bb/audit.log",
      historyPath: "/srv/bb/last-reads.json",
      capturesDir: "/srv/bb/data/captures",
      ediabasdConfig: "/srv/bb/xdg/bimmer-bridge/config.json",
    });
  });

  it("names only what is missing, and a ~/ setting, which HOME cannot expand", () => {
    expect(loadConfig({ ...ALL, EDIABAS_AUDIT_LOG: "~/audit.log", EDIABAS_HISTORY_FILE: undefined }, "rel").fatal).toMatch(/: set EDIABAS_AUDIT_LOG and EDIABAS_HISTORY_FILE to absolute paths, /);
    expect(loadConfig({ ...ALL, XDG_CONFIG_HOME: undefined }, "rel").fatal).toMatch(/: set ediabasdConfig in config\.local\.json \(or XDG_CONFIG_HOME\) to absolute paths, /);
  });

  it("a ~/ path in config.local.json is named too", () => {
    const dir = mkdtempSync(join(tmpdir(), "config-home-"));
    try {
      const path = join(dir, "config.local.json");
      writeFileSync(path, JSON.stringify({ capturesDir: "~/captures", ediabasdPath: "~/bin/ediabasd", ediabasdConfig: "~/e.json", vehicleOrder: { file: "~/fa.trc" } }));
      expect(loadConfig(ALL, "", path).fatal).toMatch(
        /: set capturesDir in config\.local\.json, ediabasdPath in config\.local\.json, ediabasdConfig in config\.local\.json and vehicleOrder\.file in config\.local\.json to absolute paths, /,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("an absolute HOME is never fatal, nor are XDG folders that are absolute on the xdg style", () => {
    expect(loadConfig({}, "/Users/test").fatal).toBeUndefined();
    expect(loadConfig({ XDG_STATE_HOME: "/xs", XDG_DATA_HOME: "/xd", XDG_CONFIG_HOME: "/xc", EDIABAS_HISTORY_FILE: "/xd/h.json" }, "rel", undefined, "xdg").fatal).toBeUndefined();
  });
});

describe("a setting left over from the VM backend", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "ediabas-vm-setting-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  /** loadConfig with this environment and this config.local.json. */
  const load = (env: Record<string, string>, local: Record<string, unknown>) => {
    const path = join(dir, "config.local.json");
    writeFileSync(path, JSON.stringify(local));
    return loadConfig(env, "/h", path);
  };
  const WATCH_ENV = { EDIABAS_AGENT_PORT: "8765", EDIABAS_AGENT_TOKEN: "t", EDIABAS_VM_NAME: "Win11", EDIABAS_VM_MAC: "aa:bb:cc:dd:ee:ff" };
  const WATCH_KEYS = { vmName: "Win11", vmMac: "aa:bb:cc:dd:ee:ff", agentPort: 8765 };
  const GONE = ["backend", "agentUrl", "agentPort", "vmName", "vmMac", "utmConfigPath", "envToken", "keychainService", "keychainAccount"];

  it.each([
    ["config.local.json backend", {}, { backend: "vm" }, '"backend": "vm" in config.local.json'],
    ["EDIABAS_BACKEND", { EDIABAS_BACKEND: "vm" }, {}, "EDIABAS_BACKEND=vm"],
    ["EDIABAS_AGENT_URL with no backend named", { EDIABAS_AGENT_URL: "http://192.168.64.3:8765" }, {}, "EDIABAS_AGENT_URL"],
    ["EDIABAS_AGENT_URL with config.local.json naming the VM", { EDIABAS_AGENT_URL: "http://192.168.64.3:8765" }, { backend: "vm" }, '"backend": "vm" in config.local.json'],
    // Any letter case asks for the VM backend all the same.
    ["EDIABAS_BACKEND in capitals", { EDIABAS_BACKEND: "VM" }, {}, "EDIABAS_BACKEND=VM"],
    ["EDIABAS_BACKEND in mixed case", { EDIABAS_BACKEND: "Vm" }, { backend: "native" }, "EDIABAS_BACKEND=Vm"],
    ["config.local.json backend in capitals", {}, { backend: "VM" }, '"backend": "VM" in config.local.json'],
  ])("%s is refused, never ignored", (_n, env: Record<string, string>, local, what) => {
    const { config, warnings } = load(env, local);
    expect(config.backendError).toBe(vmSettingRefusal(what));
    expect(warnings.join("\n")).toContain(LAST_VM_RELEASE);
  });

  it('"backend": "native" is accepted and says nothing', () => {
    const { config, warnings } = load({}, { backend: "native" });
    expect(config.backendError).toBeUndefined();
    expect(warnings).toEqual([]);
  });

  it.each([
    ["config.local.json", {}, { backend: "native" }],
    ["EDIABAS_BACKEND", { EDIABAS_BACKEND: "native" }, {}],
  ])("with native named in %s, EDIABAS_AGENT_URL and the watch server's other settings are passed over in silence", (_n, env: Record<string, string>, local) => {
    const { config, warnings } = load({ EDIABAS_AGENT_URL: "http://192.168.64.3:8765", ...WATCH_ENV, ...env }, { ...WATCH_KEYS, ...local });
    expect(config.backendError).toBeUndefined();
    expect(warnings).toEqual([]);
    for (const gone of GONE) expect(config).not.toHaveProperty(gone);
  });

  it("the watch server's keys and its variables but the URL select nothing, whatever their values, and say nothing", () => {
    for (const keys of [WATCH_KEYS, { vmName: "", vmMac: 5, agentPort: "x" }]) {
      const { config, warnings } = load({ ...WATCH_ENV, EDIABAS_AGENT_PORT: "not a port" }, keys);
      expect(config.backendError).toBeUndefined();
      expect(warnings).toEqual([]);
      expect(config).toEqual(loadConfig({}, "/h").config);
    }
    expect(load({ EDIABAS_AGENT_URL: "  " }, {}).config.backendError).toBeUndefined();
  });

  it("an unknown backend is still a config error, and names native as the one value", () => {
    const { config, warnings } = load({ EDIABAS_BACKEND: "wine" }, {});
    expect(config.backendError).toMatch(/EDIABAS_BACKEND is "wine"; it must be native\./);
    expect(warnings).toHaveLength(1);
  });

  it("the refusal names the setting, the release and that nothing was sent", () => {
    expect(vmSettingRefusal("EDIABAS_BACKEND=vm")).toMatch(/^EDIABAS_BACKEND=vm asks for the VM backend, which was removed after 0\.15\.0\. .*install release v0\.15\.0\. Nothing was sent\.$/);
  });
});

describe("config.local.json", () => {
  let dir: string;
  let path: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "ediabas-local-config-"));
    path = join(dir, "config.local.json");
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const write = (value: unknown) => writeFileSync(path, typeof value === "string" ? value : JSON.stringify(value));

  it("obdReader: a valid one is kept, its ~/ path expanded; unset, there is no obdReader", () => {
    write({ obdReader: { kind: "spp", path: "/dev/cu.OBDII", protocol: "5" } });
    expect(loadConfig({}, "/h", path)).toMatchObject({ config: { obdReader: { kind: "spp", path: "/dev/cu.OBDII", protocol: "5" } }, warnings: [] });
    write({ obdReader: { kind: "spp", path: "~/dev/obd" } });
    const { config, warnings } = loadConfig({}, "/h", path);
    expect(config.obdReader).toEqual({ kind: "spp", path: "/h/dev/obd" });
    expect(warnings).toEqual([]);
    write({});
    expect("obdReader" in loadConfig({}, "/h", path).config).toBe(false);
  });
  it("obdReader: a relative path is ignored with a warning", () => {
    write({ obdReader: { kind: "spp", path: "cu.OBDII" } });
    const { config, warnings } = loadConfig({}, "/h", path);
    expect(config.obdReader).toBeUndefined();
    expect(warnings).toEqual([
      `${path}: obdReader.path must be the reader's serial device, an absolute path or one starting with ~/, e.g. "/dev/cu.OBDII"; obdReader is ignored, so there are no obd_* tools.`,
    ]);
  });
  it("obdReader: an unknown key is a warning and ignored; a bad protocol is dropped with a warning", () => {
    write({ obdReader: { kind: "spp", path: "/dev/cu.OBDII", baud: 38400, protocol: "6" } });
    const { config, warnings } = loadConfig({}, "/h", path);
    expect(config.obdReader).toEqual({ kind: "spp", path: "/dev/cu.OBDII" });
    expect(warnings).toEqual([
      `${path}: obdReader.baud is not a known key; it is ignored (known: kind, path, name, service, protocol, dashboard, dashboardPort).`,
      `${path}: obdReader.protocol must be "3", "4" or "5"; it is ignored (the reader searches for the protocol itself).`,
    ]);
  });
  it.each([[{ path: "/dev/cu.OBDII" }], [{ kind: "ble", path: "/dev/cu.OBDII" }], ["/dev/cu.OBDII"]])("obdReader %j is ignored with a warning", (value) => {
    write({ obdReader: value });
    const { config, warnings } = loadConfig({}, "/h", path);
    expect(config.obdReader).toBeUndefined();
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/obdReader/);
  });
  it("obdReader.dashboard and dashboardPort are kept for both kinds", () => {
    write({ obdReader: { kind: "spp", path: "/dev/cu.OBDII", dashboard: false, dashboardPort: 8123 } });
    expect(loadConfig({}, "/h", path)).toMatchObject({ config: { obdReader: { kind: "spp", path: "/dev/cu.OBDII", dashboard: false, dashboardPort: 8123 } }, warnings: [] });
    write({ obdReader: { kind: "spp", path: "/dev/cu.OBDII", dashboard: true, dashboardPort: 1024 } });
    expect(loadConfig({}, "/h", path).config.obdReader).toEqual({ kind: "spp", path: "/dev/cu.OBDII", dashboard: true, dashboardPort: 1024 });
    write({ obdReader: { kind: "ble", name: "VEEPEAK", dashboardPort: 65535 } });
    expect(loadConfig({}, "/h", path, "macos", "darwin")).toMatchObject({
      config: { obdReader: { kind: "ble", name: "VEEPEAK", service: "FFF0", dashboardPort: 65535 } },
      warnings: [],
    });
  });

  it("obdReader.dashboard or dashboardPort that breaks its rule is a warning and that key is ignored; the reader stays", () => {
    for (const bad of ["yes", 1, null]) {
      write({ obdReader: { kind: "spp", path: "/dev/cu.OBDII", dashboard: bad } });
      const { config, warnings } = loadConfig({}, "/h", path);
      expect(config.obdReader, JSON.stringify(bad)).toEqual({ kind: "spp", path: "/dev/cu.OBDII" });
      expect(warnings).toEqual([`${path}: obdReader.dashboard must be true or false; it is ignored (the live page is on).`]);
    }
    for (const bad of [80, 1023, 65536, 8080.5, "8080", -1, null]) {
      write({ obdReader: { kind: "spp", path: "/dev/cu.OBDII", dashboardPort: bad } });
      const { config, warnings } = loadConfig({}, "/h", path);
      expect(config.obdReader, JSON.stringify(bad)).toEqual({ kind: "spp", path: "/dev/cu.OBDII" });
      expect(warnings).toEqual([`${path}: obdReader.dashboardPort must be a whole number from 1024 to 65535; it is ignored (the live page takes a free port).`]);
    }
  });

  it("obdReader.path with ~/ and a relative HOME stops the server (B6)", () => {
    write({ obdReader: { kind: "spp", path: "~/obd" } });
    expect(loadConfig({ EDIABAS_DATA_DIR: "/d", EDIABAS_AUDIT_LOG: "/a", EDIABAS_HISTORY_FILE: "/hf", XDG_CONFIG_HOME: "/x" }, "rel", path).fatal).toMatch(/obdReader\.path in config\.local\.json/);
  });
  it("obdReader ble: a name gives the reader, service FFF0 by default; a service is upper-cased; a protocol is kept", () => {
    write({ obdReader: { kind: "ble", name: "VEEPEAK" } });
    expect(loadConfig({}, "/h", path, "macos", "darwin")).toMatchObject({ config: { obdReader: { kind: "ble", name: "VEEPEAK", service: "FFF0" } }, warnings: [] });
    expect(loadConfig({}, "/h", path, "macos", "darwin").config.obdReader).toEqual({ kind: "ble", name: "VEEPEAK", service: "FFF0" });
    write({ obdReader: { kind: "ble", name: "VEEPEAK", service: "fff0" } });
    expect(loadConfig({}, "/h", path, "macos", "darwin").config.obdReader).toEqual({ kind: "ble", name: "VEEPEAK", service: "FFF0" });
    write({ obdReader: { kind: "ble", name: " VEEPEAK ", service: "0000fff0-0000-1000-8000-00805f9b34fb", protocol: "5" } });
    const { config, warnings } = loadConfig({}, "/h", path, "macos", "darwin");
    expect(config.obdReader).toEqual({ kind: "ble", name: "VEEPEAK", service: "0000FFF0-0000-1000-8000-00805F9B34FB", protocol: "5" });
    expect(warnings).toEqual([]);
    write({ obdReader: { kind: "ble", name: "VEEPEAK", service: "0000fff0" } });
    expect(loadConfig({}, "/h", path, "macos", "darwin").config.obdReader).toEqual({ kind: "ble", name: "VEEPEAK", service: "0000FFF0" });
  });
  it.each([
    [{ kind: "ble" }],
    [{ kind: "ble", name: "" }],
    [{ kind: "ble", name: "   " }],
    [{ kind: "ble", name: "A".repeat(41) }],
    [{ kind: "ble", name: "VEE\nPEAK" }],
    [{ kind: "ble", name: 7 }],
    [{ kind: "ble", name: "VEEPEAK", service: "nonsense" }],
    [{ kind: "ble", name: "VEEPEAK", service: "FFF" }],
    [{ kind: "ble", name: "V", path: "/dev/cu.X" }],
    [{ kind: "spp", path: "/dev/cu.X", name: "V" }],
    [{ kind: "spp", path: "/dev/cu.X", service: "FFF0" }],
  ])("obdReader %j is ignored with one warning", (value) => {
    write({ obdReader: value });
    const { config, warnings } = loadConfig({}, "/h", path, "macos", "darwin");
    expect(config.obdReader).toBeUndefined();
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/^.*obdReader.*obdReader is ignored, so there are no obd_\* tools\.$/);
  });
  it("obdReader ble: a name of 40 characters is kept", () => {
    write({ obdReader: { kind: "ble", name: "A".repeat(40) } });
    expect(loadConfig({}, "/h", path, "macos", "darwin").config.obdReader).toEqual({ kind: "ble", name: "A".repeat(40), service: "FFF0" });
  });
  it("obdReader: path with ble, and name with spp, name the key", () => {
    write({ obdReader: { kind: "ble", name: "V", path: "/dev/cu.X" } });
    expect(loadConfig({}, "/h", path, "macos", "darwin").warnings[0]).toMatch(/obdReader\.path/);
    write({ obdReader: { kind: "spp", path: "/dev/cu.X", name: "V" } });
    expect(loadConfig({}, "/h", path, "macos", "darwin").warnings[0]).toMatch(/obdReader\.name/);
  });
  it("obdReader ble on Linux is ignored with a warning", () => {
    write({ obdReader: { kind: "ble", name: "VEEPEAK" } });
    const { config, warnings } = loadConfig({}, "/h", path, "macos", "linux");
    expect(config.obdReader).toBeUndefined();
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/macOS.*obdReader is ignored, so there are no obd_\* tools\.$/);
  });
  it("obdReader: a kind that is neither spp nor ble names both", () => {
    write({ obdReader: { kind: "usb", path: "/dev/cu.X" } });
    expect(loadConfig({}, "/h", path, "macos", "darwin").warnings).toEqual([
      `${path}: obdReader.kind must be "spp" (a Bluetooth serial ELM327 reader) or "ble" (a Bluetooth LE one); obdReader is ignored, so there are no obd_* tools.`,
    ]);
  });
  it("obdBleHelperPath: OBD_BLE_PATH with ~/ is expanded; unset or empty, the repo's build", () => {
    expect(loadConfig({ OBD_BLE_PATH: "~/x/obd-ble" }, "/h", path).config.obdBleHelperPath).toBe("/h/x/obd-ble");
    expect(loadConfig({}, "/h", path).config.obdBleHelperPath).toBe(DEFAULT_OBD_BLE_PATH);
    expect(loadConfig({ OBD_BLE_PATH: "  " }, "/h", path).config.obdBleHelperPath).toBe(DEFAULT_OBD_BLE_PATH);
    expect(DEFAULT_OBD_BLE_PATH).toMatch(/\/obd-ble\/out\/obd-ble$/);
    expect(DEFAULT_OBD_BLE_PATH.startsWith("/")).toBe(true);
  });

  it.each(["obd-ble", "./obd-ble/out/obd-ble", "~", "~x/obd-ble"])("obdBleHelperPath: OBD_BLE_PATH %j is never started: a warning, and the repo's build", (value) => {
    const { config, warnings, fatal } = loadConfig({ OBD_BLE_PATH: value }, "/h", path);
    expect(config.obdBleHelperPath).toBe(DEFAULT_OBD_BLE_PATH);
    expect(warnings).toEqual([`OBD_BLE_PATH must be an absolute path or start with ~/; it is ignored, and the obd-ble helper this repo builds (${DEFAULT_OBD_BLE_PATH}) is used.`]);
    expect(fatal).toBeUndefined();
    // With a relative HOME, an ignored value is not named as one to set absolutely.
    expect(loadConfig({ OBD_BLE_PATH: value, EDIABAS_DATA_DIR: "/d", EDIABAS_AUDIT_LOG: "/a", EDIABAS_HISTORY_FILE: "/hf", EDIABASD_PATH: "/e" }, "rel", path).fatal ?? "").not.toContain("OBD_BLE_PATH");
  });
  it("vehicleOrder.file: a ~/ path is kept, expanded", () => {
    write({ vehicleOrder: { file: "~/car/fa.trc" } });
    const { config, warnings } = loadConfig({}, "/h", path);
    expect(config.vehicleOrder).toEqual({ file: "/h/car/fa.trc" });
    expect(warnings).toEqual([]);
  });
  it("vehicleOrder.file: a relative path is ignored with a warning", () => {
    write({ vehicleOrder: { file: "fa.trc" } });
    const { config, warnings } = loadConfig({}, "/h", path);
    expect(config.vehicleOrder).toBeUndefined();
    expect(warnings).toEqual([`${path}: vehicleOrder.file must be an absolute path or start with ~/; it is ignored.`]);
  });
  it("vehicleOrder: not an object, or an unknown key in it, is a warning", () => {
    write({ vehicleOrder: { file: "/car/fa.trc", vin: "x" } });
    const { config, warnings } = loadConfig({}, "/h", path);
    expect(config.vehicleOrder).toEqual({ file: "/car/fa.trc" });
    expect(warnings).toEqual([`${path}: vehicleOrder.vin is not a known key; it is ignored (known: file, ecu).`]);
  });
  it("vehicleOrder.ecu: kept upper-case, alone or beside file", () => {
    write({ vehicleOrder: { ecu: " cas " } });
    expect(loadConfig({}, "/h", path)).toMatchObject({ config: { vehicleOrder: { ecu: "CAS" } }, warnings: [] });
    expect(loadConfig({}, "/h", path).config.vehicleOrder).toEqual({ ecu: "CAS" });
    write({ vehicleOrder: { file: "~/car/fa.trc", ecu: "CAS" } });
    expect(loadConfig({}, "/h", path).config.vehicleOrder).toEqual({ file: "/h/car/fa.trc", ecu: "CAS" });
  });
  it.each([["CAS C_FA_LESEN"], [""], ["../CAS"], [5], ["A".repeat(65)]])("vehicleOrder.ecu %j is ignored with a warning", (ecu) => {
    write({ vehicleOrder: { file: "/car/fa.trc", ecu } });
    const { config, warnings } = loadConfig({}, "/h", path);
    expect(config.vehicleOrder).toEqual({ file: "/car/fa.trc" });
    expect(warnings).toEqual([`${path}: vehicleOrder.ecu must be an SGBD name of 1 to 64 letters, digits or _, e.g. "CAS"; it is ignored.`]);
  });
  it("vehicleOrder that is not an object is ignored with a warning", () => {
    write({ vehicleOrder: "~/car/fa.trc" });
    const { config, warnings } = loadConfig({}, "/h", path);
    expect(config.vehicleOrder).toBeUndefined();
    expect(warnings).toEqual([`${path}: vehicleOrder must be an object such as {"file": "~/car/fa.trc"}; it is ignored.`]);
  });

  it("is at the repo root", () => {
    expect(DEFAULT_LOCAL_CONFIG_PATH).toBe(join(import.meta.dirname, "..", "..", "config.local.json"));
  });

  it("is used when the environment does not set a value", () => {
    write({ _comment: "ignored", ediabasdPath: "/opt/ediabasd" });
    const { config, warnings } = loadConfig({}, "/h", path);
    expect(warnings).toEqual([]);
    expect(config.ediabasdPath).toBe("/opt/ediabasd");
  });

  it("loses to the environment", () => {
    write({ ediabasdPath: "/opt/ediabasd" });
    expect(loadConfig({ EDIABASD_PATH: "/x/ediabasd" }, "/h", path).config.ediabasdPath).toBe("/x/ediabasd");
  });

  it("a missing file is fine and not read when no path is given", () => {
    expect(loadConfig({}, "/h", join(dir, "nope.json")).warnings).toEqual([]);
    write("{ not json");
    expect(loadConfig({}, "/h").warnings).toEqual([]);
  });

  describe("EDIABAS_LOCAL_CONFIG names the settings file (an installed bridge's bridge.json)", () => {
    it("an absolute path is read in place of the file given", () => {
      const bridge = join(dir, "bridge.json");
      writeFileSync(bridge, JSON.stringify({ ediabasdPath: "/opt/installed/ediabasd" }));
      write({ ediabasdPath: "/opt/checkout/ediabasd" });
      const { config, warnings } = loadConfig({ EDIABAS_LOCAL_CONFIG: bridge }, "/h", path);
      expect(warnings).toEqual([]);
      expect(config.backendError).toBeUndefined();
      expect(config.ediabasdPath).toBe("/opt/installed/ediabasd");
      expect(localConfigFile({ EDIABAS_LOCAL_CONFIG: ` ${bridge} ` }, path)).toEqual({ path: bridge });
      expect(localConfigFile({ EDIABAS_LOCAL_CONFIG: "" }, path)).toEqual({ path });
      expect(localConfigFile({}, path)).toEqual({ path });
    });

    it.each([["bridge.json"], ["./bridge.json"], ["~/bridge.json"]])("%j, not an absolute path, is a config error naming the variable, and no settings file is read", (value) => {
      write({ ediabasdPath: "/opt/checkout/ediabasd" });
      const { config, warnings } = loadConfig({ EDIABAS_LOCAL_CONFIG: value }, "/h", path);
      const problem = `EDIABAS_LOCAL_CONFIG is "${value}"; it must be an absolute path, so no settings file was read and the native engine is not started. Fix it and restart the MCP server (restart Claude).`;
      expect(config.backendError).toBe(problem);
      expect(warnings).toEqual([`${problem} Every ediabas_* tool and bridge_health will report this until it is fixed.`]);
      expect(config.ediabasdPath).toBe(DEFAULT_EDIABASD_PATH);
    });

    it("a refused VM setting is still named first", () => {
      const { config } = loadConfig({ EDIABAS_LOCAL_CONFIG: "rel.json", EDIABAS_BACKEND: "vm" }, "/h", path);
      expect(config.backendError).toBe(vmSettingRefusal("EDIABAS_BACKEND=vm"));
    });

    it("a file that is not there is the same as a missing config.local.json: the defaults, no warning", () => {
      const { config, warnings } = loadConfig({ EDIABAS_LOCAL_CONFIG: join(dir, "nope", "bridge.json") }, "/h", path);
      expect(warnings).toEqual([]);
      // Only the name messages give the file differs: the one EDIABAS_LOCAL_CONFIG named.
      expect(config.settingsName).toBe(join(dir, "nope", "bridge.json"));
      expect({ ...config, settingsName: "config.local.json" }).toEqual(loadConfig({}, "/h").config);
    });

    it("messages about a setting name the file in use, not config.local.json", () => {
      const bridge = join(dir, "bridge.json");
      const env = { EDIABAS_LOCAL_CONFIG: bridge };
      writeFileSync(bridge, JSON.stringify({ ediabasdPath: "rel/ediabasd" }));
      expect(loadConfig(env, "/h", path).config.settingsName).toBe(bridge);
      expect(loadConfig({}, "/h", path).config.settingsName).toBe("config.local.json");
      expect(loadConfig(env, "/h", path).config.backendError).toBe(
        `${bridge} ediabasdPath is "rel/ediabasd"; it must be an absolute path or start with ~/, so the native engine is not started. Fix it and restart the MCP server (restart Claude).`,
      );
      writeFileSync(bridge, JSON.stringify({ backend: "x" }));
      expect(loadConfig(env, "/h", path).config.backendError).toBe(`${bridge} backend is "x"; it must be native. Fix it and restart the MCP server (restart Claude).`);
      writeFileSync(bridge, JSON.stringify({ backend: "vm" }));
      expect(loadConfig(env, "/h", path).config.backendError).toBe(vmSettingRefusal(`"backend": "vm" in ${bridge}`));
      writeFileSync(bridge, "{}");
      expect(loadConfig(env, "rel", path).fatal).toBe(
        'HOME is "rel", not an absolute path, so the paths this server keeps its files at would be relative to the folder it was started in: ' +
          `set EDIABAS_DATA_DIR, EDIABAS_AUDIT_LOG, EDIABAS_HISTORY_FILE and ediabasdConfig in ${bridge} (or XDG_CONFIG_HOME) to absolute paths, or start it with HOME set.`,
      );
      // Without the variable, the checkout's file keeps its name.
      write({ backend: "x" });
      expect(loadConfig({}, "/h", path).config.backendError).toBe(`config.local.json backend is "x"; it must be native. Fix it and restart the MCP server (restart Claude).`);
    });

    it("is not read when no settings file is read at all (no path given)", () => {
      const bridge = join(dir, "bridge.json");
      writeFileSync(bridge, JSON.stringify({ ediabasdPath: "/opt/installed/ediabasd" }));
      expect(loadConfig({ EDIABAS_LOCAL_CONFIG: bridge }, "/h").config.ediabasdPath).toBe(DEFAULT_EDIABASD_PATH);
      expect(loadConfig({ EDIABAS_LOCAL_CONFIG: "rel.json" }, "/h").config.backendError).toBeUndefined();
    });
  });

  it("invalid JSON is a warning, not a crash", () => {
    write("{ not json");
    const { config, warnings } = loadConfig({}, "/h", path);
    expect(config).toEqual(loadConfig({}, "/h").config);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/config\.local\.json is not valid JSON .*; it is ignored\.$/);
  });

  it("a non-object is a warning", () => {
    write([1]);
    expect(loadConfig({}, "/h", path).warnings[0]).toMatch(/must hold one JSON object/);
  });

  it("unknown keys and bad values are warnings; the valid keys still apply", () => {
    // vmName, vmMac and agentPort are the watch server's (watch/server/): passed over, whatever their values.
    write({ vmname: "x", vmName: "Win11", vmMac: "", agentPort: "8000", preflight: "off", ediabasdPath: "/opt/ediabasd" });
    const { config, warnings } = loadConfig({}, "/h", path);
    expect(config.ediabasdPath).toBe("/opt/ediabasd");
    expect(warnings).toEqual([
      `${path}: unknown key "vmname" is ignored (known keys: vmName, vmMac, agentPort, voltageSources, odometerOffsets, battery, expectedSilent, pinNotes, capturesDir, expectedModules, preflight, preflightExceptions, trend, moduleLabels, optionChecks, backend, ediabasdPath, ediabasdConfig, vehicleOrder, obdReader).`,
      expect.stringMatching(/^.*: preflight must be "enforce" or "warn"/),
    ]);
  });

  it("config.local.json backend native is read, and the env wins", () => {
    write({ backend: "native", ediabasdPath: "/opt/ediabasd", ediabasdConfig: "~/m2/e.json" });
    const { config, warnings } = loadConfig({}, "/h", path);
    expect(warnings).toEqual([]);
    expect(config.backendError).toBeUndefined();
    expect(config.ediabasdPath).toBe("/opt/ediabasd");
    expect(config.ediabasdConfig).toBe("/h/m2/e.json");
    expect(loadConfig({ EDIABAS_BACKEND: "vm", EDIABASD_PATH: "/x/ediabasd" }, "/h", path).config).toMatchObject({ backendError: vmSettingRefusal("EDIABAS_BACKEND=vm"), ediabasdPath: "/x/ediabasd" });
  });

  it("dotnetRoot and describeEnginePath are retired: a warning each, the other keys still load", () => {
    write({ backend: "native", ediabasdConfig: "~/m2/e.json", dotnetRoot: "/opt/dotnet", describeEnginePath: "/zig/ediabasd" });
    const { config, warnings } = loadConfig({}, "/h", path);
    expect(warnings).toEqual([
      `${path}: dotnetRoot is no longer used: the engine is the Zig ediabasd, which needs no .NET runtime. Remove the key.`,
      `${path}: describeEnginePath is no longer used: the one engine (ediabasdPath) answers every request. Remove the key.`,
    ]);
    expect(config.ediabasdConfig).toBe("/h/m2/e.json");
    expect(config).not.toHaveProperty("dotnetRoot");
    expect(config.backendError).toBeUndefined();
  });

  it("a retired key with a relative or non-string value is still only retired, never a config error", () => {
    write({ backend: "native", dotnetRoot: "dotnet", describeEnginePath: 5 });
    const { config, warnings } = loadConfig({}, "/h", path);
    expect(warnings).toHaveLength(2);
    expect(warnings.every((w) => w.includes("is no longer used"))).toBe(true);
    expect(config.backendError).toBeUndefined();
  });

  it("a key named as an Object member is unknown, not retired", () => {
    write({ constructor: "x" });
    expect(loadConfig({}, "/h", path).warnings[0]).toContain(': unknown key "constructor" is ignored');
  });

  describe("the engine's paths must be absolute or start with ~/", () => {
    const NOT_STARTED = "must be an absolute path or start with ~/; the native engine is not started, and every ediabas_* tool and bridge_health will report this until it is fixed.";

    it.each(["ediabasdPath", "ediabasdConfig"])("config.local.json %s that is relative stops the native engine", (key) => {
      for (const value of ["ediabasd", "./build/ediabasd", "m2/e.json"]) {
        write({ backend: "native", [key]: value });
        const { config, warnings } = loadConfig({}, "/h", path);
        expect(config.backendError).toBe(
          `config.local.json ${key} is "${value}"; it must be an absolute path or start with ~/, so the native engine is not started. Fix it and restart the MCP server (restart Claude).`,
        );
        expect(warnings).toEqual([`${path}: ${key} ${NOT_STARTED}`]);
        // Nothing falls back to another binary, config or runtime in its place.
        if (key === "ediabasdConfig") expect(config.ediabasdConfig).toBeUndefined();
      }
    });

    it("EDIABASD_PATH that is relative stops the native engine", () => {
      const { config, warnings } = loadConfig({ EDIABAS_BACKEND: "native", EDIABASD_PATH: "ediabasd" }, "/h");
      expect(config.backendError).toBe(
        'EDIABASD_PATH is "ediabasd"; it must be an absolute path or start with ~/, so the native engine is not started. Fix it and restart the MCP server (restart Claude).',
      );
      expect(warnings).toEqual([`EDIABASD_PATH ${NOT_STARTED}`]);
    });

    it("the environment's value is the one checked, as it is the one used", () => {
      write({ backend: "native", ediabasdPath: "ediabasd" });
      const { config, warnings } = loadConfig({ EDIABASD_PATH: "/opt/ediabasd" }, "/h", path);
      expect(config.backendError).toBeUndefined();
      expect(config.ediabasdPath).toBe("/opt/ediabasd");
      expect(warnings).toEqual([]);
    });

    it("two relative paths are both named", () => {
      write({ backend: "native", ediabasdPath: "ediabasd", ediabasdConfig: "m2/e.json" });
      const { config, warnings } = loadConfig({}, "/h", path);
      expect(config.backendError).toBe(
        'config.local.json ediabasdPath is "ediabasd"; it must be an absolute path or start with ~/, so the native engine is not started. ' +
          'config.local.json ediabasdConfig is "m2/e.json"; it must be an absolute path or start with ~/, so the native engine is not started. Fix them and restart the MCP server (restart Claude).',
      );
      expect(warnings).toHaveLength(2);
    });

    it("absolute and ~/ paths are taken as they are", () => {
      write({ backend: "native", ediabasdPath: "~/bin/ediabasd", ediabasdConfig: "/m2/e.json" });
      const { config, warnings } = loadConfig({}, "/h", path);
      expect(warnings).toEqual([]);
      expect(config.backendError).toBeUndefined();
      expect(config).toMatchObject({ ediabasdPath: "/h/bin/ediabasd", ediabasdConfig: "/m2/e.json" });
    });

    it("beside a refused VM setting, the refusal is the error and a relative engine path still stops the engine", () => {
      write({ backend: "vm", ediabasdPath: "ediabasd", ediabasdConfig: "e.json" });
      const { config, warnings } = loadConfig({}, "/h", path);
      expect(config.backendError).toBe(vmSettingRefusal('"backend": "vm" in config.local.json'));
      expect(config.ediabasdConfig).toBeUndefined();
      expect(warnings.slice(1)).toEqual(["ediabasdPath", "ediabasdConfig"].map((k) => `${path}: ${k} ${NOT_STARTED}`));
    });
  });

  it("an unknown backend in config.local.json is a config error", () => {
    write({ backend: "both" });
    expect(loadConfig({}, "/h", path).config.backendError).toMatch(/backend.*"both".*it must be native\./);
  });

  it("reads voltageSources as {ecu, job} entries, default none", () => {
    write({ voltageSources: [{ ecu: "NVE_65", job: "STATUS_BORDNETZSPANNUNG" }] });
    const { config, warnings } = loadConfig({}, "/h", path);
    expect(warnings).toEqual([]);
    expect(config.voltageSources).toEqual([{ ecu: "NVE_65", job: "STATUS_BORDNETZSPANNUNG" }]);
    write({});
    expect(loadConfig({}, "/h", path).config.voltageSources).toEqual([]);
  });

  it("a voltageSources entry without a non-empty ecu and job is a warning naming it, and is not used", () => {
    write({ voltageSources: [{ ecu: "A", job: "B" }, { ecu: "", job: "B" }, { ecu: "A" }, "A B", { ecu: "A", job: "B", extra: 1 }] });
    const { config, warnings } = loadConfig({}, "/h", path);
    expect(config.voltageSources).toEqual([{ ecu: "A", job: "B" }]);
    expect(warnings).toEqual([1, 2, 3, 4].map((i) => `${path}: voltageSources[${i}] must be an object with only a non-empty "ecu" and "job"; it is ignored.`));
  });

  it("voltageSources that is not an array, or has more than 16 entries, is a warning and not used", () => {
    write({ voltageSources: { ecu: "A", job: "B" } });
    let r = loadConfig({}, "/h", path);
    expect(r.config.voltageSources).toEqual([]);
    expect(r.warnings).toEqual([`${path}: voltageSources must be an array of at most 16 {"ecu", "job"} entries; it is ignored.`]);
    write({ voltageSources: Array.from({ length: 17 }, () => ({ ecu: "A", job: "B" })) });
    r = loadConfig({}, "/h", path);
    expect(r.config.voltageSources).toEqual([]);
    expect(r.warnings).toHaveLength(1);
  });
});

describe("new config.local.json keys", () => {
  let dir: string;
  let path: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "ediabas-local-config-"));
    path = join(dir, "config.local.json");
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  const write = (value: unknown) => writeFileSync(path, JSON.stringify(value));

  it("loads every new key", () => {
    write({
      odometerOffsets: { dme_n62: { km: 7718, note: "cluster swap" }, EWS: { km: -500 } },
      battery: { warnBelowVolts: 12.2, ignitionOnAmps: 5 },
      expectedSilent: [{ ecu: "nve_65", reason: "night vision not fitted" }],
      pinNotes: { "kgm_60:status_x": "known quirk" },
      capturesDir: "~/caps",
    });
    const { config, warnings } = loadConfig({}, "/h", path);
    expect(warnings).toEqual([]);
    expect(config.odometerOffsets).toEqual({ DME_N62: { km: 7718, note: "cluster swap" }, EWS: { km: -500 } });
    expect(config.battery).toEqual({ warnBelowVolts: 12.2, ignitionOnAmps: 5 });
    expect(config.expectedSilent).toEqual([{ ecu: "NVE_65", reason: "night vision not fitted" }]);
    expect(config.pinNotes).toEqual({ "KGM_60:STATUS_X": "known quirk" });
    expect(config.capturesDir).toBe("/h/caps");
  });

  it("loads moduleLabels with upper-cased ECU names; a bad entry is ignored with a warning", () => {
    write({ moduleLabels: { hkl_65_2: "6135 6983205-01 (sticker)", "": "x", CAS: "y".repeat(121) } });
    const { config, warnings } = loadConfig({}, "/h", path);
    expect(config.moduleLabels).toEqual({ HKL_65_2: "6135 6983205-01 (sticker)" });
    expect(warnings).toHaveLength(2);
    write({ moduleLabels: ["x"] });
    expect(loadConfig({}, "/h", path).config.moduleLabels).toEqual({});
  });

  it("loads optionChecks with upper-cased 3-character codes; a bad entry is ignored with a warning", () => {
    write({ optionChecks: [{ code: "322", label: "Comfort Access" }, { code: "8sa", label: "x" }, { code: "12", label: "short" }, { code: "1234", label: "long" }, { code: "322", label: "" }, "x"] });
    const { config, warnings } = loadConfig({}, "/h", path);
    expect(config.optionChecks).toEqual([{ code: "322", label: "Comfort Access" }, { code: "8SA", label: "x" }]);
    expect(warnings).toHaveLength(4);
    write({ optionChecks: "x" });
    const r = loadConfig({}, "/h", path);
    expect(r.config.optionChecks).toEqual([]);
    expect(r.warnings).toHaveLength(1);
  });

  it("dataDir follows EDIABAS_DATA_DIR, and captures go under it", () => {
    expect(loadConfig({}, "/h").config.dataDir).toBe("/h/Library/Application Support/ediabas-bridge");
    expect(loadConfig({ EDIABAS_DATA_DIR: "~/data" }, "/h").config.dataDir).toBe("/h/data");
    const withDir = loadConfig({ EDIABAS_DATA_DIR: "/d" }, "/h").config;
    expect(withDir.dataDir).toBe("/d");
    expect(withDir.capturesDir).toBe("/d/captures");
  });

  it("ownerStore is false only when EDIABAS_DATA_DIR and EDIABAS_HISTORY_FILE are both set", () => {
    const own = (env: Record<string, string>) => loadConfig({ EDIABAS_BACKEND: "native", ...env }, "/h").config.ownerStore;
    expect(own({})).toBe(true);
    expect(own({ EDIABAS_DATA_DIR: "/r/data" })).toBe(true);
    expect(own({ EDIABAS_HISTORY_FILE: "/r/last-reads.json" })).toBe(true);
    expect(own({ EDIABAS_DATA_DIR: "  ", EDIABAS_HISTORY_FILE: "/r/last-reads.json" })).toBe(true);
    expect(own({ EDIABAS_DATA_DIR: "/r/data", EDIABAS_HISTORY_FILE: "" })).toBe(true);
    // An agent URL changes where a VM server files its reads, not whether the two are set.
    expect(own({ EDIABAS_AGENT_URL: "http://127.0.0.1:8765" })).toBe(true);
    // The audit log must be the rehearsal's own too (the test below); set here so both variables decide.
    const audit = { EDIABAS_AUDIT_LOG: "/r/audit.log" };
    expect(own({ ...audit, EDIABAS_DATA_DIR: "/r/data" })).toBe(true);
    expect(own({ ...audit, EDIABAS_HISTORY_FILE: "/r/last-reads.json" })).toBe(true);
    expect(own({ ...audit, EDIABAS_DATA_DIR: "/r/data", EDIABAS_HISTORY_FILE: "/r/last-reads.json" })).toBe(false);
    expect(own({ ...audit, EDIABAS_DATA_DIR: "~/r", EDIABAS_HISTORY_FILE: "~/r/last-reads.json" })).toBe(false);
    expect(loadConfig({ ...audit, EDIABAS_DATA_DIR: "/r/data", EDIABAS_HISTORY_FILE: "/r/last-reads.json" }, "/h").config.ownerStore).toBe(false);
  });

  it("ownerStore stays true without EDIABAS_AUDIT_LOG, even with both data variables set", () => {
    const both = { EDIABAS_BACKEND: "native", EDIABAS_DATA_DIR: "/r/data", EDIABAS_HISTORY_FILE: "/r/last-reads.json" };
    expect(loadConfig(both, "/h").config.ownerStore).toBe(true);
    expect(loadConfig({ ...both, EDIABAS_AUDIT_LOG: "  " }, "/h").config.ownerStore).toBe(true);
    expect(loadConfig({ ...both, EDIABAS_AUDIT_LOG: "/r/audit.log" }, "/h").config.ownerStore).toBe(false);
  });

  it("ownerStore stays true when config.local.json's capturesDir is outside EDIABAS_DATA_DIR, even with both variables set", () => {
    const both = { EDIABAS_BACKEND: "native", EDIABAS_DATA_DIR: "/r/data", EDIABAS_HISTORY_FILE: "/r/last-reads.json", EDIABAS_AUDIT_LOG: "/r/audit.log" };
    const own = (capturesDir: string, env: Record<string, string> = both) => {
      write({ capturesDir });
      return loadConfig(env, "/h", path).config.ownerStore;
    };
    expect(own("/owner/captures")).toBe(true);
    expect(own("~/captures")).toBe(true);
    expect(own("/r/data/../captures")).toBe(true);
    expect(own("/r/database")).toBe(true);
    expect(own("/r/data")).toBe(false);
    expect(own("/r/data/captures")).toBe(false);
    expect(own("/r/data/./reports/../caps")).toBe(false);
    expect(own("~/r/caps", { ...both, EDIABAS_DATA_DIR: "~/r" })).toBe(false);
    // A relative capturesDir is ignored (a warning), so the default under the data folder stands.
    expect(own("relative/caps")).toBe(false);
  });

  it("capturesDir defaults under dataDir and expands ~", () => {
    expect(loadConfig({ EDIABAS_DATA_DIR: "/d" }, "/h").config.capturesDir).toBe("/d/captures");
    write({ capturesDir: "~/caps" });
    expect(loadConfig({ EDIABAS_DATA_DIR: "/d" }, "/h", path).config.capturesDir).toBe("/h/caps");
    write({ capturesDir: "/abs/caps" });
    expect(loadConfig({}, "/h", path).config.capturesDir).toBe("/abs/caps");
    write({ capturesDir: "relative/caps" });
    const r = loadConfig({ EDIABAS_DATA_DIR: "/d" }, "/h", path);
    expect(r.config.capturesDir).toBe("/d/captures");
    expect(r.warnings).toHaveLength(1);
  });

  it("accepts an odometer offset of km 0 (declared dash scale)", () => {
    write({ odometerOffsets: { tele60_2: { km: 0 } } });
    const { config, warnings } = loadConfig({}, "/h", path);
    expect(config.odometerOffsets).toEqual({ TELE60_2: { km: 0 } });
    expect(warnings).toEqual([]);
  });

  it("bad values warn and are ignored, others load", () => {
    write({
      voltageSources: [{ ecu: "A", job: "B" }],
      odometerOffsets: { GOOD: { km: 10 }, BAD: { km: "7718" } },
      battery: { warnBelowVolts: -1, ignitionOnAmps: 2 },
      expectedSilent: [{ ecu: "NVE_65", reason: "fine" }, { ecu: "KOMBI" }],
    });
    const { config, warnings } = loadConfig({}, "/h", path);
    expect(config.odometerOffsets).toEqual({ GOOD: { km: 10 } });
    expect(config.battery).toEqual({ ignitionOnAmps: 2 });
    expect(config.expectedSilent).toEqual([{ ecu: "NVE_65", reason: "fine" }]);
    expect(config.voltageSources).toEqual([{ ecu: "A", job: "B" }]);
    expect(warnings).toHaveLength(3);
    expect(warnings[0]).toMatch(/odometerOffsets\["BAD"\].*; it is ignored\.$/);
    expect(warnings[1]).toMatch(/battery\.warnBelowVolts.*; it is ignored\.$/);
    expect(warnings[2]).toMatch(/expectedSilent\[1\].*; it is ignored\.$/);
  });

  it("enforces the limits", () => {
    write({
      odometerOffsets: { A: { km: 1_000_001 }, B: { km: 1.5 }, C: { km: -1_000_000 } },
      battery: { warnBelowVolts: 9.9, ignitionOnAmps: 100.5 },
      expectedSilent: Array.from({ length: 21 }, () => ({ ecu: "A", reason: "r" })),
      pinNotes: { "A:B": "x".repeat(121), "NOCOLON": "x", "C:D": "ok" },
    });
    const { config, warnings } = loadConfig({}, "/h", path);
    expect(config.odometerOffsets).toEqual({ C: { km: -1_000_000 } });
    expect(config.battery).toEqual({});
    expect(config.expectedSilent).toEqual([]);
    expect(config.pinNotes).toEqual({ "C:D": "ok" });
    expect(warnings).toHaveLength(7);
    write({ pinNotes: Object.fromEntries(Array.from({ length: 51 }, (_, i) => [`E${i}:J`, "n"])) });
    expect(loadConfig({}, "/h", path).config.pinNotes).toEqual({});
  });
});

describe("trend.codes", () => {
  let dir: string;
  let path: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "ediabas-local-config-"));
    path = join(dir, "config.local.json");
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  const write = (value: unknown) => writeFileSync(path, JSON.stringify(value));

  it("reads the watched codes, ECU and code upper-cased, 0x dropped; default none", () => {
    write({ trend: { codes: [{ ecu: "n62_tue", code: "2ded", label: "2DED" }, { ecu: "KGM_60", code: "0x9448", info: true, label: "MPM AUS" }] } });
    const { config, warnings } = loadConfig({}, "/h", path);
    expect(warnings).toEqual([]);
    expect(config.trendCodes).toEqual([
      { ecu: "N62_TUE", code: "2DED", label: "2DED" },
      { ecu: "KGM_60", code: "9448", info: true, label: "MPM AUS" },
    ]);
    write({});
    expect(loadConfig({}, "/h", path).config.trendCodes).toEqual([]);
  });

  it("a bad entry is a warning naming it and is not used; a bad trend is ignored whole", () => {
    write({ trend: { codes: [{ ecu: "A", code: "12", label: "ok" }, { ecu: "A", code: "xyz", label: "bad code" }, { ecu: "A", code: "12", label: "" }, { ecu: "A", code: "12", label: "a|b" }, { ecu: "A", code: "12", label: "x", info: "yes" }, { ecu: "A", code: "12", label: "x", extra: 1 }] } });
    let r = loadConfig({}, "/h", path);
    expect(r.config.trendCodes).toEqual([{ ecu: "A", code: "12", label: "ok" }]);
    expect(r.warnings).toEqual([1, 2, 3, 4, 5].map((i) => expect.stringContaining(`trend.codes[${i}]`)));
    write({ trend: { codes: Array.from({ length: 9 }, (_, i) => ({ ecu: "A", code: "1", label: `c${i}` })) } });
    r = loadConfig({}, "/h", path);
    expect(r.config.trendCodes).toEqual([]);
    expect(r.warnings).toEqual([expect.stringMatching(/trend must be an object with "codes".*at most 8.*; it is ignored\.$/)]);
    write({ trend: { codes: [], other: 1 } });
    expect(loadConfig({}, "/h", path).warnings).toHaveLength(1);
  });
});

describe("expectedModules and battery.sweepStopBelowVolts", () => {
  let dir: string;
  let path: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "ediabas-local-config-"));
    path = join(dir, "config.local.json");
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  const write = (value: unknown) => writeFileSync(path, JSON.stringify(value));

  it("reads expectedModules, upper-casing names and option keys", () => {
    write({ expectedModules: { always: ["kgm_60"], byOption: { "8sa": ["cdc_e65"] }, note: "E61" } });
    const { config, warnings } = loadConfig({}, "/h", path);
    expect(warnings).toEqual([]);
    expect(config.expectedModules).toEqual({ always: ["KGM_60"], byOption: { "8SA": ["CDC_E65"] }, note: "E61" });
    write({});
    expect(loadConfig({}, "/h", path).config.expectedModules).toBeUndefined();
  });

  it("drops a bad option key with a warning", () => {
    write({ expectedModules: { always: ["A"], byOption: { "67": ["X"], "6nx": ["Y"] } } });
    const { config, warnings } = loadConfig({}, "/h", path);
    expect(config.expectedModules).toEqual({ always: ["A"], byOption: { "6NX": ["Y"] } });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("expectedModules");
    expect(warnings[0]).toContain('"67"');
  });

  it("refuses more than 80 names", () => {
    write({
      expectedModules: {
        always: Array.from({ length: 40 }, (_, i) => `A${i}`),
        byOption: { "8SA": Array.from({ length: 41 }, (_, i) => `B${i}`) },
      },
    });
    const { config, warnings } = loadConfig({}, "/h", path);
    expect(config.expectedModules).toBeUndefined();
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("expectedModules");
  });

  it("refuses more than 100 option keys and a bad note", () => {
    write({ expectedModules: { byOption: Object.fromEntries(Array.from({ length: 101 }, (_, i) => [`${String(i).padStart(3, "0")}`, ["A"]])) } });
    let r = loadConfig({}, "/h", path);
    expect(r.config.expectedModules).toBeUndefined();
    expect(r.warnings).toHaveLength(1);
    write({ expectedModules: { always: ["A"], note: "x".repeat(121) } });
    r = loadConfig({}, "/h", path);
    expect(r.config.expectedModules).toEqual({ always: ["A"], byOption: {} });
    expect(r.warnings).toHaveLength(1);
  });

  it("reads preflight and preflightExceptions", () => {
    write({ preflight: "warn", preflightExceptions: [{ job: "nve_65:steuern_x", reason: "checked at the car: a read" }] });
    const { config, warnings } = loadConfig({}, "/h", path);
    expect(warnings).toEqual([]);
    expect(config.preflight).toBe("warn");
    expect(config.preflightExceptions).toEqual([{ job: "NVE_65:STEUERN_X", reason: "checked at the car: a read" }]);
  });

  it('preflight: "off" warns and is ignored', () => {
    write({ preflight: "off" });
    const { config, warnings } = loadConfig({}, "/h", path);
    expect(config.preflight).toBe("enforce");
    expect(warnings).toEqual([`${path}: preflight must be "enforce" or "warn"; it is ignored.`]);
  });

  it("a preflightExceptions entry with a job lacking : warns and is not used", () => {
    write({ preflightExceptions: [{ job: "NVE_65", reason: "x" }, { job: "CAS:A", reason: "fine" }, { job: "CAS:B" }] });
    const { config, warnings } = loadConfig({}, "/h", path);
    expect(config.preflightExceptions).toEqual([{ job: "CAS:A", reason: "fine" }]);
    expect(warnings).toHaveLength(2);
    expect(warnings[0]).toMatch(/preflightExceptions\[0\] must be .*"ECU:JOB".*; it is ignored\.$/);
    expect(warnings[1]).toMatch(/preflightExceptions\[2\]/);
  });

  it("preflightExceptions that is not an array warns and is not used", () => {
    write({ preflightExceptions: { job: "CAS:A", reason: "x" } });
    const { config, warnings } = loadConfig({}, "/h", path);
    expect(config.preflightExceptions).toEqual([]);
    expect(warnings).toHaveLength(1);
  });

  it("reads battery.sweepStopBelowVolts 10-14", () => {
    write({ battery: { sweepStopBelowVolts: 11.8 } });
    let r = loadConfig({}, "/h", path);
    expect(r.warnings).toEqual([]);
    expect(r.config.battery).toEqual({ sweepStopBelowVolts: 11.8 });
    write({ battery: { sweepStopBelowVolts: 9.5 } });
    r = loadConfig({}, "/h", path);
    expect(r.config.battery).toEqual({});
    expect(r.warnings).toHaveLength(1);
    expect(r.warnings[0]).toContain("sweepStopBelowVolts");
  });
});

describe("voltageSourceErrors", () => {
  const policy = PolicyGuard.load();

  it("is empty for entries the job policy allows", () => {
    expect(voltageSourceErrors([{ ecu: "NVE_65", job: "STATUS_BORDNETZSPANNUNG" }], policy)).toEqual([]);
  });

  it("names each entry the job policy refuses, with the rule", () => {
    expect(voltageSourceErrors([{ ecu: "NVE_65", job: "STATUS_X" }, { ecu: "NVE_65", job: "STEUERN_X" }], policy)).toEqual([
      "config.local.json voltageSources[1] (NVE_65 STEUERN_X) is refused by the job policy (rule deny.substring:STEUER).",
    ]);
  });

  it("says nothing when the policy did not load (that is reported on its own)", () => {
    expect(voltageSourceErrors([{ ecu: "NVE_65", job: "STEUERN_X" }], PolicyGuard.load("/nonexistent/policy.json"))).toEqual([]);
  });
});

describe("path style", () => {
  it("xdg: the store and the audit log are under ~/.local", () => {
    const { config } = loadConfig({}, "/home/t", undefined, "xdg");
    expect(config.auditLogPath).toBe("/home/t/.local/state/ediabas-bridge/audit.log");
    expect(config.dataDir).toBe("/home/t/.local/share/ediabas-bridge");
    expect(config.historyPath).toBe("/home/t/.local/share/ediabas-bridge/last-reads.json");
    expect(config.capturesDir).toBe("/home/t/.local/share/ediabas-bridge/captures");
  });
  it("xdg: absolute XDG_DATA_HOME and XDG_STATE_HOME win; a relative or blank one is ignored", () => {
    const abs = loadConfig({ XDG_DATA_HOME: "/d", XDG_STATE_HOME: "/s" }, "/home/t", undefined, "xdg").config;
    expect(abs.dataDir).toBe("/d/ediabas-bridge");
    expect(abs.historyPath).toBe("/d/ediabas-bridge/last-reads.json");
    expect(abs.auditLogPath).toBe("/s/ediabas-bridge/audit.log");
    const rel = loadConfig({ XDG_DATA_HOME: "d", XDG_STATE_HOME: " " }, "/home/t", undefined, "xdg").config;
    expect(rel.dataDir).toBe("/home/t/.local/share/ediabas-bridge");
    expect(rel.historyPath).toBe("/home/t/.local/share/ediabas-bridge/last-reads.json");
    expect(rel.auditLogPath).toBe("/home/t/.local/state/ediabas-bridge/audit.log");
    const empty = loadConfig({ XDG_DATA_HOME: "", XDG_STATE_HOME: "~/s" }, "/home/t", undefined, "xdg").config;
    expect(empty.dataDir).toBe("/home/t/.local/share/ediabas-bridge");
    expect(empty.auditLogPath).toBe("/home/t/.local/state/ediabas-bridge/audit.log");
  });
  it("xdg: the explicit variables still win", () => {
    const c = loadConfig({ EDIABAS_DATA_DIR: "~/x", EDIABAS_AUDIT_LOG: "/a.log" }, "/home/t", undefined, "xdg").config;
    expect(c.dataDir).toBe("/home/t/x");
    expect(c.capturesDir).toBe("/home/t/x/captures");
    expect(c.auditLogPath).toBe("/a.log");
    expect(loadConfig({ EDIABAS_HISTORY_FILE: "~/h.json" }, "/home/t", undefined, "xdg").config.historyPath).toBe("/home/t/h.json");
  });
  it("EDIABAS_DATA_DIR does not move the history file, in either style", () => {
    // The history file's default is the style's default data folder, as it was on macOS before
    // path styles existed, not wherever EDIABAS_DATA_DIR points.
    expect(loadConfig({ EDIABAS_DATA_DIR: "/x" }, "/home/t", undefined, "xdg").config.historyPath).toBe(
      "/home/t/.local/share/ediabas-bridge/last-reads.json",
    );
    expect(loadConfig({ EDIABAS_DATA_DIR: "/x" }, "/Users/test").config.historyPath).toBe(
      "/Users/test/Library/Application Support/ediabas-bridge/last-reads.json",
    );
  });
  it("the default style is macos whatever the host, and XDG variables mean nothing to it", () => {
    const c = loadConfig({ XDG_DATA_HOME: "/d", XDG_STATE_HOME: "/s" }, "/Users/test").config;
    expect(c.dataDir).toBe("/Users/test/Library/Application Support/ediabas-bridge");
    expect(c.historyPath).toBe("/Users/test/Library/Application Support/ediabas-bridge/last-reads.json");
    expect(c.auditLogPath).toBe("/Users/test/Library/Logs/ediabas-bridge/audit.log");
    expect(loadConfig({ XDG_DATA_HOME: "/d" }, "/Users/test", undefined, "macos").config).toEqual(c);
  });
  it("hostPathStyle: linux is xdg, everything else macos", () => {
    expect(hostPathStyle("linux")).toBe("xdg");
    expect(hostPathStyle("darwin")).toBe("macos");
    expect(hostPathStyle("win32")).toBe("macos");
  });
  it("every caller that loads the real environment passes hostPathStyle()", () => {
    // A new caller that forgot the style would get macOS paths on Linux without anyone noticing.
    // car-compare.ts loaded the config only for the VM backend's client (removed after 0.15.0):
    // it loads none now, and is checked to stay so.
    const callers = ["../src/index.ts", "../../tools/preflight-check.ts", "../../tools/car-compare.ts"];
    const lines = callers.flatMap((rel) =>
      readFileSync(new URL(rel, import.meta.url), "utf8")
        .split("\n")
        .filter((line) => /loadConfig\(process\.env/.test(line))
        .map((line) => ({ rel, line })),
    );
    expect(lines).toHaveLength(2);
    for (const { rel, line } of lines) expect(line, rel).toContain("hostPathStyle()");
    expect(lines.map((l) => l.rel)).toEqual(["../src/index.ts", "../../tools/preflight-check.ts"]);
  });
});
