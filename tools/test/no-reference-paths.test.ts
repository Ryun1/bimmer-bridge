// tools/test/no-reference-paths.test.ts
// The engine, the cable layer and the gate build and test without reference/: no source or build
// file of theirs names a path under it. A comment may (the port cites the C# it follows), and so
// may the dev runner's usage text, which names the .NET tools it is compared with. Every other
// string is held to it, a `\\` line of Zig's multi-line text too, whatever it is for: a path is
// opened, imported or given to the build as one. A path put together from pieces is found only when
// a piece is `reference` alone or holds `reference/`.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

/** A string, or what can hold a quote that opens none: a comment, a `\\` line, a character. */
const TOKEN = /"(?:[^"\\\n]|\\.)*"|\/\/.*|\\\\.*|'(?:[^'\\\n]|\\.)+'/g;

/** The one text let through: `usage_text` in this file, from its first line to the `;` that ends it. */
const USAGE = { file: "ediabasd/src/dev/run_main.zig", text: /^const usage_text =\n(?: *\\\\.*\n)+;$/m };

/** Whether a string or a `\\` line holds `reference/` as a path segment, or ends in `/reference` or is it. */
function namesReference(token: string): boolean {
  const text = token.startsWith('"') ? token.slice(1, -1).replace(/\\(.)/g, (_, c) => (c === "\\" ? "/" : " ")) : token.slice(2);
  return /(?<![\w.-])reference\/|(?:^|[/=])reference$/.test(text);
}

/** The strings and `\\` lines of Zig (or C header) text that name a path under reference/, each with its line. */
export function referencePaths(text: string): string[] {
  return text.split("\n").flatMap((line, i) =>
    (line.match(TOKEN) ?? []).filter((t) => /^["\\]/.test(t) && namesReference(t)).map((t) => `${i + 1}: ${t}`));
}

describe("the product's build reads nothing under reference/", () => {
  it("no file of ediabasd/, kline/ or gate/ names a path there", () => {
    const files = execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", "ediabasd", "kline", "gate"], { cwd: root, encoding: "utf8" })
      .split("\0")
      .filter((f) => f !== "" && !f.endsWith(".md") && existsSync(join(root, f)));
    for (const f of ["ediabasd/build.zig", "ediabasd/build.zig.zon", "kline/build.zig", "gate/build.zig"]) expect(files).toContain(f);
    const hits = files.flatMap((f) => {
      let text = readFileSync(join(root, f), "utf8");
      if (f === USAGE.file) {
        expect(text).toMatch(USAGE.text);
        // Its lines are emptied, not removed, so a hit after it keeps its line number.
        text = text.replace(USAGE.text, (usage) => usage.replace(/.+/g, ""));
      }
      return referencePaths(text).map((hit) => `${f}:${hit}`);
    });
    expect(hits).toEqual([]);
  });

  it.each([
    ['    mod.addAnonymousImport("jobs", .{ .root_source_file = b.path("../reference/harness/coverage/jobs.json") });', '"../reference/harness/coverage/jobs.json"'],
    ['const x = @embedFile("../../../reference/a.json"); // a comment', '"../../../reference/a.json"'],
    ['const p = b.pathJoin(&.{ "..", "reference", "engine" });', '"reference"'],
    ['        .old = .{ .path = "../reference" },', '"../reference"'],
    ['const arg = "--dep=reference/x";', '"--dep=reference/x"'],
    ['const cmd = "cat reference/a";', '"cat reference/a"'],
    ['const two = "a\\nreference/b";', '"a\\nreference/b"'],
    ['const win = "..\\\\reference\\\\a";', '"..\\\\reference\\\\a"'],
    ['    \\\\{"jobs": "../reference/a.json"}', '\\\\{"jobs": "../reference/a.json"}'],
    ["const quote = '\"'; const f = open(\"reference/a\");", '"reference/a"'],
    ['const url = "https://example.org"; const f = open("reference/a");', '"reference/a"'],
  ])("finds the path in %s", (line, path) => {
    expect(referencePaths(`// first\n${line}\n`)).toEqual([`2: ${path}`]);
  });

  it.each([
    "//! A port of reference/engine/Core/AuditLine.cs.",
    '    x(); // as "reference/engine/Core/AuditLine.cs" does',
    '    \\\\  the reference run, or "preference/a"',
    'print("--- reference\\n{s}", .{x});',
    'const what = "the reference run"; const other = "preference/a"; const third = "my-reference/a";',
  ])("passes over %s", (line) => {
    expect(referencePaths(line)).toEqual([]);
  });
});
