// tools/test/check-no-bmw-files.test.ts
// scripts/check-no-bmw-files.sh, on files of a throwaway repository (tempRepo.ts). The names are
// made up and the files empty.
import { spawnSync } from "node:child_process";
import { rmSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { makeTempRepo, type TempRepo } from "./tempRepo.js";

const script = new URL("../../scripts/check-no-bmw-files.sh", import.meta.url).pathname;

let repo: TempRepo;
beforeEach(() => {
  repo = makeTempRepo("no-bmw-");
});
afterEach(() => {
  rmSync(repo.dir, { recursive: true, force: true });
});

function check(...paths: string[]) {
  for (const p of paths) repo.put(p, "");
  repo.git("add", "-f", "--", ...paths);
  const r = spawnSync("bash", [script], { cwd: repo.dir, env: repo.env, encoding: "utf8" });
  return { status: r.status, stderr: r.stderr ?? "" };
}

describe("scripts/check-no-bmw-files.sh", () => {
  it("passes a tree without BMW files, names that only hold the letters included", () => {
    expect(check("a.md", "prg/x.ts", "x.prg.md", "Prüf.md")).toEqual({ status: 0, stderr: "" });
  });
  // git quotes a name outside ASCII, or with a quote, tab or newline, unless it lists with -z.
  it.each(["Ecu/a.prg", "A.GRP", "api.Lib", "Prüf.prg", 'a"b.prg', "a\tb.grp", "a\nb.lib"])("names a tracked %j", (path) => {
    const r = check("a.md", path);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("BMW files are tracked");
    expect(r.stderr).toContain(path.split("\n").pop());
  });
});
