// docs/api.md's "## Errors" table against the engine's `Code` (ediabasd/src/api.zig): every code
// the engine can give is a row of the table, and every row is a code of the engine. An answer's
// code is a `Code`, never text, so the enum is all of them. It reads files only.
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const read = (path: string) => readFileSync(join(root, path), "utf8");

/** The rows of the first table under `## Errors`: the code in each row's first cell. */
function documentedCodes(): string[] {
  const text = read("docs/api.md");
  const start = text.indexOf("\n## Errors\n");
  if (start < 0) throw new Error('docs/api.md has no "## Errors" heading');
  const end = text.indexOf("\n## ", start + 1);
  const section = text.slice(start, end < 0 ? undefined : end);
  return [...section.matchAll(/^\| `([a-z_]+)` \|/gm)].map((m) => m[1]!).filter((c) => c !== "code");
}

/** The members of `pub const Code = enum { … };` in ediabasd/src/api.zig. */
function engineCodes(): string[] {
  const text = read("ediabasd/src/api.zig");
  const body = /^pub const Code = enum \{\n([\s\S]*?)^\};$/m.exec(text)?.[1];
  if (body === undefined) throw new Error("ediabasd/src/api.zig has no `pub const Code = enum { … };`");
  return body
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "" && !line.startsWith("//"))
    .map((line) => {
      const m = /^([a-z]+(?:_[a-z]+)+),$/.exec(line);
      if (!m) throw new Error(`a line of Code this test cannot read: ${line}`);
      return m[1]!;
    });
}

describe("docs/api.md lists the engine's error codes", () => {
  const documented = documentedCodes();
  const codes = engineCodes();

  it("finds the table and the engine's codes, each code once", () => {
    expect(documented.length).toBeGreaterThan(15);
    expect(new Set(documented).size).toBe(documented.length);
    expect(new Set(codes).size).toBe(codes.length);
    expect(codes).toContain("cable_in_use");
  });

  it.each(engineCodes())("the engine's %s is a row of the table", (code) => {
    expect(documented).toContain(code);
  });

  it.each(documentedCodes())("the table's %s is a code of the engine", (code) => {
    expect(codes).toContain(code);
  });
});
