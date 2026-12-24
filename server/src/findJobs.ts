/**
 * ediabas_find_jobs: keyword search over the job names, descriptions, arguments and results of
 * several SGBD files. A desk lookup: the agent or the engine reads the .prg files, nothing is
 * sent to the car.
 */

import type { AgentVerdict, DescribeFileList } from "./apiTypes.js";
import type { SgbdFiles } from "./backend.js";
import { BridgeError, cleanText, errorText, toBridgeError } from "./errors.js";
import { cleanName } from "./formatCommon.js";
import type { WouldRefuse } from "./formatEdiabas.js";
import type { PolicyGuard, Verdict } from "./policy.js";

/** At most this many jobs print per ECU. */
const JOBS_MAX = 25;
/** At most this many matching results print per job. */
const RESULTS_MAX = 6;
/** Said when the engine's reader has no `detail`, so arguments and results were not searched. */
const NOT_SEARCHED = "results not searched: this ediabasd's describeFile has no detail (rebuild or reinstall the bridge so the server and the engine come from the same build, from a source checkout with scripts/update-mac.sh, and restart Claude with Cmd+Q)";
/** Where the SGBD file was read, in the per-ECU line. */
const READ_FROM = "read from the SGBD file; nothing sent to the car";

export interface FindJobsDeps {
  client: Pick<SgbdFiles, "describeFileJobs">;
  policy: Pick<PolicyGuard, "checkShape" | "evaluate">;
  /** The pre-flight's word on a job's code: why it would not be sent, or null. */
  wouldRefuse: WouldRefuse;
}

type Job = DescribeFileList["jobs"][number];

interface Hit {
  job: Job;
  score: number;
  /** Mac verdict first, the agent's after it when it differs. */
  verdict: string;
  refused: boolean;
  results: string[];
}

const has = (text: string | null | undefined, terms: string[]): Set<string> => {
  const up = (text ?? "").toUpperCase();
  return new Set(terms.filter((t) => up.includes(t)));
};

function macState(v: Verdict): string {
  return v.allowed ? `allowed (rule ${cleanText(v.rule, 60)})` : `refused (rule ${cleanText(v.rule, 60)}${v.reason ? `: ${cleanText(v.reason, 300)}` : ""})`;
}

function agentState(v: AgentVerdict): string {
  if (!v.allowed) return `refused (rule ${cleanText(v.rule, 60)})`;
  if (v.review === "needs_review") return "needs review";
  if (v.review === "not_checked") return "not screened";
  return "allowed";
}

/** Mac verdict, then the agent's if it says something else, or the pre-flight's (`gate`) when it would stop the job. */
function verdictText(mac: Verdict, agent: AgentVerdict, gate: string | null): { text: string; refused: boolean } {
  const m = macState(mac);
  const a = agentState(agent);
  const refused = !mac.allowed || !agent.allowed;
  if (!mac.allowed) return { text: m, refused };
  if (agent.allowed && gate !== null) return { text: `would be refused before sending: ${cleanText(gate, 200)}`, refused: true };
  // Mac allowed: say the engine's word when it is more than "allowed".
  return { text: a === "allowed" ? m : `${m}; engine: ${a}`, refused };
}

function score(job: Job, terms: string[]): Hit["score"] {
  const found = new Set<string>();
  const add = (s: Set<string>) => s.forEach((t) => found.add(t));
  add(has(job.name, terms));
  add(has(job.comment, terms));
  for (const p of [...(job.arguments ?? []), ...(job.results ?? [])]) {
    add(has(p.name, terms));
    add(has(p.comment, terms));
  }
  return found.size;
}

function hitFor(job: Job, terms: string[], ecu: string, deps: FindJobsDeps): Hit | null {
  const n = score(job, terms);
  if (n === 0) return null;
  const v = verdictText(deps.policy.evaluate({ ecu, job: job.name }), job.verdict, deps.wouldRefuse(job.code));
  const results = (job.results ?? [])
    .filter((r) => has(r.name, terms).size > 0 || has(r.comment, terms).size > 0)
    .map((r) => `${cleanName(r.name)}${r.comment ? ` — ${cleanText(r.comment, 120)}` : ""}`);
  return { job, score: n, verdict: v.text, refused: v.refused, results };
}

function jobLines(h: Hit, searchedDetail: boolean): string[] {
  const j = h.job;
  const out = [`  ${cleanName(j.name)}  [${h.score} ${h.score === 1 ? "term" : "terms"}]  ${h.verdict}`];
  const first = (j.comment ?? "").split(/\r?\n/).find((l) => l.trim() !== "");
  if (first) out.push(`    ${cleanText(first, 160)}`);
  if (searchedDetail && j.arguments?.length) {
    out.push(`    args: ${j.arguments.map((a) => `${cleanName(a.name)}${a.type ? ` (${cleanText(a.type, 20)})` : ""}`).join(", ")}`);
  }
  if (h.results.length) {
    out.push(`    matching results: ${h.results.slice(0, RESULTS_MAX).join("; ")}${h.results.length > RESULTS_MAX ? `; … ${h.results.length - RESULTS_MAX} more` : ""}`);
  }
  return out;
}

/** Reads one ECU's job list with detail; an agent older than 0.12.0 or an engine without detail rejects it, so ask again without. */
async function read(deps: FindJobsDeps, ecu: string): Promise<{ list: DescribeFileList; detail: boolean }> {
  try {
    return { list: await deps.client.describeFileJobs({ ecu, detail: true, code: true }), detail: true };
  } catch (e) {
    if (!(e instanceof BridgeError) || e.code !== "bad_request") throw e;
    return { list: await deps.client.describeFileJobs({ ecu, code: true }), detail: false };
  }
}

/**
 * Searches the jobs of each ECU for the terms (case-insensitive substrings). Every ECU name must
 * pass the policy's shape check before anything is sent; a refusal throws. A per-ECU error prints
 * in that ECU's place and the others still print.
 */
export async function findJobs(deps: FindJobsDeps, ecus: string[], terms: string[], allowedOnly: boolean): Promise<string> {
  for (const e of ecus) deps.policy.checkShape(e);
  const up = [...new Set(terms.map((t) => t.trim().toUpperCase()).filter((t) => t !== ""))];
  const out: string[] = [];
  for (const ecu of ecus) {
    if (out.length) out.push("");
    let r: { list: DescribeFileList; detail: boolean };
    try {
      r = await read(deps, ecu);
    } catch (e) {
      const b = toBridgeError(e);
      out.push(cleanName(ecu), `  ${errorText(b.code, b.message)}`);
      continue;
    }
    let hits = r.list.jobs.map((j) => hitFor(j, up, ecu, deps)).filter((h): h is Hit => h !== null);
    const matched = hits.length;
    if (allowedOnly) hits = hits.filter((h) => !h.refused);
    hits.sort((a, b) => b.score - a.score || (a.job.name < b.job.name ? -1 : a.job.name > b.job.name ? 1 : 0));
    const dropped = matched - hits.length;
    out.push(
      `${cleanName(r.list.ecu)}: ${matched} of ${r.list.jobs.length} jobs match ${up.map((t) => cleanText(t, 40)).join(", ")}` +
        `${allowedOnly ? ` (${dropped} refused hidden)` : ""} (${READ_FROM}).`,
    );
    if (!r.detail) out.push(`  ${NOT_SEARCHED}`);
    for (const h of hits.slice(0, JOBS_MAX)) out.push(...jobLines(h, r.detail));
    if (hits.length > JOBS_MAX) out.push(`  … ${hits.length - JOBS_MAX} more; add a term or narrow ecus`);
    if (hits.length) out.push(`  ediabas_describe ${cleanName(ecu)} job=<JOB> shows what a job sends.`);
  }
  return out.join("\n");
}
