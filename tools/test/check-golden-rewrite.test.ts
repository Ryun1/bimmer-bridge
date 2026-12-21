// tools/test/check-golden-rewrite.test.ts
// scripts/check-golden-rewrite.sh, run in a temporary git repository: after the writers have written the
// golden files again, every file must say what the commit says. A .gz file is compared unpacked (the
// compressor of another machine packs the same text into other bytes); every other file byte for byte.
// A new untracked file, or a committed file that is gone, fails.
// The repository is made by tempRepo.ts, whose environment keeps git (and the script, which runs git)
// away from any repository a hook's GIT_DIR names.
import { spawnSync } from "node:child_process";
import { rmSync, unlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { makeTempRepo, type TempRepo } from "./tempRepo.ts";

const others: TempRepo[] = [];
afterEach(() => {
  for (const o of others.splice(0)) rmSync(o.dir, { recursive: true, force: true });
});
/** Another scratch repository, with the files given, committed when `commit` is true. */
function otherRepo(files: Record<string, string | Buffer>, commit: boolean): TempRepo {
  const o = makeTempRepo("golden-rewrite-other-");
  others.push(o);
  for (const [path, content] of Object.entries(files)) o.put(path, content);
  if (commit) {
    o.git("add", ".");
    o.git("commit", "-q", "-m", "golden");
  }
  return o;
}
const runIn = (o: TempRepo) => spawnSync("bash", [SCRIPT], { cwd: o.dir, env: o.env, encoding: "utf8", timeout: 20_000 });

const SCRIPT = join(resolve(fileURLToPath(new URL("../..", import.meta.url))), "scripts/check-golden-rewrite.sh");
const TEXT = "a trace line\nanother trace line\n".repeat(50);

let t: TempRepo;
let repo = "";

beforeEach(() => {
  t = makeTempRepo("golden-rewrite-");
  repo = t.dir;
  t.put("policy/cases/golden/trace.txt.gz", gzipSync(TEXT, { level: 9 }));
  t.put("policy/cases/golden/cases.json", '{"a": 1}\n');
  t.put("policy/cases/screen-cases.json", '{"b": 2}\n');
  t.git("add", ".");
  t.git("commit", "-q", "-m", "golden");
});

afterEach(() => {
  rmSync(repo, { recursive: true, force: true });
});

const run = () => spawnSync("bash", [SCRIPT], { cwd: repo, env: t.env, encoding: "utf8", timeout: 20_000 });

describe("scripts/check-golden-rewrite.sh", () => {
  it("passes when the writers wrote every file as committed, and says how many files it compared", () => {
    const r = run();
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("3 files");
  });

  it("passes a .gz whose bytes differ but whose unpacked text is the same", () => {
    const other = gzipSync(TEXT, { level: 1 });
    writeFileSync(join(repo, "policy/cases/golden/trace.txt.gz"), other);
    expect(t.git("status", "--porcelain")).not.toBe("");
    const r = run();
    expect(r.status, r.stderr).toBe(0);
  });

  it("fails a .gz whose unpacked text differs, and names it", () => {
    writeFileSync(join(repo, "policy/cases/golden/trace.txt.gz"), gzipSync(`${TEXT}one more line\n`, { level: 9 }));
    const r = run();
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("policy/cases/golden/trace.txt.gz");
  });

  it("fails a file that is not a .gz whose bytes differ", () => {
    writeFileSync(join(repo, "policy/cases/screen-cases.json"), '{"b": 3}\n');
    const r = run();
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("policy/cases/screen-cases.json");
  });

  it("fails a new file git does not track", () => {
    writeFileSync(join(repo, "policy/cases/golden/new-cases.json"), "{}\n");
    const r = run();
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("policy/cases/golden/new-cases.json");
  });

  it("fails a committed file that is gone", () => {
    unlinkSync(join(repo, "policy/cases/golden/cases.json"));
    const r = run();
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("policy/cases/golden/cases.json");
  });

  it("fails a committed .gz that is gone, and one that no longer unpacks", () => {
    unlinkSync(join(repo, "policy/cases/golden/trace.txt.gz"));
    expect(run().status).toBe(1);
    writeFileSync(join(repo, "policy/cases/golden/trace.txt.gz"), "not gzip");
    expect(run().status).toBe(1);
  });

  it("does not look outside policy/cases/golden and policy", () => {
    writeFileSync(join(repo, "notes.txt"), "scratch\n");
    expect(run().status).toBe(0);
  });
  it("fails when git cannot list the changes (no commit yet: HEAD is unborn)", () => {
    const o = otherRepo({ "policy/cases/golden/cases.json": "{}\n", "policy/p.json": "{}\n" }, false);
    o.git("add", "."); // staged, so nothing is untracked: only the listing against HEAD can fail
    const r = runIn(o);
    expect(r.status).not.toBe(0);
    expect(r.stderr).toMatch(/git/);
  });

  // policy/ holds policy/cases/golden/, so policy/ cannot be missing while the golden files are there.
  it("fails when policy/cases/golden is missing: there would be no golden file to check", () => {
    expect(runIn(otherRepo({ "policy/p.json": "{}\n" }, true)).status).not.toBe(0);
    expect(runIn(otherRepo({ "policy/cases/screen-cases.json": "{}\n" }, true)).status).not.toBe(0);
  });

  it("fails when git tracks no file under them", () => {
    const o = otherRepo({ "notes.txt": "x\n" }, true);
    o.put("policy/cases/golden/untracked-but-ignored/.keep", "");
    o.put("policy/.keep", "");
    o.put(".gitignore", "policy/cases/golden/\npolicy/\n");
    const r = runIn(o);
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain("no tracked file");
  });

  it("names a changed file whose path is not ASCII, with the right reason", () => {
    const name = "policy/cases/golden/M\u00f6tor-cases.json";
    t.put(name, "{}\n");
    t.git("add", ".");
    t.git("commit", "-q", "-m", "a non-ASCII name");
    writeFileSync(join(repo, name), "{ }\n");
    const r = run();
    expect(r.status).toBe(1);
    expect(r.stderr).toContain(`${name}: differs from the commit`);
    writeFileSync(join(repo, name), "{}\n");
    writeFileSync(join(repo, "policy/cases/golden/N\u00e9w.json"), "{}\n");
    const n = run();
    expect(n.status).toBe(1);
    expect(n.stderr).toContain("policy/cases/golden/N\u00e9w.json: a new file git does not track");
  });
});
