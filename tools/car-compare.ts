#!/usr/bin/env node
/**
 * Car comparison (M2, trip E): run a job list through ediabasd, and compare two runs. The VM
 * side (--side vm) was removed with the VM backend after 0.15.0 (release v0.15.0 has it); the VM
 * runs it made still compare.
 *
 * `run` TALKS TO THE CAR. Run it only at the car, with Ryan there and his go for that session
 * (M2 plan, tasks 8 and 9), a charger on and the ignition-on time watched. Each job is sent
 * once, on its own, so one failure never hides the rest; nothing is ever resent. A refused
 * telegram stops the run at once, exit 3. Leave the 24
 * gate-refused reads (m1-results section 2) out of every native job list.
 *
 *   (cd mac-mcp && npm run build)
 *   DOTNET_ROOT=/opt/homebrew/opt/dotnet@10/libexec /opt/homebrew/opt/dotnet@10/bin/dotnet build -c Release reference/engine/ediabasd-net
 *   node tools/car-compare.ts run --side native --ediabasd-config ~/m2/ediabasd-c.json --jobs tools/sessions/session-c.json --out ~/m2/c-native.jsonl
 *   node tools/car-compare.ts compare ~/m2/c-vm.jsonl ~/m2/c-native.jsonl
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
 * With --side native, --must-pass and --expect need --engine. The native check also refuses an
 * engine that is latched or whose frame gate is not its own (gate.matches). On the native side,
 * whatever the flags, a job answered with an engine-lost code (ENGINE_LOST_CODES: the request got
 * no answer from the engine that was checked, and the next would reach a new, unchecked one)
 * stops the run at once, exit 4. One engine process per run: the native side's spawn starts
 * ediabasd once (for the health check, which every job then shares) and refuses a second start;
 * when that process has ended (a stuck job is answered job_timeout and the engine exits 3), the
 * run stops before the next job, exit 4, and the engine is not started again. A send that
 * throws anything else writes a send_failed line and stops, exit 1.
 * A refusal of the check prints its reason followed by "; nothing was sent" (exit 1). The check
 * line names the engine first: "native: ediabasd-zig <version>, libkline …, cable free at …".
 *
 * `compare A B [--labels a,b] [--exact]`: --labels names the two sides in every line (default
 * VM,native) and in the kinds (vm_error is a_error, native_error b_error; with no --labels the
 * kinds print vm_error and native_error, as before); --exact compares
 * GRUPPE and FAMILIE, adds no emulation note, and compares a both_error's message. Exit 0 only
 * when both runs have jobs, the same number, and every job is a match; else 1.
 *
 * Exit codes. run: 0 every job sent, 3 a refusal stopped it, 4 the engine was lost or a failure
 * the reference did not have stopped it, 1 any other error, a usage error included (with no
 * "STOPPED after job N" line nothing was sent; after one, job N may have reached the car).
 * compare: 0 a match, 1 not, 2 a usage error.
 *
 * The native side starts ediabasd serve (default: this repo's Release build) with DOTNET_ROOT from
 * the environment, else Homebrew's dotnet@10. Outputs stay local under ~/m2/: a C_FA_LESEN
 * reply holds the VIN. An existing --out is never overwritten: nothing may be at --out (a
 * dangling link included) and its folder must be writable, checked before the side starts. A
 * job's line that cannot be written is printed instead and the run stops after that job, exit 1.
 */
import { spawn as nodeSpawn } from "node:child_process";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
// Types from mac-mcp's sources; the code itself from its build (mac-mcp/dist).
import type * as ErrorsModule from "../mac-mcp/src/errors.ts";
import type * as NativeModule from "../mac-mcp/src/nativeClient.ts";
import { LAST_VM_RELEASE } from "../mac-mcp/src/removed.ts";
import { outProblem } from "./out-path.ts";
import { checkExpected, compareRuns, nativeRunSide, oneEngineProcess, readJobList, runJobs, type RunLine, type RunSide } from "./car-compare-lib.ts";
import { entryMode, startScript } from "./entry-mode.ts";

const repo = resolve(fileURLToPath(new URL("..", import.meta.url)));
const DEFAULT_DOTNET_ROOT = "/opt/homebrew/opt/dotnet@10/libexec";
const USAGE =
  "usage: car-compare.ts run --side native --jobs FILE.json --out FILE.jsonl [--ediabasd PATH] [--ediabasd-config PATH]\n" +
  "                          [--engine NAME] [--rehearsal] [--must-pass | --expect REF.jsonl]\n" +
  "       car-compare.ts compare A.jsonl B.jsonl [--labels a,b] [--exact]\n" +
  "--side native with --must-pass or --expect needs --engine.\n" +
  "run: exit 0 done, 3 a refusal stopped it, 4 the native engine was lost (ediabas_request_lost, engine_unavailable, bad_response,\n" +
  "     ediabas_busy, config_error: always), the native engine ended (one engine process per run: it is never started again),\n" +
  "     or a failure the reference did not have stopped it, 1 any other error (a usage error too).\n" +
  "compare: exit 0 every job a match, 1 not (or the runs differ in length, or one is empty), 2 a usage error.";

export interface RunArgs {
  side: "native";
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
      if (s === "vm") throw new Error(`--side vm was removed with the VM backend after ${LAST_VM_RELEASE} (release v${LAST_VM_RELEASE} has it); --side is native`);
      if (s !== "native") throw new Error("--side is native");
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
  if (a.mustPass && a.expect !== undefined) throw new Error("--must-pass or --expect, not both");
  // The trip's modes never run against an unnamed engine (ruling P6-R4).
  if (a.side === "native" && (a.mustPass || a.expect !== undefined) && a.engine === undefined) throw new Error("--side native with --must-pass or --expect needs --engine NAME");
  return {
    side: a.side,
    jobs: a.jobs,
    out: a.out,
    ediabasd: a.ediabasd ?? join(repo, "reference/engine/ediabasd-net/bin/Release/net10.0/ediabasd"),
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
  /** Absent: the default VM,native, and the kinds print as before (vm_error, native_error). */
  labels: readonly [string, string] | undefined;
  exact: boolean;
}

/** `compare`'s arguments; a usage problem throws (exit 2). */
export function parseCompareArgs(argv: string[]): CompareArgs {
  const files: string[] = [];
  let labels: readonly [string, string] | undefined;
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

const dist = (name: string) => new URL(`../mac-mcp/dist/${name}.js`, import.meta.url).href;

async function nativeSide(args: RunArgs): Promise<{ side: RunSide; close: () => void }> {
  const { NativeClient } = (await import(dist("nativeClient"))) as typeof NativeModule;
  const { BridgeError } = (await import(dist("errors"))) as typeof ErrorsModule;
  if (!existsSync(args.ediabasd)) throw new Error(`${args.ediabasd} not found; build reference/engine/ediabasd-net (Release) first`);
  // One engine process per run: the one the check sees is the one every job goes to.
  const guard = oneEngineProcess((c, a, o) => nodeSpawn(c, a, o));
  // No checkSent: this dev script does not run the Mac's second check of the frames sent (PR C,
  // mac-mcp/src/sentCheck.ts); only the MCP server does. The engine's own gate still applies.
  const client = new NativeClient({
    binary: args.ediabasd,
    configPath: args.ediabasdConfig,
    env: { DOTNET_ROOT: process.env.DOTNET_ROOT ?? DEFAULT_DOTNET_ROOT },
    spawn: guard.spawn,
    log: (m) => console.error(m),
  });
  return {
    side: nativeRunSide(client, guard, { engine: args.engine, rehearsal: args.rehearsal }, (e): e is InstanceType<typeof BridgeError> => e instanceof BridgeError),
    close: () => client.close(),
  };
}

/** What run() starts and where it prints; the real one starts ediabasd. */
export interface RunDeps {
  startSide(args: RunArgs): Promise<{ side: RunSide; close?: (() => void) | undefined }>;
  log(line: string): void;
}

async function startSide(args: RunArgs): Promise<{ side: RunSide; close?: (() => void) | undefined }> {
  return nativeSide(args);
}

const REAL_DEPS: RunDeps = { startSide, log: (line) => console.log(line) };

/** In order: --out is new, the job list, the reference against it, then the side starts, its check, the jobs. */
export async function run(args: RunArgs, deps: RunDeps = REAL_DEPS): Promise<number> {
  // Before anything starts: nothing at --out (a dangling link included), and a folder it can be written in.
  const problem = outProblem(args.out);
  if (problem !== null) throw new Error(`${problem}; choose another --out (a run is never repeated into the same file)`);
  const jobs = readJobList(readFileSync(args.jobs, "utf8"));
  // Before the side is started: the reference is a run of this job list, entry for entry.
  const reference = args.expect !== undefined ? readRun(args.expect) : undefined;
  if (reference !== undefined) checkExpected(jobs, reference);
  const started = await deps.startSide(args);
  try {
    return await runJobs(started.side, jobs, {
      out: args.out,
      append: (text) => appendFileSync(args.out, text),
      log: deps.log,
      reference,
      mustPass: args.mustPass,
    });
  } finally {
    started.close?.();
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

export { entryMode };

startScript(import.meta, "car-compare.ts", main);
