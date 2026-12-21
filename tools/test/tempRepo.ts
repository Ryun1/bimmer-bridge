// tools/test/tempRepo.ts
// A throwaway git repository for the dev tests, which can reach nothing but itself.
//
// Inside a git hook, git exports GIT_DIR (and GIT_WORK_TREE, GIT_INDEX_FILE, GIT_PREFIX, ...), and
// GIT_DIR beats the working folder: a test that ran `git init`, `add` and `commit` with only `cwd`
// set once re-initialised and committed into the checkout running the pre-push hook. So every git
// command here, and the script under test (give it `env`), runs with:
// - every inherited GIT_ variable removed (by prefix: the list grows with git);
// - no global or system config (GIT_CONFIG_GLOBAL=/dev/null, GIT_CONFIG_NOSYSTEM=1), so neither
//   the owner's signing nor their hooks apply; signing is also turned off per command;
// - GIT_CEILING_DIRECTORIES at the temp folder's parent, so git never looks above it;
// - the identity through GIT_AUTHOR_* and GIT_COMMITTER_*: nothing is written with `git config`.
// After `git init`, before any other write, the repository git resolves must be <dir>/.git.
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

export interface TempRepo {
  /** The repository's work tree (a new folder under the system temp folder). */
  dir: string;
  /** The environment its git commands run with: give the same to a script under test. */
  env: Record<string, string>;
  /** Runs git in `dir`; throws with git's stderr when it fails. Returns stdout, trimmed. */
  git: (...args: string[]) => string;
  /** Writes a file under `dir`, making its folders. */
  put: (path: string, content: string | Buffer) => void;
}

/** `parent` without any GIT_ variable, plus the settings above for a repository at `dir`. */
export function scrubbedGitEnv(parent: NodeJS.ProcessEnv, dir: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(parent)) if (v !== undefined && !k.startsWith("GIT_")) env[k] = v;
  return {
    ...env,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CEILING_DIRECTORIES: dirname(dir),
    GIT_AUTHOR_NAME: "test",
    GIT_AUTHOR_EMAIL: "test@example.invalid",
    GIT_COMMITTER_NAME: "test",
    GIT_COMMITTER_EMAIL: "test@example.invalid",
  };
}

/** Throws unless git, run in `dir` with `env`, resolves the repository `<dir>/.git`. Reads only. */
export function assertOwnGitDir(dir: string, env: Record<string, string>): void {
  const r = spawnSync("git", ["rev-parse", "--absolute-git-dir"], { cwd: dir, env, encoding: "utf8" });
  const got = r.status === 0 ? r.stdout.trim() : `(git failed: ${r.stderr.trim()})`;
  const want = join(dir, ".git");
  if (got !== want) throw new Error(`git in ${dir} uses ${got}, not ${want}: refusing to write`);
}

/**
 * A new repository on branch main, with no commit. `parentEnv` (default process.env) is scrubbed
 * of GIT_ variables; `extraEnv` adds variables of the caller's (HOME, for one) and may not set a
 * GIT_ variable.
 */
export function makeTempRepo(
  prefix: string,
  opts: { parentEnv?: NodeJS.ProcessEnv; extraEnv?: (dir: string) => Record<string, string> } = {},
): TempRepo {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  const extra = opts.extraEnv?.(dir) ?? {};
  const refused = Object.keys(extra).filter((k) => k.startsWith("GIT_"));
  if (refused.length > 0) {
    rmSync(dir, { recursive: true, force: true });
    throw new Error(`makeTempRepo: extraEnv may not set ${refused.join(", ")}`);
  }
  const env = { ...scrubbedGitEnv(opts.parentEnv ?? process.env, dir), ...extra };
  const git = (...args: string[]) => {
    const r = spawnSync("git", ["-c", "commit.gpgsign=false", "-c", "tag.gpgsign=false", ...args], { cwd: dir, env, encoding: "utf8" });
    if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
    return r.stdout.trim();
  };
  git("init", "-q", "-b", "main");
  assertOwnGitDir(dir, env);
  const put = (path: string, content: string | Buffer) => {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), content);
  };
  return { dir, env, git, put };
}
