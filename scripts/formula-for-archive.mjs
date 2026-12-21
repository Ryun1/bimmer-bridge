#!/usr/bin/env node
// scripts/formula-for-archive.mjs: writes a copy of the Homebrew formula that installs a local source
// archive: its top-level url becomes file://ARCHIVE and the sha256 on the line after it the
// archive's SHA-256. Nothing else changes (the Zig resources keep their own url and sha256). CI's
// "Homebrew formula" job installs that copy from a scratch tap, so the formula's install and test
// are proven on every pull request before any release asset exists.
//
// Usage: node scripts/formula-for-archive.mjs FORMULA ARCHIVE OUT
// Exit 0 when OUT is written; 1 when FORMULA has no top-level url line followed by a sha256 line,
// or a file cannot be read; 2 on a usage error.
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

const say = (msg) => process.stderr.write(`formula-for-archive: ${msg}\n`);
if (process.argv.length !== 5) {
  say("usage: node scripts/formula-for-archive.mjs FORMULA ARCHIVE OUT");
  process.exit(2);
}
const [formulaPath, archiveArg, outPath] = process.argv.slice(2);
const archive = resolve(archiveArg);
try {
  const lines = readFileSync(formulaPath, "utf8").split("\n");
  // The formula's own source: two spaces in, as the class body (a resource's url is deeper).
  const at = lines.findIndex((l) => /^ {2}url "[^"]+"$/.test(l));
  if (at < 0 || !/^ {2}sha256 "[0-9a-f]{64}"$/.test(lines[at + 1] ?? "")) {
    say(`${formulaPath} has no top-level url line with its sha256 on the next line`);
    process.exit(1);
  }
  const sha = createHash("sha256").update(readFileSync(archive)).digest("hex");
  lines[at] = `  url "file://${archive}"`;
  lines[at + 1] = `  sha256 "${sha}"`;
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, lines.join("\n"));
  process.stdout.write(`${outPath}: url file://${archive}, sha256 ${sha}\n`);
} catch (e) {
  say(e instanceof Error ? e.message : String(e));
  process.exit(1);
}
