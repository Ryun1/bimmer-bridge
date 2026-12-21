// docs/api.md's "## Errors" table against the engine's source: every error code the engine's
// source names as an answer's code is a row of the table, and every row's code is one the
// engine's audit knows a status for (ediabasd/src/audit.zig). It reads files only.
import { execFileSync } from "node:child_process";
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

/** Every `.zig` file under ediabasd/src that git tracks. */
function engineSources(): string[] {
  return execFileSync("git", ["ls-files", "--", "ediabasd/src/*.zig"], { cwd: root, encoding: "utf8" })
    .split("\n")
    .filter(Boolean);
}

/**
 * The codes the source gives an answer: `.code = "x"` (a failure), `.api = "x"` (the error map's
 * rows) and `const x = "x";` (a code held in a constant of its own name). A real code has an
 * underscore; a test's stand-in ("x") has none.
 */
function sourceCodes(): string[] {
  const found = new Set<string>();
  for (const file of engineSources()) {
    const text = read(file);
    for (const m of text.matchAll(/\.(?:code|api) = "([a-z]+(?:_[a-z]+)+)"/g)) found.add(m[1]!);
    for (const m of text.matchAll(/\bconst ([a-z]+(?:_[a-z]+)+) = "([a-z_]+)";/g)) if (m[1] === m[2]) found.add(m[1]!);
  }
  return [...found].sort();
}

/** The codes audit.zig's status table names (`.{ 403, &.{ "a", "b" } }`). */
function auditCodes(): Set<string> {
  const text = read("ediabasd/src/audit.zig");
  const codes = new Set<string>();
  for (const row of text.matchAll(/\.\{ \d{3}, &\.\{([^}]*)\} \}/g)) {
    for (const m of row[1]!.matchAll(/"([a-z_]+)"/g)) codes.add(m[1]!);
  }
  return codes;
}

describe("docs/api.md lists the engine's error codes", () => {
  const documented = documentedCodes();
  const audit = auditCodes();

  it("finds the table, the source's codes and the audit's", () => {
    expect(documented.length).toBeGreaterThan(15);
    expect(new Set(documented).size).toBe(documented.length);
    expect(sourceCodes()).toContain("cable_in_use");
    expect(sourceCodes()).toContain("job_needs_review");
    expect(audit.has("job_timeout")).toBe(true);
  });

  it.each(sourceCodes())("the source's %s is a row of the table", (code) => {
    expect(documented).toContain(code);
  });

  // internal_error is the audit's fallback status (500), not a row of its table.
  it.each(documentedCodes().filter((c) => c !== "internal_error"))("the table's %s is a code the audit has a status for", (code) => {
    expect(audit.has(code)).toBe(true);
  });
});
