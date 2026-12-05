import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * This package watches the VM and nothing else: it cannot reach EDIABAS, the job policy, the
 * telegram rule, the bridge's own server or the native engine, and it sends nothing but GETs.
 *
 * The forbidden names are put together from pieces, so this file does not hold them itself and
 * the package-wide scan below needs no exemption, not even for this file.
 */
const PKG = fileURLToPath(new URL("..", import.meta.url));
const SRC = fileURLToPath(new URL("../src", import.meta.url));

const word = (...parts: string[]) => parts.join("");
const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** An EDIABAS path on the agent (its job and describe endpoints), in any case. */
const EDIABAS_PATH = new RegExp(esc(word("/", "edia", "bas", "/")), "i");
/** The bridge's own server, its policy files and the native engine, by name. */
const BRIDGE_NAMES = new RegExp([word("mac", "-", "mcp"), word("policy", ".json"), word("telegrams", ".json"), word("edia", "basd")].map(esc).join("|"));
/** A request that is not a GET. */
const NOT_A_GET = new RegExp(`${word("met", "hod")}:\\s*"(${["PO" + "ST", "PU" + "T", "PAT" + "CH", "DEL" + "ETE"].join("|")})"`);

/** Every file of the package that is its own: not node_modules, not the build output, not the lockfile. */
function packageFiles(dir: string = PKG): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    if (dir === PKG && (name === "node_modules" || name === "dist" || name === "package-lock.json")) continue;
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...packageFiles(p));
    else out.push(p);
  }
  return out;
}

const srcFiles = () => readdirSync(SRC).map((f) => ({ f, text: readFileSync(join(SRC, f), "utf8") }));

describe("the package cannot reach EDIABAS or the car", () => {
  it("the patterns catch what they are for", () => {
    expect(word("GET ", "/edia", "bas/jobs")).toMatch(EDIABAS_PATH);
    expect(word("../../", "mac-", "mcp/src/server.js")).toMatch(BRIDGE_NAMES);
    expect(word("policy/", "tele", "grams.json")).toMatch(BRIDGE_NAMES);
    expect(word("method: ", '"PO', 'ST"')).toMatch(NOT_A_GET);
    expect('method: "GET"').not.toMatch(NOT_A_GET);
  });

  it("src/ holds the server's files and no others", () => {
    expect(readdirSync(SRC).sort()).toEqual(["client.ts", "config.ts", "errors.ts", "format.ts", "index.ts", "locate.ts", "server.ts", "token.ts"]);
  });

  it("no source file names an EDIABAS path, a policy file or the bridge's sources", () => {
    for (const { f, text } of srcFiles()) {
      expect(text, f).not.toMatch(EDIABAS_PATH);
      expect(text, f).not.toMatch(BRIDGE_NAMES);
      expect(text, f).not.toMatch(NOT_A_GET);
    }
  });

  it("no file of the package does, tests and settings included", () => {
    const files = packageFiles();
    expect(files.map((p) => relative(PKG, p))).toContain(join("test", "boundary.test.ts"));
    for (const p of files) {
      const text = readFileSync(p, "utf8");
      const f = relative(PKG, p);
      expect(text, f).not.toMatch(EDIABAS_PATH);
      expect(text, f).not.toMatch(BRIDGE_NAMES);
      expect(text, f).not.toMatch(NOT_A_GET);
    }
  });

  it("every import is the package's own, Node's or one of its two dependencies", () => {
    for (const { f, text } of srcFiles()) {
      for (const m of text.matchAll(/from "([^"]+)"/g)) expect(m[1], f).toMatch(/^(\.\/|node:|zod$|@modelcontextprotocol\/sdk\/)/);
      expect(text, f).not.toMatch(/\bimport\(|\brequire\(/);
    }
  });

  it("no test imports from outside the package", () => {
    for (const p of packageFiles()) {
      if (!p.endsWith(".ts")) continue;
      for (const m of readFileSync(p, "utf8").matchAll(/from "([^"]+)"/g)) expect(m[1], relative(PKG, p)).not.toMatch(/^\.\.\/\.\./);
    }
  });

  it("the one program runner is index.ts's execFile, with no shell", () => {
    const runners = srcFiles().filter(({ text }) => text.includes("node:child_process"));
    expect(runners.map((r) => r.f)).toEqual(["index.ts"]);
    expect(runners[0]!.text).toMatch(/import \{ execFile as execFileCb \} from "node:child_process";/);
    // The import above brings in execFile alone; nothing passes it a shell.
    for (const { f, text } of srcFiles()) expect(text, f).not.toMatch(/\bshell\s*:/);
  });

  it("the only fetch is the client's, and it is a GET", () => {
    const fetchers = srcFiles().filter(({ text }) => /\bfetch(Fn)?\(/.test(text));
    expect(fetchers.map((r) => r.f)).toEqual(["client.ts"]);
    expect(fetchers[0]!.text.match(/\bmethod:\s*"[A-Z]+"/g)).toEqual(['method: "GET"']);
  });
});
