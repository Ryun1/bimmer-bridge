// tools/test/no-reference-paths.test.ts
// The engine, the cable layer and the gate build and test without reference/: no source or build
// file of theirs names a path under it. A comment may (the port cites the C# it follows), and so
// may a `\\` line, Zig's multi-line text, which only the usage texts use. Every other string is held
// to it, whatever it is for: a path is opened, imported or given to the build as one.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

/** A string, or what can hold a quote that opens none: a comment, a `\\` line, a character. */
const TOKEN = /"(?:[^"\\\n]|\\.)*"|\/\/.*|\\\\.*|'(?:[^'\\\n]|\\.)+'/g;

/** The strings of Zig (or C header) text with a path segment `reference`, each with its line. */
export function referencePaths(text: string): string[] {
  return text.split("\n").flatMap((line, i) =>
    (line.match(TOKEN) ?? []).filter((t) => /^"(?:.*[/\\])?reference(?:[/\\].*)?"$/.test(t)).map((t) => `${i + 1}: ${t}`));
}

describe("the product's build reads nothing under reference/", () => {
  it("no file of ediabasd/, kline/ or gate/ names a path there", () => {
    const files = execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", "ediabasd", "kline", "gate"], { cwd: root, encoding: "utf8" })
      .split("\0")
      .filter((f) => f !== "" && !f.endsWith(".md") && existsSync(join(root, f)));
    for (const f of ["ediabasd/build.zig", "ediabasd/build.zig.zon", "kline/build.zig", "gate/build.zig"]) expect(files).toContain(f);
    expect(files.flatMap((f) => referencePaths(readFileSync(join(root, f), "utf8")).map((hit) => `${f}:${hit}`))).toEqual([]);
  });

  it.each([
    ['    mod.addAnonymousImport("jobs", .{ .root_source_file = b.path("../reference/harness/coverage/jobs.json") });', '"../reference/harness/coverage/jobs.json"'],
    ['const x = @embedFile("../../../reference/a.json"); // a comment', '"../../../reference/a.json"'],
    ['const p = b.pathJoin(&.{ "..", "reference", "engine" });', '"reference"'],
    ['        .old = .{ .path = "../reference" },', '"../reference"'],
    ["const quote = '\"'; const f = open(\"reference/a\");", '"reference/a"'],
    ['const url = "https://example.org"; const f = open("reference/a");', '"reference/a"'],
  ])("finds the path in %s", (line, path) => {
    expect(referencePaths(`// first\n${line}\n`)).toEqual([`2: ${path}`]);
  });

  it.each([
    "//! A port of reference/engine/Core/AuditLine.cs.",
    '    x(); // as "reference/engine/Core/AuditLine.cs" does',
    '    \\\\  byte for byte as "reference/harness/coverage" run writes',
    'const what = "the reference run"; const other = "preference/a";',
  ])("passes over %s", (line) => {
    expect(referencePaths(line)).toEqual([]);
  });
});
