#!/usr/bin/env node
/**
 * Car comparison (M2, trip E): run a job list through the VM agent, then (with the cable moved
 * from UTM to the Mac) through ediabasd, and compare the two runs.
 *
 * `run` TALKS TO THE CAR. Run it only at the car, with Ryan there and his go for that session
 * (M2 plan, tasks 8 and 9), a charger on and the ignition-on time watched. Each job is sent
 * once, on its own, so one failure never hides the rest; nothing is ever resent. A refused
 * telegram (or an agent check that cannot run) stops the run at once, exit 3. Leave the 24
 * gate-refused reads (m1-results section 2) out of every native job list.
 *
 *   (cd mac-mcp && npm run build)
 *   DOTNET_ROOT=/opt/homebrew/opt/dotnet@10/libexec /opt/homebrew/opt/dotnet@10/bin/dotnet build -c Release engine/ediabasd-net
 *   node dev/car-compare.ts run --side vm --jobs dev/m2/session-c.json --out ~/m2/c-vm.jsonl
 *   node dev/car-compare.ts run --side native --ediabasd-config ~/m2/ediabasd-c.json --jobs dev/m2/session-c.json --out ~/m2/c-native.jsonl
 *   node dev/car-compare.ts compare ~/m2/c-vm.jsonl ~/m2/c-native.jsonl
 *
 * Trip E's flags for `run` (the job loop and these checks are runJobs and nativeCheckLine in
 * car-compare-lib.ts):
 *   --engine NAME   native only: the engine's health must name exactly NAME (ediabasd-zig,
 *                   ediabasd-net), else nothing is sent.
 *   --rehearsal     native only: the engine must be a replay build (cable state "replay"), of
 *                   either engine. Without it a replay build is refused: it never runs at the car.
 *   --must-pass     any failed job stops the run, exit 4.
 *   --expect REF    REF is a run of the same job list (checked before the engine starts); a job
 *                   that fails where REF's line at the same index had a result stops the run,
 *                   exit 4. Not with --must-pass.
 * A refusal of the check prints its reason followed by "; nothing was sent" (exit 1). The check
 * line names the engine first: "native: ediabasd-zig <version>, libkline …, cable free at …".
 *
 * `compare A B [--labels a,b] [--exact]`: --labels names the two sides in every line (default
 * VM,native) and in the kinds (vm_error is a_error, native_error b_error); --exact compares
 * GRUPPE and FAMILIE, adds no emulation note, and compares a both_error's message. Exit 0 only
 * when both runs have jobs, the same number, and every job is a match; else 1.
 *
 * Exit codes. run: 0 every job sent, 3 a refusal stopped it, 4 a failure the reference did not
 * have stopped it, 1 any other error, a usage error included. compare: 0 a match, 1 not, 2 a
 * usage error.
 *
 * The VM side finds the agent as the MCP server does (config.local.json, Keychain token). The
 * native side starts ediabasd serve (default: this repo's Release build) with DOTNET_ROOT from
 * the environment, else Homebrew's dotnet@10. Outputs stay local under ~/m2/: a C_FA_LESEN
 * reply holds the VIN. An existing --out is never overwritten.
 */
import { execFile as execFileCb } from "node:child_process";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { networkInterfaces } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
// Types from mac-mcp's sources; the code itself from its build (mac-mcp/dist), as describe-diff.ts does.
import type * as ClientModule from "../mac-mcp/src/agentClient.ts";
import type { EdiabasBackend } from "../mac-mcp/src/backend.ts";
import type * as ConfigModule from "../mac-mcp/src/config.ts";
import type * as ErrorsModule from "../mac-mcp/src/errors.ts";
import type * as NativeModule from "../mac-mcp/src/nativeClient.ts";
import type * as TokenModule from "../mac-mcp/src/token.ts";
import type { ExecFileFn } from "../mac-mcp/src/vmAddress.ts";
import { checkExpected, compareRuns, nativeCheckLine, readJobList, runJobs, type JobSpec, type Response, type RunLine, type RunSide } from "./car-compare-lib.ts";

const repo = resolve(fileURLToPath(new URL("..", import.meta.url)));
const DEFAULT_DOTNET_ROOT = "/opt/homebrew/opt/dotnet@10/libexec";
const USAGE =
  "usage: car-compare.ts run --side vm|native --jobs FILE.json --out FILE.jsonl [--ediabasd PATH] [--ediabasd-config PATH]\n" +
  "                          [--engine NAME] [--rehearsal] [--must-pass | --expect REF.jsonl]\n" +
  "       car-compare.ts compare A.jsonl B.jsonl [--labels a,b] [--exact]\n" +
  "run: exit 0 done, 3 a refusal stopped it, 4 a failure the reference did not have stopped it, 1 any other error (a usage error too).\n" +
  "compare: exit 0 every job a match, 1 not (or the runs differ in length, or one is empty), 2 a usage error.";

export interface RunArgs {
  side: "vm" | "native";
  jobs: string;
  out: string;
  ediabasd: string;
  ediabasdConfig: string | undefined;
  engine: string | undefined;
  rehearsal: boolean;
  mustPass: boolean;
  expect: string | undefined;
}

/** `run`'s arguments; a usage problem throws (exit 1). */
export function parseRunArgs(argv: string[]): RunArgs {
  const a: Partial<RunArgs> = {};
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    const v = () => {
      const x = argv[++i];
      if (x === undefined) throw new Error(`${k} needs a value`);
      return x;
    };
    if (k === "--side") {
      const s = v();
      if (s !== "vm" && s !== "native") throw new Error("--side is vm or native");
      a.side = s;
    } else if (k === "--jobs") a.jobs = v();
    else if (k === "--out") a.out = v();
    else if (k === "--ediabasd") a.ediabasd = v();
    else if (k === "--ediabasd-config") a.ediabasdConfig = v();
    else if (k === "--engine") a.engine = v();
    else if (k === "--rehearsal") a.rehearsal = true;
    else if (k === "--must-pass") a.mustPass = true;
    else if (k === "--expect") a.expect = v();
    else throw new Error(`unknown argument ${k}`);
  }
  if (!a.side || !a.jobs || !a.out) throw new Error(USAGE);
  if (a.side === "vm" && (a.engine !== undefined || a.rehearsal)) throw new Error("--engine and --rehearsal are for --side native only");
  if (a.mustPass && a.expect !== undefined) throw new Error("--must-pass or --expect, not both");
  return {
    side: a.side,
    jobs: a.jobs,
    out: a.out,
    ediabasd: a.ediabasd ?? join(repo, "engine/ediabasd-net/bin/Release/net10.0/ediabasd"),
    ediabasdConfig: a.ediabasdConfig,
    engine: a.engine,
    rehearsal: a.rehearsal ?? false,
    mustPass: a.mustPass ?? false,
    expect: a.expect,
  };
}

export interface CompareArgs {
  a: string;
  b: string;
  labels: readonly [string, string];
  exact: boolean;
}

/** `compare`'s arguments; a usage problem throws (exit 2). */
export function parseCompareArgs(argv: string[]): CompareArgs {
  const files: string[] = [];
  let labels: readonly [string, string] = ["VM", "native"];
  let exact = false;
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i]!;
    if (k === "--exact") exact = true;
    else if (k === "--labels") {
      const parts = (argv[++i] ?? "").split(",");
      if (parts.length !== 2 || !parts[0] || !parts[1] || parts[0] === parts[1]) throw new Error("--labels takes two names, different, as a,b");
      labels = [parts[0], parts[1]];
    } else if (k.startsWith("--")) throw new Error(`unknown argument ${k}`);
    else files.push(k);
  }
  if (files.length !== 2) throw new Error("compare takes two run files");
  return { a: files[0]!, b: files[1]!, labels, exact };
}

const execFileP = promisify(execFileCb);
const execFile: ExecFileFn = async (file, args, opts) => {
  const { stdout } = await execFileP(file, args, { timeout: opts.timeoutMs, encoding: "utf8" });
  return stdout;
};

const dist = (name: string) => new URL(`../mac-mcp/dist/${name}.js`, import.meta.url).href;

interface Side {
  backend: EdiabasBackend;
  check: () => Promise<string>;
  close?: () => void;
}

async function vmBackend(): Promise<Side> {
  const { AgentClient } = (await import(dist("agentClient"))) as typeof ClientModule;
  const { DEFAULT_LOCAL_CONFIG_PATH, hostPathStyle, loadConfig } = (await import(dist("config"))) as typeof ConfigModule;
  const { TokenProvider } = (await import(dist("token"))) as typeof TokenModule;
  const { config, warnings } = loadConfig(process.env, undefined, DEFAULT_LOCAL_CONFIG_PATH, hostPathStyle());
  for (const w of warnings) console.error(`warning: ${w}`);
  const log = (m: string) => console.error(m);
  const tokens = new TokenProvider({
    execFile,
    envToken: config.envToken,
    envOnly: config.agentUrl !== undefined,
    warn: log,
    service: config.keychainService,
    account: config.keychainAccount,
  });
  const client = new AgentClient({ config, tokens, sources: { readFile: (p) => readFile(p, "utf8"), execFile, networkInterfaces }, log: (m) => log(tokens.redact(m)) });
  return {
    backend: client,
    check: async () => {
      const h = await client.health();
      if (h.conflictingProcesses.length) throw new Error(`a BMW tool holds the cable in the VM: ${h.conflictingProcesses.map((p) => p.name).join(", ")}. Close it first.`);
      return `VM agent ${h.version}, policy version ${h.policyVersion ?? "?"}`;
    },
  };
}

async function nativeBackend(args: RunArgs): Promise<Side> {
  const { NativeClient } = (await import(dist("nativeClient"))) as typeof NativeModule;
  if (!existsSync(args.ediabasd)) throw new Error(`${args.ediabasd} not found; build engine/ediabasd-net (Release) first`);
  const client = new NativeClient({
    binary: args.ediabasd,
    configPath: args.ediabasdConfig,
    env: { DOTNET_ROOT: process.env.DOTNET_ROOT ?? DEFAULT_DOTNET_ROOT },
    log: (m) => console.error(m),
  });
  return {
    backend: client,
    close: () => client.close(),
    check: async () => nativeCheckLine(await client.health(), { engine: args.engine, rehearsal: args.rehearsal }),
  };
}

async function run(args: RunArgs): Promise<number> {
  if (existsSync(args.out)) throw new Error(`${args.out} exists; choose another --out (a run is never repeated into the same file)`);
  const jobs = readJobList(readFileSync(args.jobs, "utf8"));
  // Before the side is started: the reference is a run of this job list, entry for entry.
  const reference = args.expect !== undefined ? readRun(args.expect) : undefined;
  if (reference !== undefined) checkExpected(jobs, reference);
  const { BridgeError } = (await import(dist("errors"))) as typeof ErrorsModule;
  const side = args.side === "vm" ? await vmBackend() : await nativeBackend(args);
  try {
    const runSide: RunSide = {
      name: args.side,
      check: side.check,
      send: async (j: JobSpec): Promise<Response> => {
        try {
          return { ok: true, result: await side.backend.runJob({ ecu: j.ecu, job: j.job, args: j.args, results: j.results, timeoutSeconds: j.timeoutSeconds }) };
        } catch (e) {
          if (!(e instanceof BridgeError)) throw e;
          return { ok: false, code: e.code, message: e.message };
        }
      },
    };
    return await runJobs(runSide, jobs, {
      out: args.out,
      append: (text) => appendFileSync(args.out, text),
      log: (line) => console.log(line),
      reference,
      mustPass: args.mustPass,
    });
  } finally {
    side.close?.();
  }
}

function readRun(path: string): RunLine[] {
  return readFileSync(path, "utf8")
    .split("\n")
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l) as RunLine);
}

export async function main(argv: string[]): Promise<number> {
  const [cmd, ...rest] = argv;
  if (cmd === "run") return run(parseRunArgs(rest));
  if (cmd === "compare") {
    let c: CompareArgs;
    try {
      c = parseCompareArgs(rest);
    } catch (e) {
      console.error(`${e instanceof Error ? e.message : String(e)}\n${USAGE}`);
      return 2;
    }
    return compareRuns(readRun(c.a), readRun(c.b), { labels: c.labels, exact: c.exact, log: (line) => console.log(line) });
  }
  console.error(USAGE);
  return 2;
}

if (import.meta.main) {
  main(process.argv.slice(2)).then(
    (code) => (process.exitCode = code),
    (e: unknown) => {
      console.error(e instanceof Error ? e.message : String(e));
      process.exitCode = 1;
    },
  );
}
