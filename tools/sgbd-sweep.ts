#!/usr/bin/env node
/**
 * SGBD sweep: which jobs that the job policy allows send something other than a read?
 *
 *   node --import ./tools/ts-resolve.mjs tools/sgbd-sweep.ts <folder of .prg and .grp files> [--json <out.json>]
 *
 * The policy decides by name, and the agent's description screen by what the SGBD says about
 * the job. Neither sees the telegrams a job sends. This reads the SGBD files themselves (copied
 * from C:\EDIABAS\ECU in the VM, both *.prg/*.PRG and *.grp/*.GRP; no cable, no EDIABAS),
 * decodes each job's code and names the KWP2000/UDS service of every request it sends or holds.
 * A job is reported under the ECU name the bridge would be given: the SGBD itself, and every
 * group (.grp) that can resolve to it, since EDIABAS runs a group name as the variant it
 * identifies. Run it after a policy change or a new SGBD set, and put every `write` it reports
 * in `deny.ecuJobs` (the suggestion it prints lists the SGBD and its groups).
 *
 * BEST2 object files: the header is plain; offset 0x88 holds the job table's offset; the table
 * is an int32 count, then 0x44-byte entries (name, int32 code offset), every byte XOR 0xF7, as
 * is the code and the info section (JOBNAME:/JOBCOMMENT: strings). A job's code runs from its
 * offset to the next job's (or the table). Instructions are an opcode, a mode byte (two 4-bit
 * operand modes) and two operands whose sizes follow from their modes, as EdiabasLib's
 * EdiabasNet.GetOpArg reads them; register numbers are EdiabasLib's register table.
 *
 * What it cannot see, so a clean result is not a proof: jumps are not followed (the replay runs
 * the code in order), so a request chosen by branching, or built from a table, a result or the
 * job's arguments, may be traced inexactly. To make up for it a job's kind is the worst of what
 * it sends and of every request-shaped constant in its code; when the worst comes only from a
 * constant the finding says so (check it by hand). DS2 telegrams (older modules) are not
 * classified. `withoutTelegram` lists the allowed jobs where no request was found at all.
 * Node 24+ runs this file directly: erasable TypeScript only.
 */
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { PolicyGuard } from "../mac-mcp/src/policy.ts";
import { analyseJob, classifyService, SEVERITY, worstKind } from "../mac-mcp/src/sgbdCode.ts";
import type { SentTelegram, ServiceKind, Telegram } from "../mac-mcp/src/sgbdCode.ts";

export interface PrgJob {
  name: string;
  code: Buffer;
  comment: string | null;
}

const XOR = 0xf7;
const ENTRY = 0x44;

const unxor = (b: Buffer) => Buffer.from(b.map((v) => v ^ XOR));

/** The jobs of one SGBD file, with their code and description. Throws on anything else. */
export function parsePrg(buf: Buffer): { jobs: PrgJob[] } {
  if (buf.length < 0xa0 || buf.toString("latin1", 0, 15) !== "@EDIABAS OBJECT") {
    throw new Error("not an EDIABAS object file");
  }
  const tableOffset = buf.readInt32LE(0x88);
  if (tableOffset < 0xa0 || tableOffset + 4 > buf.length) throw new Error(`job table offset ${tableOffset} is outside the file`);
  const count = buf.readInt32LE(tableOffset);
  if (count < 0 || tableOffset + 4 + count * ENTRY > buf.length) throw new Error(`job count ${count} does not fit the file`);

  const entries: { name: string; start: number }[] = [];
  for (let i = 0; i < count; i++) {
    const e = unxor(buf.subarray(tableOffset + 4 + i * ENTRY, tableOffset + 4 + (i + 1) * ENTRY));
    const nul = e.indexOf(0);
    const name = e.toString("latin1", 0, nul < 0 || nul > 0x40 ? 0x40 : nul);
    const start = e.readInt32LE(0x40);
    if (!/^[A-Za-z0-9_]{1,64}$/.test(name) || start < 0xa0 || start >= tableOffset) {
      throw new Error(`job table entry ${i} is not a job (name '${name}', offset ${start})`);
    }
    entries.push({ name, start });
  }

  const starts = [...new Set(entries.map((e) => e.start))].sort((a, b) => a - b);
  const info = unxor(buf.subarray(tableOffset + 4 + count * ENTRY)).toString("latin1");
  const comments = readComments(info);

  return {
    jobs: entries.map(({ name, start }) => {
      const end = starts.find((s) => s > start) ?? tableOffset;
      return { name, code: unxor(buf.subarray(start, end)), comment: comments.get(name.toUpperCase()) ?? null };
    }),
  };
}

/** JOBNAME:X followed by its JOBCOMMENT: lines (one item per line; several are joined with " / "). */
function readComments(info: string): Map<string, string> {
  const out = new Map<string, string>();
  let job: string | null = null;
  for (const s of info.split(/[\0\r\n]/)) {
    if (s.startsWith("JOBNAME:")) {
      job = s.slice(8).toUpperCase();
    } else if (s.startsWith("JOBCOMMENT:") && job !== null) {
      const prev = out.get(job);
      out.set(job, prev === undefined ? s.slice(11) : `${prev} / ${s.slice(11)}`);
    }
  }
  return out;
}


/** The requests at each send (see analyseJob). */
export function traceSends(code: Buffer): { sent: SentTelegram[]; unresolved: number } {
  const a = analyseJob(code);
  return { sent: a.sent, unresolved: a.unresolved };
}

/** Every request-shaped immediate string in the code (see analyseJob). */
export function findTelegrams(code: Buffer): Telegram[] {
  return analyseJob(code).constants;
}

// ---- groups ----

const NAME_TOKEN = /[A-Za-z0-9_]{2,64}/g;

/**
 * For each SGBD (upper case), the group files (upper case, without extension) that can resolve
 * to it: its group in T_GRTB's ZuordnungsTabelle (rows `ADR ---- VARDIAG`, SGBD, GRUPPE), the
 * address group d_00<ADR> for each address it sits at, and any group file whose own tables name
 * it. Ers on the side of more groups.
 */
export function groupsBySgbd(folder: string): Map<string, Set<string>> {
  const files = readdirSync(folder);
  const groups = new Map(files.filter((f) => /\.grp$/i.test(f)).map((f) => [basename(f, f.slice(-4)).toUpperCase(), f]));
  const out = new Map<string, Set<string>>();
  const add = (sgbd: string, group: string) => {
    if (!groups.has(group)) return;
    const set = out.get(sgbd) ?? new Set<string>();
    set.add(group);
    out.set(sgbd, set);
  };
  const grtb = files.find((f) => /^t_grtb\.prg$/i.test(f));
  if (grtb) {
    const text = unxor(readFileSync(join(folder, grtb))).toString("latin1");
    for (const m of text.matchAll(/([0-9A-F]{2}) ---- [0-9A-F]{4}\0([^\0]+)\0([^\0]+)\0/g)) {
      const sgbd = m[2]!.toUpperCase();
      add(sgbd, m[3]!.toUpperCase());
      add(sgbd, `D_00${m[1]!}`);
    }
  }
  for (const [group, f] of groups) {
    const text = unxor(readFileSync(join(folder, f))).toString("latin1");
    for (const m of text.matchAll(NAME_TOKEN)) add(m[0].toUpperCase(), group);
  }
  // A group's tables also name groups and other words; only SGBD names are looked up later.
  return out;
}

// ---- the sweep ----

export interface Finding {
  /** The name the bridge would be given: the SGBD, or a group that can resolve to it. */
  ecu: string;
  /** The SGBD whose code runs (the same as `ecu` unless `ecu` is a group). */
  sgbd: string;
  job: string;
  rule: string;
  /** The worst kind among the requests it sends and the request-shaped constants in its code. */
  kind: ServiceKind;
  /** True when a request of that kind was seen at a send, exactly; false: check by hand. */
  confirmed: boolean;
  comment: string | null;
  sent: SentTelegram[];
  constants: Telegram[];
  unresolved: number;
}

export interface SweepReport {
  files: number;
  groups: number;
  allowedJobs: number;
  findings: Finding[];
  withoutTelegram: { ecu: string; job: string; rule: string }[];
  /** Allowed jobs that send something the replay could not follow and hold no request constant: check by hand. */
  unresolvedOnly: { ecu: string; job: string; rule: string; unresolved: number }[];
  unreadable: { file: string; reason: string }[];
}


export function sweepFolder(folder: string, guard: PolicyGuard): SweepReport {
  const groups = groupsBySgbd(folder);
  const report: SweepReport = { files: 0, groups: new Set([...groups.values()].flatMap((s) => [...s])).size, allowedJobs: 0, findings: [], withoutTelegram: [], unresolvedOnly: [], unreadable: [] };
  const files = readdirSync(folder)
    .filter((f) => /\.prg$/i.test(f))
    .sort();
  for (const file of files) {
    let jobs: PrgJob[];
    try {
      jobs = parsePrg(readFileSync(join(folder, file))).jobs;
    } catch (e) {
      report.unreadable.push({ file, reason: e instanceof Error ? e.message : String(e) });
      continue;
    }
    report.files++;
    const sgbd = basename(file, file.slice(-4)).toUpperCase();
    const names = [sgbd, ...[...(groups.get(sgbd) ?? [])].sort()];
    for (const j of jobs) {
      const job = j.name.toUpperCase();
      const verdicts = names.map((ecu) => ({ ecu, v: guard.evaluate({ ecu, job: j.name }) })).filter((x) => x.v.allowed);
      if (verdicts.length === 0) continue;
      if (verdicts[0]!.ecu === sgbd) report.allowedJobs++;
      const a = analyseJob(j.code);
      const kind = worstKind([...a.sent, ...a.constants]);
      if (kind === null) {
        if (verdicts[0]!.ecu !== sgbd) continue;
        if (a.unresolved > 0) report.unresolvedOnly.push({ ecu: sgbd, job, rule: verdicts[0]!.v.rule, unresolved: a.unresolved });
        else report.withoutTelegram.push({ ecu: sgbd, job, rule: verdicts[0]!.v.rule });
        continue;
      }
      if (kind === "read") continue;
      const confirmed = a.sent.some((t) => t.kind === kind && t.exact);
      for (const { ecu, v } of verdicts) {
        report.findings.push({ ecu, sgbd, job, rule: v.rule, kind, confirmed, comment: j.comment, sent: a.sent, constants: a.constants, unresolved: a.unresolved });
      }
    }
  }
  return report;
}

function printReport(r: SweepReport): void {
  console.log(`${r.files} SGBD files, ${r.groups} group files that resolve to them, ${r.allowedJobs} policy-allowed jobs.`);
  for (const kind of SEVERITY.filter((k) => k !== "read")) {
    const list = r.findings.filter((f) => f.kind === kind);
    console.log(`\n## ${kind}: ${list.length} job(s)`);
    for (const f of list) {
      const via = f.ecu === f.sgbd ? "" : ` (group, runs ${f.sgbd})`;
      const check = f.confirmed ? "" : " NOT CONFIRMED AT A SEND: check by hand";
      const sends = f.sent.map((t) => `${t.hex} (${t.name})`).join("; ") || "(none traced)";
      console.log(`- ${f.ecu}${via} ${f.job} [${f.rule}]${check} "${f.comment ?? "(no description)"}"\n    sends: ${sends}`);
      if (!f.confirmed) console.log(`    constants: ${f.constants.map((t) => `${t.hex} (${t.name})`).join("; ")}`);
    }
  }
  const writes = r.findings.filter((f) => f.kind === "write");
  if (writes.length > 0) {
    const map: Record<string, string[]> = {};
    for (const f of writes) map[f.ecu] = [...new Set([...(map[f.ecu] ?? []), f.job])].sort();
    console.log(`\nSuggested deny.ecuJobs entries (check the unconfirmed ones first):\n${JSON.stringify(map, null, 1)}`);
  }
  console.log(`\n${r.unresolvedOnly.length} allowed job(s) send requests the replay could not follow and hold no request constant: check by hand (see --json).`);
  console.log(`${r.withoutTelegram.length} allowed job(s) send nothing the sweep can see (interface, info and DS2 jobs; see --json).`);
  for (const u of r.unreadable) console.log(`unreadable: ${u.file}: ${u.reason}`);
}

if (import.meta.main) {
  const [folder, flag, out] = process.argv.slice(2);
  if (!folder || (flag !== undefined && (flag !== "--json" || !out))) {
    console.error("usage: node --import ./tools/ts-resolve.mjs tools/sgbd-sweep.ts <folder of .prg and .grp files> [--json <out.json>]");
    process.exit(2);
  }
  const guard = PolicyGuard.load();
  if (guard.error) {
    console.error(`policy: ${guard.error}`);
    process.exit(1);
  }
  const report = sweepFolder(folder, guard);
  printReport(report);
  if (out) writeFileSync(out, JSON.stringify(report, null, 1) + "\n");
}
export { analyseJob, classifyService };
