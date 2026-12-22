// watch/server/ holds cut copies of parts of the MCP server's code (docs/development.md, "The watch
// server's copies"). Each source says where its copy lives, and the parts copied word for word, the
// ones that decide how a file's text is fenced, must stay the same in both. The VM client, the token
// reader and the VM finder left the MCP server with the VM backend (after 0.15.0): watch/server's copies
// are the only ones now.
// A change to one that this test catches is made in both, or the difference is made on purpose
// here, in sight of a reviewer.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const read = (path: string) => readFileSync(new URL(`../../${path}`, import.meta.url), "utf8");

/** Each server/src file with a cut copy in watch/server/src, and the copy. */
const COPIES: [source: string, copy: string][] = [
  ["config.ts", "config.ts"],
  ["errors.ts", "errors.ts"],
  ["format.ts", "format.ts"],
  ["textBudget.ts", "format.ts"],
  ["server.ts", "server.ts"],
  ["callPipeline.ts", "server.ts"],
  ["bridgeLogs.ts", "server.ts"],
  ["index.ts", "index.ts"],
  ["deps.ts", "index.ts"],
];

/** The provenance line a source carries, which the whole-file comparisons below leave out. */
const MARKER = /^\/\/ A cut copy of part of this file is watch\/server\/src\/[\w.]+ \(docs\/development\.md\): a change to the shared part is made in both\.\n/m;

/** The source of the top-level function `name`, from `function` to its closing brace. */
function fn(text: string, name: string): string {
  const m = new RegExp(`^(?:export )?(?:async )?function ${name}\\b[\\s\\S]*?^}$`, "m").exec(text);
  if (!m) throw new Error(`no function ${name}`);
  return m[0];
}

describe("watch/server's copies of the MCP server's code", () => {
  it("each source names its copy in its first comment line", () => {
    for (const [source, copy] of COPIES) {
      const text = read(`server/src/${source}`);
      const m = MARKER.exec(text);
      expect(m?.[0], source).toContain(`watch/server/src/${copy} `);
      expect(text.slice(0, m!.index).replace(/^#!.*\n/, ""), `${source}: the line comes first`).toBe("");
    }
  });

  it("the file-text fence, the text cleaning and the text budget are the same functions", () => {
    const [source, budget, copy] = [read("server/src/format.ts"), read("server/src/textBudget.ts"), read("watch/server/src/format.ts")];
    for (const name of ["clean", "cleanLogText", "fileTextTag", "formatLogRead"]) expect(fn(copy, name), name).toBe(fn(source, name));
    expect(fn(copy, "fitText")).toBe(fn(budget, "fitText"));
  });
});
