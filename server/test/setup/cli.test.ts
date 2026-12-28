import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { NativeHealth } from "../../src/nativeClient.js";
import { PolicyGuard, fileSha256 } from "../../src/policy.js";
import { SERVER_VERSION } from "../../src/server.js";
import type { HealthRun } from "../../src/setup/checks.js";
import { type SetupIo, USAGE, runSetup, terminalAsk } from "../../src/setup/cli.js";
import { configText } from "../../src/setup/configFile.js";

let home = "";
let ediabas = "";
let ecu = "";
let state = "";
let config = "";
let out = "";
let err = "";
let asked: string[] = [];
let healthRuns = 0;
const policy = PolicyGuard.load();

beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), "setup-cli-")));
  ediabas = join(home, "EDIABAS");
  ecu = join(ediabas, "Ecu");
  state = join(home, "my state");
  config = join(home, ".config", "bimmer-bridge", "config.json");
  mkdirSync(ecu, { recursive: true });
  for (const f of ["A.prg", "B.grp"]) writeFileSync(join(ecu, f), "");
  out = err = "";
  asked = [];
  healthRuns = 0;
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

/** `ediabasd health` as far as setup sees it: it reads the config it is given. */
async function health(_binary: string, path: string | undefined): Promise<HealthRun> {
  healthRuns++;
  let c: { ecuPath: string; stateDir: string };
  try {
    c = JSON.parse(readFileSync(path!, "utf8")) as typeof c;
  } catch (e) {
    return { failed: e instanceof SyntaxError ? "config: invalid JSON" : `config: cannot read ${path}` };
  }
  const h: NativeHealth = {
    engine: "ediabasd-zig", version: SERVER_VERSION, kline: "0.1.0", ecuPath: c.ecuPath,
    cable: { state: "absent", port: null, latency: null, holders: [] },
    policyVersion: policy.version, policySha256: policy.sha256,
    gate: { ruleVersion: 2, list: fileSha256()!.slice(0, 12), matches: true },
    latch: null, stateDir: c.stateDir, stateDirFrom: "config", latchPath: join(c.stateDir, "latch.json"), sentLog: 1,
  };
  return { health: h };
}

/** Runs setup; `answers` are given in turn, and a question after the last one fails the test. `answers` null: no terminal. */
function run(argv: string[], answers: (string | null)[] | null = null, o: Partial<SetupIo> = {}): Promise<number> {
  const left = answers === null ? [] : [...answers];
  return runSetup(argv, {
    env: { EDIABAS_LOCAL_CONFIG: join(home, "bridge.json"), EDIABASD_PATH: "/x/bin/ediabasd" },
    home, cwd: home, platform: "darwin", entry: "/x/libexec/bimmer-bridge/server/dist/setup.js", node: "/n/node",
    ask: answers === null ? undefined : async (q) => {
      asked.push(q);
      if (left.length === 0) throw new Error(`not expected: ${q}`);
      return left.shift()!;
    },
    health,
    out: (t) => { out += `${t}\n`; },
    err: (t) => { err += `${t}\n`; },
    ...o,
  });
}

/** Every path under the temp home with its size and time. */
function snapshot(dir = home): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = join(dir, e.name);
    const s = statSync(p);
    return [`${p} ${s.size} ${s.mtimeMs}`, ...(e.isDirectory() ? snapshot(p) : [])];
  });
}
function withConfig(text = configText(ecu, state)): string[] {
  mkdirSync(join(home, ".config", "bimmer-bridge"), { recursive: true });
  writeFileSync(config, text);
  return snapshot();
}

describe("with no config", () => {
  it("--ecu and --state: writes it, makes the state folder, checks, and prints what is next", async () => {
    expect(await run(["--ecu", ecu, "--state", state])).toBe(0);
    expect(readFileSync(config, "utf8")).toBe(configText(ecu, state));
    expect(statSync(state).mode & 0o777).toBe(0o700);
    expect(out).toContain(`Wrote ${config}`);
    expect(out).toContain("ok    2 SGBD files");
    expect(out).toContain("claude mcp add");
    expect(err).toBe("");
  });
  it("prints a registration that finds the config it wrote, with XDG_CONFIG_HOME set", async () => {
    const xdg = join(home, "dots");
    const env = { XDG_CONFIG_HOME: xdg, EDIABAS_LOCAL_CONFIG: join(xdg, "bimmer-bridge", "bridge.json"), EDIABASD_PATH: "/x/bin/ediabasd" };
    expect(await run(["--ecu", ecu, "--state", state], null, { env })).toBe(0);
    expect(existsSync(join(xdg, "bimmer-bridge", "config.json"))).toBe(true);
    expect(out).toContain(`"env": ${JSON.stringify({ XDG_CONFIG_HOME: xdg })}`);
  });
  it("asks for both, and an empty answer takes the state folder offered", async () => {
    expect(await run([], [`${ecu.replace(/ /g, "\\ ")} `, ""])).toBe(0);
    expect(asked).toHaveLength(2);
    expect(asked[1]).toContain(join(home, ".local", "state", "bimmer-bridge"));
    expect(readFileSync(config, "utf8")).toBe(configText(ecu, join(home, ".local", "state", "bimmer-bridge")));
  });
  it("offers the Ecu folder inside the one named: Enter takes it", async () => {
    expect(await run([], [ediabas, "", state])).toBe(0);
    expect(asked[1]).toContain(ecu);
    expect(readFileSync(config, "utf8")).toBe(configText(ecu, state));
  });
  it("offers the Ecu folder inside the one named: n asks for the folder again", async () => {
    expect(await run([], [ediabas, "n", ecu, state])).toBe(0);
    expect(asked[2]).toBe(asked[0]);
  });
  it("asks again after an empty answer or a folder with nothing in it", async () => {
    expect(await run([], ["", home, join(home, "missing"), ecu, state])).toBe(0);
    expect(asked.slice(0, 4)).toEqual([asked[0], asked[0], asked[0], asked[0]]);
  });
  it("--ecu with the folder above: refused, naming the Ecu folder, and nothing is written", async () => {
    const before = snapshot();
    expect(await run(["--ecu", ediabas, "--state", state])).toBe(1);
    expect(err).toContain(ecu);
    expect(snapshot()).toEqual(before);
  });
  it("writes the file ediabasdConfig names", async () => {
    const named = join(home, "elsewhere", "engine.json");
    writeFileSync(join(home, "bridge.json"), JSON.stringify({ ediabasdConfig: named }));
    expect(await run(["--ecu", ecu, "--state", state])).toBe(0);
    expect(existsSync(named)).toBe(true);
    expect(existsSync(config)).toBe(false);
  });
  it("an engine that refuses the config: its message, no config, no temp file, no state folder", async () => {
    expect(await run(["--ecu", ecu, "--state", state], null, { health: async () => ({ failed: "ecuPath: no" }) })).toBe(1);
    expect(err).toContain("ecuPath: no");
    expect(readdirSync(join(home, ".config", "bimmer-bridge"))).toEqual([]);
    expect(existsSync(state)).toBe(false);
    expect(out).not.toContain("claude mcp add");
  });
  it("--state that names a file: the path named, and nothing written", async () => {
    writeFileSync(state, "x");
    const before = snapshot();
    expect(await run(["--ecu", ecu, "--state", state])).toBe(1);
    expect(err).toContain(state);
    expect(snapshot()).toEqual(before);
  });
  it("--state under a file, which cannot be made: the path named, and no config", async () => {
    writeFileSync(join(home, "f"), "x");
    expect(await run(["--ecu", ecu, "--state", join(home, "f", "state")])).toBe(1);
    expect(err).toContain(join(home, "f", "state"));
    expect(existsSync(config)).toBe(false);
  });
  it.each([["the first question", [null]], ["the second", ["ECU", null]]])("Ctrl-C or Ctrl-D at %s: nothing is written, exit 1", async (_what, answers) => {
    const before = snapshot();
    expect(await run([], answers.map((a) => (a === "ECU" ? ecu : a)))).toBe(1);
    expect(err).toContain("Nothing was written");
    expect(snapshot()).toEqual(before);
  });
  it("without a terminal, names the option it needs", async () => {
    expect(await run([])).toBe(2);
    expect(err).toContain("--ecu");
    expect(await run(["--ecu", ecu])).toBe(2);
    expect(err).toContain("--state");
    expect(existsSync(config)).toBe(false);
  });
});

describe("with a config there", () => {
  it("asks nothing, changes nothing, checks, and prints what is next", async () => {
    const before = withConfig();
    expect(await run([], [])).toBe(0);
    expect(snapshot()).toEqual(before);
    expect(out).toContain(config);
    expect(out).toContain("claude mcp add");
  });
  it("another folder asked for: both shown, not changed, exit 1", async () => {
    const before = withConfig();
    const other = join(home, "Other");
    expect(await run(["--ecu", other])).toBe(1);
    expect(err).toContain(ecu);
    expect(err).toContain(other);
    expect(snapshot()).toEqual(before);
  });
  it("the same folders asked for: exit 0", async () => {
    withConfig();
    expect(await run(["--ecu", `${ecu}/`, "--state", state])).toBe(0);
  });
  it("one that is not JSON: not changed, the engine's message, no next steps, exit 1", async () => {
    const before = withConfig("{ oops");
    expect(await run(["--ecu", ecu])).toBe(1);
    expect(snapshot()).toEqual(before);
    expect(out).toContain("config: invalid JSON");
    expect(out).not.toContain("claude mcp add");
  });
  it("a link whose target is missing: not written through, exit 1", async () => {
    mkdirSync(join(home, ".config", "bimmer-bridge"), { recursive: true });
    symlinkSync(join(home, "dotfile.json"), config);
    expect(await run(["--ecu", ecu, "--state", state])).toBe(1);
    expect(existsSync(join(home, "dotfile.json"))).toBe(false);
  });
});

describe("--check", () => {
  it("changes nothing, asks nothing, prints no next steps, exit 0", async () => {
    const before = withConfig();
    expect(await run(["--check"], [])).toBe(0);
    expect(snapshot()).toEqual(before);
    expect(out).toMatch(/^ok {4}engine/);
    expect(out).toMatch(/^note {2}no K\+DCAN cable/m);
    expect(out).not.toContain("claude mcp add");
  });
  it("with no config: a failure that names the command, and still nothing written", async () => {
    const before = snapshot();
    expect(await run(["--check"])).toBe(1);
    expect(out).toMatch(/^FAIL {2}/m);
    expect(out).toContain("bimmer-bridge-setup");
    expect(snapshot()).toEqual(before);
  });
});

describe("the settings stop the engine", () => {
  it.each([["--check"], ["--ecu"]])("%s: the setting's own message, the engine is not run and nothing is written", async (option) => {
    writeFileSync(join(home, "bridge.json"), '{"backend": "vm"}');
    const before = snapshot();
    expect(await run(option === "--ecu" ? ["--ecu", ecu, "--state", state] : [option])).toBe(1);
    expect(out).toMatch(/^FAIL {2}.*vm/m);
    expect(healthRuns).toBe(0);
    expect(snapshot()).toEqual(before);
  });
});

describe("usage", () => {
  it.each([["--check with a folder", ["--check", "--ecu", "/x"]], ["an unknown option", ["--force"]], ["no value", ["--ecu"]], ["an empty value", ["--ecu", " "]], ["a word", ["x"]]])("%s: exit 2", async (_what, argv) => {
    expect(await run(argv)).toBe(2);
    expect(err).toContain(USAGE);
    expect(healthRuns).toBe(0);
  });
  it("--help: exit 0", async () => {
    expect(await run(["--help"])).toBe(0);
    expect(out).toContain(USAGE);
    expect(USAGE).toContain("the engine adds a line to its audit log");
  });
});

describe("terminalAsk", () => {
  it("gives the line typed", async () => {
    const input = new PassThrough();
    const ask = terminalAsk(input, new PassThrough());
    const a = ask("Folder: ");
    input.write("/a b\n");
    expect(await a).toBe("/a b");
    const b = ask("Next: ");
    input.write("\n");
    expect(await b).toBe("");
  });
  it("gives null when the input ends", async () => {
    const input = new PassThrough();
    const a = terminalAsk(input, new PassThrough())("Folder: ");
    input.end();
    expect(await a).toBeNull();
  });
});
