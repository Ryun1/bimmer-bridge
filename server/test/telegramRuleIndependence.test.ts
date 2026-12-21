import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * The Mac's second check (sentCheck.ts with telegramRule.ts) must stay independent of the
 * engine's frame gate: it shares no code with gate/, kline/ or ediabasd/, and nothing in the
 * Mac server reads a source or data file from those folders. The one path allowed is the binary
 * the engine pin hashes (enginePin.ts PINNED_ENGINE_PATH). Comments and message text are not reads.
 */

const SRC = fileURLToPath(new URL("../src", import.meta.url));
const ENGINE_FOLDERS = ["gate", "kline", "ediabasd"];
const ALLOWED = [{ file: "enginePin.ts", text: "../../ediabasd/zig-out/bin/ediabasd" }];

interface Literal {
  /** The literal's text (a template's text between its substitutions), escapes left as written. */
  text: string;
  /** Where it starts in the file. */
  at: number;
  /** A template's text next to a `${…}` substitution, so joined to whatever the substitution gives. */
  besideSubstitution?: boolean;
}

/**
 * The file's code with every comment blanked, and its string literals. A small lexer, enough for
 * this repo's TypeScript: strings, templates (nested through `${…}`), regex literals and comments.
 */
export function lex(src: string): { code: string; literals: Literal[] } {
  const out = src.split("");
  const literals: Literal[] = [];
  const blank = (from: number, to: number) => {
    for (let k = from; k < to; k++) if (out[k] !== "\n") out[k] = " ";
  };
  /** Each open template's brace depth at its `${`; the lexer is in a template's text when braces[top] is reached. */
  const templates: number[] = [];
  let depth = 0;
  let prev = ""; // the last significant code character, to tell a regex from a division
  let i = 0;

  const readTemplateText = (afterSubstitution: boolean) => {
    // i is just after "`" or after the "}" that closes a substitution.
    const start = i;
    while (i < src.length) {
      const c = src[i]!;
      if (c === "\\") {
        i += 2;
      } else if (c === "`") {
        literals.push({ text: src.slice(start, i), at: start, besideSubstitution: afterSubstitution });
        i++;
        prev = "`";
        return;
      } else if (c === "$" && src[i + 1] === "{") {
        literals.push({ text: src.slice(start, i), at: start, besideSubstitution: true });
        i += 2;
        templates.push(depth);
        depth++;
        prev = "{";
        return;
      } else {
        i++;
      }
    }
    literals.push({ text: src.slice(start, i), at: start, besideSubstitution: afterSubstitution });
  };

  while (i < src.length) {
    const c = src[i]!;
    const n = src[i + 1];
    if (c === "/" && n === "/") {
      const end = src.indexOf("\n", i);
      const to = end === -1 ? src.length : end;
      blank(i, to);
      i = to;
    } else if (c === "/" && n === "*") {
      const end = src.indexOf("*/", i + 2);
      const to = end === -1 ? src.length : end + 2;
      blank(i, to);
      i = to;
    } else if (c === '"' || c === "'") {
      const start = ++i;
      while (i < src.length && src[i] !== c && src[i] !== "\n") i += src[i] === "\\" ? 2 : 1;
      literals.push({ text: src.slice(start, i), at: start });
      i++;
      prev = c;
    } else if (c === "`") {
      i++;
      readTemplateText(false);
    } else if (c === "/" && (prev === "" || "(,=:[!&|?{};+-*%<>~^".includes(prev) || /\b(return|typeof|case|of|in)$/.test(out.slice(Math.max(0, i - 8), i).join("")))) {
      // A regex literal: skip it, classes included.
      i++;
      let inClass = false;
      while (i < src.length && src[i] !== "\n") {
        const r = src[i]!;
        if (r === "\\") i += 2;
        else if (r === "[") (inClass = true), i++;
        else if (r === "]") (inClass = false), i++;
        else if (r === "/" && !inClass) break;
        else i++;
      }
      i++;
      while (i < src.length && /[a-z]/.test(src[i]!)) i++;
      prev = "/";
    } else {
      if (c === "{") depth++;
      else if (c === "}") {
        depth--;
        if (templates.length > 0 && templates[templates.length - 1] === depth) {
          templates.pop();
          i++;
          readTemplateText(true);
          continue;
        }
      }
      if (!/\s/.test(c)) prev = c;
      i++;
    }
  }
  return { code: out.join(""), literals };
}

/** The module specifiers the code imports or re-exports, static and dynamic. */
export function importSpecifiers(code: string, literals: Literal[]): string[] {
  const specs: string[] = [];
  for (const m of code.matchAll(/^\s*(?:import|export)\b[^;]*?\bfrom\s+(["'])/gm)) specs.push(literalAt(literals, m.index! + m[0].length));
  for (const m of code.matchAll(/^\s*import\s+(["'])/gm)) specs.push(literalAt(literals, m.index! + m[0].length));
  for (const m of code.matchAll(/\bimport\s*\(\s*(["'`])/g)) specs.push(literalAt(literals, m.index! + m[0].length));
  for (const m of code.matchAll(/\brequire\s*\(\s*(["'`])/g)) specs.push(literalAt(literals, m.index! + m[0].length));
  return specs;
}

function literalAt(literals: Literal[], at: number): string {
  const l = literals.find((x) => x.at === at);
  if (l === undefined) throw new Error(`no literal at ${at}`);
  return l.text;
}

/** A path into one of the folders: the folder's name as a segment followed by a separator. */
const ENGINE_PATH = new RegExp(`(^|[/\\\\])(${ENGINE_FOLDERS.join("|")})[/\\\\]`);
/** A relative path to one of the folders itself: only `./` and `../` segments, then the name, with or without a separator after it. */
const ENGINE_FOLDER = new RegExp(`^(\\.\\.?[/\\\\])+(${ENGINE_FOLDERS.join("|")})[/\\\\]?$`);
/** One of the folders' names as a segment, with a separator before it, after it, both or neither: a path only when joined to something. */
const ENGINE_SEGMENT = new RegExp(`^[/\\\\]?(${ENGINE_FOLDERS.join("|")})[/\\\\]?$`);
/** Calls that build a path from segments: a bare folder name passed to one names that folder. */
const PATH_BUILDERS = /\b(join|resolve|normalize|URL)\s*$/;

/** The code with every literal's text blanked too, so parentheses and `+` inside strings are not read as code. */
function withoutLiterals(code: string, literals: Literal[]): string {
  const out = code.split("");
  for (const l of literals) for (let k = l.at; k < l.at + l.text.length; k++) if (out[k] !== "\n") out[k] = " ";
  return out.join("");
}

/** The identifier before the call whose arguments hold position `at` in the code, or "" outside any call. */
function enclosingCall(code: string, at: number): string {
  let depth = 0;
  for (let k = at - 1; k >= 0; k--) {
    const c = code[k];
    if (c === ")") depth++;
    else if (c === "(") {
      if (depth === 0) return code.slice(Math.max(0, k - 40), k);
      depth--;
    }
  }
  return "";
}

/** True when the literal at `l` is joined to something with `+`, before or after it. */
function concatenated(code: string, l: Literal): boolean {
  const before = code.slice(0, Math.max(0, l.at - 1)).trimEnd();
  const after = code.slice(l.at + l.text.length + 1).trimStart();
  return before.endsWith("+") || after.startsWith("+");
}

/**
 * True when a literal names a path in gate/, kline/ or ediabasd/: a path through one of those
 * folders, a relative path to one of them, or the folder name as a segment (`gate`, `/gate`,
 * `kline/`) passed to a path builder, joined with `+`, or written beside a template's
 * substitution (`${ROOT}/gate`). A literal with whitespace in it is message text, not a path.
 * `code` has comments and literal texts blanked.
 */
export function namesEnginePath(code: string, l: Literal): boolean {
  if (/\s/.test(l.text)) return false;
  const text = l.text.replace(/\\\\/g, "\\"); // an escaped backslash, as written, is one separator
  if (ENGINE_PATH.test(text) || ENGINE_FOLDER.test(text)) return true;
  return ENGINE_SEGMENT.test(text) && (l.besideSubstitution === true || PATH_BUILDERS.test(enclosingCall(code, l.at)) || concatenated(code, l));
}

/** The literals in one file's code that name an engine path, the allowed one left out. */
export function engineReads(file: string, src: string): string[] {
  const { code, literals } = lex(src);
  const bare = withoutLiterals(code, literals);
  const found: string[] = [];
  for (const spec of importSpecifiers(code, literals)) if (ENGINE_PATH.test(spec) || ENGINE_FOLDER.test(spec)) found.push(`imports ${spec}`);
  for (const l of literals) {
    if (!namesEnginePath(bare, l)) continue;
    if (ALLOWED.some((a) => a.file === file && a.text === l.text)) continue;
    found.push(`names ${l.text}`);
  }
  return found;
}

function sources(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) out.push(...sources(path));
    else if (name.endsWith(".ts")) out.push(path);
  }
  return out;
}

describe("the Mac's telegram check imports only its own code", () => {
  const allowed = (spec: string) => spec.startsWith("node:") || spec === "zod" || ["./telegramRule.js", "./sentCheck.js", "./policy.js"].includes(spec);
  for (const name of ["telegramRule.ts", "sentCheck.ts"]) {
    it(`${name} imports only node:*, zod, ./telegramRule.js, ./sentCheck.js and ./policy.js`, () => {
      const { code, literals } = lex(readFileSync(join(SRC, name), "utf8"));
      const specs = importSpecifiers(code, literals);
      expect(specs.length).toBeGreaterThan(0);
      expect(specs.filter((s) => !allowed(s))).toEqual([]);
    });
  }
});

describe("no file in mac-mcp/src reads gate/, kline/ or ediabasd/", () => {
  const files = sources(SRC);
  it("finds the sources", () => expect(files.length).toBeGreaterThan(40));
  for (const path of files) {
    const file = relative(SRC, path);
    it(file, () => expect(engineReads(file, readFileSync(path, "utf8"))).toEqual([]));
  }
  it("allows the pinned engine binary in enginePin.ts only", () => {
    const pin = readFileSync(join(SRC, "enginePin.ts"), "utf8");
    expect(pin).toContain('new URL("../../ediabasd/zig-out/bin/ediabasd"');
    expect(engineReads("other.ts", pin)).toEqual(["names ../../ediabasd/zig-out/bin/ediabasd"]);
  });
});

describe("the scanner", () => {
  const reads = (src: string) => engineReads("x.ts", src);
  it("finds imports from the engine folders, static, dynamic and re-exported", () => {
    expect(reads('import { evaluate } from "../../gate/src/rule.js";')).toEqual(["imports ../../gate/src/rule.js", "names ../../gate/src/rule.js"]);
    expect(reads('import {\n  a,\n  b,\n} from "../../kline/x.js";')).toContain("imports ../../kline/x.js");
    expect(reads('export * from "../../ediabasd/y.js";')).toContain("imports ../../ediabasd/y.js");
    expect(reads('const m = await import("../../gate/z.js");')).toContain("imports ../../gate/z.js");
    expect(reads('import "../../kline/side.js";')).toContain("imports ../../kline/side.js");
  });
  it("finds paths read from the engine folders, however they are built", () => {
    expect(reads('readFileSync(new URL("../../gate/src/rule.zig", import.meta.url));')).toEqual(["names ../../gate/src/rule.zig"]);
    expect(reads("const p = `../../kline/src/${name}.zig`;")).toEqual(["names ../../kline/src/"]);
    expect(reads('readFileSync(join(root, "ediabasd", "src", "x.zig"));')).toEqual(["names ediabasd"]);
    expect(reads('readFileSync(join(root, "gate/src/rule.zig"));')).toEqual(["names gate/src/rule.zig"]);
    expect(reads('const p = x ? "a" : "../../ediabasd/src/latch.zig";')).toEqual(["names ../../ediabasd/src/latch.zig"]);
  });
  it("finds a path to an engine folder itself, with no separator after it", () => {
    expect(reads('const G = fileURLToPath(new URL("../../gate", import.meta.url));\nreadFileSync(join(G, "src", "rule.zig"));')).toEqual(["names ../../gate"]);
    expect(reads('const k = await import("../../kline");')).toEqual(["imports ../../kline", "names ../../kline"]);
    expect(reads('const e = "..\\\\..\\\\ediabasd";')).toEqual(["names ..\\\\..\\\\ediabasd"]);
    expect(reads('const g = new URL("../../gate/", import.meta.url);')).toEqual(["names ../../gate/"]);
    expect(reads('const k = new URL("./kline", base);')).toEqual(["names ./kline"]);
    expect(reads('readFileSync(ROOT + "ediabasd" + "/src/x.zig");')).toEqual(["names ediabasd"]);
    expect(reads('readFileSync("ediabasd" + rest);')).toEqual(["names ediabasd"]);
  });
  it("finds a folder segment with a separator before it, in a template or joined with +", () => {
    expect(reads("const G = `${ROOT}/gate`;")).toEqual(["names /gate"]);
    expect(reads("const G = `${ROOT}/gate/`;")).toEqual(["names /gate/"]);
    expect(reads("const K = `kline/${rest}`;")).toEqual(["names kline/"]);
    expect(reads('const K = ROOT + "/kline";')).toEqual(["names /kline"]);
    expect(reads('const E = ROOT + "\\\\ediabasd";')).toEqual(["names \\\\ediabasd"]);
    expect(reads('readFileSync(join(ROOT, "/ediabasd"));')).toEqual(["names /ediabasd"]);
    expect(reads("const g = `/gate`; const t = `${a}/gateway`; const u = h[\"/kline\"];")).toEqual([]);
  });
  it("reads past parentheses inside strings when it looks for the call", () => {
    expect(reads('readFileSync(join(root, ")", "gate"));')).toEqual(["names gate"]);
  });
  it("ignores comments, message text and other paths", () => {
    expect(reads('// readFileSync("../../gate/src/rule.zig")\nconst a = 1;')).toEqual([]);
    expect(reads('/* import x from "../../kline/a.js"; */ const b = 2;')).toEqual([]);
    expect(reads('const m = "the user installs the udev rule from kline/README.md and replugs";')).toEqual([]);
    expect(reads("const m = `ediabasd at ${p} is not the build`;")).toEqual([]);
    expect(reads('const u = "http://example.com/a"; // gate/src/rule.zig\nconst g = "gateway/x";')).toEqual([]);
    expect(reads('const r = /"\\/gate\\//; const s = "ok";')).toEqual([]);
    expect(reads('import { z } from "zod";\nimport { a } from "./policy.js";')).toEqual([]);
    expect(reads('const p = new URL("../../engine/ediabasd-net/bin/Release/net10.0/ediabasd", import.meta.url);')).toEqual([]);
    expect(reads('const g = h["gate"]; const k = { kline: "kline" }; log("ediabasd");')).toEqual([]);
  });
  it("lexes nested templates and regexes", () => {
    const { literals } = lex('const a = `x${b ? `y${c}` : "z"}w`; const r = /[/"]/g; const d = "e";');
    expect(literals.map((l) => l.text)).toEqual(["x", "y", "", "z", "w", "e"]);
  });
});
