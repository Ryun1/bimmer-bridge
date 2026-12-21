// tools/test/fuzz-progress.test.ts
// scripts/fuzz-progress.sh, which .github/workflows/fuzz.yml runs beside the fuzzer: its counter read
// from a cache folder laid out as Zig 0.16's fuzzer lays it out (v/<digest>, n_runs first), and its
// verdict on a list of samples. No fuzzer runs here.
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";

const repo = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const SCRIPT = join(repo, "scripts/fuzz-progress.sh");

const tmp = mkdtempSync(join(tmpdir(), "fuzz-progress-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

let n = 0;
function run(args: string[], env: Record<string, string> = {}) {
  return spawnSync("bash", [SCRIPT, ...args], { encoding: "utf8", env: { ...process.env, ...env }, timeout: 20_000 });
}

/** A cache folder whose v/ holds one coverage file per count, each starting with that n_runs. */
function cacheWith(...counts: bigint[]): string {
  const dir = join(tmp, `cache-${n++}`);
  mkdirSync(join(dir, "v"), { recursive: true });
  counts.forEach((c, i) => {
    const b = Buffer.alloc(64, 0xff); // the rest of the header and the bitset: not read
    b.writeBigUInt64LE(c, 0);
    writeFileSync(join(dir, "v", `${i}a39e23488a2bb4d`), b);
  });
  return dir;
}

function samples(lines: string[]): string {
  const path = join(tmp, `samples-${n++}.txt`);
  writeFileSync(path, lines.map((l) => `${l}\n`).join(""));
  return path;
}

describe("scripts/fuzz-progress.sh count", () => {
  it("reads n_runs, the first 8 bytes of the coverage file, as an unsigned number", () => {
    const r = run(["count", cacheWith(1_702_625n)]);
    expect(r.status).toBe(0);
    expect(r.stdout).toBe("1702625\n");
  });

  it("adds the counters of every coverage file in the cache", () => {
    expect(run(["count", cacheWith(1000n, 234n)]).stdout).toBe("1234\n");
  });

  it("prints - before the fuzzer has made its coverage file", () => {
    const dir = join(tmp, `empty-${n++}`);
    mkdirSync(dir);
    expect(run(["count", dir]).stdout).toBe("-\n");
  });
});

describe("scripts/fuzz-progress.sh verdict", () => {
  it("says frozen, and since when, when the last samples did not move", () => {
    const r = run(["verdict", samples(["2026-12-14T10:00:00Z -", "2026-12-14T10:01:00Z 5000", "2026-12-14T10:02:00Z 9000", "2026-12-14T10:03:00Z 9000", "2026-12-14T10:04:00Z 9000"]), "1M"]);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("2026-12-14T10:04:00Z 9000");
    expect(r.stdout.trim().split("\n").at(-1)).toBe("counter frozen at 9000 since 2026-12-14T10:02:00Z");
  });

  it("says still moving, too slow for the count, when the last two samples differ", () => {
    const r = run(["verdict", samples(["2026-12-14T10:01:00Z 5000", "2026-12-14T10:02:00Z 9000", "2026-12-14T10:03:00Z 12000"]), "1M"]);
    expect(r.stdout.trim().split("\n").at(-1)).toBe("counter still moving (9000 at 2026-12-14T10:02:00Z, 12000 at 2026-12-14T10:03:00Z): too slow for 1M runs");
  });

  it("says the counter never started when no sample has a number", () => {
    const r = run(["verdict", samples(["2026-12-14T10:01:00Z -", "2026-12-14T10:02:00Z -"]), "1M"]);
    expect(r.stdout.trim().split("\n").at(-1)).toMatch(/^counter never started/);
  });

  it("will not call one sample frozen or moving", () => {
    const r = run(["verdict", samples(["2026-12-14T10:01:00Z 5000"]), "1M"]);
    expect(r.stdout.trim().split("\n").at(-1)).toMatch(/one sample only/);
  });

  it("says so when there are no samples", () => {
    expect(run(["verdict", join(tmp, "none.txt"), "1M"]).stdout).toMatch(/no progress samples/);
  });

  it("refuses a wrong call", () => {
    expect(run(["verdict"]).status).toBe(2);
    expect(run([]).status).toBe(2);
  });
});

describe("scripts/fuzz-progress.sh sample", () => {
  it("appends a sample at once, prints it, and ends at TERM without waiting out its sleep", async () => {
    const cache = cacheWith(42n);
    const out = join(tmp, `sampled-${n++}.txt`);
    const child = spawn("bash", [SCRIPT, "sample", cache, out], { env: { ...process.env, FUZZ_SAMPLE_SECONDS: "60" } });
    let printed = "";
    child.stdout.on("data", (d) => (printed += d));
    await new Promise<void>((done) => {
      const t = setInterval(() => {
        if (printed.includes("\n")) { clearInterval(t); done(); }
      }, 20);
    });
    const started = Date.now();
    child.kill("SIGTERM");
    const code = await new Promise<number | null>((done) => child.on("exit", (c) => done(c)));
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(code).toBe(0);
    expect(printed).toMatch(/^fuzz progress: \d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ 42\n/);
    expect(readFileSync(out, "utf8")).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ 42\n$/);
  });
});
