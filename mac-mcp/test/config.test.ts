import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_EDIABASD_PATH, DEFAULT_LOCAL_CONFIG_PATH, hostPathStyle, loadConfig, voltageSourceErrors } from "../src/config.js";
import { PINNED_ENGINE_PATH } from "../src/enginePin.js";
import { PolicyGuard } from "../src/policy.js";

describe("loadConfig", () => {
  it("uses the documented defaults when nothing is set", () => {
    const { config, warnings } = loadConfig({}, "/Users/test");
    expect(config).toEqual({
      agentUrl: undefined,
      agentPort: 8765,
      vmMac: undefined,
      vmName: "Windows",
      utmConfigPath: "/Users/test/Library/Containers/com.utmapp.UTM/Data/Documents/Windows.utm/config.plist",
      envToken: undefined,
      auditLogPath: "/Users/test/Library/Logs/ediabas-bridge/audit.log",
      historyPath: "/Users/test/Library/Application Support/ediabas-bridge/last-reads.json",
      keychainService: "ediabas-bridge",
      keychainAccount: "agent",
      dataDir: "/Users/test/Library/Application Support/ediabas-bridge",
      capturesDir: "/Users/test/Library/Application Support/ediabas-bridge/captures",
      ownerStore: true,
      odometerOffsets: {},
      battery: {},
      expectedSilent: [],
      pinNotes: {},
      voltageSources: [],
      backend: "native",
      backendError: undefined,
      ediabasdPath: DEFAULT_EDIABASD_PATH,
      ediabasdConfig: "/Users/test/.config/bimmer-bridge/config.json",
      preflight: "enforce",
      preflightExceptions: [],
      trendCodes: [],
      moduleLabels: {},
      optionChecks: [],
    });
    expect(warnings).toEqual([]);
  });

  it("backend defaults to native", () => {
    expect(loadConfig({}, "/h").config.backend).toBe("native");
  });

  it("an agent URL with no backend named means the VM", () => {
    expect(loadConfig({ EDIABAS_AGENT_URL: "http://127.0.0.1:8765" }, "/h").config.backend).toBe("vm");
    expect(loadConfig({ EDIABAS_AGENT_URL: "  " }, "/h").config.backend).toBe("native");
    expect(loadConfig({ EDIABAS_AGENT_URL: "http://127.0.0.1:8765", EDIABAS_BACKEND: "native" }, "/h").config.backend).toBe("native");
  });

  it("EDIABAS_BACKEND=vm selects vm", () => {
    const { config, warnings } = loadConfig({ EDIABAS_BACKEND: "vm" }, "/h");
    expect(config.backend).toBe("vm");
    expect(config.backendError).toBeUndefined();
    expect(warnings).toEqual([]);
  });

  it("EDIABAS_BACKEND=native selects native", () => {
    const { config, warnings } = loadConfig({ EDIABAS_BACKEND: "native" }, "/h");
    expect(config.backend).toBe("native");
    expect(config.backendError).toBeUndefined();
    expect(warnings).toEqual([]);
  });

  it("an unknown backend is a config error", () => {
    const { config, warnings } = loadConfig({ EDIABAS_BACKEND: "wine" }, "/h");
    expect(config.backendError).toMatch(/EDIABAS_BACKEND.*"wine".*vm or native/);
    expect(warnings).toHaveLength(1);
  });

  describe("on native the engine's config is always named", () => {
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

    it("the VM backend gets no default", () => {
      expect(loadConfig({ EDIABAS_BACKEND: "vm" }, "/h").config.ediabasdConfig).toBeUndefined();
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
    expect(loadConfig({ EDIABAS_BACKEND: "vm", EDIABASD_DESCRIBE_PATH: "zig/ediabasd" }, "/h").warnings).toEqual(warnings);
    expect(loadConfig({ EDIABAS_BACKEND: "native", EDIABASD_DESCRIBE_PATH: "  " }, "/h").warnings).toEqual([]);
  });

  it("config.local.example.json copied as is changes nothing", () => {
    const example = join(import.meta.dirname, "..", "..", "config.local.example.json");
    const { config, warnings } = loadConfig({}, "/Users/test", example);
    expect(warnings).toEqual([]);
    expect(config).toEqual(loadConfig({}, "/Users/test").config);
  });

  it("reads every variable", () => {
    const { config } = loadConfig(
      {
        EDIABAS_AGENT_URL: "http://10.0.0.5:9000/",
        EDIABAS_AGENT_PORT: "9001",
        EDIABAS_VM_MAC: "aa:bb:cc:dd:ee:ff",
        EDIABAS_VM_NAME: "Win11",
        EDIABAS_AGENT_TOKEN: "  tok  ",
        EDIABAS_AUDIT_LOG: "~/x/audit.log",
        EDIABAS_HISTORY_FILE: "~/x/last-reads.json",
      },
      "/Users/test",
    );
    expect(config.agentUrl).toBe("http://10.0.0.5:9000");
    expect(config.agentPort).toBe(9001);
    expect(config.vmMac).toBe("aa:bb:cc:dd:ee:ff");
    expect(config.vmName).toBe("Win11");
    expect(config.utmConfigPath).toBe("/Users/test/Library/Containers/com.utmapp.UTM/Data/Documents/Win11.utm/config.plist");
    expect(config.envToken).toBe("tok");
    expect(config.auditLogPath).toBe("/Users/test/x/audit.log");
    expect(config.historyPath).toBe("/Users/test/x/last-reads.json");
  });

  it("stores no previous reads for an agent URL from EDIABAS_AGENT_URL (dev/replay), unless EDIABAS_HISTORY_FILE is set", () => {
    expect(loadConfig({ EDIABAS_AGENT_URL: "http://127.0.0.1:8765" }, "/Users/test").config.historyPath).toBeUndefined();
    expect(loadConfig({ EDIABAS_AGENT_URL: "http://127.0.0.1:8765", EDIABAS_HISTORY_FILE: "/tmp/x.json" }, "/Users/test").config.historyPath).toBe("/tmp/x.json");
    // The native backend never uses the agent URL: a leftover one does not turn the store off.
    expect(loadConfig({ EDIABAS_AGENT_URL: "http://127.0.0.1:8765", EDIABAS_BACKEND: "native" }, "/Users/test").config.historyPath).toBe(
      "/Users/test/Library/Application Support/ediabas-bridge/last-reads.json",
    );
    // An unknown backend falls back to the VM tools, so the dev rule still holds.
    expect(loadConfig({ EDIABAS_AGENT_URL: "http://127.0.0.1:8765", EDIABAS_BACKEND: "wine" }, "/Users/test").config.historyPath).toBeUndefined();
    // Production (discovery, no EDIABAS_AGENT_URL) keeps the default store.
    expect(loadConfig({ EDIABAS_AGENT_URL: "  " }, "/Users/test").config.historyPath).toBe("/Users/test/Library/Application Support/ediabas-bridge/last-reads.json");
  });

  it("treats empty strings as unset", () => {
    const { config } = loadConfig(
      { EDIABAS_AGENT_URL: "", EDIABAS_AGENT_TOKEN: "   ", EDIABAS_VM_NAME: "" },
      "/h",
    );
    expect(config.agentUrl).toBeUndefined();
    expect(config.envToken).toBeUndefined();
    expect(config.vmName).toBe("Windows");
  });

  it("falls back to the default port with a warning on a bad port", () => {
    const { config, warnings } = loadConfig({ EDIABAS_AGENT_PORT: "abc" }, "/h");
    expect(config.agentPort).toBe(8765);
    expect(warnings.join("\n")).toMatch(/EDIABAS_AGENT_PORT/);
  });

  it("keeps an invalid agent URL so tools can report it", () => {
    const { config, warnings } = loadConfig({ EDIABAS_AGENT_URL: "not a url" }, "/h");
    expect(config.agentUrl).toBe("not a url");
    expect(warnings.join("\n")).toMatch(/EDIABAS_AGENT_URL/);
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
    write({ _comment: "ignored", vmName: "Win11", vmMac: "02:00:00:00:00:01", agentPort: 9002 });
    const { config, warnings } = loadConfig({}, "/h", path);
    expect(warnings).toEqual([]);
    expect(config.vmName).toBe("Win11");
    expect(config.vmMac).toBe("02:00:00:00:00:01");
    expect(config.agentPort).toBe(9002);
    expect(config.utmConfigPath).toBe("/h/Library/Containers/com.utmapp.UTM/Data/Documents/Win11.utm/config.plist");
  });

  it("loses to the environment", () => {
    write({ vmName: "Win11", vmMac: "02:00:00:00:00:01", agentPort: 9002 });
    const { config } = loadConfig({ EDIABAS_VM_NAME: "Other", EDIABAS_VM_MAC: "02:00:00:00:00:02", EDIABAS_AGENT_PORT: "9003" }, "/h", path);
    expect(config.vmName).toBe("Other");
    expect(config.vmMac).toBe("02:00:00:00:00:02");
    expect(config.agentPort).toBe(9003);
  });

  it("leaves the MAC unset (read from UTM later) and the defaults when it does not set them", () => {
    write({ vmName: "Win11" });
    const { config } = loadConfig({}, "/h", path);
    expect(config.vmMac).toBeUndefined();
    expect(config.agentPort).toBe(8765);
  });

  it("a bad EDIABAS_AGENT_PORT falls back to the file's port", () => {
    write({ agentPort: 9002 });
    const { config, warnings } = loadConfig({ EDIABAS_AGENT_PORT: "x" }, "/h", path);
    expect(config.agentPort).toBe(9002);
    expect(warnings).toEqual(["EDIABAS_AGENT_PORT is not a valid port; using 9002."]);
  });

  it("a missing file is fine and not read when no path is given", () => {
    expect(loadConfig({}, "/h", join(dir, "nope.json")).warnings).toEqual([]);
    write("{ not json");
    expect(loadConfig({}, "/h").warnings).toEqual([]);
  });

  it("invalid JSON is a warning, not a crash", () => {
    write("{ not json");
    const { config, warnings } = loadConfig({}, "/h", path);
    expect(config.vmName).toBe("Windows");
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/config\.local\.json is not valid JSON .*; it is ignored\.$/);
  });

  it("a non-object is a warning", () => {
    write([1]);
    expect(loadConfig({}, "/h", path).warnings[0]).toMatch(/must hold one JSON object/);
  });

  it("unknown keys and bad values are warnings; the valid keys still apply", () => {
    write({ vmname: "x", vmName: "Win11", vmMac: "", agentPort: "8000" });
    const { config, warnings } = loadConfig({}, "/h", path);
    expect(config.vmName).toBe("Win11");
    expect(config.vmMac).toBeUndefined();
    expect(config.agentPort).toBe(8765);
    expect(warnings).toEqual([
      `${path}: unknown key "vmname" is ignored (known keys: vmName, vmMac, agentPort, voltageSources, odometerOffsets, battery, expectedSilent, pinNotes, capturesDir, expectedModules, preflight, preflightExceptions, trend, moduleLabels, optionChecks, backend, ediabasdPath, ediabasdConfig, vehicleOrder).`,
      `${path}: vmMac must be a non-empty string; it is ignored.`,
      `${path}: agentPort must be a whole number from 1 to 65535; it is ignored.`,
    ]);
  });

  it("config.local.json backend is read, and the env wins", () => {
    write({ backend: "native", ediabasdPath: "/opt/ediabasd", ediabasdConfig: "~/m2/e.json" });
    const { config, warnings } = loadConfig({}, "/h", path);
    expect(warnings).toEqual([]);
    expect(config.backend).toBe("native");
    expect(config.ediabasdPath).toBe("/opt/ediabasd");
    expect(config.ediabasdConfig).toBe("/h/m2/e.json");
    expect(loadConfig({ EDIABAS_BACKEND: "vm", EDIABASD_PATH: "/x/ediabasd" }, "/h", path).config).toMatchObject({ backend: "vm", ediabasdPath: "/x/ediabasd" });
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
        expect(config.backend).toBe("native");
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

    it("on the VM backend a relative engine path is a warning and is ignored", () => {
      write({ backend: "vm", ediabasdPath: "ediabasd", ediabasdConfig: "e.json" });
      const { config, warnings } = loadConfig({}, "/h", path);
      expect(config.backendError).toBeUndefined();
      expect(config.ediabasdPath).toBe(loadConfig({}, "/h").config.ediabasdPath);
      expect(config.ediabasdConfig).toBeUndefined();
      expect(warnings).toEqual(["ediabasdPath", "ediabasdConfig"].map((k) => `${path}: ${k} must be an absolute path or start with ~/; it is ignored.`));
      expect(loadConfig({ EDIABAS_BACKEND: "vm", EDIABASD_PATH: "ediabasd" }, "/h").warnings).toEqual(["EDIABASD_PATH must be an absolute path or start with ~/; it is ignored."]);
    });
  });

  it("an unknown backend in config.local.json is a config error", () => {
    write({ backend: "both" });
    expect(loadConfig({}, "/h", path).config.backendError).toMatch(/backend.*"both".*vm or native/);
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

  it("dataDir follows EDIABAS_DATA_DIR and is undefined for an EDIABAS_AGENT_URL server", () => {
    expect(loadConfig({}, "/h").config.dataDir).toBe("/h/Library/Application Support/ediabas-bridge");
    expect(loadConfig({ EDIABAS_DATA_DIR: "~/data" }, "/h").config.dataDir).toBe("/h/data");
    const dev = loadConfig({ EDIABAS_AGENT_URL: "http://127.0.0.1:8765" }, "/h").config;
    expect(dev.dataDir).toBeUndefined();
    expect(dev.capturesDir).toBeUndefined();
    const devWithDir = loadConfig({ EDIABAS_AGENT_URL: "http://127.0.0.1:8765", EDIABAS_DATA_DIR: "/d" }, "/h").config;
    expect(devWithDir.dataDir).toBe("/d");
    expect(devWithDir.capturesDir).toBe("/d/captures");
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
  it("xdg: the explicit variables still win, and a replay agent still has no store", () => {
    const c = loadConfig({ EDIABAS_DATA_DIR: "~/x", EDIABAS_AUDIT_LOG: "/a.log" }, "/home/t", undefined, "xdg").config;
    expect(c.dataDir).toBe("/home/t/x");
    expect(c.capturesDir).toBe("/home/t/x/captures");
    expect(c.auditLogPath).toBe("/a.log");
    expect(loadConfig({ EDIABAS_HISTORY_FILE: "~/h.json" }, "/home/t", undefined, "xdg").config.historyPath).toBe("/home/t/h.json");
    const replay = loadConfig({ EDIABAS_AGENT_URL: "http://127.0.0.1:1" }, "/home/t", undefined, "xdg").config;
    expect(replay.dataDir).toBeUndefined();
    expect(replay.historyPath).toBeUndefined();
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
    const callers = [
      "../src/index.ts",
      "../../dev/car-compare.ts",
      "../../dev/preflight-check.ts",
      "../../dev/describe-diff.ts",
      "../../dev/record-server.ts",
    ];
    const lines = callers.flatMap((rel) =>
      readFileSync(new URL(rel, import.meta.url), "utf8")
        .split("\n")
        .filter((line) => /loadConfig\(process\.env/.test(line))
        .map((line) => ({ rel, line })),
    );
    expect(lines).toHaveLength(5);
    for (const { rel, line } of lines) expect(line, rel).toContain("hostPathStyle()");
    expect(new Set(lines.map((l) => l.rel)).size).toBe(5);
  });
});
