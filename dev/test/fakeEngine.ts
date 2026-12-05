/**
 * A synthetic stand-in for `ediabasd serve`, for engine-diff's test. Run with Node (which strips
 * the types). It answers `ecus`, `describe` and `describeFile` about one made-up SGBD, `SYN`, and
 * one made-up group, `SYNG`; any other method is answered `bad_request`.
 *
 * FAKE_ENGINE_REVIEW: the `review` this engine gives job 1 (default `not_required`), so two
 *   engines can be made to differ in one place.
 * FAKE_ENGINE_DETAIL_ARG_TYPE: the type of job 1's first argument in `describeFile` with
 *   `detail: true` (default `string`); the plain list is the same either way.
 * FAKE_ENGINE_LOG: a file; each request is appended as {"method", "stateHome", "dotnetRoot", "pid"}.
 * FAKE_ENGINE_HANG: a method this engine never answers.
 * FAKE_ENGINE_EXIT: a method on which this engine exits (code 3) without answering.
 * FAKE_ENGINE_EXIT_AT_START: when set, the engine exits (code 78) before reading anything.
 * FAKE_ENGINE_TRUNCATED: when set, `ecus` says its listing is truncated.
 * Every value here is synthetic.
 */
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

const review1 = process.env.FAKE_ENGINE_REVIEW ?? "not_required";
const detailArgType1 = process.env.FAKE_ENGINE_DETAIL_ARG_TYPE ?? "string";
const log = process.env.FAKE_ENGINE_LOG ?? "";
if (process.env.FAKE_ENGINE_EXIT_AT_START) process.exit(78);

const jobs = ["INFO", "READ_A", "READ_B", "READ_C"].map((name, i) => ({
  name,
  comment: `synthetic job ${i}`,
  verdict: { allowed: true, rule: "allow.global", review: i === 1 ? review1 : "not_required" },
}));

type Answer = { ok: true; result: unknown } | { ok: false; error: { code: string; message: string; details: unknown } };

const fail = (code: string, message: string, details: unknown = null): Answer => ({ ok: false, error: { code, message, details } });

function answer(method: string, p: Record<string, unknown>): Answer {
  const ecu = String(p.ecu ?? "").toUpperCase();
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
    return { ok: true, result: { ecu, variant: ecu, ...file, job: j.name, comment: j.comment, descriptionHash: null, verdict: j.verdict, arguments: [], results: [], durationMs: Math.random() } };
  }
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
  if (log) appendFileSync(log, `${JSON.stringify({ method: req.method, stateHome: process.env.XDG_STATE_HOME ?? null, dotnetRoot: process.env.DOTNET_ROOT ?? null, pid: process.pid })}\n`);
  if (req.method === process.env.FAKE_ENGINE_EXIT) process.exit(3);
  if (req.method === process.env.FAKE_ENGINE_HANG) return;
  process.stdout.write(`${JSON.stringify({ id: req.id, ...answer(req.method, req.params ?? {}) })}\n`);
});
