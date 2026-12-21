// tools/test/tempRepo.test.ts
// The temp git repository helper must reach its own repository only, whatever git variables the
// test runs under. A git hook exports GIT_DIR (and with it GIT_WORK_TREE, GIT_INDEX_FILE, ...), and
// GIT_DIR beats the working folder: a test that ran `git init` / `add` / `commit` with only `cwd`
// set once wrote into the checkout that ran the pre-push hook. Here the variables point at a DECOY
// repository made for the test; nothing points at this checkout.
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { assertOwnGitDir, makeTempRepo, scrubbedGitEnv, type TempRepo } from "./tempRepo.ts";

const made: TempRepo[] = [];
const repo = (...args: Parameters<typeof makeTempRepo>) => {
  const r = makeTempRepo(...args);
  made.push(r);
  return r;
};
afterEach(() => {
  for (const r of made.splice(0)) rmSync(r.dir, { recursive: true, force: true });
});

/** What a git command run against the decoy could change: its HEAD, index, config and ref. */
function snapshot(dir: string) {
  const read = (p: string) => readFileSync(join(dir, ".git", p));
  return { head: read("HEAD"), index: read("index"), config: read("config"), main: read("refs/heads/main") };
}

describe("makeTempRepo", () => {
  it("commits into its own repository when the parent environment points git at another one", () => {
    const decoy = repo("decoy-");
    decoy.put("decoy.txt", "the decoy's file\n");
    decoy.git("add", "decoy.txt");
    decoy.git("commit", "-q", "-m", "decoy");
    const before = snapshot(decoy.dir);

    const hookEnv = {
      ...process.env,
      GIT_DIR: join(decoy.dir, ".git"),
      GIT_WORK_TREE: decoy.dir,
      GIT_INDEX_FILE: join(decoy.dir, ".git", "index"),
      GIT_PREFIX: "",
    };
    const t = repo("own-", { parentEnv: hookEnv });
    t.put("own.txt", "the test's file\n");
    t.git("add", ".");
    t.git("commit", "-q", "-m", "own");

    const after = snapshot(decoy.dir);
    expect(after.head.equals(before.head)).toBe(true);
    expect(after.index.equals(before.index)).toBe(true);
    expect(after.config.equals(before.config)).toBe(true);
    expect(after.main.equals(before.main)).toBe(true);
    expect(t.git("log", "--format=%s")).toBe("own");
    expect(t.git("ls-files")).toBe("own.txt");
    expect(decoy.git("log", "--format=%s")).toBe("decoy");
  });

  it("hands the commands and the script under test no inherited GIT_ variable, no global or system config", () => {
    const decoy = repo("decoy-");
    const t = repo("env-", { parentEnv: { ...process.env, GIT_DIR: join(decoy.dir, ".git"), GIT_SOMETHING_NEW: "x", HOME: "a-home-of-the-test" } });
    const inherited = Object.keys(t.env).filter((k) => k.startsWith("GIT_"));
    expect(inherited.sort()).toEqual(
      ["GIT_AUTHOR_EMAIL", "GIT_AUTHOR_NAME", "GIT_CEILING_DIRECTORIES", "GIT_COMMITTER_EMAIL", "GIT_COMMITTER_NAME", "GIT_CONFIG_GLOBAL", "GIT_CONFIG_NOSYSTEM"].sort(),
    );
    expect(t.env.GIT_CONFIG_GLOBAL).toBe("/dev/null");
    expect(t.env.HOME).toBe("a-home-of-the-test");
  });

  it("refuses an extra GIT_ variable from the caller", () => {
    const decoy = repo("decoy-");
    expect(() => makeTempRepo("refuse-", { extraEnv: () => ({ GIT_DIR: join(decoy.dir, ".git") }) })).toThrow(/GIT_DIR/);
  });

  it("assertOwnGitDir throws when git would use another repository (a read, nothing written)", () => {
    const decoy = repo("decoy-");
    const other = repo("other-");
    const env = { ...scrubbedGitEnv(process.env, other.dir), GIT_DIR: join(decoy.dir, ".git") };
    expect(() => assertOwnGitDir(other.dir, env)).toThrow(/not .*other-/);
    expect(() => assertOwnGitDir(other.dir, other.env)).not.toThrow();
  });
});
