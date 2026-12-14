// dev/test/check-golden-rewrite.test.ts
// dev/check-golden-rewrite.sh, run in a temporary git repository: after the writers have written the
// golden files again, every file must say what the commit says. A .gz file is compared unpacked (the
// compressor of another machine packs the same text into other bytes); every other file byte for byte.
// A new untracked file, or a committed file that is gone, fails.
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const SCRIPT = join(resolve(fileURLToPath(new URL("../..", import.meta.url))), "dev/check-golden-rewrite.sh");
const TEXT = "a trace line\nanother trace line\n".repeat(50);

let repo = "";
const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" });

beforeEach(() => {
  repo = realpathSync(mkdtempSync(join(tmpdir(), "golden-rewrite-")));
  git("init", "-q");
  git("config", "user.email", "test@example.invalid");
  git("config", "user.name", "test");
  git("config", "commit.gpgsign", "false");
  mkdirSync(join(repo, "dev/golden"), { recursive: true });
  mkdirSync(join(repo, "policy"));
  writeFileSync(join(repo, "dev/golden/trace.txt.gz"), gzipSync(TEXT, { level: 9 }));
  writeFileSync(join(repo, "dev/golden/cases.json"), '{"a": 1}\n');
  writeFileSync(join(repo, "policy/screen-cases.json"), '{"b": 2}\n');
  git("add", ".");
  git("commit", "-q", "-m", "golden");
});

afterEach(() => {
  rmSync(repo, { recursive: true, force: true });
});

const run = () => spawnSync("bash", [SCRIPT], { cwd: repo, encoding: "utf8", timeout: 20_000 });

describe("dev/check-golden-rewrite.sh", () => {
  it("passes when the writers wrote every file as committed", () => {
    expect(run().status).toBe(0);
  });

  it("passes a .gz whose bytes differ but whose unpacked text is the same", () => {
    const other = gzipSync(TEXT, { level: 1 });
    writeFileSync(join(repo, "dev/golden/trace.txt.gz"), other);
    expect(git("status", "--porcelain")).not.toBe("");
    const r = run();
    expect(r.status, r.stderr).toBe(0);
  });

  it("fails a .gz whose unpacked text differs, and names it", () => {
    writeFileSync(join(repo, "dev/golden/trace.txt.gz"), gzipSync(`${TEXT}one more line\n`, { level: 9 }));
    const r = run();
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("dev/golden/trace.txt.gz");
  });

  it("fails a file that is not a .gz whose bytes differ", () => {
    writeFileSync(join(repo, "policy/screen-cases.json"), '{"b": 3}\n');
    const r = run();
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("policy/screen-cases.json");
  });

  it("fails a new file git does not track", () => {
    writeFileSync(join(repo, "dev/golden/new-cases.json"), "{}\n");
    const r = run();
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("dev/golden/new-cases.json");
  });

  it("fails a committed file that is gone", () => {
    unlinkSync(join(repo, "dev/golden/cases.json"));
    const r = run();
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("dev/golden/cases.json");
  });

  it("fails a committed .gz that is gone, and one that no longer unpacks", () => {
    unlinkSync(join(repo, "dev/golden/trace.txt.gz"));
    expect(run().status).toBe(1);
    writeFileSync(join(repo, "dev/golden/trace.txt.gz"), "not gzip");
    expect(run().status).toBe(1);
  });

  it("does not look outside dev/golden and policy", () => {
    writeFileSync(join(repo, "notes.txt"), "scratch\n");
    expect(run().status).toBe(0);
  });
});
