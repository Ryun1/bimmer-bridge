// dev/test/check-golden-rewrite.test.ts
// dev/check-golden-rewrite.sh, run in a temporary git repository: after the writers have written the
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

const SCRIPT = join(resolve(fileURLToPath(new URL("../..", import.meta.url))), "dev/check-golden-rewrite.sh");
const TEXT = "a trace line\nanother trace line\n".repeat(50);

let t: TempRepo;
let repo = "";

beforeEach(() => {
  t = makeTempRepo("golden-rewrite-");
  repo = t.dir;
  t.put("dev/golden/trace.txt.gz", gzipSync(TEXT, { level: 9 }));
  t.put("dev/golden/cases.json", '{"a": 1}\n');
  t.put("policy/screen-cases.json", '{"b": 2}\n');
  t.git("add", ".");
  t.git("commit", "-q", "-m", "golden");
});

afterEach(() => {
  rmSync(repo, { recursive: true, force: true });
});

const run = () => spawnSync("bash", [SCRIPT], { cwd: repo, env: t.env, encoding: "utf8", timeout: 20_000 });

describe("dev/check-golden-rewrite.sh", () => {
  it("passes when the writers wrote every file as committed", () => {
    expect(run().status).toBe(0);
  });

  it("passes a .gz whose bytes differ but whose unpacked text is the same", () => {
    const other = gzipSync(TEXT, { level: 1 });
    writeFileSync(join(repo, "dev/golden/trace.txt.gz"), other);
    expect(t.git("status", "--porcelain")).not.toBe("");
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
