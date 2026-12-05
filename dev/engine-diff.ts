#!/usr/bin/env node
/**
 * Engine comparison (M3): asks the .NET `ediabasd` (the reference, on EdiabasLib) and the Zig
 * `ediabasd` (reads SGBD files directly) the same read-only questions about every file in an Ecu
 * folder, and reports where the answers differ (engine-diff-lib.ts).
 *
 * It sends only `ecus`, `describe` and `describeFile`, which read files and open no cable; the
 * client type cannot send `job` or `jobs`. Each engine runs as `serve --config CONFIG` with
 * XDG_STATE_HOME set to a fresh temp directory of its own (HOME is left as it is), so no audit
 * log, latch or variant cache of the owner's is read or written. With that empty variant cache a
 * group file's `describe` is `needs_car` on both engines, and its `describeFile` `group_file`.
 *
 *   node dev/engine-diff.ts --net engine/ediabasd-net/bin/Release/net10.0/ediabasd \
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
 */
import { existsSync, appendFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compareAnswers, Engine, pathClass, spread, uniqueEcus, type Answer, type ReadOnlyMethod } from "./engine-diff-lib.ts";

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

/** A failure of the tool's own (timeout, exit) is never "the same". */
const toolError = (x: Answer) => !x.ok && (x.error.code === "engine_timeout" || x.error.code === "engine_exited");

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

main().then(
  (code) => {
    process.exitCode = code;
  },
  (e: unknown) => {
    console.error(e instanceof Error ? e.message : String(e));
    process.exitCode = 2;
  },
);
