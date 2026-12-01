import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_LOCAL_CONFIG_PATH, loadConfig, voltageSourceErrors } from "../src/config.js";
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
      voltageSources: [],
      backend: "vm",
      backendError: undefined,
      ediabasdPath: join(import.meta.dirname, "..", "..", "engine", "ediabasd-net", "bin", "Release", "net10.0", "ediabasd"),
      ediabasdConfig: undefined,
      dotnetRoot: undefined,
      describeEnginePath: undefined,
    });
    expect(warnings).toEqual([]);
  });

  it("backend defaults to vm", () => {
    expect(loadConfig({}, "/h").config.backend).toBe("vm");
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

  it("EDIABASD_PATH sets the engine's path", () => {
    expect(loadConfig({ EDIABASD_PATH: "~/bin/ediabasd" }, "/h").config.ediabasdPath).toBe("/h/bin/ediabasd");
  });

  it("EDIABASD_DESCRIBE_PATH sets the describe engine's path on native, ~ expanded; it is absent by default", () => {
    expect(loadConfig({ EDIABAS_BACKEND: "native" }, "/h").config.describeEnginePath).toBeUndefined();
    expect(loadConfig({ EDIABAS_BACKEND: "native", EDIABASD_DESCRIBE_PATH: "~/zig/ediabasd" }, "/h").config.describeEnginePath).toBe("/h/zig/ediabasd");
    expect(loadConfig({ EDIABAS_BACKEND: "native", EDIABASD_DESCRIBE_PATH: "  " }, "/h").config.describeEnginePath).toBeUndefined();
  });

  it("EDIABASD_DESCRIBE_PATH is ignored on the VM backend", () => {
    const { config, warnings } = loadConfig({ EDIABASD_DESCRIBE_PATH: "/zig/ediabasd" }, "/h");
    expect(config.backend).toBe("vm");
    expect(config.describeEnginePath).toBeUndefined();
    expect(warnings).toEqual([]);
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
      `${path}: unknown key "vmname" is ignored (known keys: vmName, vmMac, agentPort, voltageSources, backend, ediabasdPath, ediabasdConfig, dotnetRoot, describeEnginePath).`,
      `${path}: vmMac must be a non-empty string; it is ignored.`,
      `${path}: agentPort must be a whole number from 1 to 65535; it is ignored.`,
    ]);
  });

  it("config.local.json backend is read, and the env wins", () => {
    write({ backend: "native", ediabasdPath: "/opt/ediabasd", ediabasdConfig: "~/m2/e.json", dotnetRoot: "/opt/dotnet" });
    const { config, warnings } = loadConfig({}, "/h", path);
    expect(warnings).toEqual([]);
    expect(config.backend).toBe("native");
    expect(config.ediabasdPath).toBe("/opt/ediabasd");
    expect(config.ediabasdConfig).toBe("/h/m2/e.json");
    expect(config.dotnetRoot).toBe("/opt/dotnet");
    expect(loadConfig({ EDIABAS_BACKEND: "vm", EDIABASD_PATH: "/x/ediabasd" }, "/h", path).config).toMatchObject({ backend: "vm", ediabasdPath: "/x/ediabasd" });
  });

  it("config.local.json describeEnginePath is read on native, ~ expanded, and the env wins", () => {
    write({ backend: "native", describeEnginePath: "~/zig/ediabasd" });
    const { config, warnings } = loadConfig({}, "/h", path);
    expect(warnings).toEqual([]);
    expect(config.describeEnginePath).toBe("/h/zig/ediabasd");
    expect(loadConfig({ EDIABASD_DESCRIBE_PATH: "/env/ediabasd" }, "/h", path).config.describeEnginePath).toBe("/env/ediabasd");
  });

  it("config.local.json describeEnginePath is ignored with backend vm", () => {
    write({ backend: "vm", describeEnginePath: "/zig/ediabasd" });
    const { config, warnings } = loadConfig({}, "/h", path);
    expect(warnings).toEqual([]);
    expect(config.describeEnginePath).toBeUndefined();
    write({ backend: "native", describeEnginePath: "/zig/ediabasd" });
    expect(loadConfig({ EDIABAS_BACKEND: "vm" }, "/h", path).config.describeEnginePath).toBeUndefined();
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
