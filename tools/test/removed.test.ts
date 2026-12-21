// tools/test/removed.test.ts
// What P11 removed stays removed. A task adds its paths and words here first, then deletes.
import { execFileSync } from "node:child_process";
import { lstatSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

export const REMOVED_PATHS: string[] = [
  // Task 4: the MCP server's VM backend (bimmer-vm-watch has its own copies).
  "mac-mcp/src/agentClient.ts",
  "mac-mcp/src/token.ts",
  "mac-mcp/src/vmAddress.ts",
  "mac-mcp/test/agentClient.test.ts",
  "mac-mcp/test/token.test.ts",
  "mac-mcp/test/vmAddress.parse.test.ts",
  "mac-mcp/test/fixtures.ts",
  "mac-mcp/test/stubAgent.ts",
  "mac-mcp/test/vmTools.test.ts",
  // mac-mcp/ became server/ (repo layout, task 6): the same files stay gone at their new home.
  "server/src/agentClient.ts",
  "server/src/token.ts",
  "server/src/vmAddress.ts",
  "server/test/agentClient.test.ts",
  "server/test/token.test.ts",
  "server/test/vmAddress.parse.test.ts",
  "server/test/fixtures.ts",
  "server/test/stubAgent.ts",
  "server/test/vmTools.test.ts",
  // Task 5: the dev tools that served only the VM path. (Task 4 listed dev/test/mcp-session.test.ts,
  // the replay agent's session; task 5 writes a new one on the replay engine under that name.)
  "dev/fixtures/",
  "dev/replay-agent.ts",
  "dev/recorder.ts",
  "dev/record-server.ts",
  "dev/scrub-fixtures.ts",
  "dev/test/replay.test.ts",
  "dev/test/scrub.test.ts",
  "dev/test/record-server.test.ts",
  "dev/test/fixtures-clean.test.ts",
  "dev/test/synthetic.ts",
  "dev/describe-diff.ts",
  "dev/describe-diff-lib.ts",
  "dev/test/describe-diff.test.ts",
  "dev/coverage-vm/",
  // dev/ became tools/ and scripts/ (repo layout, task 5): the same files stay gone at their new home.
  "tools/fixtures/",
  "tools/replay-agent.ts",
  "tools/recorder.ts",
  "tools/record-server.ts",
  "tools/scrub-fixtures.ts",
  "tools/test/replay.test.ts",
  "tools/test/scrub.test.ts",
  "tools/test/record-server.test.ts",
  "tools/test/fixtures-clean.test.ts",
  "tools/test/synthetic.ts",
  "tools/describe-diff.ts",
  "tools/describe-diff-lib.ts",
  "tools/test/describe-diff.test.ts",
  // Task 6: the VM agent's EDIABAS path (api32.dll, the runner, the /ediabas/* handlers, the
  // telegram check and the gate's state) and its tests.
  "watch/agent/EdiabasAgent/Ediabas/",
  "watch/agent/EdiabasAgent/EdiabasEndpoints.cs",
  "watch/agent/EdiabasAgent.Core/TelegramCheck.cs",
  "watch/agent/EdiabasAgent.Core/GateLog.cs",
  "watch/agent/EdiabasAgent.Core/GateState.cs",
  "watch/agent/EdiabasAgent.Core/EdiabasIni.cs",
  "watch/agent/EdiabasAgent.Core/IfhTrace.cs",
  "watch/agent/EdiabasAgent.Core/DllProbeSkip.cs",
  "watch/agent/EdiabasAgent.Tests/TelegramCheckTests.cs",
  "watch/agent/EdiabasAgent.Tests/GateLogTests.cs",
  "watch/agent/EdiabasAgent.Tests/AgentConfigGateTests.cs",
  "watch/agent/EdiabasAgent.Tests/IfhTraceTests.cs",
  "watch/agent/EdiabasAgent.Tests/DllProbeSkipTests.cs",
  "watch/agent/EdiabasAgent.Tests/Fixtures/",
  // Task 7: the gate's Windows DLL (XGate32.dll), its interface handler, its ini file and its export check.
  "gate/src/dll.zig",
  "gate/src/gate.zig",
  "gate/src/gate_test.zig",
  "gate/src/ini.zig",
  "gate/src/ini_cases_test.zig",
  "gate/tools/check_exports.zig",
  "gate/XGate.ini.example",
  "policy/xgate-ini-cases.json",
  // The shared case files are in policy/cases/ now: the removed one stays removed there too.
  "policy/cases/xgate-ini-cases.json",
];
// `under`: the folders the word is gone from (everywhere, when left out). The watch side keeps its own words.
/**
 * The bridge's own documents (task 12); NOT_SCANNED keeps docs/history/ and the other records out.
 * CHANGELOG.md holds the release notes that were in the README (scanned as they were there) and,
 * from RECORD_SECTIONS on, the older notes that were in the history folder (not scanned).
 */
const DOCS = ["docs/", "README.md", "CLAUDE.md", "CHANGELOG.md", "skills/bimmer-bridge/"];
/**
 * A part of one file where a word may stay: from the first line that starts with `from` up to (not
 * including) the next line that starts with one of `to`, or the end of the file.
 */
type AllowedSection = { file: string; from: string; to: string[] };

export const REMOVED_WORDS: { word: string; why: string; under?: string[]; allowedIn?: string[]; allowedInSection?: AllowedSection[] }[] = [
  // Task 4.
  { word: "AgentClient", why: "the VM client (task 4)", under: ["mac-mcp/", "server/", "dev/", "tools/", "scripts/", "policy/cases/golden/", "reference/harness/", "reference/reference-engine.sh", "reference/reference-replay.sh"] },
  ...["vm_health", "vm_list_windows", "vm_screenshot", "vm_logs_list", "vm_logs_read"].map((word) => ({ word, why: "the bridge's vm_* tools (task 4)", under: ["mac-mcp/src/", "server/src/"] })),
  // config.ts reads EDIABAS_AGENT_URL only to refuse it (R10); EDIABAS_BACKEND it reads to refuse vm.
  { word: "EDIABAS_AGENT_URL", why: "the VM agent's address (task 4)", under: ["mac-mcp/src/", "server/src/"], allowedIn: ["mac-mcp/src/config.ts", "server/src/config.ts"] },
  ...["EDIABAS_AGENT_PORT", "EDIABAS_AGENT_TOKEN", "EDIABAS_VM_NAME", "EDIABAS_VM_MAC"].map((word) => ({ word, why: "a VM setting the bridge no longer reads (task 4)", under: ["mac-mcp/src/", "server/src/"] })),
  // The agent's policy mismatch; the engine's (enginePolicyMismatch, code policy_mismatch) stays.
  { word: "policyMismatch", why: "the agent's policy mismatch (task 4)", under: ["mac-mcp/src/", "server/src/"] },
  ...["vm_not_running", "agent_not_answering", "local_network_blocked", "no_token", "wrong_service", "agent_outdated"].map((word) => ({ word, why: "an error code of the VM client (task 4)", under: ["mac-mcp/src/", "server/src/"] })),
  // Task 5.
  { word: "replay-agent", why: "the stand-in VM agent on recorded fixtures (task 5)" },
  // Task 6.
  ...["/ediabas/", "apiJob", "apiInit", "TelegramCheck", "JobPolicy"].map((word) => ({ word, why: "the VM agent's EDIABAS path (task 6)", under: ["watch/agent/", "watch/vm-scripts/"] })),
  // The agent's AgentConfig.cs and its test name the removed key only to warn about it.
  {
    word: "reviewedJobs",
    why: "the VM agent's EDIABAS path (task 6)",
    under: ["watch/agent/", "watch/vm-scripts/"],
    // watch/agent/README.md lists the removed keys an old agent config may still hold (task 12).
    allowedIn: ["watch/agent/EdiabasAgent.Core/AgentConfig.cs", "watch/agent/EdiabasAgent.Tests/AgentConfigTests.cs", "watch/agent/README.md"],
  },
  // The reference and the engine name reference/engine/Core now; tools/README.md (was dev/README.md)
  // links the agent's deploy contract, watch/agent/deploy.md (task 12). The agent's folder was
  // vm-agent/ and is watch/agent/ (the deploy server, which serves the agent, moved out of dev/ to
  // watch/deploy/): both names. dev/ is tools/ and scripts/ now: all three are scanned.
  ...["vm-agent", "watch/agent"].map((word) => ({
    word,
    why: "EdiabasAgent.Core's reference half moved to reference/engine/Core (task 6)",
    under: ["ediabasd/", "reference/", "dev/", "tools/", "scripts/", "policy/cases/golden/", "kline/", "mac-mcp/", "server/"],
    allowedIn: ["tools/README.md"],
  })),
  // Task 7. The two shared case files keep their text (each names the implementations that run it);
  // watch/agent/README.md tells the owner what the removed DLL leaves in the VM.
  // "XGate" also finds XGate.ini and XGate.log; XGate32 needs its own entry (see the helper tests).
  ...["XGate32", "XGate"].map((word) => ({
    word,
    why: "the gate's Windows DLL (task 7)",
    allowedIn: ["policy/cases/telegram-cases.json", "policy/cases/telegrams-parse-cases.json", "watch/agent/README.md"],
  })),
  // Task 10: release.sh builds the native release only. The agent's zip, the .ps1 parse, the Update
  // line and the agent's version are the watch side's own (watch/agent/build.sh, watch/deploy/serve.py,
  // CI's "VM watch" job), so only release.sh (and, for the flag, the workflows) is scanned. The
  // agent's build was vm-agent/build.sh: both names. release.sh was at the root and is in scripts/
  // (repo layout, task 5): both paths.
  { word: "--skip-dotnet", why: "release.sh's old flag; --no-reference leaves out the reference (task 10)", under: ["release.sh", "scripts/release.sh", ".github/"] },
  ...["Update line", "EdiabasAgent.zip", "vm-agent/build.sh", "watch/agent/build.sh", "Directory.Build.props", "pwsh"].map((word) => ({
    word,
    why: "the watch side's release steps, out of release.sh (task 10)",
    under: ["release.sh", "scripts/release.sh"],
  })),
  // Follow-up M1b: the server's VM wording, behind flags every call site set to native.
  ...["ProgramData", "telegram gate would refuse", "a BMW tool started in the VM", "none configured in the agent", "the agent gave no error"].map((word) => ({ word, why: "the server's VM wording (follow-up M1b)", under: ["mac-mcp/src/", "server/src/"] })),
  // Task 12: the bridge's documents and its skill describe one backend. The watch side (watch/agent/,
  // watch/vm-scripts/, watch/server/) is not under these entries: they are where the VM is still written about. The last
  // section of docs/install.md and the README's status lines (the "## Status" paragraph, before its
  // first "###") say the VM backend was removed; anywhere else in those two files it fails.
  ...["update.ps1", "EdiabasAgent.zip", "telegramCheck", "requireGate"].map((word) => ({
    word,
    why: "the VM backend's setup, in the bridge's documents (task 12)",
    under: DOCS,
  })),
  {
    word: "VM backend",
    why: "the bridge has one backend (task 12)",
    under: DOCS,
    allowedInSection: [
      { file: "docs/install.md", from: "## If you used the VM backend", to: ["## "] },
      { file: "README.md", from: "## Status", to: ["#"] },
    ],
  },
];
// History, plans, trip results and spikes are the record of what was true then and keep their
// wording; so does the changelog a skill carries. Every other document is scanned (task 12).
const NOT_SCANNED = ["docs/history/", "third_party/", ".gitignore", "tools/test/removed.test.ts", "mac-mcp/src/removed.ts", "server/src/removed.ts", "skills/bimmer-bridge/references/changelog.md"];
/**
 * Parts of a scanned file that are records, for every word: CHANGELOG.md from the 0.12.0 notes to its
 * end is what the history folder's release notes held (0.12.0 and older, and the at-the-car records).
 */
const RECORD_SECTIONS: AllowedSection[] = [{ file: "CHANGELOG.md", from: "## What changed in 0.12.0", to: [] }];

let trackedFiles: string[] | undefined;
/** `git ls-files`, run once. */
function tracked(): string[] {
  trackedFiles ??= execFileSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 })
    .split("\0")
    .filter(Boolean);
  return trackedFiles;
}

/** `path` is the file `prefix` or inside it (a prefix ending in `/` is a folder only). */
function within(path: string, prefix: string): boolean {
  return prefix.endsWith("/") ? path.startsWith(prefix) : path === prefix || path.startsWith(`${prefix}/`);
}

const texts = new Map<string, string | undefined>();
/** The file's text (read once), or undefined for a link, a submodule, a file missing from the work tree or a binary file. */
function text(path: string): string | undefined {
  if (!texts.has(path)) texts.set(path, readText(path));
  return texts.get(path);
}

function readText(path: string): string | undefined {
  const full = join(root, path);
  try {
    if (!lstatSync(full).isFile()) return undefined;
  } catch {
    return undefined;
  }
  const bytes = readFileSync(full);
  if (bytes.subarray(0, 8000).includes(0)) return undefined;
  return bytes.toString("utf8");
}

type RemovedWord = (typeof REMOVED_WORDS)[number];

const WORD_CHAR = /[A-Za-z0-9_]/;
const patterns = new Map<string, RegExp>();

/**
 * `text` holds `word`, case-sensitively. A boundary holds only at an end of the word that is a word
 * character (so `/ediabas/` is found in `GET /ediabas/job`, `vm_health` not in `xvm_health2`), and the
 * whitespace inside a phrase matches any run of whitespace (Markdown prose wraps). A word that is
 * empty or has whitespace at either end is refused, not trimmed: it would not say what it looks for.
 */
export function says(word: string, text: string): boolean {
  let re = patterns.get(word);
  if (re === undefined) {
    if (word === "" || word.trim() !== word) throw new Error(`${JSON.stringify(word)} is not a word to look for: empty, or space at an end`);
    const body = word
      .split(/\s+/)
      .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
      .join("\\s+");
    const before = WORD_CHAR.test(word.charAt(0)) ? "(?<![A-Za-z0-9_])" : "";
    const after = WORD_CHAR.test(word.slice(-1)) ? "(?![A-Za-z0-9_])" : "";
    re = new RegExp(`${before}${body}${after}`);
    patterns.set(word, re);
  }
  return re.test(text);
}

/** The files of `files` that are still at the removed path `p` (a file, or a folder with or without its `/`); throws for an entry that names no path. */
export function pathLeft(p: string, files: string[]): string[] {
  const entry = p.replace(/\/+$/, "");
  // Nothing tracked is at "" (or "/"), nor at a path that starts with "/" (git's are relative):
  // such an entry would pass whatever the tree holds.
  if (entry === "" || entry.startsWith("/")) throw new Error(`${JSON.stringify(p)} names no path git tracks`);
  return files.filter((f) => within(f, entry));
}

/** The files of `files` that are scanned for `w`: under `w.under`, not under NOT_SCANNED, not in `w.allowedIn`. */
export function scannedFor(w: RemovedWord, files: string[]): string[] {
  return files
    .filter((f) => w.under === undefined || w.under.some((u) => within(f, u)))
    .filter((f) => !NOT_SCANNED.some((n) => within(f, n)))
    .filter((f) => !(w.allowedIn ?? []).some((a) => within(f, a)));
}

/**
 * `body` (the text of `path`) says `w.word` outside the sections `w.allowedInSection` allows in that
 * file. Throws when an allowed section's heading is not in the file: the allowance would then be
 * stale, and its text would be scanned anyway.
 */
export function saysOutsideAllowed(w: RemovedWord, path: string, body: string): boolean {
  let lines = body.split("\n");
  for (const sec of [...(w.allowedInSection ?? []), ...RECORD_SECTIONS].filter((x) => x.file === path)) {
    const start = lines.findIndex((l) => l.startsWith(sec.from));
    if (start < 0) throw new Error(`${path}: no heading ${JSON.stringify(sec.from)} for the allowed section of ${JSON.stringify(w.word)}`);
    let end = lines.findIndex((l, i) => i > start && sec.to.some((t) => l.startsWith(t)));
    if (end < 0) end = lines.length;
    lines = [...lines.slice(0, start), ...lines.slice(end)];
  }
  return says(w.word, lines.join("\n"));
}

/** The scanned tracked files that say `w.word` outside its allowed sections. */
function filesSaying(w: RemovedWord): string[] {
  return scannedFor(w, tracked()).filter((f) => saysOutsideAllowed(w, f, text(f) ?? ""));
}

describe("the tombstone's helpers, on synthetic input", () => {
  it("finds a word that starts or ends with a non-word character inside a longer path", () => {
    expect(says("/ediabas/", "GET /ediabas/job")).toBe(true);
    expect(says("/ediabas/", "http://10.0.0.2:8080/ediabas/")).toBe(true);
  });
  it("keeps the boundary at an end that is a word character", () => {
    expect(says("XGate", "XGate.ini")).toBe(true);
    expect(says("vm_health", "xvm_health2")).toBe(false);
    expect(says("vm_health", "call vm_health first")).toBe(true);
  });
  it("finds every spelling of the removed DLL with two words: XGate and XGate32", () => {
    expect(says("XGate", "C:\\EDIABAS\\BIN\\XGate.ini")).toBe(true);
    expect(says("XGate", "XGate.log.1")).toBe(true);
    expect(says("XGate", "XGate32.dll")).toBe(false);
    expect(says("XGate32", "XGate32.dll")).toBe(true);
  });
  it("matches a phrase across a line break or a run of spaces", () => {
    expect(says("VM backend", "the VM\nbackend")).toBe(true);
    expect(says("VM backend", "the VM  backend")).toBe(true);
    expect(says("VM backend", "the VMbackend")).toBe(false);
  });
  it("treats a path entry with and without a trailing slash alike", () => {
    const files = ["dev/fixtures/a.json", "dev/fixtures-old/a.json"];
    expect(pathLeft("dev/fixtures/", files)).toEqual(["dev/fixtures/a.json"]);
    expect(pathLeft("dev/fixtures", files)).toEqual(["dev/fixtures/a.json"]);
    expect(pathLeft("dev/fixtures/a.json", files)).toEqual(["dev/fixtures/a.json"]);
  });
  it("refuses a path entry that names no path (empty, only slashes, or absolute), which would pass on any tree", () => {
    const files = ["dev/fixtures/a.json"];
    for (const p of ["", "/", "//", "/dev/fixtures"]) expect(() => pathLeft(p, files), JSON.stringify(p)).toThrow(/names no path/);
  });
  it("refuses a word that is empty, blank, or has space at either end, rather than trimming it", () => {
    for (const w of ["", " ", "\n", " vm_health", "vm_health ", "VM backend\n"]) expect(() => says(w, "call vm_health first"), JSON.stringify(w)).toThrow(/not a word to look for/);
  });
  it("scans the documents and the skills, but not the records under docs/ (history, plans, results, spikes)", () => {
    const w = { word: "x", why: "t" };
    const files = ["docs/tools.md", "mac-mcp/README.md", "server/README.md", "skills/bimmer-bridge/SKILL.md", "CHANGELOG.md", "docs/history/PLAN.md", "docs/history/spikes/a.md", "docs/history/plans/a.md", "docs/history/results/m3-results.md"];
    expect(scannedFor(w, files)).toEqual(["docs/tools.md", "mac-mcp/README.md", "server/README.md", "skills/bimmer-bridge/SKILL.md", "CHANGELOG.md"]);
  });
  it("scopes the documents' words to docs/, the README and the bridge's skill, and keeps the watch side out", () => {
    const w = REMOVED_WORDS.find((r) => r.word === "VM backend");
    expect(w).toBeDefined();
    const files = ["docs/safety.md", "README.md", "CHANGELOG.md", "skills/bimmer-bridge/SKILL.md", "docs/install.md", "watch/agent/README.md", "watch/server/README.md", "skills/bmw-standard-tools/SKILL.md", "docs/history/PLAN.md"];
    expect(scannedFor(w!, files)).toEqual(["docs/safety.md", "README.md", "CHANGELOG.md", "skills/bimmer-bridge/SKILL.md", "docs/install.md"]);
  });
  it("allows VM backend only in install.md's last section and the README's status lines", () => {
    const w = REMOVED_WORDS.find((r) => r.word === "VM backend")!;
    const install = "# Install\n\nintro\n\n## If you used the VM backend\n\nThe VM backend was removed.\n";
    expect(saysOutsideAllowed(w, "docs/install.md", install)).toBe(false);
    expect(saysOutsideAllowed(w, "docs/install.md", install.replace("intro", "the VM backend"))).toBe(true);
    expect(saysOutsideAllowed(w, "docs/install.md", `${install}\n## Later\n\nthe VM backend\n`)).toBe(true);
    const readme = "# R\n\n<!-- STATUS: x -->\n## Status\n\nThe VM backend is removed.\n\n### On main\n\n- the VM backend\n";
    expect(saysOutsideAllowed(w, "README.md", readme)).toBe(true);
    expect(saysOutsideAllowed(w, "README.md", readme.replace("- the VM backend", "- gone"))).toBe(false);
    expect(saysOutsideAllowed(w, "README.md", readme.replace("# R", "# R, the VM backend"))).toBe(true);
    expect(saysOutsideAllowed(w, "docs/safety.md", "## If you used the VM backend\n")).toBe(true);
  });
  it("scans the changelog's notes from the README, but not the older notes that were in the history folder", () => {
    const w = REMOVED_WORDS.find((r) => r.word === "VM backend")!;
    const log = "# Changelog\n\n## What changed in 0.13.0\n\nnew\n\n## What changed in 0.12.0\n\nthe VM backend\n\n## What changed in 0.3.0\n\nthe VM backend\n";
    expect(saysOutsideAllowed(w, "CHANGELOG.md", log)).toBe(false);
    expect(saysOutsideAllowed(w, "CHANGELOG.md", log.replace("new", "the VM backend"))).toBe(true);
    expect(saysOutsideAllowed(w, "CHANGELOG.md", log.replace("# Changelog", "# Changelog, the VM backend"))).toBe(true);
    const xgate = REMOVED_WORDS.find((r) => r.word === "XGate32")!;
    expect(saysOutsideAllowed(xgate, "CHANGELOG.md", log.replace("new", "XGate32.dll"))).toBe(true);
    expect(saysOutsideAllowed(xgate, "CHANGELOG.md", log.replace("## What changed in 0.3.0\n\nthe VM backend", "## What changed in 0.3.0\n\nXGate32.dll"))).toBe(false);
  });
  it("refuses an allowed section whose heading the file does not have", () => {
    const w = REMOVED_WORDS.find((r) => r.word === "VM backend")!;
    expect(() => saysOutsideAllowed(w, "docs/install.md", "# Install\n\nnothing here\n")).toThrow(/heading/);
  });
  it("allows a whole folder named in allowedIn, and only that folder", () => {
    const w = { word: "x", why: "t", allowedIn: ["watch/agent/", "watch/deploy/serve.py"] };
    expect(scannedFor(w, ["watch/agent/a.cs", "watch/agent-old/a.cs", "watch/deploy/serve.py", "watch/deploy/serve.pyc"])).toEqual(["watch/agent-old/a.cs", "watch/deploy/serve.pyc"]);
  });
});

describe("what P11 removed", () => {
  it("reads the tracked files", () => expect(tracked().length).toBeGreaterThan(200));
  it.each(REMOVED_PATHS.map((p) => [p]))("%s is gone", (p) => expect(pathLeft(p, tracked())).toEqual([]));
  it.each(REMOVED_WORDS.map((w) => [w.word, w.why, w] as const))("no tracked file says %s (%s)", (_word, _why, w) => expect(filesSaying(w)).toEqual([]));
});

// Task 8: CI runs corpora a and f only (upstream's test SGBDs and the fixtures): no workflow reads the
// owner's Ecu folder or the trip folders.
describe("CI reads none of the owner's files", () => {
  it.each(["ediabas-ecu", "/m2/", "~/m2"])("no file under .github/ says %s", (word) => {
    const files = tracked().filter((f) => within(f, ".github/"));
    expect(files.length).toBeGreaterThan(0);
    expect(files.filter((f) => (text(f) ?? "").includes(word))).toEqual([]);
  });
});
