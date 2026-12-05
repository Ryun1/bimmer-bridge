import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * This package watches the VM and nothing else: it cannot reach EDIABAS, the job policy, the
 * telegram rule, the bridge's own server or the native engine, it sends nothing but GETs, and it
 * reaches the network only through the client's one fetch.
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
/** The methods that change something on the other side. fetch upper-cases these four itself, so any case counts. */
const WRITE_VERBS = [word("PO", "ST"), word("PU", "T"), word("PAT", "CH"), word("DEL", "ETE")];
/** A request that is not a GET: the method key bare or in any quotes, the verb in any quotes, any case. */
const NOT_A_GET = new RegExp(`(["'\`]?)${word("met", "hod")}\\1\\s*:\\s*(["'\`])(${WRITE_VERBS.join("|")})\\2`, "i");
/** A method key with a quoted value, in any quoting; group 3 is the value. */
const QUOTED_METHOD = new RegExp(`(["'\`]?)${word("met", "hod")}\\1\\s*:\\s*(["'\`])([^"'\`]*)\\2`, "gi");

/**
 * Every module a text names: `from "x"`, a bare `import "x"`, `import("x")` and `require("x")`,
 * in single, double or backtick quotes.
 */
function moduleSpecifiers(text: string): string[] {
  return [...text.matchAll(/(?:\bfrom|\bimport|\brequire)\s*\(?\s*(["'`])([^"'`]+)\1/g)].map((m) => m[2]!);
}

/**
 * The Node modules src/ may import: what its files import today. Each can read the Mac (files,
 * environment, the network list, a program run without a shell) but none opens a connection.
 * Networking goes through the client's fetch alone, so a module that can open one (http, https,
 * http2, net, tls, dgram, with or without the `node:` prefix) is not here, and a new module has to
 * be added to this list in sight of a reviewer.
 */
const NODE_MODULES_ALLOWED = ["node:child_process", "node:crypto", "node:fs", "node:fs/promises", "node:os", "node:path", "node:url", "node:util"];
/** The parts of the MCP SDK src/ may import: the server, its stdio transport and the types. None of its network transports. */
const SDK_MODULES_ALLOWED = ["@modelcontextprotocol/sdk/server/mcp.js", "@modelcontextprotocol/sdk/server/stdio.js", "@modelcontextprotocol/sdk/types.js"];
const NETWORK_MODULES = ["http", "https", "http2", "net", "tls", "dgram"].flatMap((m) => [m, `node:${m}`]);

/** A module src/ may import: one of its own files, zod, or a module on one of the two lists. */
function allowedImport(spec: string): boolean {
  return /^\.\/[\w.-]+\.js$/.test(spec) || spec === "zod" || NODE_MODULES_ALLOWED.includes(spec) || SDK_MODULES_ALLOWED.includes(spec);
}

/** A global that opens a connection: fetch, and the browser-style ones Node also has. */
const NETWORK_GLOBAL = new RegExp(`\\b(${["fetch", word("Web", "Socket"), word("Event", "Source"), word("XMLHttp", "Request")].join("|")})\\b`);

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
    // Every alternative of each pattern, built at run time so this file does not hold them.
    expect(word("GET ", "/edia", "bas/jobs")).toMatch(EDIABAS_PATH);
    expect(word("GET ", "/EDIA", "BAS/describe")).toMatch(EDIABAS_PATH);
    expect(word("../../", "mac-", "mcp/src/server.js")).toMatch(BRIDGE_NAMES);
    expect(word("policy/", "pol", "icy.json")).toMatch(BRIDGE_NAMES);
    expect(word("policy/", "tele", "grams.json")).toMatch(BRIDGE_NAMES);
    expect(word("edia", "basd/zig-out/bin/", "edia", "basd")).toMatch(BRIDGE_NAMES);

    expect(WRITE_VERBS).toHaveLength(4);
    for (const verb of WRITE_VERBS) {
      for (const key of ["", '"', "'", "`"]) {
        for (const q of ['"', "'", "`"]) {
          expect(`${key}${word("met", "hod")}${key}: ${q}${verb}${q}`).toMatch(NOT_A_GET);
          expect(`${key}${word("met", "hod")}${key} :${q}${verb.toLowerCase()}${q}`).toMatch(NOT_A_GET);
        }
      }
    }
    for (const q of ['"', "'", "`"]) expect(`method: ${q}GET${q}`).not.toMatch(NOT_A_GET);
    expect('method: res.headers["x-capture-method"]').not.toMatch(NOT_A_GET);
    expect([...`{ "method": 'GET' }, { method: \`get\` }`.matchAll(QUOTED_METHOD)].map((m) => m[3])).toEqual(["GET", "get"]);

    const forms = [
      `import { a } from "m1";`,
      `import b from 'm2';`,
      "export * from `m3`;",
      `import type { C } from"m4";`,
      `import {\n  d,\n} from\n  "m5";`,
      `import "m6";`,
      `import 'm7';`,
      `const e = require("m8");`,
      `const f = require( 'm9' );`,
      `const g = await import("m10");`,
      "const h = await import(`m11`);",
    ].join("\n");
    expect(moduleSpecifiers(forms)).toEqual(["m1", "m2", "m3", "m4", "m5", "m6", "m7", "m8", "m9", "m10", "m11"]);
    expect(moduleSpecifiers("const u = new URL('../package.json', import.meta.url);")).toEqual([]);

    for (const m of NETWORK_MODULES) expect(allowedImport(m), m).toBe(false);
    for (const m of ["undici", "ws", "fs", "node:worker_threads", "./x.js/../../y", "../src/x.js", "@modelcontextprotocol/sdk/client/streamableHttp.js", "@modelcontextprotocol/sdk/server/sse.js", "@modelcontextprotocol/sdk/server/streamableHttp.js"]) {
      expect(allowedImport(m), m).toBe(false);
    }
    for (const m of [...NODE_MODULES_ALLOWED, ...SDK_MODULES_ALLOWED, "zod", "./client.js"]) expect(allowedImport(m), m).toBe(true);

    for (const g of ["await fetch(url)", "globalThis.fetch", word("new Web", "Socket(u)"), word("new Event", "Source(u)"), word("new XMLHttp", "Request()")]) {
      expect(g).toMatch(NETWORK_GLOBAL);
    }
    expect("this.fetchFn(url)").not.toMatch(NETWORK_GLOBAL);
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

  it("no module that can open a connection is on the allowed lists", () => {
    for (const m of NETWORK_MODULES) {
      expect(NODE_MODULES_ALLOWED, m).not.toContain(m);
      expect(allowedImport(m), m).toBe(false);
    }
  });

  it("every import is the package's own, an allowed Node module, zod or an allowed part of the SDK", () => {
    for (const { f, text } of srcFiles()) {
      for (const spec of moduleSpecifiers(text)) expect(allowedImport(spec), `${f}: ${spec}`).toBe(true);
      expect(text, f).not.toMatch(/\bimport\s*\(|\brequire\s*\(/);
    }
  });

  it("every allowed module is still imported, so the lists say what src/ uses today", () => {
    const used = new Set(srcFiles().flatMap(({ text }) => moduleSpecifiers(text)));
    for (const m of [...NODE_MODULES_ALLOWED, ...SDK_MODULES_ALLOWED]) expect(used, m).toContain(m);
  });

  it("no test imports from outside the package", () => {
    for (const p of packageFiles()) {
      if (!p.endsWith(".ts")) continue;
      for (const spec of moduleSpecifiers(readFileSync(p, "utf8"))) expect(spec, relative(PKG, p)).not.toMatch(/^\.\.\/\.\./);
    }
  });

  it("the one program runner is index.ts's execFile, with no shell", () => {
    const runners = srcFiles().filter(({ text }) => text.includes("node:child_process"));
    expect(runners.map((r) => r.f)).toEqual(["index.ts"]);
    expect(runners[0]!.text).toMatch(/import \{ execFile as execFileCb \} from "node:child_process";/);
    // The import above brings in execFile alone; nothing passes it a shell.
    for (const { f, text } of srcFiles()) expect(text, f).not.toMatch(/\bshell\s*:/);
  });

  it("the network is reached only through the client's fetch, and it is a GET", () => {
    const networkers = srcFiles().filter(({ text }) => NETWORK_GLOBAL.test(text));
    expect(networkers.map((r) => r.f)).toEqual(["client.ts"]);
    const client = networkers[0]!.text;
    expect(client.match(new RegExp(`\\b(${word("Web", "Socket")}|${word("Event", "Source")}|${word("XMLHttp", "Request")})\\b`, "g"))).toBeNull();
    expect([...client.matchAll(QUOTED_METHOD)].map((m) => m[3])).toEqual(["GET"]);
  });
});
