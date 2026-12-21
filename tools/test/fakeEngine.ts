/**
 * A synthetic stand-in for `ediabasd serve`, for engine-diff's test. Run with Node (which strips
 * the types). It answers `ecus`, `describe` and `describeFile` about one made-up SGBD, `SYN`, and
 * one made-up group, `SYNG`; `health`; and `job` and `jobs` on SYN as a replay build would (no
 * cable: each job answers one synthetic result set). Any other method is answered `bad_request`.
 * Job 1, READ_A, is the one with an argument in its `describe`.
 *
 * FAKE_ENGINE_REVIEW: the `review` this engine gives job 1 (default `not_required`), so two
 *   engines can be made to differ in one place.
 * FAKE_ENGINE_HASH: the `descriptionHash` this engine gives job 2, READ_B, in `describe`.
 * FAKE_ENGINE_CABLE: the cable state `health` reports (default `replay`); FAKE_ENGINE_NO_HEALTH:
 *   when set, `health` is answered `bad_request`.
 * FAKE_ENGINE_REFUSE: JSON, job name to the error code this engine refuses that job with.
 * FAKE_ENGINE_RECORDING: JSON, job name to the lines this engine writes to stderr, each after
 *   `ediabasd: recording: `, while running that job (beside one stderr line that is not a
 *   recording line, which a client must not take for one).
 * FAKE_ENGINE_NAME: the engine name `health` gives (default `fake-engine`).
 * FAKE_ENGINE_EXTRA_JOB: a job only this engine lists (and runs). A `job` this engine does not
 *   list is answered as the .NET engine answers a job allowed by its exact name that its file
 *   does not hold: `ediabas_error`, errorCode 98, SYS-0008.
 * FAKE_ENGINE_EXIT_ON_JOB: a job name on which this engine exits (code 3) without answering.
 * FAKE_ENGINE_ONE_LIFE: a file; every start appends a line to it, and a start that finds a line
 *   there already answers `health` with the cable state `closed` (a replacement that is not a
 *   replay build).
 * FAKE_ENGINE_LIST_FAIL: an error code SYN's `describe` list (no job) is answered with.
 * FAKE_ENGINE_DETAIL_ARG_TYPE: the type of job 1's first argument in `describeFile` with
 *   `detail: true` (default `string`); the plain list is the same either way.
 * FAKE_ENGINE_LOG: a file; each request is appended as {"method", "params", "stateHome", "dotnetRoot", "pid"}.
 * FAKE_ENGINE_HANG: a method this engine never answers.
 * FAKE_ENGINE_EXIT: a method on which this engine exits (code 3) without answering.
 * FAKE_ENGINE_EXIT_AT_START: when set, the engine exits (code 78) before reading anything.
 * FAKE_ENGINE_TRUNCATED: when set, `ecus` says its listing is truncated.
 * FAKE_ENGINE_LATCH_ON: a job name whose run the gate refuses (`frame_refused`, errorCode 9005)
 *   and which latches the engine, as a DS2 concept does: a file `fake-latch.json` in its
 *   XDG_STATE_HOME then names the job, every later job and batch item is answered as a latched
 *   engine answers (`frame_refused`, `details.latched` true), and `health`'s `latch` names it
 *   (also in a later process on the same state folder).
 * Every value here is synthetic.
 *
 * Output goes out with writeSync, stderr and stdout alike, so a client that reads both from one
 * pipe sees them in the order they were written.
 */
import { appendFileSync, existsSync, readFileSync, writeFileSync, writeSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

const review1 = process.env.FAKE_ENGINE_REVIEW ?? "not_required";
const detailArgType1 = process.env.FAKE_ENGINE_DETAIL_ARG_TYPE ?? "string";
const log = process.env.FAKE_ENGINE_LOG ?? "";
const hash2 = process.env.FAKE_ENGINE_HASH ?? "000000000002";
const refuse = JSON.parse(process.env.FAKE_ENGINE_REFUSE ?? "{}") as Record<string, string>;
const recording = JSON.parse(process.env.FAKE_ENGINE_RECORDING ?? "{}") as Record<string, string[]>;
if (process.env.FAKE_ENGINE_EXIT_AT_START) process.exit(78);

const oneLife = process.env.FAKE_ENGINE_ONE_LIFE ?? "";
const laterLife = oneLife !== "" && existsSync(oneLife);
if (oneLife) appendFileSync(oneLife, `${process.pid}\n`);
const extraJob = process.env.FAKE_ENGINE_EXTRA_JOB;
const jobs = ["INFO", "READ_A", "READ_B", "READ_C", ...(extraJob ? [extraJob] : [])].map((name, i) => ({
  name,
  comment: `synthetic job ${i}`,
  verdict: { allowed: true, rule: "allow.global", review: i === 1 ? review1 : "not_required" },
}));

type Answer = { ok: true; result: unknown } | { ok: false; error: { code: string; message: string; details: unknown } };

const fail = (code: string, message: string, details: unknown = null): Answer => ({ ok: false, error: { code, message, details } });

const latchFile = join(process.env.XDG_STATE_HOME ?? "/nonexistent", "fake-latch.json");
const latchOf = (): { ecu: string; job: string } | null => (existsSync(latchFile) ? (JSON.parse(readFileSync(latchFile, "utf8")) as { ecu: string; job: string }) : null);

function runJob(p: Record<string, unknown>): Answer {
  const ecu = String(p.ecu ?? "").toUpperCase();
  if (ecu !== "SYN") return fail("ecu_not_found", "no such file");
  const j = jobs.find((x) => x.name === p.job);
  if (!j) return fail("ediabas_error", "EDIABAS reported error 98: SYS-0008: JOB NOT FOUND", { errorCode: 98, errorText: "SYS-0008: JOB NOT FOUND" });
  if (j.name === process.env.FAKE_ENGINE_EXIT_ON_JOB) process.exit(3);
  const latch = latchOf();
  if (latch !== null) return fail("frame_refused", `synthetic latch since ${latch.ecu} ${latch.job}`, { what: "concept", reason: "ds2", concept: "0006", frame: "", latched: true });
  if (j.name === process.env.FAKE_ENGINE_LATCH_ON) {
    writeFileSync(latchFile, JSON.stringify({ ecu, job: j.name }));
    return fail("frame_refused", "synthetic gate refusal", { errorCode: 9005, errorText: "IFH-0041: ILLEGAL PARAMETERS (libkline: gate_refused)" });
  }
  const code = refuse[j.name];
  if (code !== undefined) return fail(code, "synthetic refusal", { ecu, job: j.name });
  writeSync(2, "ediabasd: synthetic note, not a recording line\n");
  for (const line of recording[j.name] ?? []) writeSync(2, `ediabasd: recording: ${line}\n`);
  const set = { JOB_STATUS: "OKAY", ARGS: typeof p.args === "string" ? p.args : "" };
  return { ok: true, result: { ecu, job: j.name, variant: ecu, jobStatus: "OKAY", systemResults: null, sets: [set], durationMs: Math.random() } };
}

function answer(method: string, p: Record<string, unknown>): Answer {
  const ecu = String(p.ecu ?? "").toUpperCase();
  if (method === "health") {
    if (process.env.FAKE_ENGINE_NO_HEALTH) return fail("bad_request", "unknown method health");
    const state = laterLife ? "closed" : (process.env.FAKE_ENGINE_CABLE ?? "replay");
    return { ok: true, result: { engine: process.env.FAKE_ENGINE_NAME ?? "fake-engine", cable: { state, port: "/synthetic/none", latency: null, holders: [] }, latch: latchOf() } };
  }
  if (method === "job") return runJob(p);
  if (method === "jobs") {
    const items = Array.isArray(p.items) ? (p.items as Record<string, unknown>[]) : [];
    return { ok: true, result: { items: items.map((it) => runJob(it)), durationMs: Math.random() } };
  }
  if (method === "ecus") {
    return { ok: true, result: { ecuPath: "/synthetic", count: 2, truncated: process.env.FAKE_ENGINE_TRUNCATED !== undefined, files: [{ name: "syn", type: "prg" }, { name: "syng", type: "grp" }] } };
  }
  if (method !== "describe" && method !== "describeFile") return fail("bad_request", `unknown method ${method}`);
  if (ecu === "SYNG") {
    return method === "describe" ? fail("needs_car", "group", { errorCode: 9006 }) : fail("sgbd_unreadable", "group", { reason: "group_file" });
  }
  if (ecu !== "SYN") return fail("ecu_not_found", "no such file");
  const file = method === "describeFile" ? { file: "syn.prg", source: "file" } : {};
  if (typeof p.table === "string") {
    return { ok: true, result: { ecu, ...file, table: p.table, columns: ["A"], rowCount: 1, matched: 1, rows: [["1"]], truncated: false, durationMs: Math.random() } };
  }
  if (typeof p.job === "string") {
    const j = jobs.find((x) => x.name === p.job);
    if (!j) return fail("job_not_found", "no such job", { ecu, job: p.job });
    const i = jobs.indexOf(j);
    const hash = method === "describe" ? (i === 2 ? hash2 : `00000000000${i}`) : null;
    const args = i === 1 ? [{ name: "ARG", type: "string", comment: "synthetic argument" }] : [];
    return { ok: true, result: { ecu, variant: ecu, ...file, job: j.name, comment: j.comment, descriptionHash: hash, verdict: j.verdict, arguments: args, results: [], durationMs: Math.random() } };
  }
  if (method === "describe" && process.env.FAKE_ENGINE_LIST_FAIL) return fail(process.env.FAKE_ENGINE_LIST_FAIL, "synthetic list failure", { ecu });
  const extra = method === "describeFile" ? { tables: ["T1", "T2"] } : {};
  const listed =
    method === "describeFile" && p.detail === true
      ? jobs.map((j, i) => ({
          ...j,
          arguments: [{ name: "ARG", type: i === 1 ? detailArgType1 : "string", comment: "synthetic argument" }],
          results: [{ name: "JOB_STATUS", type: "string", comment: "synthetic result" }],
        }))
      : jobs;
  return { ok: true, result: { ecu, variant: ecu, ...file, jobCount: jobs.length, jobs: listed, ...extra, durationMs: Math.random(), commentsCutOff: null } };
}

createInterface({ input: process.stdin }).on("line", (line) => {
  const req = JSON.parse(line) as { id: unknown; method: string; params?: Record<string, unknown> };
  if (log) appendFileSync(log, `${JSON.stringify({ method: req.method, params: req.params ?? null, stateHome: process.env.XDG_STATE_HOME ?? null, dotnetRoot: process.env.DOTNET_ROOT ?? null, pid: process.pid })}\n`);
  if (req.method === process.env.FAKE_ENGINE_EXIT) process.exit(3);
  if (req.method === process.env.FAKE_ENGINE_HANG) return;
  writeSync(1, `${JSON.stringify({ id: req.id, ...answer(req.method, req.params ?? {}) })}\n`);
});
