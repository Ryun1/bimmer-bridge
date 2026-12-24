#!/usr/bin/env node
// scripts/check-staged-server.mjs: starts the MCP server of a staged install tree (scripts/stage-install.sh)
// as a user would, and asks it for bridge_health. scripts/make-tarball.sh runs it on the tree
// it unpacks from its tarball, and CI's "Homebrew formula" job on the tree brew installed.
//
// Usage: node scripts/check-staged-server.mjs PREFIX
//
// The server is started through a RELATIVE symlink to <prefix>/bin/bimmer-bridge-mcp in another
// folder (as Homebrew links bin/), from a third folder, with the real node, a scratch HOME and
// nothing else in its environment: EDIABAS_LOCAL_CONFIG is unset, so the launcher's own default
// (bridge.json under the scratch HOME, which does not exist) is used, and the engine reads its
// default config, written here, which names no real device (health never opens the cable). Over
// MCP's stdio transport it sends initialize, tools/list and one tools/call of bridge_health, which
// only reads state: no ediabas_* tool is ever called. It requires every tool of EXPECTED_TOOLS,
// and a health text that names the engine ediabasd-zig at the prefix's VERSION, shows the engine's frame
// gate and job policy matching this Mac's files, and holds no WARNING line, and a stderr with no
// line of the server's own ("[bimmer-bridge] ...") that warns or names a file it could not read
// (deny-reasons.json is reported there only; Node's own warnings are not the server's).
// Exit 0 when all hold (the health text is printed); 1 naming what did not, with the server's
// stderr, also on SIGINT or SIGTERM; 2 on a usage error. The server is stopped and the scratch
// folder removed on every exit, a failure while setting up included.
// CHECK_STAGED_TIMEOUT_MS sets the time limit (default 120 s).
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";

const EXPECTED_TOOLS = [
  "bridge_health",
  "bridge_logs_list",
  "bridge_logs_read",
  "car_log_add",
  "car_log_list",
  "car_log_remove",
  "ediabas_census",
  "ediabas_changes",
  "ediabas_describe",
  "ediabas_drain_read",
  "ediabas_fault_history",
  "ediabas_fault_text",
  "ediabas_find_jobs",
  "ediabas_job",
  "ediabas_jobs",
  "ediabas_list_ecus",
  "ediabas_module_check",
  "ediabas_read_faults",
  "ediabas_session_report",
  "ediabas_sweep",
  "ediabas_trend",
  "ediabas_vehicle_status",
  "ediabas_visit_report",
  "ediabas_watch",
];

const say = (msg) => process.stderr.write(`check-staged-server: ${msg}\n`);

if (process.argv.length !== 3) {
  say("usage: node scripts/check-staged-server.mjs PREFIX");
  process.exit(2);
}
const prefix = resolve(process.argv[2]);
const launcher = join(prefix, "bin", "bimmer-bridge-mcp");
const versionFile = join(prefix, "libexec", "bimmer-bridge", "VERSION");
if (!existsSync(launcher) || !existsSync(versionFile)) {
  say(`${prefix} is not a staged tree (no bin/bimmer-bridge-mcp or libexec/bimmer-bridge/VERSION)`);
  process.exit(1);
}
const version = readFileSync(versionFile, "utf8").trim();
const limitMs = Number(process.env.CHECK_STAGED_TIMEOUT_MS ?? 120_000);

let scratch;
let stderr = "";
let child;
let timer;
let finished = false;

function finish(code, msg) {
  if (finished) return;
  finished = true;
  clearTimeout(timer);
  if (child && child.exitCode === null && child.signalCode === null) {
    child.stdin?.end();
    child.kill("SIGKILL");
  }
  if (scratch) rmSync(scratch, { recursive: true, force: true });
  if (code !== 0) {
    say(msg);
    say(`the server's stderr:\n${stderr.trimEnd() || "(empty)"}`);
  } else {
    process.stdout.write(msg);
  }
  process.exit(code);
}

for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => finish(1, `stopped by ${signal}`));

let link;
let elsewhere;
let home;
try {
  scratch = realpathSync(mkdtempSync(join(tmpdir(), "staged-server-")));
  home = join(scratch, "home");
  const configDir = join(home, ".config", "bimmer-bridge");
  const links = join(scratch, "links", "bin");
  elsewhere = join(scratch, "elsewhere");
  for (const d of [configDir, links, elsewhere, join(scratch, "Ecu"), join(scratch, "state")]) mkdirSync(d, { recursive: true });
  writeFileSync(
    join(configDir, "config.json"),
    `${JSON.stringify({ ecuPath: join(scratch, "Ecu"), port: "/dev/does-not-exist-ediabasd", stateDir: join(scratch, "state") })}\n`,
  );
  link = join(links, "bimmer-bridge-mcp");
  symlinkSync(relative(links, launcher), link);
} catch (e) {
  finish(1, `could not set up the scratch folder: ${e instanceof Error ? e.message : String(e)}`);
}

timer = setTimeout(() => finish(1, `no answer within ${limitMs / 1000} s`), limitMs);

child = spawn(link, [], {
  cwd: elsewhere,
  env: { PATH: `${dirname(process.execPath)}:/usr/bin:/bin`, HOME: home },
  stdio: ["pipe", "pipe", "pipe"],
});
child.on("error", (e) => finish(1, `the launcher did not start: ${e.message}`));
child.stderr.setEncoding("utf8");
child.stderr.on("data", (d) => (stderr += d));
child.on("exit", (code, signal) => finish(1, `the server exited (${signal ?? `exit ${code}`}) before the check was done`));
child.stdin.on("error", () => {});

const waiting = new Map();
let buffered = "";
child.stdout.setEncoding("utf8");
child.stdout.on("data", (d) => {
  buffered += d;
  let nl;
  while ((nl = buffered.indexOf("\n")) >= 0) {
    const line = buffered.slice(0, nl).trim();
    buffered = buffered.slice(nl + 1);
    if (!line) continue;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      finish(1, `the server wrote a line to stdout that is not JSON: ${line.slice(0, 200)}`);
      return;
    }
    if (msg.id !== undefined && waiting.has(msg.id)) {
      waiting.get(msg.id)(msg);
      waiting.delete(msg.id);
    }
  }
});

let nextId = 1;
function request(method, params) {
  const id = nextId++;
  child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
  return new Promise((res) => waiting.set(id, res)).then((msg) => {
    if (msg.error) throw new Error(`${method}: ${JSON.stringify(msg.error)}`);
    return msg.result;
  });
}

try {
  const init = await request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "check-staged-server", version: "1" } });
  if (!init?.serverInfo) throw new Error(`initialize: no serverInfo in ${JSON.stringify(init)}`);
  child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);

  const listed = await request("tools/list", {});
  const names = (listed?.tools ?? []).map((t) => t.name);
  const missing = EXPECTED_TOOLS.filter((n) => !names.includes(n));
  if (missing.length) throw new Error(`tools/list lacks ${missing.join(", ")} (it has: ${names.join(", ") || "none"})`);

  const health = await request("tools/call", { name: "bridge_health", arguments: {} });
  const text = (health?.content ?? []).filter((c) => c.type === "text").map((c) => c.text).join("\n");
  const problems = [];
  if (health?.isError) problems.push("bridge_health answered with an error");
  if (!text.includes("ediabasd-zig")) problems.push("it does not name the engine ediabasd-zig");
  if (!new RegExp(`^Engine: ediabasd-zig ${version.replace(/\./g, "\\.")}(,|$)`, "m").test(text)) problems.push(`it does not name the engine's version ${version}`);
  // The engine's frame gate is built from the Mac's telegrams.json, and both load the same policy.json.
  if (!/^Frame gate: rule v\d+, list ([0-9a-f]{12}); Mac list \1\.$/m.test(text)) problems.push("it does not say the engine's frame gate list matches this Mac's telegrams.json");
  if (!/^Job policy: engine version (\d+) \(sha256 ([0-9a-f]{12})\); Mac version \1 \(sha256 \2\)\.$/m.test(text)) problems.push("it does not say the engine's job policy is this Mac's policy.json");
  const warning = text.split("\n").find((l) => l.startsWith("WARNING"));
  if (warning) problems.push(`it warns: ${warning}`);
  // The server's own lines only (stderrLog's prefix): a policy file it could not read
  // (deny-reasons.json is reported on stderr only) or any warning of its own.
  const unread = stderr.split("\n").find((l) => /^\[bimmer-bridge\] (warning:|.*could not be read)/i.test(l));
  if (unread) problems.push(`the server's stderr says: ${unread.trim()}`);
  if (problems.length) throw new Error(`bridge_health: ${problems.join("; ")}. Its text:\n${text}`);

  finish(0, `check-staged-server: ok: ${prefix} started through a relative link from another folder; ${names.length} tools; bridge_health:\n${text}\n`);
} catch (e) {
  finish(1, e instanceof Error ? e.message : String(e));
}
