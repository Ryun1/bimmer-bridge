import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

// The script runs from a copy in a scratch git repo ({tmp}/dev/check-public-tree.sh), so the tree it
// checks is the scratch repo's. Offending values are built at run time: written out in this file, a
// VIN or an owner path would be a hit in the real tree.

const devDir = new URL("..", import.meta.url).pathname;
const repoRoot = new URL("../..", import.meta.url).pathname;
const SCRIPT = "check-public-tree.sh";

// A synthetic VIN, 17 characters (WB + 15 of the VIN alphabet, with digits) and its hex encoding.
const VIN = ["WB", "AXYZ12", "TEST", "05678"].join("");
const VIN_HEX = Buffer.from(VIN, "latin1").toString("hex");
const OWNER_PATH = ["", "Users", "alice", "projects", "x"].join("/");

// Git with no global or system settings (no signing, no hooks of the owner's).
const gitEnv = (home: string) => ({
  HOME: home,
  PATH: process.env.PATH ?? "/usr/bin:/bin",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.invalid",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.invalid",
});

let tmp = "";

function git(...args: string[]): string {
  const r = spawnSync("git", args, { cwd: tmp, encoding: "utf8", env: gitEnv(tmp) });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
}

function put(path: string, content: string | Buffer): void {
  mkdirSync(dirname(join(tmp, path)), { recursive: true });
  writeFileSync(join(tmp, path), content);
}

function commit(message: string, ...paths: string[]): void {
  git("add", "--", ...paths);
  git("commit", "-q", "-m", message);
}

function check(args: string[] = [], cwd = tmp) {
  const r = spawnSync("bash", [join(cwd, "dev", SCRIPT), ...args], {
    cwd,
    encoding: "utf8",
    timeout: 30_000,
    env: gitEnv(tmp),
  });
  return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
}

const lines = (s: string) => s.split("\n").filter((l) => l !== "");

beforeEach(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), "public-tree-")));
  git("init", "-q", "-b", "main");
  mkdirSync(join(tmp, "dev"));
  copyFileSync(join(devDir, SCRIPT), join(tmp, "dev", SCRIPT));
  put("README.md", "A clean tree.\n");
  commit("start", "dev", "README.md");
});

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

describe("check-public-tree.sh on a clean tree", () => {
  it("exits 0 and prints nothing", () => {
    put("src/a.ts", 'const home = "/Users/test/.config";\nconst me = "/Users/me/My Tools/x";\n');
    put("docs/history/old.md", `Built in ${OWNER_PATH} at the time.\n`);
    put("dev/session.json", '{"job": "STATUS_LESEN", "STAT_UBATT_WERT": 12.4}\n');
    put("notes/words.txt", "WBABCDEFGHJKLMNPR has no digit; sha512-xyzWbtAHNua4XJzUKca3OzKU mixes case.\n");
    put("gate/XGate.ini.example", "[x]\n");
    commit("clean files", "src", "docs", "dev/session.json", "notes", "gate");
    const r = check();
    expect(r.stdout).toBe("");
    expect(r.status).toBe(0);
  });
});

describe("check-public-tree.sh with one offender per rule", () => {
  const offenders: Array<[string, string | Buffer, RegExp]> = [
    ["ecu/D_MOTOR.prg", "x", /^bmw-file: ecu\/D_MOTOR\.prg /],
    ["ecu/E60.GRP", "x", /^bmw-file: ecu\/E60\.GRP /],
    ["ecu/STD.lib", "x", /^bmw-file: ecu\/STD\.lib /],
    ["win/api32.h", "x", /^bmw-file: win\/api32\.h /],
    ["win/tool.dll", "x", /^bmw-file: win\/tool\.dll /],
    ["win/tool.exe", "x", /^bmw-file: win\/tool\.exe /],
    ["win/EDIABAS.INI", "x", /^bmw-file: win\/EDIABAS\.INI /],
    ["notes/car.md", `The car is ${VIN}.\n`, /^vin: notes\/car\.md:1 /],
    ["notes/lower.txt", `vin=${VIN.toLowerCase()}\n`, /^vin: notes\/lower\.txt:1 /],
    ["notes/dump.txt", `first line\nresult 00${VIN_HEX.toUpperCase()}FF\n`, /^vin: notes\/dump\.txt:2 /],
    ["notes/raw.bin", Buffer.concat([Buffer.from([0, 1, 2]), Buffer.from(VIN, "latin1"), Buffer.from([0])]), /^vin: notes\/raw\.bin:1 /],
    ["src/paths.ts", `export const p = "${OWNER_PATH}";\n`, /^owner-path: src\/paths\.ts:1 /],
    ["dev/ident.json", '{"job": "IDENT", "ID_BMW_NR": "1234567"}\n', /^recording: dev\/ident\.json /],
    ["mac-mcp/test/data/fg.json", '{"results": [{"FG_NR": "XXXXXXX"}]}\n', /^recording: mac-mcp\/test\/data\/fg\.json /],
    ["dev/vin-key.json", '{"vin": "redacted"}\n', /^recording: dev\/vin-key\.json /],
    ["config.local.json", "{}\n", /^local-config: config\.local\.json /],
    ["vm/agent.token", "x\n", /^local-config: vm\/agent\.token /],
    ["token.txt", "x\n", /^local-config: token\.txt /],
    ["app/.env", "A=1\n", /^local-config: app\/\.env /],
    ["docs/local/notes.md", "x\n", /^local-doc: docs\/local\/notes\.md /],
  ];

  it("prints one line per offender and exits 1", () => {
    for (const [path, content] of offenders) put(path, content);
    commit("offenders", ...offenders.map(([p]) => p));
    const r = check();
    const out = lines(r.stdout);
    expect(r.status).toBe(1);
    expect(out).toHaveLength(offenders.length);
    for (const [, , re] of offenders) expect(out.filter((l) => re.test(l))).toHaveLength(1);
  });

  it("never prints the VIN or the owner path it found", () => {
    put("notes/car.md", `The car is ${VIN}.\n`);
    put("notes/dump.txt", `${VIN_HEX}\n`);
    put("src/paths.ts", `"${OWNER_PATH}"\n`);
    commit("offenders", "notes", "src");
    const r = check();
    expect(r.status).toBe(1);
    expect(lines(r.stdout)).toHaveLength(3);
    for (const secret of [VIN, VIN.toLowerCase(), VIN_HEX, "alice"]) expect(r.stdout + r.stderr).not.toContain(secret);
  });

  it("checks what is staged, not only what is committed", () => {
    put("ecu/D_MOTOR.prg", "x");
    git("add", "ecu/D_MOTOR.prg");
    const r = check();
    expect(r.status).toBe(1);
    expect(lines(r.stdout)).toEqual([expect.stringMatching(/^bmw-file: ecu\/D_MOTOR\.prg /)]);
  });

  it("does not read an owner path in the docs folders that keep history, but does read a VIN there", () => {
    for (const d of ["history", "superpowers", "research", "native"]) put(`docs/${d}/a.md`, `${OWNER_PATH}\n`);
    put("docs/native/b.md", `${VIN}\n`);
    commit("docs", "docs");
    const r = check();
    expect(lines(r.stdout)).toEqual([expect.stringMatching(/^vin: docs\/native\/b\.md:1 /)]);
    expect(r.status).toBe(1);
  });

  it("passes over an allowed hit, and lists it with its reason under --show-allowed", () => {
    // An entry of the script's own list: the agent's api32.dll wrapper, which plan 11 task 6 removes.
    put("vm-agent/EdiabasAgent/Ediabas/Api32.cs", "class Api32 {}\n");
    commit("allowed", "vm-agent");
    expect(check()).toMatchObject({ status: 0, stdout: "" });
    const shown = check(["--show-allowed"]);
    expect(shown.status).toBe(0);
    expect(lines(shown.stdout)).toEqual([
      expect.stringMatching(/^allowed: bmw-file: vm-agent\/EdiabasAgent\/Ediabas\/Api32\.cs .*\(allowed: .+\)$/),
    ]);
  });

  it("refuses an unknown option with exit 2", () => {
    expect(check(["--nope"]).status).toBe(2);
  });
});

describe("check-public-tree.sh --history", () => {
  it("finds an offender that a later commit removed, names the commit, and keeps the secret out", () => {
    put("notes/car.md", `The car is ${VIN}.\n`);
    put("ecu/D_MOTOR.prg", "x");
    commit("add", "notes", "ecu");
    const added = git("rev-parse", "--short", "HEAD");
    git("rm", "-q", "notes/car.md", "ecu/D_MOTOR.prg");
    git("commit", "-q", "-m", "remove");

    expect(check()).toMatchObject({ status: 0, stdout: "" });

    const r = check(["--history"]);
    const out = lines(r.stdout);
    expect(r.status).toBe(1);
    expect(out).toHaveLength(2);
    expect(out).toContainEqual(expect.stringMatching(new RegExp(`^vin: notes/car\\.md:1 .*\\(commit ${added}\\)$`)));
    expect(out).toContainEqual(expect.stringMatching(new RegExp(`^bmw-file: ecu/D_MOTOR\\.prg .*\\(commit ${added}\\)$`)));
    expect(r.stdout).not.toContain(VIN);
  });

  it("reads every ref, not only the branch checked out", () => {
    git("checkout", "-q", "-b", "side");
    put("token.txt", "x\n");
    commit("side", "token.txt");
    git("checkout", "-q", "main");
    expect(check().status).toBe(0);
    const r = check(["--history"]);
    expect(lines(r.stdout)).toEqual([expect.stringMatching(/^local-config: token\.txt /)]);
    expect(r.status).toBe(1);
  });

  it("exits 0 on a clean history", () => {
    expect(check(["--history"])).toMatchObject({ status: 0, stdout: "" });
  });
});

describe("check-public-tree.sh on this repo", () => {
  it("passes, and every entry of its allow list still matches a hit", () => {
    const r = check(["--show-allowed"], repoRoot);
    const fails = lines(r.stdout).filter((l) => !l.startsWith("allowed: "));
    expect(fails).toEqual([]);
    expect(r.status).toBe(0);
    // The list's entries are the lines `rule<TAB>path<TAB>reason` between the ALLOW markers.
    const script = readFileSync(join(devDir, SCRIPT), "utf8");
    const block = script.split("# ALLOW-BEGIN\n")[1]?.split("# ALLOW-END")[0] ?? "";
    const entries = block
      .split("\n")
      .filter((l) => l.trim() !== "" && !l.startsWith("#"))
      .map((l) => l.split("\t"));
    expect(entries.length).toBeGreaterThan(0);
    for (const [rule, path] of entries) {
      expect(lines(r.stdout).some((l) => l.startsWith(`allowed: ${rule}: ${path}`)), `${rule} ${path}`).toBe(true);
    }
  });
});
