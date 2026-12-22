import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { makeTempRepo, type TempRepo } from "./tempRepo.ts";

// The script runs from a copy in a scratch git repo ({tmp}/scripts/check-public-tree.sh), so the tree it
// checks is the scratch repo's. Offending values are built at run time: written out in this file, a
// VIN or an owner path would be a hit in the real tree.

const scriptsDir = new URL("../../scripts/", import.meta.url).pathname;
const repoRoot = new URL("../..", import.meta.url).pathname;
const SCRIPT = "check-public-tree.sh";

// A synthetic VIN, 17 characters (WB + 15 of the VIN alphabet, with digits) and its hex encoding.
const VIN = ["WB", "AXYZ12", "TEST", "05678"].join("");
const VIN_HEX = Buffer.from(VIN, "latin1").toString("hex");
const OWNER_PATH = ["", "Users", "alice", "projects", "x"].join("/");
// The scrubber's synthetic VIN, which the script's allow list passes by value.
const SYNTH_VIN = ["WBASYNTH", "0TEST1234"].join("");

// The scratch repo comes from tempRepo.ts: git with no inherited GIT_ variable (a hook's GIT_DIR would
// otherwise send it to the checkout being pushed), no global or system settings (no signing, no hooks
// of the owner's), and only PATH and HOME (the repo) from this process. The script gets the same.
let repo: TempRepo;
let tmp = "";

const git = (...args: string[]): string => repo.git(...args);
const put = (path: string, content: string | Buffer): void => repo.put(path, content);

function commit(message: string, ...paths: string[]): void {
  git("add", "--", ...paths);
  git("commit", "-q", "-m", message);
}

function check(args: string[] = [], cwd = tmp) {
  const r = spawnSync("bash", [join(cwd, "scripts", SCRIPT), ...args], {
    cwd,
    encoding: "utf8",
    timeout: 30_000,
    env: repo.env,
  });
  return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
}

const lines = (s: string) => s.split("\n").filter((l) => l !== "");
// The script's own allow list holds the synthetic VIN, so the copy in each scratch repo is an allowed hit.
const notTheScript = (l: string) => !l.startsWith(`allowed: vin: scripts/${SCRIPT}:`);

beforeEach(() => {
  repo = makeTempRepo("public-tree-", { parentEnv: { PATH: process.env.PATH ?? "/usr/bin:/bin" }, extraEnv: (dir) => ({ HOME: dir }) });
  tmp = repo.dir;
  mkdirSync(join(tmp, "scripts"));
  copyFileSync(join(scriptsDir, SCRIPT), join(tmp, "scripts", SCRIPT));
  put("README.md", "A clean tree.\n");
  commit("start", "scripts", "README.md");
});

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

describe("check-public-tree.sh on a clean tree", () => {
  it("exits 0 and prints nothing", () => {
    put("src/a.ts", 'const home = "/Users/test/.config";\nconst me = "/Users/me/My Tools/x";\n');
    put("docs/history/old.md", `Built in ${OWNER_PATH} at the time.\n`);
    put("tools/session.json", '{"job": "STATUS_LESEN", "STAT_UBATT_WERT": 12.4}\n');
    put("notes/words.txt", "WBABCDEFGHJKLMNPR has no digit; sha512-xyzWbtAHNua4XJzUKca3OzKU mixes case.\n");
    put("examples/Settings.ini.example", "[x]\n");
    commit("clean files", "src", "docs", "tools/session.json", "notes", "examples");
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
    ["tools/ident.json", '{"job": "IDENT", "ID_BMW_NR": "1234567"}\n', /^recording: tools\/ident\.json /],
    ["scripts/ident.json", '{"job": "IDENT", "ID_BMW_NR": "1234567"}\n', /^recording: scripts\/ident\.json /],
    // dev/ held tools/ and scripts/ (and reference/harness/, policy/cases/golden/) before: older commits.
    ["dev/ident.json", '{"job": "IDENT", "ID_BMW_NR": "1234567"}\n', /^recording: dev\/ident\.json /],
    ["reference/harness/coverage/ident.json", '{"job": "IDENT", "ID_BMW_NR": "1234567"}\n', /^recording: reference\/harness\/coverage\/ident\.json /],
    ["policy/cases/jobs/ident.json", '{"job": "IDENT", "ID_BMW_NR": "1234567"}\n', /^recording: policy\/cases\/jobs\/ident\.json /],
    ["policy/cases/golden/ident.json", '{"job": "IDENT", "ID_BMW_NR": "1234567"}\n', /^recording: policy\/cases\/golden\/ident\.json /],
    ["server/test/data/fg.json", '{"results": [{"FG_NR": "XXXXXXX"}]}\n', /^recording: server\/test\/data\/fg\.json /],
    // server/ was mac-mcp/ before: older commits.
    ["mac-mcp/test/data/fg.json", '{"results": [{"FG_NR": "XXXXXXX"}]}\n', /^recording: mac-mcp\/test\/data\/fg\.json /],
    ["tools/sessions/vin-key.json", '{"vin": "redacted"}\n', /^recording: tools\/sessions\/vin-key\.json /],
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
    // docs/history/ and its folders, and the old names of those folders that older commits hold.
    for (const d of ["history", "history/plans", "history/specs", "history/results", "history/research", "superpowers", "research", "native"]) put(`docs/${d}/a.md`, `${OWNER_PATH}\n`);
    put("docs/history/results/b.md", `${VIN}\n`);
    commit("docs", "docs");
    const r = check();
    expect(lines(r.stdout)).toEqual([expect.stringMatching(/^vin: docs\/history\/results\/b\.md:1 /)]);
    expect(r.status).toBe(1);
  });

  it("reads an owner path in docs/history/spikes/, which was not exempt before it moved there", () => {
    put("docs/history/spikes/a.md", `${OWNER_PATH}\n`);
    put("docs/history/spikes-old/a.md", `${OWNER_PATH}\n`);
    commit("docs", "docs");
    const r = check();
    // Only spikes/ itself: another folder under docs/history/ stays exempt as before.
    expect(lines(r.stdout)).toEqual([expect.stringMatching(/^owner-path: docs\/history\/spikes\/a\.md:1 /)]);
    expect(r.status).toBe(1);
    expect(r.stdout).not.toContain("alice");
  });

  it("passes over an allowed hit, and lists it with its reason under --show-allowed", () => {
    // A path entry added to the scratch copy's list (the script's own list has none left since plan 11 task 6).
    const copy = join(tmp, "scripts", SCRIPT);
    writeFileSync(copy, readFileSync(copy, "utf8").replace("# ALLOW-BEGIN\n", "# ALLOW-BEGIN\nbmw-file\tsrc/Api32Wrapper.cs\ta wrapper's source, not a BMW file\n"));
    put("src/Api32Wrapper.cs", "class Api32 {}\n");
    commit("allowed", "scripts", "src");
    expect(check()).toMatchObject({ status: 0, stdout: "" });
    const shown = check(["--show-allowed"]);
    expect(shown.status).toBe(0);
    expect(lines(shown.stdout).filter(notTheScript)).toEqual([
      expect.stringMatching(/^allowed: bmw-file: src\/Api32Wrapper\.cs .*\(allowed: a wrapper's source, not a BMW file\)$/),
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

describe("check-public-tree.sh after review", () => {
  it("finds a VIN that starts inside a mixed-case window it passed over (I2)", () => {
    put("notes/a.txt", `xwb${VIN}\n`);
    commit("a", "notes");
    const r = check();
    expect(lines(r.stdout)).toEqual([expect.stringMatching(/^vin: notes\/a\.txt:1 /)]);
    expect(r.status).toBe(1);
  });

  it("passes the synthetic VIN by its value, in any file, but not another VIN in an allowed file (I3)", () => {
    put("notes/synth.md", `the scrubber's ${SYNTH_VIN}\n`);
    put("docs/history/plans/2026-12-05-publish.md", `synthetic ${SYNTH_VIN}\nreal ${VIN}\n`);
    put("tools/test/scrub.test.ts", `const v = "${VIN}";\n`);
    commit("a", "notes", "docs", "tools/test");
    const r = check(["--show-allowed"]);
    const out = lines(r.stdout);
    expect(out.filter((l) => !l.startsWith("allowed: ")).sort()).toEqual([
      expect.stringMatching(/^vin: docs\/history\/plans\/2026-12-05-publish\.md:2 /),
      expect.stringMatching(/^vin: tools\/test\/scrub\.test\.ts:1 /),
    ]);
    expect(out.filter((l) => l.startsWith("allowed: ")).filter(notTheScript).sort()).toEqual([
      expect.stringMatching(/^allowed: vin: docs\/history\/plans\/2026-12-05-publish\.md:1 /),
      expect.stringMatching(/^allowed: vin: notes\/synth\.md:1 /),
    ]);
    expect(r.status).toBe(1);
    expect(r.stdout).not.toContain(SYNTH_VIN);
  });

  it("reads hex VINs with separators, 0x prefixes, lower-case digits and an odd start (M1)", () => {
    const bytes = [...Buffer.from(VIN, "latin1")].map((b) => b.toString(16).padStart(2, "0"));
    put("notes/spaced.txt", `${bytes.join(" ").toUpperCase()}\n`);
    put("notes/commas.txt", `{${bytes.map((b) => `0x${b}`).join(", ")}}\n`);
    put("notes/dashes.txt", `${bytes.join("-")}\n`);
    put("notes/odd.txt", `a${bytes.join("")}\n`);
    commit("a", "notes");
    const r = check();
    expect(lines(r.stdout).sort()).toEqual([
      expect.stringMatching(/^vin: notes\/commas\.txt:1 /),
      expect.stringMatching(/^vin: notes\/dashes\.txt:1 /),
      expect.stringMatching(/^vin: notes\/odd\.txt:1 /),
      expect.stringMatching(/^vin: notes\/spaced\.txt:1 /),
    ]);
  });

  it("reads inside a gzip file (M2)", () => {
    put("notes/trace.gz", gzipSync(Buffer.from(`one\nthe car ${VIN}\n`)));
    commit("a", "notes");
    const r = check();
    expect(lines(r.stdout)).toEqual([expect.stringMatching(/^vin: notes\/trace\.gz:2 .*gzip/)]);
    expect(r.status).toBe(1);
  });

  it("finds Windows and Linux home folders, but not the tests' names (M3)", () => {
    put("src/win.ts", 'const p = "C:\\\\Users\\\\' + "alice" + '\\\\x";\n');
    put("src/win1.txt", "C:\\Users\\" + "alice" + "\\x\n");
    put("src/linux.sh", "cd /home/" + "alice" + "/x\n");
    put("src/ok.ts", 'const a = "/home/t/.local"; const b = "C:\\\\Users\\\\synthuser\\\\x"; const c = "$ROOT/home/.local";\n');
    commit("a", "src");
    const r = check();
    expect(lines(r.stdout).sort()).toEqual([
      expect.stringMatching(/^owner-path: src\/linux\.sh:1 /),
      expect.stringMatching(/^owner-path: src\/win\.ts:1 /),
      expect.stringMatching(/^owner-path: src\/win1\.txt:1 /),
    ]);
  });

  it("reads a file whose name holds a newline, and prints the name on one line (M4)", () => {
    put("notes/a\nb.md", `${VIN}\n`);
    commit("a", "notes");
    const r = check();
    expect(lines(r.stdout)).toEqual([expect.stringMatching(/^vin: notes\/a\\nb\.md:1 /)]);
  });

  it("names a recording's key only by its first part (M5), and reads .jsonl and .ndjson (M6)", () => {
    put("tools/a.jsonl", '{"ID_BMW_NR": "1"}\n');
    put("server/test/data/b.ndjson", '{"SERIENNUMMER": "1"}\n');
    commit("a", "tools", "server");
    const r = check();
    expect(lines(r.stdout).sort()).toEqual([
      expect.stringMatching(/^recording: server\/test\/data\/b\.ndjson /),
      expect.stringMatching(/^recording: tools\/a\.jsonl /),
    ]);
    expect(r.stdout).not.toContain("BMW_NR");
    expect(r.stdout).not.toContain("SERIENNUMMER");
  });

  it("finds .env.local as well as .env (M7)", () => {
    put("app/.env.local", "A=1\n");
    commit("a", "app");
    expect(lines(check().stdout)).toEqual([expect.stringMatching(/^local-config: app\/\.env\.local /)]);
  });

  it("names the commit of a path with glob characters literally (M8)", () => {
    put("ecu/xy.prg", "x");
    commit("first", "ecu/xy.prg");
    put("ecu/x*.prg", "y");
    commit("second", "ecu/x*.prg");
    const second = git("rev-parse", "--short", "HEAD");
    const out = lines(check(["--history"]).stdout);
    expect(out).toContainEqual(expect.stringMatching(new RegExp(`^bmw-file: ecu/x\\*\\.prg .*\\(commit ${second}\\)$`)));
  });

  it("finds in --history a path with non-ASCII characters that a later commit removed (I1)", () => {
    put("ecu/Mötor.prg", "x");
    commit("add", "ecu");
    git("rm", "-q", "ecu/Mötor.prg");
    git("commit", "-q", "-m", "remove");
    const r = check(["--history"]);
    expect(lines(r.stdout)).toEqual([expect.stringMatching(/^bmw-file: ecu\/Mötor\.prg /)]);
    expect(r.status).toBe(1);
  });
});

describe("check-public-tree.sh on this repo", () => {
  it("passes, and every entry of its allow list still matches a hit", () => {
    const r = check(["--show-allowed"], repoRoot);
    const fails = lines(r.stdout).filter((l) => !l.startsWith("allowed: "));
    expect(fails).toEqual([]);
    expect(r.status).toBe(0);
    // The list's entries are the lines `rule<TAB>path<TAB>reason` between the ALLOW markers.
    const script = readFileSync(join(scriptsDir, SCRIPT), "utf8");
    const block = script.split("# ALLOW-BEGIN\n")[1]?.split("# ALLOW-END")[0] ?? "";
    const entries = block
      .split("\n")
      .filter((l) => l.trim() !== "" && !l.startsWith("#"))
      .map((l) => l.split("\t"));
    expect(entries.length).toBeGreaterThan(0);
    // An entry is by path (rule<TAB>path<TAB>reason) or, for a content rule, by value
    // (rule<TAB>value:VALUE<TAB>reason): a value entry is matched by its reason, which the line shows.
    for (const [rule = "", path = "", reason = ""] of entries) {
      const used = path.startsWith("value:")
        ? lines(r.stdout).some((l) => l.startsWith(`allowed: ${rule}: `) && l.endsWith(`(allowed: ${reason})`))
        : lines(r.stdout).some((l) => l.startsWith(`allowed: ${rule}: ${path}`));
      expect(used, `${rule} ${path}`).toBe(true);
    }
  }, 30_000);
});
