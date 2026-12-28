/**
 * bimmer-bridge-setup: writes the engine's config for a new install, checks the install and prints
 * how to register it (docs/install.md, "First-run setup"). It never replaces a file, registers
 * nothing, does not open the cable and sends nothing; `--check` writes no file of its own (the engine
 * adds a line to its audit log, as for every request).
 */
import { accessSync, constants, existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { createInterface } from "node:readline";
import { parseArgs } from "node:util";
import { DEFAULT_LOCAL_CONFIG_PATH, hostPathStyle, loadConfig } from "../config.js";
import { type Check, type runHealth, checkLines, checksOf, settingsStop } from "./checks.js";
import { codeOf, configText, configThere, placeConfig } from "./configFile.js";
import { countSgbd, defaultStateDir, ecuSubfolder, typedPath } from "./folders.js";
import { carriedEnv, installOf, nextSteps, stableNode } from "./nextSteps.js";

export const USAGE = [
  "usage: bimmer-bridge-setup [--ecu PATH] [--state PATH]",
  "       bimmer-bridge-setup --check",
  "",
  "Writes the engine's config for a new install, checks the install and prints how to register it with Claude.",
  "A config that is there already is never changed. The cable is not opened and nothing is sent.",
  "",
  "  --ecu PATH    the folder holding your .prg and .grp files (asked for when left out)",
  "  --state PATH  the folder for the engine's latch and audit log (asked for when left out)",
  "  --check       only check this install: asks nothing and changes nothing (the engine adds a line to its audit log)",
].join("\n");

/** Asks one question: the answer's line, or null at the end of input or Ctrl-C. */
export type Ask = (question: string) => Promise<string | null>;

export interface SetupIo {
  env: Record<string, string | undefined>;
  home: string;
  cwd: string;
  platform: NodeJS.Platform;
  /** The real path of setup.js. */
  entry: string;
  /** The absolute path of the node running it. */
  node: string;
  /** Undefined when there is no terminal to ask at. */
  ask: Ask | undefined;
  health: typeof runHealth;
  out: (text: string) => void;
  err: (text: string) => void;
}

/** An end of the run with a message on stderr. */
class Stop extends Error {
  readonly code: number;
  constructor(code: number, message: string) {
    super(message);
    this.code = code;
  }
}

/** Questions at a terminal; each has its own reader, so nothing holds the input between them. */
export function terminalAsk(input: NodeJS.ReadableStream, output: NodeJS.WritableStream): Ask {
  return (question) =>
    new Promise((done) => {
      const rl = createInterface({ input, output });
      // Ctrl-C and Ctrl-D close the reader with no answer.
      rl.once("close", () => done(null));
      rl.question(question, (answer) => {
        done(answer);
        rl.close();
      });
    });
}

interface Options {
  ecu: string | undefined;
  state: string | undefined;
  check: boolean;
  help: boolean;
}

function optionsOf(argv: string[]): Options {
  let values: { ecu?: string; state?: string; check?: boolean; help?: boolean };
  try {
    ({ values } = parseArgs({
      args: argv,
      options: { ecu: { type: "string" }, state: { type: "string" }, check: { type: "boolean" }, help: { type: "boolean", short: "h" } },
    }));
  } catch (e) {
    throw new Stop(2, `${e instanceof Error ? e.message : String(e)}\n${USAGE}`);
  }
  const { ecu, state, check = false, help = false } = values;
  if (ecu?.trim() === "" || state?.trim() === "") throw new Stop(2, `--ecu and --state need a folder\n${USAGE}`);
  if (check && (ecu !== undefined || state !== undefined)) throw new Stop(2, `--check only looks: it takes no --ecu or --state\n${USAGE}`);
  return { ecu, state, check, help };
}

/** Runs the command; the exit code: 0 all well, 1 a check failed or the config differs, 2 a usage error. */
export async function runSetup(argv: string[], io: SetupIo): Promise<number> {
  try {
    return await run(optionsOf(argv), io);
  } catch (e) {
    if (!(e instanceof Stop)) throw e;
    io.err(e.message);
    return e.code;
  }
}

async function run(options: Options, io: SetupIo): Promise<number> {
  if (options.help) {
    io.out(USAGE);
    return 0;
  }
  const loaded = loadConfig(io.env, io.home, DEFAULT_LOCAL_CONFIG_PATH, hostPathStyle(io.platform), io.platform);
  const { ediabasdPath: binary, ediabasdConfig: path } = loaded.config;
  const stopped = settingsStop(loaded) !== undefined || path === undefined;

  let differs = false;
  if (!options.check && !stopped) {
    if (configThere(path)) {
      io.out(`There is a config already: ${path}. It is not changed.`);
      differs = reportDifferences(path, options, io);
    } else {
      await writeConfig(path, binary, options, io);
      io.out(`Wrote ${path}`);
    }
  }

  const checks: Check[] = checksOf(loaded, stopped ? null : await io.health(binary, path, io.env));
  io.out(checkLines(checks));
  const failed = checks.some((c) => c.level === "FAIL");
  if (!options.check && !failed) io.out(`\n${nextSteps(installOf(io.entry, existsSync), io.platform, stableNode(io.node, existsSync), carriedEnv(io.env, io.home, io.entry))}`);
  return failed || differs ? 1 : 0;
}

/** Says which folder asked for is not the one in the config that is there. One the engine cannot read says so in the checks. */
function reportDifferences(path: string, options: Options, io: SetupIo): boolean {
  let there: Record<string, unknown>;
  try {
    there = Object(JSON.parse(readFileSync(path, "utf8"))) as Record<string, unknown>;
  } catch {
    return false;
  }
  let differs = false;
  for (const [key, asked] of [["ecuPath", options.ecu], ["stateDir", options.state]] as const) {
    if (asked === undefined) continue;
    const want = typedPath(asked, io.home, io.cwd);
    const has = there[key];
    if (typeof has === "string" && resolve(has) === want) continue;
    io.err(`${key} is ${typeof has === "string" ? has : "not set"} there, and you asked for ${want}. To change it, edit ${path}.`);
    differs = true;
  }
  return differs;
}

async function writeConfig(path: string, binary: string, options: Options, io: SetupIo): Promise<void> {
  const ecu = options.ecu === undefined ? await askEcu(io) : ecuGiven(options.ecu, io);
  const state = options.state === undefined ? await askState(io) : typedPath(options.state, io.home, io.cwd);
  const problem = stateProblem(state);
  if (problem !== null) throw new Stop(1, `${problem} Nothing was written.`);
  const placed = await placeConfig(path, configText(ecu, state), async (temp) => {
    const run = await io.health(binary, temp, io.env);
    return "failed" in run ? run.failed : makeState(state);
  });
  if (!placed.placed) throw new Stop(1, `No config was written: ${placed.why}`);
}

/** Why a folder cannot be the SGBD folder, and the Ecu folder inside it when that one can. */
function ecuProblem(dir: string): { message: string; inside: string | null } | null {
  const files = countSgbd(dir);
  if (files !== null && files > 0) return null;
  return { message: files === null ? `${dir} is not a folder that can be read.` : `There are no .prg or .grp files in ${dir}.`, inside: ecuSubfolder(dir) };
}

function ecuGiven(given: string, io: SetupIo): string {
  const dir = typedPath(given, io.home, io.cwd);
  const problem = ecuProblem(dir);
  if (problem === null) return dir;
  throw new Stop(1, `${problem.message}${problem.inside === null ? "" : ` There are in ${problem.inside}: name that folder.`} Nothing was written.`);
}

/** One answer, or the end of the run: with no terminal, naming the option that answers the question. */
async function answer(io: SetupIo, option: string, question: string): Promise<string> {
  if (io.ask === undefined) throw new Stop(2, `There is no terminal to ask at: give ${option} PATH.\n${USAGE}`);
  const text = await io.ask(question);
  if (text === null) throw new Stop(1, "\nStopped. Nothing was written.");
  return text;
}

async function askEcu(io: SetupIo): Promise<string> {
  for (;;) {
    const text = await answer(io, "--ecu", "Your SGBD folder (the one holding .prg and .grp files): ");
    if (text.trim() === "") continue;
    const dir = typedPath(text, io.home, io.cwd);
    const problem = ecuProblem(dir);
    if (problem === null) return dir;
    io.out(`  ${problem.message}`);
    if (problem.inside === null) continue;
    const yes = await answer(io, "--ecu", `  There are ${countSgbd(problem.inside)} in ${problem.inside}. Use that? [Y/n] `);
    if (/^\s*(y(es)?)?\s*$/i.test(yes)) return problem.inside;
  }
}

async function askState(io: SetupIo): Promise<string> {
  const offered = defaultStateDir(io.env, io.home);
  for (;;) {
    const text = await answer(io, "--state", `Folder for the engine's latch and audit log [${offered}]: `);
    const dir = text.trim() === "" ? offered : typedPath(text, io.home, io.cwd);
    const problem = stateProblem(dir);
    if (problem === null) return dir;
    io.out(`  ${problem}`);
  }
}

function stateProblem(dir: string): string | null {
  return statSync(dir, { throwIfNoEntry: false })?.isDirectory() === false ? `${dir} is a file, not a folder.` : null;
}

/** Makes the state folder, for this user only, when it is missing; why it cannot be used, or null. */
function makeState(dir: string): string | null {
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    accessSync(dir, constants.W_OK | constants.X_OK);
    return null;
  } catch (e) {
    return `the state folder ${dir} cannot be used (${codeOf(e)}): name another, or look at ${dirname(dir)}.`;
  }
}
