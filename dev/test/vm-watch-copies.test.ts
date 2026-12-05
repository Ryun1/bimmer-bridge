// vm-watch/ holds cut copies of the MCP server's VM code (docs/development.md, "The watch server's
// copies"). Each source says where its copy lives, and the parts copied word for word, the ones
// that decide where the token goes and how a file's text is fenced, must stay the same in both.
// A change to one that this test catches is made in both, or the difference is made on purpose
// here, in sight of a reviewer.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const read = (path: string) => readFileSync(new URL(`../../${path}`, import.meta.url), "utf8");

/** Each mac-mcp/src file with a cut copy in vm-watch/src, and the copy. */
const COPIES: [source: string, copy: string][] = [
  ["agentClient.ts", "client.ts"],
  ["vmAddress.ts", "locate.ts"],
  ["token.ts", "token.ts"],
  ["config.ts", "config.ts"],
  ["errors.ts", "errors.ts"],
  ["format.ts", "format.ts"],
  ["textBudget.ts", "format.ts"],
  ["server.ts", "server.ts"],
  ["bridgeLogs.ts", "server.ts"],
  ["index.ts", "index.ts"],
  ["deps.ts", "index.ts"],
];

/** The provenance line a source carries, which the whole-file comparisons below leave out. */
const MARKER = /^\/\/ A cut copy of part of this file is vm-watch\/src\/[\w.]+ \(docs\/development\.md\): a change to the shared part is made in both\.\n/m;

/** The source of the top-level function `name`, from `function` to its closing brace. */
function fn(text: string, name: string): string {
  const m = new RegExp(`^(?:export )?(?:async )?function ${name}\\b[\\s\\S]*?^}$`, "m").exec(text);
  if (!m) throw new Error(`no function ${name}`);
  return m[0];
}

describe("vm-watch's copies of the MCP server's code", () => {
  it("each source names its copy in its first comment line", () => {
    for (const [source, copy] of COPIES) {
      const text = read(`mac-mcp/src/${source}`);
      const m = MARKER.exec(text);
      expect(m?.[0], source).toContain(`vm-watch/src/${copy} `);
      expect(text.slice(0, m!.index).replace(/^#!.*\n/, ""), `${source}: the line comes first`).toBe("");
    }
  });

  it("the token reader is the same file, but for the finder's module name", () => {
    const source = read("mac-mcp/src/token.ts").replace(MARKER, "").replace('"./vmAddress.js"', '"./locate.js"');
    expect(read("vm-watch/src/token.ts")).toBe(source);
  });

  it("the VM finder is the same file, but for the config type's name", () => {
    const source = read("mac-mcp/src/vmAddress.ts").replace(MARKER, "").replace(/\bConfig\b/g, "WatchConfig");
    expect(read("vm-watch/src/locate.ts")).toBe(source);
  });

  it("the /hello proof and the request's query are the same functions", () => {
    const [source, copy] = [read("mac-mcp/src/agentClient.ts"), read("vm-watch/src/client.ts")];
    for (const name of ["helloProof", "proofMatches", "definedQuery"]) expect(fn(copy, name), name).toBe(fn(source, name));
  });

  it("the file-text fence, the text cleaning and the text budget are the same functions", () => {
    const [source, budget, copy] = [read("mac-mcp/src/format.ts"), read("mac-mcp/src/textBudget.ts"), read("vm-watch/src/format.ts")];
    for (const name of ["clean", "cleanLogText", "fileTextTag", "formatLogRead"]) expect(fn(copy, name), name).toBe(fn(source, name));
    expect(fn(copy, "fitText")).toBe(fn(budget, "fitText"));
  });
});
