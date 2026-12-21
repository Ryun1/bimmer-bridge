#!/usr/bin/env node
/**
 * Engine comparison (M3): asks the .NET `ediabasd` (the reference, on EdiabasLib) and the Zig
 * `ediabasd` (reads SGBD files directly) the same read-only questions about every file in an Ecu
 * folder, and reports where the answers differ (engine-diff-lib.ts).
 *
 * This mode sends only `ecus`, `describe` and `describeFile`, which read files and open no cable; the
 * client type cannot send `job` or `jobs`. Each engine runs as `serve --config CONFIG` with
 * XDG_STATE_HOME set to a fresh temp directory of its own (HOME is left as it is), so no audit
 * log, latch or variant cache of the owner's is read or written. With that empty variant cache a
 * group file's `describe` is `needs_car` on both engines, and its `describeFile` `group_file`.
 *
 *   node tools/engine-diff.ts --net reference/engine/ediabasd-net/bin/Release/net10.0/ediabasd \
 *     --zig ediabasd/zig-out/bin/ediabasd --config CONFIG.json --out FILE.jsonl \
 *     [--only NAME]… [--limit N] [--jobs N] [--tables N] [--dotnet-root DIR] [--timeout SECONDS]
 *
 * Per name `ecus` lists (both engines must list the same first; a .prg and a .grp of one name are
 * compared once, as the .prg the engines read; a truncated listing is warned of): the `describeFile` list,
 * the `describeFile` list with `detail: true` (each job's arguments and results; labelled
 * `describeFile detail`) and the `describe` list, each compared whole; for N jobs spread over the file (`--jobs`, names from
 * the `describeFile` list) `describe` and `describeFile` of that job; for N tables (`--tables`)
 * `describeFile` of that table. `durationMs` is not compared. One JSON line per ECU goes to
 * --out: { ecu, type, same, differences: [{ request, path, net, zig }] (at most 20),
 * differenceCount, compared: { describeFile, describe: { same, message_only, different } },
 * classes: { "<request method> <path without indexes>": count } }. The counts are per request,
 * so a difference in a file's plain job list that the detail list also carries is counted again
 * under it (and again under `describe` or `describeFile job=` when their answers carry the same
 * field): one broken file can count more than once. ECUs already in --out are
 * skipped, so a run resumes. It ends with a tally of the whole file and exits 1 when anything
 * differed (2 on a usage error or when the listings differ).
 *
 * Two more modes send `job` and `jobs`, to replay builds only (`ediabasd-replay`, one per
 * engine): jobs are sent only to an engine that says its cable is a recording (`health`'s
 * `cable.state` is "replay", asked of every child before anything else), and the installed
 * binaries never say so. Each engine has a config of its own (the replay source is a config key):
 *
 *   node tools/engine-diff.ts jobs   --net BIN --zig BIN --config-net FILE --config-zig FILE --requests FILE.jsonl --out FILE.jsonl
 *                                  [--state DIR] [--dotnet-root DIR] [--timeout SECONDS]
 *   node tools/engine-diff.ts screen --net BIN --zig BIN --config-net FILE --config-zig FILE --out FILE.jsonl
 *                                  [--only NAME]… [--limit N] [--state DIR] [--dotnet-root DIR] [--timeout SECONDS]
 *
 * `jobs`: each line of --requests is { "method": "job" | "jobs", "params": {…} }, sent to both in
 * order; one line per request to --out: { index, request, same, class, differences (at most 20),
 * net, zig (each an error code, or null for an answer), recording: { net, zig } (the engine's
 * `ediabasd: recording:` lines written for that request) }, compared without any durationMs; a
 * difference in the recording lines is a difference. `screen`: for every file `ecus` lists, the
 * `describe` list; per job `describe ECU JOB` (both descriptionHash values and the review), then
 * `job` with no args and, when either engine's `describe` shows an argument, `job` with args "0":
 * one ScreenRow per job request, classed by classifyScreen (engine-diff-lib.ts) and `different`
 * when the hashes, the reviews or the recording lines differ (P5-R42; the lines are compared as
 * in `jobs`, and their differences listed after the answer's). --state DIR makes DIR/net and DIR/zig the engines'
 * XDG_STATE_HOME (default: a fresh temp folder each, removed after), so a variant cache can be
 * seeded; a folder under the owner's ~/.local/state (or $XDG_STATE_HOME) is refused. A file whose
 * `describe` list fails on either side gets a row of its own (job ""). Rows are written as they
 * are made. Both resume past what --out holds (`jobs`: by index and request, refusing an --out
 * made from other requests; `screen`: a request is skipped only when --out holds its row; a torn
 * last line is reported and asked again), end with a tally by class, and exit 1 when anything
 * differed or nothing was asked, 3 when any row is ZIG_STARTED_WHAT_NET_REFUSED (the plan's
 * stopping class: the Zig engine started a job the .NET engine did not, P5-R23; a Zig answer
 * identical to the .NET not-started answer is `same`, P5-R38), 2 on a usage
 * error, a refused state folder or --out, an engine that is not a replay build, or listings that
 * differ. Listings that differ, or an error during a run, still tally --out: 3 when a stopping
 * row is there, else 2. A row both engines answer from a latch already set (`frame_refused`,
 * details.latched) is `latched` (P5-R39): it compared nothing, has a tally line of its own, is
 * said once on stderr where it first appears, and makes the exit 1 at least; a run whose engines
 * start latched (their health says so: a kept --state) says so before it asks anything.
 * In `screen`, the tally splits the job rows that are `same` by what was compared (by the .NET
 * code): refused by name on both, stopped on both before the job reached the car, the same error
 * on both, and results compared (always printed); a run in which no job answered with a result on
 * both engines says so on a line of its own. Print only: the exit is unchanged.
 * Engine-supplied text is printed with control characters escaped.
 */
import { existsSync, appendFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, truncateSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import {
  classifyScreen,
  compareAnswers,
  NOT_STARTED,
  REFUSALS,
  diffValues,
  Engine,
  pathClass,
  ReplayEngine,
  spread,
  stripDurations,
  toolError,
  uniqueEcus,
  type Answer,
  type JobMethod,
  type ReadOnlyMethod,
  type ScreenClass,
  type ScreenRow,
  type ValueDifference,
  latchedRefusal,
} from "./engine-diff-lib.ts";

interface Args {
  net: string;
  zig: string;
  config: string;
  out: string;
  only: string[];
  limit: number | undefined;
  jobs: number;
  tables: number;
  dotnetRoot: string;
  timeoutMs: number;
}

const USAGE =
  "usage: engine-diff.ts --net BIN --zig BIN --config FILE --out FILE.jsonl [--only NAME]… [--limit N] [--jobs N] [--tables N] [--dotnet-root DIR] [--timeout SECONDS]";

function parseArgs(argv: string[]): Args {
  const a: Partial<Args> & { only: string[] } = { only: [] };
  const int = (k: string, x: string) => {
    const n = Number.parseInt(x, 10);
    if (!(n >= 0) || String(n) !== x) throw new Error(`${k} needs a whole number, not ${x}`);
    return n;
  };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    const v = () => {
      const x = argv[++i];
      if (x === undefined) throw new Error(`${k} needs a value`);
      return x;
    };
    if (k === "--net") a.net = v();
    else if (k === "--zig") a.zig = v();
    else if (k === "--config") a.config = v();
    else if (k === "--out") a.out = v();
    else if (k === "--only") a.only.push(v().toUpperCase());
    else if (k === "--limit") a.limit = int(k, v());
    else if (k === "--jobs") a.jobs = int(k, v());
    else if (k === "--tables") a.tables = int(k, v());
    else if (k === "--dotnet-root") a.dotnetRoot = v();
    else if (k === "--timeout") a.timeoutMs = int(k, v()) * 1000;
    else throw new Error(`unknown argument ${k}`);
  }
  if (!a.net || !a.zig || !a.config || !a.out) throw new Error(USAGE);
  for (const p of [a.net, a.zig, a.config]) if (!existsSync(p)) throw new Error(`${p} not found`);
  return {
    net: a.net,
    zig: a.zig,
    config: a.config,
    out: a.out,
    only: a.only,
    limit: a.limit,
    jobs: a.jobs ?? 0,
    tables: a.tables ?? 0,
    dotnetRoot: a.dotnetRoot ?? "/opt/homebrew/opt/dotnet@10/libexec",
    timeoutMs: a.timeoutMs ?? 300_000,
  };
}

interface Row {
  ecu: string;
  type: string;
  same: boolean;
  differences: { request: string; path: string; net: unknown; zig: unknown }[];
  differenceCount: number;
  compared: Record<"describeFile" | "describe", Record<"same" | "message_only" | "different", number>>;
  classes: Record<string, number>;
}

const MAX_DIFFERENCES = 20;

/** Keeps a row readable: long strings cut, large values summarised; a missing side is "(missing)". */
function shown(v: unknown): unknown {
  if (v === undefined) return "(missing)";
  if (typeof v === "string") return v.length > 300 ? `${v.slice(0, 300)}… (${v.length} chars)` : v;
  const json = JSON.stringify(v);
  return json.length > 600 ? `${json.slice(0, 600)}… (${json.length} chars of JSON)` : v;
}

const readRows = (path: string): Row[] =>
  existsSync(path)
    ? readFileSync(path, "utf8")
        .split("\n")
        .filter((l) => l.trim())
        .map((l) => JSON.parse(l) as Row)
    : [];

async function compareEcu(net: Engine, zig: Engine, ecu: string, type: string, args: Args): Promise<Row> {
  const row: Row = {
    ecu,
    type,
    same: true,
    differences: [],
    differenceCount: 0,
    compared: { describeFile: { same: 0, message_only: 0, different: 0 }, describe: { same: 0, message_only: 0, different: 0 } },
    classes: {},
  };
  const ask = async (method: "describe" | "describeFile", params: Record<string, unknown>, label: string): Promise<[Answer, Answer]> => {
    const a = await net.request(method, { ecu, ...params });
    const b = await zig.request(method, { ecu, ...params });
    const c = compareAnswers(a, b);
    const kind = c.kind === "same" && (toolError(a) || toolError(b)) ? "different" : c.kind;
    row.compared[method][kind]++;
    if (kind !== "same") row.same = false;
    const diffs = c.differences.length > 0 ? c.differences : [{ path: "error", a: a.ok ? null : a.error, b: b.ok ? null : b.error }];
    if (kind === "same") return [a, b];
    for (const d of diffs) {
      row.differenceCount++;
      const cls = `${method} ${pathClass(d.path)}`;
      row.classes[cls] = (row.classes[cls] ?? 0) + 1;
      if (row.differences.length < MAX_DIFFERENCES) row.differences.push({ request: label, path: d.path, net: shown(d.a), zig: shown(d.b) });
    }
    return [a, b];
  };

  const [fileNet, fileZig] = await ask("describeFile", {}, "describeFile");
  await ask("describeFile", { detail: true }, "describeFile detail");
  await ask("describe", {}, "describe");
  const listing = (fileNet.ok ? fileNet.result : fileZig.ok ? fileZig.result : {}) as { jobs?: { name?: unknown }[]; tables?: unknown[] };
  const jobs = (listing.jobs ?? []).map((j) => j.name).filter((n): n is string => typeof n === "string");
  const tables = (listing.tables ?? []).filter((t): t is string => typeof t === "string");
  for (const job of spread(jobs, args.jobs)) {
    await ask("describe", { job }, `describe job=${job}`);
    await ask("describeFile", { job }, `describeFile job=${job}`);
  }
  for (const table of spread(tables, args.tables)) await ask("describeFile", { table }, `describeFile table=${table}`);
  return row;
}

function tally(out: string): boolean {
  const rows = readRows(out);
  const sum = { describeFile: { same: 0, message_only: 0, different: 0 }, describe: { same: 0, message_only: 0, different: 0 } };
  const classes = new Map<string, { diffs: number; ecus: number }>();
  for (const r of rows) {
    for (const m of ["describeFile", "describe"] as const) for (const k of ["same", "message_only", "different"] as const) sum[m][k] += r.compared[m][k];
    for (const [c, n] of Object.entries(r.classes)) {
      const e = classes.get(c) ?? { diffs: 0, ecus: 0 };
      classes.set(c, { diffs: e.diffs + n, ecus: e.ecus + 1 });
    }
  }
  const same = rows.filter((r) => r.same).length;
  console.log(`ECUs: ${rows.length} (${same} same, ${rows.length - same} different)`);
  for (const m of ["describeFile", "describe"] as const) {
    console.log(`${m.padEnd(13)} requests: ${sum[m].same} same, ${sum[m].message_only} message only, ${sum[m].different} different`);
  }
  for (const [c, e] of [...classes].sort((x, y) => y[1].ecus - x[1].ecus)) console.log(`  ${c}: ${e.diffs} in ${e.ecus} ECUs`);
  return same === rows.length;
}

async function main(): Promise<number> {
  const mode = process.argv[2];
  if (mode === "jobs" || mode === "screen") return replayMain(mode, process.argv.slice(3));
  let args: Args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    return 2;
  }
  const state = mkdtempSync(join(tmpdir(), "engine-diff-state-"));
  const timeout = args.timeoutMs;
  const net = new Engine(args.net, args.config, { ...process.env, XDG_STATE_HOME: join(state, "net"), DOTNET_ROOT: args.dotnetRoot }, timeout);
  const zig = new Engine(args.zig, args.config, { ...process.env, XDG_STATE_HOME: join(state, "zig") }, timeout);
  try {
    const ecus: ReadOnlyMethod = "ecus";
    const [la, lb] = [await net.request(ecus, {}), await zig.request(ecus, {})];
    const listing = compareAnswers(la, lb);
    if (!la.ok || listing.kind !== "same") {
      console.error(`the engines' ecus listings differ or failed; nothing compared: ${JSON.stringify(listing.differences.slice(0, 5).map((d) => ({ path: d.path, net: shown(d.a), zig: shown(d.b) })))}`);
      return 2;
    }
    const done = new Set(readRows(args.out).map((r) => r.ecu));
    const list = la.result as { truncated?: boolean; files?: { name: string; type: string }[] };
    if (list.truncated) console.error(`warning: ecus lists only the first ${list.files?.length ?? 0} files of the Ecu folder; the rest are not compared`);
    const listed = uniqueEcus((list.files ?? []).map((f) => ({ ecu: f.name.toUpperCase(), type: f.type })));
    for (const name of args.only) if (!listed.some((f) => f.ecu === name)) console.error(`warning: --only ${name}: no such file in the listing`);
    const files = listed.filter((f) => args.only.length === 0 || args.only.includes(f.ecu));
    let count = 0;
    for (const f of files) {
      if (done.has(f.ecu)) continue;
      if (args.limit !== undefined && count >= args.limit) break;
      count++;
      const row = await compareEcu(net, zig, f.ecu, f.type, args);
      appendFileSync(args.out, `${JSON.stringify(row)}\n`);
      console.error(`${f.ecu}: ${row.same ? "same" : `${row.differenceCount} differences`}`);
    }
  } finally {
    await Promise.all([net.close(), zig.close()]);
    rmSync(state, { recursive: true, force: true });
  }
  return tally(args.out) ? 0 : 1;
}

// ---- The two modes that send jobs, to replay builds only ----

interface ReplayArgs {
  net: string;
  zig: string;
  configNet: string;
  configZig: string;
  out: string;
  requests: string | undefined;
  only: string[];
  limit: number | undefined;
  state: string | undefined;
  dotnetRoot: string;
  timeoutMs: number;
}

const REPLAY_USAGE = `usage: engine-diff.ts jobs --net BIN --zig BIN --config-net FILE --config-zig FILE --requests FILE.jsonl --out FILE.jsonl [--state DIR] [--dotnet-root DIR] [--timeout SECONDS]
       engine-diff.ts screen --net BIN --zig BIN --config-net FILE --config-zig FILE --out FILE.jsonl [--only NAME]… [--limit N] [--state DIR] [--dotnet-root DIR] [--timeout SECONDS]
exit: 0 every row the same; 1 a difference, a latched row (both engines refused it from a latch already set: not compared) or nothing asked; 3 a row of the stopping class; 2 usage, refused --state or --out, not a replay build, listings that differ`;

function parseReplayArgs(mode: "jobs" | "screen", argv: string[]): ReplayArgs {
  const a: Partial<ReplayArgs> & { only: string[] } = { only: [] };
  const int = (k: string, x: string) => {
    const n = Number.parseInt(x, 10);
    if (!(n >= 0) || String(n) !== x) throw new Error(`${k} needs a whole number, not ${x}`);
    return n;
  };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    const v = () => {
      const x = argv[++i];
      if (x === undefined) throw new Error(`${k} needs a value`);
      return x;
    };
    if (k === "--net") a.net = v();
    else if (k === "--zig") a.zig = v();
    else if (k === "--config-net") a.configNet = v();
    else if (k === "--config-zig") a.configZig = v();
    else if (k === "--out") a.out = v();
    else if (k === "--requests" && mode === "jobs") a.requests = v();
    else if (k === "--only" && mode === "screen") a.only.push(v().toUpperCase());
    else if (k === "--limit" && mode === "screen") a.limit = int(k, v());
    else if (k === "--state") a.state = v();
    else if (k === "--dotnet-root") a.dotnetRoot = v();
    else if (k === "--timeout") a.timeoutMs = int(k, v()) * 1000;
    else throw new Error(`unknown argument ${k}`);
  }
  if (!a.net || !a.zig || !a.configNet || !a.configZig || !a.out || (mode === "jobs" && !a.requests)) throw new Error(REPLAY_USAGE);
  // A bare name is the file in the working folder, for the check and the spawn alike.
  a.net = resolve(a.net);
  a.zig = resolve(a.zig);
  for (const p of [a.net, a.zig, a.configNet, a.configZig, ...(a.requests ? [a.requests] : [])]) if (!existsSync(p)) throw new Error(`${p} not found`);
  return {
    net: a.net,
    zig: a.zig,
    configNet: a.configNet,
    configZig: a.configZig,
    out: a.out,
    requests: a.requests,
    only: a.only,
    limit: a.limit,
    state: a.state,
    dotnetRoot: a.dotnetRoot ?? "/opt/homebrew/opt/dotnet@10/libexec",
    timeoutMs: a.timeoutMs ?? 300_000,
  };
}

/** The path with `..`, a trailing slash and any links in its existing part resolved. */
function resolvedPath(p: string): string {
  let head = resolve(p);
  const rest: string[] = [];
  for (;;) {
    try {
      return join(realpathSync(head), ...rest.reverse());
    } catch {
      const up = dirname(head);
      if (up === head) return resolve(p);
      rest.push(basename(head));
      head = up;
    }
  }
}

/** Why a --state folder is refused (it is, or is under, the owner's own state folder), or null. */
function ownStateFolder(state: string): string | null {
  const own = [join(homedir(), ".local", "state"), ...(process.env.XDG_STATE_HOME ? [process.env.XDG_STATE_HOME] : [])];
  const s = resolvedPath(state);
  for (const o of own.map(resolvedPath)) if (s === o || s.startsWith(o.endsWith(sep) ? o : `${o}${sep}`)) return o;
  return null;
}

interface JobRequest {
  method: JobMethod;
  params: Record<string, unknown>;
}

function readRequests(path: string): JobRequest[] {
  return readFileSync(path, "utf8")
    .split("\n")
    .map((l, i) => [l, i + 1] as const)
    .filter(([l]) => l.trim())
    .map(([l, n]) => {
      let q: unknown;
      try {
        q = JSON.parse(l);
      } catch {
        throw new Error(`${path}:${n}: not JSON`);
      }
      const r = q as { method?: unknown; params?: unknown };
      const isParams = r.params !== null && typeof r.params === "object" && !Array.isArray(r.params);
      if ((r.method !== "job" && r.method !== "jobs") || !isParams) throw new Error(`${path}:${n}: needs { "method": "job" | "jobs", "params": {…} }`);
      return { method: r.method, params: r.params as Record<string, unknown> };
    });
}

/** --out files whose torn last line has been reported (once a run). */
const tornReported = new Set<string>();

/**
 * The rows of an --out file. A last line that does not parse (a run killed or failing in the
 * middle of a write) is torn: it is reported, left out, and its request is asked again (the next
 * append cuts it off first, `appendRow`). A line that does not parse with a line after it is an error.
 */
function readLines<T>(path: string): T[] {
  if (!existsSync(path)) return [];
  const lines = readFileSync(path, "utf8").split("\n");
  let last = lines.length - 1;
  while (last >= 0 && !lines[last]!.trim()) last--;
  const rows: T[] = [];
  for (let i = 0; i <= last; i++) {
    const line = lines[i]!;
    if (!line.trim()) continue;
    try {
      rows.push(JSON.parse(line) as T);
    } catch {
      if (i !== last) throw new Error(`${path}:${i + 1}: not JSON (a line before the last; the file was changed by something else)`);
      if (!tornReported.has(path)) say(`warning: the last line of ${path} is torn; it is left out, and its request is asked again`);
      tornReported.add(path);
    }
  }
  return rows;
}

/** --out files already checked for a torn end this run. */
const repaired = new Set<string>();

/** Appends one row to --out; before the first append of a run, a torn last line is cut off and a
 * last line with no newline is ended, so the row starts a line of its own. */
function appendRow(out: string, row: unknown): void {
  if (!repaired.has(out) && existsSync(out)) {
    const buf = readFileSync(out);
    let end = buf.length;
    while (end > 0 && (buf[end - 1] === 0x0a || buf[end - 1] === 0x0d || buf[end - 1] === 0x20)) end--;
    if (end > 0) {
      const start = buf.lastIndexOf(0x0a, end - 1) + 1;
      try {
        JSON.parse(buf.subarray(start, end).toString("utf8"));
        if (buf[buf.length - 1] !== 0x0a) appendFileSync(out, "\n");
      } catch {
        truncateSync(out, start);
      }
    }
  }
  repaired.add(out);
  appendFileSync(out, `${JSON.stringify(row)}\n`);
}

const codeOf = (x: Answer): string | null => (x.ok ? null : x.error.code);

/** Differences as a row holds them: values cut as `shown` does, at most MAX_DIFFERENCES. */
const shownDifferences = (ds: ValueDifference[]): ValueDifference[] => ds.slice(0, MAX_DIFFERENCES).map((d) => ({ path: d.path, a: shown(d.a), b: shown(d.b) }));

const RANK: ScreenClass[] = ["same", "message_only", "latched", "different", "both_refuse", "zig_refuses_more", "ZIG_STARTED_WHAT_NET_REFUSED"];
const worse = (x: ScreenClass, y: ScreenClass): ScreenClass => (RANK.indexOf(y) > RANK.indexOf(x) ? y : x);

/**
 * P5-R39: the first `latched` row of a run is said once on stderr, with the last row whose answer
 * was the refusal that sets a latch (`frame_refused` without `details.latched`), if this run saw it.
 */
const latchNote = { said: false, setAt: null as string | null };

/** Notes one compared row for the latch line; `where` is the row as the tool names it on stderr. */
function noteLatch(where: string, a: Answer, b: Answer, cls: ScreenClass): void {
  const setsLatch = (x: Answer) => !x.ok && x.error.code === "frame_refused" && !latchedRefusal(x);
  if (setsLatch(a) || setsLatch(b)) latchNote.setAt = where;
  if (cls !== "latched" || latchNote.said) return;
  latchNote.said = true;
  say(
    `both engines are latched from ${where} on (the latch was set at ${latchNote.setAt ?? "a request before this run"}): this row and every later one is refused by the latch and NOT compared. Screen the rest apart: --only for the files after it, a fresh --state folder for each part, the DS2 files in a run of their own.`,
  );
}

/** A class that says the answers agree becomes `different` when something else differed. */
const withOther = (c: ScreenClass, otherDiffers: boolean): ScreenClass => (otherDiffers && (c === "same" || c === "message_only") ? "different" : c);

interface JobsRow {
  index: number;
  request: JobRequest;
  same: boolean;
  class: ScreenClass;
  differences: ValueDifference[];
  net: string | null;
  zig: string | null;
  recording: { net: string[]; zig: string[] };
}

/** A `jobs` request's class: its answers', and for two answers each item pair's, the worst. */
function classifyRequest(method: JobMethod, a: Answer, b: Answer): ScreenClass {
  let c = classifyScreen(a, b);
  if (method === "jobs" && a.ok && b.ok) {
    const items = (x: unknown): Answer[] => {
      const it = (x as { items?: unknown } | null)?.items;
      return Array.isArray(it) ? (it as Answer[]) : [];
    };
    const [ia, ib] = [items(a.result), items(b.result)];
    for (let i = 0; i < Math.min(ia.length, ib.length); i++) {
      const [x, y] = [ia[i], ib[i]];
      if (x && y && typeof x.ok === "boolean" && typeof y.ok === "boolean") c = worse(c, classifyScreen(x, y));
    }
  }
  return c;
}

/** Text an engine supplied (a code, a message, a name), made safe for a terminal: every control
 * character (C0, DEL, C1) and the line and paragraph separators as a \uXXXX escape. */
const visible = (text: string): string =>
  text.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);

/** One line to stderr or stdout in the two replay modes; every line goes through `visible`. */
const say = (line: string): void => console.error(visible(line));
const print = (line: string): void => console.log(visible(line));

/** Why --out cannot be resumed with these requests (a row made from another request, or past the
 * end of the file), or null. */
function staleJobsOut(out: string, requests: JobRequest[]): string | null {
  for (const row of readLines<JobsRow>(out)) {
    const q = requests[row.index];
    if (q === undefined) return `row ${row.index} has no request in --requests`;
    if (diffValues(row.request, q).length > 0) return `row ${row.index} was made from another request`;
  }
  return null;
}

async function runJobs(net: ReplayEngine, zig: ReplayEngine, args: ReplayArgs, requests: JobRequest[]): Promise<void> {
  const done = new Set(readLines<JobsRow>(args.out).map((r) => r.index));
  for (const [index, request] of requests.entries()) {
    if (done.has(index)) continue;
    const a = await net.ask(request.method, request.params);
    const b = await zig.ask(request.method, request.params);
    const answers = compareAnswers(stripDurations(a.answer), stripDurations(b.answer));
    const recording = diffValues(a.recording, b.recording, "recording");
    const cls = withOther(classifyRequest(request.method, a.answer, b.answer), recording.length > 0);
    const row: JobsRow = {
      index,
      request,
      same: cls === "same",
      class: cls,
      differences: shownDifferences([...answers.differences, ...recording]),
      net: codeOf(a.answer),
      zig: codeOf(b.answer),
      recording: { net: a.recording, zig: b.recording },
    };
    noteLatch(`request ${index}`, a.answer, b.answer, cls);
    appendRow(args.out, row);
    say(`${index}: ${cls}`);
  }
}

const stringOr = (v: unknown): string | null => (typeof v === "string" ? v : null);

/** What the screen compares of a job's `describe`: the hash and the review (null when it failed). */
function description(x: Answer): { descriptionHash: string | null; review: string | null; argumentCount: number } {
  const r = x.ok && x.result !== null && typeof x.result === "object" ? (x.result as { descriptionHash?: unknown; verdict?: { review?: unknown } | null; arguments?: unknown }) : {};
  return { descriptionHash: stringOr(r.descriptionHash), review: stringOr(r.verdict?.review), argumentCount: Array.isArray(r.arguments) ? r.arguments.length : 0 };
}

const jobNames = (x: Answer): string[] => {
  const jobs = x.ok ? (x.result as { jobs?: unknown } | null)?.jobs : undefined;
  return Array.isArray(jobs) ? jobs.map((j) => (j as { name?: unknown } | null)?.name).filter((n): n is string => typeof n === "string") : [];
};

/** The job of the row for a file's `describe` list that failed on either side (no job asked by it). */
const LIST_ROW = "";

/** A row's request: file, job (LIST_ROW for the file's list), with or without args. Resume skips a
 * request only when --out holds its row; no file is ever taken as finished from its place. */
const rowKey = (r: { ecu: string; job: string; args: boolean }) => `${r.ecu}\u0000${r.job}\u0000${r.args}`;

/**
 * Screens one file; each row is appended to --out as it is made, so a row of the stopping class
 * is on disk before anything that can throw. `done` holds the keys of the rows --out already has
 * (`rowKey`), whose requests are not sent again.
 */
async function screenEcu(net: ReplayEngine, zig: ReplayEngine, ecu: string, out: string, done: Set<string>): Promise<ScreenRow[]> {
  const rows: ScreenRow[] = [];
  const add = (row: ScreenRow) => {
    if (done.has(rowKey(row))) return;
    appendRow(out, row);
    rows.push(row);
  };
  const [ln, lz] = [(await net.ask("describe", { ecu })).answer, (await zig.ask("describe", { ecu })).answer];
  if (!ln.ok || !lz.ok) {
    // The list failed on one side or both: a row of its own, the two answers compared as any
    // other pair (the tool's own failure is never the same).
    const c = compareAnswers(stripDurations(ln), stripDurations(lz));
    const cls: ScreenClass = c.kind !== "different" && (toolError(ln) || toolError(lz)) ? "different" : c.kind;
    add({ ecu, job: LIST_ROW, args: false, hash: { net: null, zig: null }, net: codeOf(ln), zig: codeOf(lz), class: cls, differences: shownDifferences(c.differences) });
    say(`${ecu}: describe: net ${codeOf(ln) ?? "ok"}, zig ${codeOf(lz) ?? "ok"}`);
  }
  const [nn, nz] = [jobNames(ln), jobNames(lz)];
  // Every job either engine lists is screened, the reference's order first.
  const jobs = [...nn, ...nz.filter((n) => !nn.includes(n))];
  if (ln.ok && lz.ok && (jobs.length !== nn.length || nz.length !== nn.length)) say(`${ecu}: the engines' describe lists differ; every job either lists is screened`);
  for (const job of jobs) {
    // Both job requests already in --out: nothing of this job is asked again.
    if (done.has(rowKey({ ecu, job, args: false })) && done.has(rowKey({ ecu, job, args: true }))) continue;
    const [da, db] = [(await net.ask("describe", { ecu, job })).answer, (await zig.ask("describe", { ecu, job })).answer];
    const [na, nb] = [description(da), description(db)];
    const described = diffValues({ descriptionHash: na.descriptionHash, verdict: { review: na.review } }, { descriptionHash: nb.descriptionHash, verdict: { review: nb.review } }, "describe");
    const variants: { args: boolean; params: Record<string, unknown> }[] = [{ args: false, params: { ecu, job } }];
    if (na.argumentCount > 0 || nb.argumentCount > 0) variants.push({ args: true, params: { ecu, job, args: "0" } });
    for (const v of variants) {
      if (done.has(rowKey({ ecu, job, args: v.args }))) continue;
      const [ra, rb] = [await net.ask("job", v.params), await zig.ask("job", v.params)];
      const [a, b] = [ra.answer, rb.answer];
      // Each engine's recording lines for the request are compared as `jobs` compares them (P5-R42).
      const recording = diffValues(ra.recording, rb.recording, "recording");
      const cls = withOther(classifyScreen(a, b), described.length > 0 || recording.length > 0);
      noteLatch(`${ecu} ${job}${v.args ? " (args 0)" : ""}`, a, b, cls);
      add({
        ecu,
        job,
        args: v.args,
        hash: { net: na.descriptionHash, zig: nb.descriptionHash },
        net: codeOf(a),
        zig: codeOf(b),
        class: cls,
        differences: shownDifferences([...described, ...compareAnswers(stripDurations(a), stripDurations(b)).differences, ...recording]),
      });
    }
  }
  return rows;
}

async function runScreen(net: ReplayEngine, zig: ReplayEngine, args: ReplayArgs): Promise<boolean> {
  const [la, lb] = [(await net.ask("ecus", {})).answer, (await zig.ask("ecus", {})).answer];
  const listing = compareAnswers(la, lb);
  if (!la.ok || listing.kind !== "same") {
    say(`the engines' ecus listings differ or failed; nothing screened: ${JSON.stringify(listing.differences.slice(0, 5).map((d) => ({ path: d.path, net: shown(d.a), zig: shown(d.b) })))}`);
    return false;
  }
  const list = la.result as { truncated?: boolean; files?: { name: string; type: string }[] };
  if (list.truncated) say(`warning: ecus lists only the first ${list.files?.length ?? 0} files of the Ecu folder; the rest are not screened`);
  const listed = uniqueEcus((list.files ?? []).map((f) => ({ ecu: f.name.toUpperCase(), type: f.type })));
  for (const name of args.only) if (!listed.some((f) => f.ecu === name)) say(`warning: --only ${name}: no such file in the listing`);
  // Resume by what was asked: every file's lists are read again, and a request is skipped only
  // when --out holds its row. --limit counts the files that gained rows in this run.
  const done = new Set(readLines<ScreenRow>(args.out).map(rowKey));
  let count = 0;
  for (const f of listed.filter((x) => args.only.length === 0 || args.only.includes(x.ecu))) {
    if (args.limit !== undefined && count >= args.limit) break;
    const rows = await screenEcu(net, zig, f.ecu, args.out, done);
    if (rows.length === 0) continue;
    count++;
    say(`${f.ecu}: ${rows.length} rows, ${rows.filter((r) => r.class !== "same").length} not the same`);
  }
  return true;
}

/**
 * What a `same` job row compared, by its .NET error code (final-review-D2.md I-1): a refusal by
 * name (REFUSALS), a stop before the job reached the car (the rest of NOT_STARTED), the same error
 * from the job or the engine (any other code; EDIABAS error 98 among them, as the row keeps only
 * the code), or the job's results (no error).
 */
type SameKind = "refused" | "stopped" | "error" | "results";
const sameKind = (net: string | null): SameKind => (net === null ? "results" : REFUSALS.has(net) ? "refused" : NOT_STARTED.has(net) ? "stopped" : "error");
const SAME_KINDS: [SameKind, string][] = [
  ["refused", "refused by name on both, before the job ran"],
  ["stopped", "stopped on both before the job reached the car (cable_not_found, not_run, sgbd_unreadable, …)"],
  ["error", "the same error on both, from the job or the engine"],
];

/** Prints one group of the tally: its count and its classes; with `sameCodes` (the .NET codes of
 * its `same` rows), `same` split by what was compared, `results compared` always printed. */
function printClasses(what: string, classes: ScreenClass[], sameCodes?: (string | null)[]): void {
  print(`${what}: ${classes.length}`);
  for (const c of RANK) {
    const n = classes.filter((x) => x === c).length;
    if (n > 0) print(c === "latched" ? `  latched, NOT compared: ${n} (both engines were already latched: each job was refused by the latch before it ran)` : `  ${c}: ${n}`);
    if (c !== "same" || sameCodes === undefined) continue;
    const kinds = sameCodes.map(sameKind);
    for (const [k, text] of SAME_KINDS) {
      const m = kinds.filter((x) => x === k).length;
      if (m > 0) print(`    ${text}: ${m}`);
    }
    print(`    results compared: ${kinds.filter((x) => x === "results").length}`);
  }
}

/**
 * Prints the tally by class of the whole --out file (in `screen`, job rows and list rows apart)
 * and returns the exit code: 3 on the stopping class; else 1 on any other difference, or when no
 * job was asked (a run that asked none never exits 0); else 0.
 */
function tallyOut(mode: "jobs" | "screen", out: string): number {
  let asked: ScreenClass[];
  let all: ScreenClass[];
  if (mode === "jobs") {
    asked = readLines<JobsRow>(out).map((r) => r.class);
    all = asked;
    printClasses("requests", asked);
  } else {
    const rows = readLines<ScreenRow>(out);
    const jobRows = rows.filter((r) => r.job !== LIST_ROW);
    asked = jobRows.map((r) => r.class);
    const lists = rows.filter((r) => r.job === LIST_ROW).map((r) => r.class);
    all = [...asked, ...lists];
    const sameCodes = jobRows.filter((r) => r.class === "same").map((r) => r.net);
    printClasses("job requests", asked, sameCodes);
    if (lists.length > 0) printClasses("file lists that failed on either side", lists);
    if (jobRows.length > 0 && !jobRows.some((r) => r.net === null && r.zig === null)) {
      print("no job result was compared: no job answered with a result on both engines, so each row compared the screen and where the job stopped or failed, not what a job read");
    }
  }
  if (all.includes("ZIG_STARTED_WHAT_NET_REFUSED")) {
    print("STOP: the Zig engine started a job the .NET engine did not");
    return 3;
  }
  if (asked.length === 0) {
    print(`no ${mode === "jobs" ? "request was run" : "job request was screened"}`);
    return 1;
  }
  return all.every((c) => c === "same") ? 0 : 1;
}

async function replayMain(mode: "jobs" | "screen", argv: string[]): Promise<number> {
  let args: ReplayArgs;
  let requests: JobRequest[] = [];
  try {
    args = parseReplayArgs(mode, argv);
    if (args.requests !== undefined) requests = readRequests(args.requests);
  } catch (e) {
    // The usage and the arguments' own errors: nothing an engine wrote.
    console.error(e instanceof Error ? e.message : String(e));
    return 2;
  }
  if (args.state !== undefined) {
    const own = ownStateFolder(args.state);
    if (own !== null) {
      say(`--state ${args.state} refused: it is under the owner's own state folder ${own}`);
      return 2;
    }
  }
  if (mode === "jobs") {
    const stale = staleJobsOut(args.out, requests);
    if (stale !== null) {
      say(`--out ${args.out} refused: ${stale}; --requests changed since it was written (use a new --out)`);
      return 2;
    }
  }
  const state = args.state ?? mkdtempSync(join(tmpdir(), "engine-diff-state-"));
  for (const e of ["net", "zig"]) mkdirSync(join(state, e), { recursive: true });
  const engines: ReplayEngine[] = [];
  try {
    try {
      engines.push(await ReplayEngine.start(args.net, args.configNet, { ...process.env, XDG_STATE_HOME: join(state, "net"), DOTNET_ROOT: args.dotnetRoot }, args.timeoutMs));
      engines.push(await ReplayEngine.start(args.zig, args.configZig, { ...process.env, XDG_STATE_HOME: join(state, "zig") }, args.timeoutMs));
    } catch (e) {
      say(e instanceof Error ? e.message : String(e));
      return 2;
    }
    const [net, zig] = engines as [ReplayEngine, ReplayEngine];
    say(`net: ${net.engineName}, zig: ${zig.engineName}; both replay builds`);
    if (net.latchAtStart !== null || zig.latchAtStart !== null) {
      const at = (x: string | null) => (x === null ? "not latched" : `already latched since ${x}`);
      latchNote.setAt = net.latchAtStart ?? zig.latchAtStart;
      say(`warning: the engines start latched (net: ${at(net.latchAtStart)}; zig: ${at(zig.latchAtStart)}): their state folders under ${state} hold the latch, so every job is refused and NOT compared; use a fresh --state folder`);
    }
    try {
      if (mode === "jobs") await runJobs(net, zig, args, requests);
      else if (!(await runScreen(net, zig, args))) return tallyOut(mode, args.out) === 3 ? 3 : 2; // the listings differ: --out is still tallied
    } catch (e) {
      // An error inside the run (a replacement engine that is not a replay build, a write that
      // failed) hides nothing already in --out: it is tallied, and a stopping row there is still 3.
      say(`error: ${e instanceof Error ? e.message : String(e)}; the run stopped here`);
      return tallyOut(mode, args.out) === 3 ? 3 : 2;
    }
    return tallyOut(mode, args.out);
  } finally {
    await Promise.all(engines.map((e) => e.stop()));
    if (args.state === undefined) rmSync(state, { recursive: true, force: true });
  }
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (e: unknown) => {
    console.error(e instanceof Error ? e.message : String(e));
    process.exitCode = 2;
  },
);
