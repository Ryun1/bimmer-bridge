import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_LOCAL_CONFIG_PATH, loadWatchConfig } from "../src/config.js";

describe("loadWatchConfig", () => {
  it("uses the defaults when nothing is set", () => {
    const { config, warnings } = loadWatchConfig({}, "/Users/test");
    expect(config).toEqual({
      agentUrl: undefined,
      agentPort: 8765,
      vmMac: undefined,
      vmName: "Windows",
      utmConfigPath: "/Users/test/Library/Containers/com.utmapp.UTM/Data/Documents/Windows.utm/config.plist",
      envToken: undefined,
      keychainService: "ediabas-bridge",
      keychainAccount: "agent",
    });
    expect(warnings).toEqual([]);
  });

  it("reads every variable", () => {
    const { config, warnings } = loadWatchConfig(
      {
        EDIABAS_AGENT_URL: "http://10.0.0.5:9000/",
        EDIABAS_AGENT_PORT: "9001",
        EDIABAS_VM_MAC: "aa:bb:cc:dd:ee:ff",
        EDIABAS_VM_NAME: "Win11",
        EDIABAS_AGENT_TOKEN: "  tok  ",
      },
      "/Users/test",
    );
    expect(config).toEqual({
      agentUrl: "http://10.0.0.5:9000",
      agentPort: 9001,
      vmMac: "aa:bb:cc:dd:ee:ff",
      vmName: "Win11",
      utmConfigPath: "/Users/test/Library/Containers/com.utmapp.UTM/Data/Documents/Win11.utm/config.plist",
      envToken: "tok",
      keychainService: "ediabas-bridge",
      keychainAccount: "agent",
    });
    expect(warnings).toEqual([]);
  });

  it("treats empty strings as unset", () => {
    const { config } = loadWatchConfig({ EDIABAS_AGENT_URL: "", EDIABAS_AGENT_TOKEN: "   ", EDIABAS_VM_NAME: "" }, "/h");
    expect(config.agentUrl).toBeUndefined();
    expect(config.envToken).toBeUndefined();
    expect(config.vmName).toBe("Windows");
  });

  it("a bad EDIABAS_AGENT_PORT is a warning and the default", () => {
    const { config, warnings } = loadWatchConfig({ EDIABAS_AGENT_PORT: "abc" }, "/h");
    expect(config.agentPort).toBe(8765);
    expect(warnings).toEqual(["EDIABAS_AGENT_PORT is not a valid port; using 8765."]);
  });

  it("keeps an invalid agent URL, with a warning, so the tools can report it", () => {
    const { config, warnings } = loadWatchConfig({ EDIABAS_AGENT_URL: "not a url" }, "/h");
    expect(config.agentUrl).toBe("not a url");
    expect(warnings).toEqual(["EDIABAS_AGENT_URL is not a valid http(s) URL; every tool will report this until it is fixed."]);
  });
});

describe("config.local.json", () => {
  let dir: string;
  let path: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "vm-watch-config-"));
    path = join(dir, "config.local.json");
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const write = (value: unknown) => writeFileSync(path, typeof value === "string" ? value : JSON.stringify(value));

  it("is at the repo root", () => {
    expect(DEFAULT_LOCAL_CONFIG_PATH).toBe(join(import.meta.dirname, "..", "..", "..", "config.local.json"));
  });

  it("reads the VM's keys and passes over the bridge's", () => {
    write({ vmName: "Win11", agentPort: 8765, expectedModules: { always: ["X"] }, backend: "native" });
    const { config, warnings } = loadWatchConfig({}, "/h", path);
    expect(config).toMatchObject({ vmName: "Win11", agentPort: 8765, agentUrl: undefined });
    expect(warnings).toEqual([]);
  });

  it("passes over a key it does not know in silence too, and a bad value of the bridge's", () => {
    write({ _comment: "ignored", vmMacs: "x", capturesDir: "relative", preflight: 7, vmMac: "02:00:00:00:00:01", agentPort: 9002 });
    const { config, warnings } = loadWatchConfig({}, "/h", path);
    expect(warnings).toEqual([]);
    expect(config.vmName).toBe("Windows");
    expect(config.vmMac).toBe("02:00:00:00:00:01");
    expect(config.agentPort).toBe(9002);
  });

  it("warns about a key that differs from one of this server's only by case, and does not use it", () => {
    write({ vmname: "Win11", VMMAC: "02:00:00:00:00:09", agentport: 9002, AgentPort: 9003 });
    const { config, warnings } = loadWatchConfig({}, "/h", path);
    expect(warnings).toEqual([
      `${path}: unknown key "vmname" is ignored (did you mean "vmName"? Key names are case-sensitive).`,
      `${path}: unknown key "VMMAC" is ignored (did you mean "vmMac"? Key names are case-sensitive).`,
      `${path}: unknown key "agentport" is ignored (did you mean "agentPort"? Key names are case-sensitive).`,
      `${path}: unknown key "AgentPort" is ignored (did you mean "agentPort"? Key names are case-sensitive).`,
    ]);
    expect(config).toMatchObject({ vmName: "Windows", vmMac: undefined, agentPort: 8765 });
  });

  it("the environment wins, as in the bridge", () => {
    write({ vmName: "Win11" });
    expect(loadWatchConfig({ EDIABAS_VM_NAME: "Other", EDIABAS_AGENT_URL: "http://127.0.0.1:9/" }, "/h", path).config).toMatchObject({
      vmName: "Other",
      agentUrl: "http://127.0.0.1:9",
    });
    write({ vmName: "Win11", vmMac: "02:00:00:00:00:01", agentPort: 9002 });
    const { config } = loadWatchConfig({ EDIABAS_VM_NAME: "Other", EDIABAS_VM_MAC: "02:00:00:00:00:02", EDIABAS_AGENT_PORT: "9003" }, "/h", path);
    expect(config).toMatchObject({ vmName: "Other", vmMac: "02:00:00:00:00:02", agentPort: 9003 });
    expect(config.utmConfigPath).toBe("/h/Library/Containers/com.utmapp.UTM/Data/Documents/Other.utm/config.plist");
  });

  it("a bad agentPort is a warning and the default", () => {
    write({ vmName: "Win11", vmMac: "", agentPort: "8000" });
    const { config, warnings } = loadWatchConfig({}, "/h", path);
    expect(config.vmName).toBe("Win11");
    expect(config.vmMac).toBeUndefined();
    expect(config.agentPort).toBe(8765);
    expect(warnings).toEqual([
      `${path}: vmMac must be a non-empty string; it is ignored.`,
      `${path}: agentPort must be a whole number from 1 to 65535; it is ignored.`,
    ]);
  });

  it("a bad EDIABAS_AGENT_PORT falls back to the file's port", () => {
    write({ agentPort: 9002 });
    const { config, warnings } = loadWatchConfig({ EDIABAS_AGENT_PORT: "x" }, "/h", path);
    expect(config.agentPort).toBe(9002);
    expect(warnings).toEqual(["EDIABAS_AGENT_PORT is not a valid port; using 9002."]);
  });

  it("a missing file is fine, and none is read when no path is given", () => {
    expect(loadWatchConfig({}, "/h", join(dir, "nope.json")).warnings).toEqual([]);
    write("{ not json");
    expect(loadWatchConfig({}, "/h").warnings).toEqual([]);
  });

  it("invalid JSON and a non-object are warnings, not a crash", () => {
    write("{ not json");
    const bad = loadWatchConfig({}, "/h", path);
    expect(bad.config.vmName).toBe("Windows");
    expect(bad.warnings).toHaveLength(1);
    expect(bad.warnings[0]).toMatch(/config\.local\.json is not valid JSON .*; it is ignored\.$/);
    write([1]);
    expect(loadWatchConfig({}, "/h", path).warnings).toEqual([`${path} must hold one JSON object; it is ignored.`]);
  });
});
