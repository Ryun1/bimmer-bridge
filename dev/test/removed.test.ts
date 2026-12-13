// dev/test/removed.test.ts
// What P11 removed stays removed. A task adds its paths and words here first, then deletes.
import { execFileSync } from "node:child_process";
import { lstatSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

export const REMOVED_PATHS: string[] = [];
// `under`: the folders the word is gone from (everywhere, when left out). The watch side keeps its own words.
export const REMOVED_WORDS: { word: string; why: string; under?: string[]; allowedIn?: string[] }[] = [];
// History and plans keep their wording; so does the changelog a skill carries.
const NOT_SCANNED = ["docs/history/", "docs/superpowers/", "docs/native/", "docs/spikes/", "docs/research/", "third_party/", ".gitignore", "dev/test/removed.test.ts", "mac-mcp/src/removed.ts", "skills/bimmer-bridge/references/changelog.md"];

let trackedFiles: string[] | undefined;
/** `git ls-files`, run once. */
function tracked(): string[] {
  trackedFiles ??= execFileSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 })
    .split("\0")
    .filter(Boolean);
  return trackedFiles;
}

/** `path` is the file `prefix` or inside it (a prefix ending in `/` is a folder only). */
function within(path: string, prefix: string): boolean {
  return prefix.endsWith("/") ? path.startsWith(prefix) : path === prefix || path.startsWith(`${prefix}/`);
}

/** The file's text, or undefined for a link, a submodule, a file missing from the work tree or a binary file. */
function text(path: string): string | undefined {
  const full = join(root, path);
  try {
    if (!lstatSync(full).isFile()) return undefined;
  } catch {
    return undefined;
  }
  const bytes = readFileSync(full);
  if (bytes.subarray(0, 8000).includes(0)) return undefined;
  return bytes.toString("utf8");
}

/** The scanned tracked files that hold `w.word` between word boundaries, case-sensitively. */
function filesSaying(w: (typeof REMOVED_WORDS)[number]): string[] {
  const escaped = w.word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`(?<![A-Za-z0-9_])${escaped}(?![A-Za-z0-9_])`);
  return tracked()
    .filter((f) => w.under === undefined || w.under.some((u) => within(f, u)))
    .filter((f) => !NOT_SCANNED.some((n) => within(f, n)))
    .filter((f) => !(w.allowedIn ?? []).includes(f))
    .filter((f) => re.test(text(f) ?? ""));
}

describe("what P11 removed", () => {
  it("reads the tracked files", () => expect(tracked().length).toBeGreaterThan(200));
  it.each(REMOVED_PATHS.map((p) => [p]))("%s is gone", (p) => expect(tracked().filter((f) => f === p || f.startsWith(`${p}/`))).toEqual([]));
  it.each(REMOVED_WORDS.map((w) => [w.word, w.why, w] as const))("no tracked file says %s (%s)", (_word, _why, w) => expect(filesSaying(w)).toEqual([]));
});
