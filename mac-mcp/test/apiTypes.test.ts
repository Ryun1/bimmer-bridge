import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { JobResultSchema } from "../src/apiTypes.js";
import { jobResult } from "./stubEngine.js";

const ROOT = new URL("..", import.meta.url).pathname;
const SHARED = ["JobResult", "JobsResponse", "BatchItem", "EcuList", "AgentVerdict", "DescribeList", "DescribeJob", "DescribeFileList", "DescribeFileJob", "FileTable", "AgentErrorInfo"];

/** Every .ts file under the given folders (relative to mac-mcp/), node_modules and dist left out. */
function sourcesUnder(...dirs: string[]): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      if (name === "node_modules" || name === "dist") continue;
      const path = join(dir, name);
      if (statSync(path).isDirectory()) walk(path);
      else if (name.endsWith(".ts")) out.push(path);
    }
  };
  for (const d of dirs) walk(join(ROOT, d));
  return out;
}

/** Each import statement and each re-export (`export … from`) in the file, a multi-line one joined into one line. */
function importLines(file: string): string[] {
  return [...readFileSync(file, "utf8").matchAll(/^(?:import|export)\b[^;]*?\bfrom\s+"[^"]+";/gm)].map((m) => m[0].replace(/\s+/g, " "));
}

it("no file takes a shared API type from the VM client", () => {
  const files = sourcesUnder("src", "test", "../dev");
  expect(files.length).toBeGreaterThan(100);
  for (const f of files)
    for (const line of importLines(f).filter((l) => /agentClient\.(js|ts)"/.test(l)))
      for (const name of SHARED) expect(line, `${f}: ${name}`).not.toMatch(new RegExp(`\\b${name}(Schema)?\\b`));
});

it("the VM client passes none of them on", () => {
  const client = readFileSync(join(ROOT, "src", "agentClient.ts"), "utf8");
  expect(client).not.toMatch(/^export\b[^;]*\bfrom\s+"/m);
  for (const name of SHARED) expect(client, name).not.toMatch(new RegExp(`^export (const|type|interface) ${name}(Schema)?\\b`, "m"));
});

it("the schemas parse what they parsed before", () => {
  expect(JobResultSchema.parse(jobResult("NVE_65", "IDENT", [{ A: 1 }])).sets).toEqual([{ A: 1 }]);
});
