// docs/tools.md against the tools the server registers, with and without `obdReader`: every tool
// has a section headed by its name, every section is a registered tool, every argument of a
// tool's schema is a row of that section's Arguments table and every row is an argument. The
// counts docs/tools.md and the README spell out are the registered counts. Nothing is sent: the
// server is built on a spawn that is never called, and only tools/list is asked.
import { readFileSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import { createAppServer } from "../src/server.js";

const toolsMd = readFileSync(new URL("../../docs/tools.md", import.meta.url), "utf8");
const readme = readFileSync(new URL("../../README.md", import.meta.url), "utf8");

type Listed = { name: string; args: string[] };

/** The tools a server offers with these settings, each with its schema's argument names. */
async function listed(dir: string, settings: object): Promise<Listed[]> {
  const file = join(dir, `settings-${Object.keys(settings).length}.json`);
  writeFileSync(file, JSON.stringify(settings));
  const { config } = loadConfig({ EDIABAS_DATA_DIR: dir, EDIABAS_AUDIT_LOG: join(dir, "audit.log") }, dir, file);
  const server = createAppServer(config, {
    log: () => {},
    enginePin: () => ({ ok: true, pinned: null }),
    spawnEdiabasd: () => {
      throw new Error("tools/list starts no engine");
    },
    spawnObdlogd: () => {
      throw new Error("tools/list starts no recorder");
    },
  });
  const [clientT, serverT] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "0.0.0" });
  await server.connect(serverT);
  await client.connect(clientT);
  const { tools } = await client.listTools();
  await client.close();
  return tools.map((t) => ({ name: t.name, args: Object.keys(t.inputSchema.properties ?? {}).sort() })).sort((a, b) => a.name.localeCompare(b.name));
}

/** The text of `## Tools`: from that heading to the next h2. */
function toolsSection(): string {
  const start = toolsMd.indexOf("\n## Tools\n");
  if (start < 0) throw new Error('docs/tools.md has no "## Tools" heading');
  const end = toolsMd.indexOf("\n## ", start + 1);
  return toolsMd.slice(start, end < 0 ? undefined : end);
}

/** Each `### \`tool\`` section of `## Tools`: the tool's name and the section's text. */
function documented(): Map<string, string> {
  const out = new Map<string, string>();
  const parts = toolsSection().split(/\n(?=### )/).slice(1);
  for (const part of parts) {
    const heading = part.slice(0, part.indexOf("\n"));
    const m = /^### `([a-z_]+)`$/.exec(heading);
    if (!m) throw new Error(`a heading under "## Tools" is not a tool's name in backticks: ${heading}`);
    if (out.has(m[1]!)) throw new Error(`docs/tools.md has two sections for ${m[1]}`);
    out.set(m[1]!, part);
  }
  return out;
}

/** The argument names in a section's Arguments table (its rows' first cells); none for "None.". */
function documentedArgs(section: string): string[] {
  const start = section.indexOf("**Arguments.**");
  if (start < 0) throw new Error("the section has no **Arguments.** part");
  const rest = section.slice(start);
  const end = rest.search(/\n\*\*(?!Arguments)/);
  const part = end < 0 ? rest : rest.slice(0, end);
  return [...part.matchAll(/^\| `([A-Za-z]+)` \|/gm)].map((m) => m[1]!).sort();
}

const WORDS: Record<string, number> = { three: 3, eight: 8, nine: 9, seventeen: 17, "twenty-three": 23, "twenty-four": 24, eighteen: 18, "thirty-one": 31, "thirty-two": 32 };
/** A count as the docs write it: digits or one of the words above. */
function count(text: string): number {
  const n = /^\d+$/.test(text) ? Number(text) : WORDS[text.toLowerCase()];
  if (n === undefined) throw new Error(`not a count this test knows: ${text}`);
  return n;
}

describe("docs/tools.md and the registered tools", () => {
  let dir: string;
  let base: Listed[];
  let withObd: Listed[];
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "tools-doc-"));
    base = await listed(dir, {});
    withObd = await listed(dir, { obdReader: { kind: "spp", path: "/dev/cu.OBDII" } });
  });
  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("the settings used register the OBD tools on top of the others", () => {
    expect(base.length).toBeGreaterThan(20);
    expect(base.some((t) => t.name.startsWith("obd_"))).toBe(false);
    expect(withObd.filter((t) => !t.name.startsWith("obd_"))).toEqual(base);
    expect(withObd.filter((t) => t.name.startsWith("obd_")).length).toBeGreaterThan(0);
  });

  it("every registered tool has a section, and every section is a registered tool", () => {
    expect([...documented().keys()].sort()).toEqual(withObd.map((t) => t.name));
  });

  it("each section's Arguments table holds exactly the tool's arguments", () => {
    const docs = documented();
    const fromDoc = withObd.map((t) => ({ name: t.name, args: documentedArgs(docs.get(t.name) ?? "") }));
    expect(fromDoc).toEqual(withObd);
  });

  it("the index table links every tool", () => {
    const start = toolsMd.indexOf("\n| Tool | What it does |");
    expect(start).toBeGreaterThan(0);
    const index = toolsMd.slice(start, toolsMd.indexOf("\n## Tools\n"));
    const linked = [...index.matchAll(/^\| \[`([a-z_]+)`\]\(#\1\) \|/gm)].map((m) => m[1]!).sort();
    expect(linked).toEqual(withObd.map((t) => t.name));
  });

  it("the counts docs/tools.md spells out are the registered counts", () => {
    const family = (prefix: string) => withObd.filter((t) => t.name.startsWith(prefix)).length;
    const m = /There are (\d+) tools without `obdReader`[\s\S]*?(\w+) `ediabas_\*` tools and the (\w+) `car_log_\*` tools\. With `obdReader`\s+set there are (\d+): the (\w+) `obd_\*` tools/.exec(toolsMd);
    expect(m, "the sentence that counts the tools").not.toBeNull();
    expect([count(m![1]!), count(m![2]!), count(m![3]!), count(m![4]!), count(m![5]!)]).toEqual([
      base.length,
      family("ediabas_"),
      family("car_log_"),
      withObd.length,
      family("obd_"),
    ]);
  });

  it("the counts the README spells out are the registered counts", () => {
    const family = (prefix: string) => withObd.filter((t) => t.name.startsWith(prefix)).length;
    const m = /([\w-]+)\s+tools: the (\w+) `ediabas_\*` tools[\s\S]*?adds (\w+) `obd_\*` tools/.exec(readme);
    expect(m, "the README's sentence that counts the tools").not.toBeNull();
    expect([count(m![1]!), count(m![2]!), count(m![3]!)]).toEqual([base.length, family("ediabas_"), family("obd_")]);
  });

  it("no other document counts the bridge's tools", () => {
    // The watch server's "five `vm_*` tools" is its own count and stays.
    const counted = /\b(?:\d+|sixteen|seventeen|eighteen|nineteen|twenty|twenty-[a-z]+|thirty|thirty-[a-z]+)\s+(?:MCP\s+)?tools\b/i;
    const files = ["docs/architecture.md", "docs/safety.md", "docs/install.md", "docs/obd.md", "docs/development.md", "docs/api.md", "server/README.md", "CLAUDE.md", "skills/bimmer-bridge/SKILL.md", "skills/README.md"];
    const hits = files.filter((f) => counted.test(readFileSync(new URL(`../../${f}`, import.meta.url), "utf8")));
    expect(hits).toEqual([]);
  });
});
