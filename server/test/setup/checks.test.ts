import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadConfig } from "../../src/config.js";
import { checkEngineHealth, engineChecksFor, unlatchCommandFor } from "../../src/engineHealth.js";
import { MacLatch } from "../../src/macLatch.js";
import type { NativeHealth } from "../../src/nativeClient.js";
import { PolicyGuard, fileSha256 } from "../../src/policy.js";
import { SERVER_VERSION } from "../../src/server.js";
import { type HealthRun, checkLines, checksOf, runHealth } from "../../src/setup/checks.js";
import { TelegramRule } from "../../src/telegramRule.js";

let home = "";
let ecu = "";
let state = "";
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "setup-checks-"));
  ecu = join(home, "EDIABAS");
  state = join(home, "state");
  mkdirSync(ecu);
  mkdirSync(state);
  for (const f of ["A.prg", "B.prg"]) writeFileSync(join(ecu, f), "");
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

const load = (env: Record<string, string> = {}, settings?: string) => {
  const file = join(home, "bridge.json");
  if (settings !== undefined) writeFileSync(file, settings);
  return loadConfig({ EDIABAS_LOCAL_CONFIG: file, EDIABASD_PATH: join(home, "ediabasd"), ...env }, home, file, "macos", "darwin");
};
const policy = PolicyGuard.load();
const healthy = (o: Partial<NativeHealth> = {}): NativeHealth => ({
  engine: "ediabasd-zig",
  version: SERVER_VERSION,
  kline: "0.1.0",
  ecuPath: ecu,
  cable: { state: "free", port: "/dev/cu.usbserial-X", latency: null, holders: [] },
  policyVersion: policy.version,
  policySha256: policy.sha256,
  gate: { ruleVersion: 2, list: fileSha256()!.slice(0, 12), matches: true },
  latch: null,
  stateDir: state,
  stateDirFrom: "config",
  latchPath: join(state, "latch.json"),
  sentLog: 1,
  ...o,
});
const checks = (o: Partial<NativeHealth> = {}, loaded = load()) => checksOf(loaded, { health: healthy(o) });
const texts = (run: ReturnType<typeof checks>, level: string) => run.filter((c) => c.level === level).map((c) => c.text);

describe("checksOf", () => {
  it("all well: the engine, the match, the SGBD files and the cable are ok, and nothing else is said", () => {
    const r = checks();
    expect(r.map((c) => c.level)).toEqual(["ok", "ok", "ok", "ok"]);
    const text = checkLines(r);
    expect(text).toContain(`ok    engine ediabasd-zig ${SERVER_VERSION}`);
    expect(text).toContain(`2 SGBD files in ${ecu}`);
  });

  it.each([
    ["absent", { state: "absent", port: null }, /cable/],
    ["locked", { state: "locked", port: "/dev/cu.x" }, /another session/],
    ["unsupported", { state: "unsupported", port: "/dev/cu.x" }, /FT232R|not supported|unsupported/],
    ["open in another program", { state: "free", port: "/dev/cu.x", holders: [{ pid: 7, name: "screen" }] }, /screen \(pid 7\)/],
    ["not known to be free", { state: "free", port: "/dev/cu.x", holdersFailed: true }, /who has the cable open|could not/],
  ])("a cable that is %s is a note, never a failure", (_what, cable, text) => {
    const r = checks({ cable });
    expect(texts(r, "FAIL")).toEqual([]);
    expect(texts(r, "note").join("\n")).toMatch(text);
    // A person reads these at a terminal: bridge_health's words to Claude are not for them.
    expect(texts(r, "note").join("\n")).not.toMatch(/the user|bridge_health/);
  });

  it("an SGBD folder with no SGBD file fails, naming an Ecu folder inside that has some", () => {
    const empty = join(home, "empty");
    mkdirSync(empty);
    expect(texts(checks({ ecuPath: empty }), "FAIL")).toEqual([expect.stringContaining(empty)]);
    mkdirSync(join(empty, "Ecu"));
    writeFileSync(join(empty, "Ecu", "A.prg"), "");
    expect(texts(checks({ ecuPath: empty }), "FAIL")[0]).toContain(join(empty, "Ecu"));
  });

  it("with no config, the engine's message and the command that writes one", () => {
    const run: HealthRun = { failed: "config: cannot read /x/config.json (FileNotFound)" };
    const r = checksOf(load(), run);
    expect(r).toHaveLength(1);
    expect(r[0]!.level).toBe("FAIL");
    expect(r[0]!.text).toContain("config: cannot read /x/config.json (FileNotFound)");
    expect(r[0]!.text).toContain("bimmer-bridge-setup");
  });

  it("with a config the engine refuses, the file to fix", () => {
    const loaded = load();
    mkdirSync(join(home, ".config", "bimmer-bridge"), { recursive: true });
    writeFileSync(loaded.config.ediabasdConfig!, "{");
    expect(checksOf(loaded, { failed: "config: invalid JSON" })[0]!.text).toContain(`Fix ${loaded.config.ediabasdConfig}`);
  });

  it("an engine of another version fails, naming both", () => {
    const [text] = texts(checks({ version: "0.0.1" }), "FAIL");
    expect(text).toContain("0.0.1");
    expect(text).toContain(SERVER_VERSION);
  });

  it.each([
    ["a state folder from the environment", { stateDirFrom: "environment" as const }],
    ["another job policy", { policySha256: "0".repeat(64) }],
    ["another telegram rule", { gate: { ruleVersion: 2, list: "000000000000", matches: true } }],
  ])("%s fails with the words a car tool would refuse with", (_what, o) => {
    const loaded = load();
    const h = healthy(o);
    const engineChecks = engineChecksFor(loaded.config, {
      policySha256: policy.sha256, telegramsSha256: fileSha256(), telegramRule: TelegramRule.load(), macLatch: new MacLatch({ now: Date.now, log: () => {} }),
    });
    let refused = "";
    try {
      checkEngineHealth(h, engineChecks, true);
    } catch (e) {
      refused = (e as Error).message;
    }
    expect(refused).not.toBe("");
    expect(texts(checksOf(loaded, { health: h }), "FAIL")).toEqual([refused]);
  });

  it("a latch fails, telling the person at the terminal how to clear it", () => {
    const loaded = load();
    const [text, ...more] = texts(checks({ latch: { at: "2026-01-01T00:00:00Z", ecu: "X", job: "Y", what: "gate", reason: "service_not_allowed" } }, loaded), "FAIL");
    expect(more).toEqual([]);
    expect(text).toContain("latched since 2026-01-01T00:00:00Z");
    expect(text).toContain(unlatchCommandFor(loaded.config));
    expect(text).not.toMatch(/the user|the owner|Do not run/);
  });

  it("an SGBD folder that is not an absolute path fails: Claude starts the engine from another folder", () => {
    const was = process.cwd();
    process.chdir(home);
    try {
      expect(texts(checks({ ecuPath: "EDIABAS" }), "FAIL")).toEqual([expect.stringMatching(/EDIABAS is not an absolute path.*Set ecuPath/)]);
    } finally {
      process.chdir(was);
    }
  });

  it("an engine that did not run is not put down to its config", () => {
    const [text] = texts(checksOf(load(), { failed: "/x did not start (ENOENT)", engine: true }), "FAIL");
    expect(text).toContain("/x did not start (ENOENT)");
    expect(text).not.toMatch(/config/);
  });

  it("a setting that stops the engine fails with its own text, once", () => {
    const loaded = load({ EDIABAS_BACKEND: "vm" });
    const r = checksOf(loaded, { health: healthy() });
    expect(texts(r, "FAIL")).toEqual([loaded.config.backendError]);
    expect(texts(r, "note")).toEqual([]);
  });

  it("a settings warning is a note", () => {
    const loaded = load({}, '{"noSuchSetting": 1}');
    expect(loaded.warnings).toHaveLength(1);
    expect(texts(checksOf(loaded, { health: healthy() }), "note")).toEqual(loaded.warnings);
  });

  it("a HOME that is not absolute fails", () => {
    const loaded = loadConfig({}, "rel", undefined, "macos", "darwin");
    expect(loaded.fatal).toBeDefined();
    expect(texts(checksOf(loaded, { failed: "x" }), "FAIL")).toContain(loaded.fatal);
  });

  it("writes nothing: a state folder that is not there yet is not made, and is no failure", () => {
    const missing = join(home, "a", "state");
    const r = checks({ stateDir: missing, latchPath: join(missing, "latch.json") });
    expect(texts(r, "FAIL")).toEqual([]);
    expect(existsSync(join(home, "a"))).toBe(false);
    checks();
    expect(readdirSync(state)).toEqual([]);
  });

  it.skipIf(process.getuid?.() === 0)("a state folder this user cannot write fails, naming it", () => {
    chmodSync(state, 0o500);
    try {
      expect(texts(checks(), "FAIL")).toEqual([expect.stringContaining(state)]);
      const under = join(state, "new");
      expect(texts(checks({ stateDir: under, latchPath: join(under, "latch.json") }), "FAIL")).toEqual([expect.stringContaining(under)]);
    } finally {
      chmodSync(state, 0o700);
    }
  });
});

describe("runHealth", () => {
  const fake = (body: string) => {
    const p = join(home, "ediabasd");
    writeFileSync(p, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    return p;
  };
  it("runs `health --config <path>` and gives its answer", async () => {
    const p = fake(`[ "$1 $2 $3" = "health --config /c d.json" ] || exit 9\ncat '${join(home, "h.json")}'`);
    writeFileSync(join(home, "h.json"), JSON.stringify(healthy()));
    expect(await runHealth(p, "/c d.json", process.env)).toEqual({ health: healthy() });
  });
  it("gives every line the engine wrote when it refuses its config", async () => {
    const p = fake("echo 'ediabasd: ecuPath: /x is not a folder' >&2; echo 'ediabasd: latencyMs: must be 1 or 16 (got 3)' >&2; exit 78");
    expect(await runHealth(p, "/c", process.env)).toEqual({ failed: "ecuPath: /x is not a folder; latencyMs: must be 1 or 16 (got 3)" });
  });
  it("says so when there is no engine, or its answer is no health", async () => {
    const missing = join(home, "nothing");
    expect(await runHealth(missing, "/c", process.env)).toEqual({ failed: `${missing} did not start (ENOENT)`, engine: true });
    expect((await runHealth(fake("echo '{}'"), "/c", process.env) as { failed: string }).failed).toMatch(/not an answer/);
  });
  it("does not start an engine the pin refuses", async () => {
    const p = fake(`touch '${join(home, "ran")}'`);
    expect(await runHealth(p, "/c", process.env, () => ({ ok: false, message: "not the pinned build" }))).toEqual({ failed: "not the pinned build", engine: true });
    expect(existsSync(join(home, "ran"))).toBe(false);
  });
});
