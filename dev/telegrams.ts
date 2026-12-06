#!/usr/bin/env node
/**
 * Telegrams (M2): compare EDIABAS's IFH trace from the VM with a libkline recording of the same
 * read, measure echo and reply times, and split a recording into one file per session. Talks to
 * nothing; only split writes, and only new files.
 *
 *   node dev/telegrams.ts compare ~/m2/b-ifh.trc ~/m2/b/kline-….jsonl… [--at N]
 *
 * Several recordings (one run's, in order: their names sort by time) are joined into one. IFH.trc
 * keeps earlier sessions, so compare starts at the trace exchange whose request is the recording's
 * first and from which the most exchanges match (or at exchange N with --at), and lists the
 * other candidates.
 *   node dev/telegrams.ts timing ~/m2/b/*.jsonl
 *   node dev/telegrams.ts split ~/m2/b/kline-….jsonl… --out DIR
 *
 * split writes each input's sessions (a session starts at each "open" event) to
 * DIR/<stem>-s<N>.jsonl, N from 1, even a file with one session, and prints `<file>: N sessions`
 * per input. An empty input has no session and writes nothing; one with no open is one session.
 * It never changes an input and never overwrites a file: if any output exists, two inputs share
 * a stem, or an input cannot be read, it writes nothing and exits 1.
 *
 * Telegrams are compared without checksums (the trace's INPUT has none) and without the
 * K-line echo (the recording has it). Recordings and traces stay local under ~/m2/: a
 * C_FA_LESEN reply holds the VIN.
 */
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, extname, join } from "node:path";
import { bestStart, compareExchanges, startCandidates, hex, parseIfhTrace, parseRecording, recordingLines, splitSessions, timing, type Exchange, type Stats } from "./telegrams-lib.ts";

const USAGE = "usage: telegrams.ts compare IFH.trc RECORDING.jsonl… [--at N] | telegrams.ts timing RECORDING.jsonl… | telegrams.ts split RECORDING.jsonl… --out DIR";

function side(name: string, x: Exchange | null): string[] {
  if (!x) return [`  ${name}: (none: this side ended)`];
  const out = [`  ${name} request:  ${hex(x.request)}`, `  ${name} response: ${hex(x.response)}`];
  if (x.error) out.push(`  ${name} error:    ${x.error}`);
  return out;
}

function compare(tracePath: string, recordingPaths: string[], at: number | null): number {
  const vm = parseIfhTrace(readFileSync(tracePath, "latin1"));
  const recs = recordingPaths.map((p) => parseRecording(readFileSync(p, "utf8")));
  const exchanges = recs.flatMap((r) => r.exchanges);
  const latencies = [...new Set(recs.map((r) => r.latency ?? "not recorded"))].join(", ");
  const files = recordingPaths.length === 1 ? "recording" : `${recordingPaths.length} recordings`;
  console.log(`VM trace: ${vm.length} SENDECUTEL exchanges; ${files}: ${exchanges.length} sends (latency ${latencies}).`);
  const candidates = startCandidates(vm, exchanges);
  const start = at ?? bestStart(vm, exchanges) ?? 0;
  if (at === null && candidates.length === 0) console.log("The recording's first request is not in the trace: comparing from exchange 0.");
  else console.log(`Starting at trace exchange ${start}${at === null ? " (the most exchanges match from there)" : " (--at)"}; candidates: ${candidates.join(", ") || "none"}.`);
  const r = compareExchanges(vm, exchanges, start);
  if (!r.firstDivergence) {
    console.log(`All ${r.matched} exchanges match (checksums and echoes aside).`);
    return 0;
  }
  console.log(`${r.matched} exchanges match, then they diverge at exchange ${r.firstDivergence.index}:`);
  for (const l of [...side("VM    ", r.firstDivergence.vm), ...side("native", r.firstDivergence.native)]) console.log(l);
  return 1;
}

const ms = (s: Stats) => (s.n === 0 ? "-" : `${s.minMs.toFixed(1)} / ${s.medianMs.toFixed(1)} / ${s.maxMs.toFixed(1)}`);

function timingTable(paths: string[]): number {
  console.log(["recording", "latency", "echoes", "echo ms min/median/max", "replies", "reply ms min/median/max", "short reads", "empty receives", "refused"].join("\t"));
  for (const p of paths) {
    const r = parseRecording(readFileSync(p, "utf8"));
    const t = timing(r.exchanges);
    console.log([basename(p), r.latency ?? "-", t.echo.n, ms(t.echo), t.reply.n, ms(t.reply), r.shortReads, r.emptyReceives, r.refused].join("\t"));
  }
  return 0;
}

function split(paths: string[], outDir: string): number {
  const plan: { path: string; stem: string; sessions: string[][] }[] = [];
  for (const p of paths) {
    let text: string;
    try {
      text = readFileSync(p, "utf8");
    } catch (e) {
      console.error(`telegrams: ${p}: ${e instanceof Error ? e.message : String(e)}: nothing written`);
      return 1;
    }
    plan.push({ path: p, stem: basename(p, extname(p)), sessions: splitSessions(recordingLines(text)) });
  }
  // Every refusal before the first write: a run either writes all its files or none.
  const stems = new Map<string, string>();
  for (const { path, stem } of plan) {
    const other = stems.get(stem.toLowerCase());
    if (other !== undefined) {
      console.error(`telegrams: ${other} and ${path} would both write ${stem}-s<N>.jsonl: nothing written`);
      return 1;
    }
    stems.set(stem.toLowerCase(), path);
  }
  const target = (stem: string, n: number) => join(outDir, `${stem}-s${n}.jsonl`);
  for (const { stem, sessions } of plan) {
    for (let n = 1; n <= sessions.length; n++) {
      if (existsSync(target(stem, n))) {
        console.error(`telegrams: ${target(stem, n)} exists: nothing written`);
        return 1;
      }
    }
  }
  // A write that fails (--out a file, no room, a name the volume folds into another's) removes
  // what this run wrote, as m2-corpus does, and is one line on stderr: all files or none.
  const written: string[] = [];
  const counts: string[] = [];
  try {
    mkdirSync(outDir, { recursive: true });
    for (const { path, stem, sessions } of plan) {
      sessions.forEach((lines, i) => {
        const p = target(stem, i + 1);
        try {
          writeFileSync(p, lines.join("\n") + "\n", { flag: "wx" });
        } catch (e) {
          // Created and then not written whole: ours to remove. EEXIST: not ours.
          if ((e as NodeJS.ErrnoException).code !== "EEXIST" && existsSync(p)) written.push(p);
          throw e;
        }
        written.push(p);
      });
      counts.push(`${path}: ${sessions.length} sessions`);
    }
  } catch (e) {
    const left = written.filter((p) => {
      try {
        rmSync(p);
        return false;
      } catch {
        return true;
      }
    });
    const message = e instanceof Error ? e.message : String(e);
    console.error(`telegrams: ${message}: ${left.length === 0 ? "nothing written" : `${left.length} files left: ${left.join(", ")}`}`);
    return 1;
  }
  for (const line of counts) console.log(line);
  return 0;
}

export function main(argv: string[]): number {
  const [cmd, ...rest] = argv;
  if (cmd === "compare") {
    const i = rest.indexOf("--at");
    const at = i >= 0 && /^\d+$/.test(rest[i + 1] ?? "") ? Number(rest[i + 1]) : null;
    const files = i >= 0 ? [...rest.slice(0, i), ...rest.slice(i + 2)] : rest;
    if ((i < 0 || at !== null) && files.length >= 2) return compare(files[0]!, files.slice(1), at);
  }
  if (cmd === "timing" && rest.length >= 1) return timingTable(rest);
  if (cmd === "split") {
    const i = rest.indexOf("--out");
    const files = i >= 0 ? [...rest.slice(0, i), ...rest.slice(i + 2)] : [];
    const out = rest[i + 1];
    if (i >= 0 && out !== undefined && !out.startsWith("--") && files.length >= 1 && !files.includes("--out")) return split(files, out);
  }
  console.error(USAGE);
  return 2;
}

if (import.meta.main) process.exitCode = main(process.argv.slice(2));
