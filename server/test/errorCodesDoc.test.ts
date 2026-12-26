// Every error code the server can produce is listed in docs/tools.md, the one home for codes, and the
// bimmer-bridge skill says what to do about each: in SKILL.md, or in its references/errors.md.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { LOCAL_ERROR_CODES } from "../src/errors.js";

const toolsMdAll = readFileSync(new URL("../../docs/tools.md", import.meta.url), "utf8");
// Only the "## Errors" section counts: a code mentioned in prose elsewhere is not listed.
const errorsStart = toolsMdAll.indexOf("\n## Errors\n");
const errorsEnd = toolsMdAll.indexOf("\n## ", errorsStart + 1);
const toolsMd = toolsMdAll.slice(errorsStart, errorsEnd === -1 ? undefined : errorsEnd);
const errorsTs = readFileSync(new URL("../src/errors.ts", import.meta.url), "utf8");
// The agent codes the server has a message for (describeAgentError's cases).
const agentCodes = [...errorsTs.matchAll(/^\s*case "([a-z_]+)":/gm)].map((m) => m[1]!);

describe("docs/tools.md lists every error code", () => {
  it("finds codes to check", () => {
    expect(errorsStart).toBeGreaterThanOrEqual(0);
    expect(LOCAL_ERROR_CODES.length).toBeGreaterThan(10);
    expect(agentCodes).toContain("cable_in_use");
  });

  it.each([...LOCAL_ERROR_CODES, ...agentCodes])("%s", (code) => {
    expect(toolsMd).toContain(`\`${code}\``);
  });
});

describe("the bimmer-bridge skill covers every error code", () => {
  const skill = ["SKILL.md", "references/errors.md"]
    .map((f) => readFileSync(new URL(`../../skills/bimmer-bridge/${f}`, import.meta.url), "utf8"))
    .join("\n");

  it.each([...new Set([...LOCAL_ERROR_CODES, ...agentCodes])])("%s", (code) => {
    // As the skill writes a code: `[code]`, or `code` alone.
    expect(skill.includes(`\`[${code}]\``) || skill.includes(`\`${code}\``)).toBe(true);
  });
});
