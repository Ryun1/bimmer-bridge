#!/usr/bin/env node
/**
 * Telegrams (M2): compare EDIABAS's IFH trace from the VM with a libkline recording of the same
 * read, and measure echo and reply times. Reads files only; talks to nothing.
 *
 *   node dev/telegrams.ts compare ~/m2/b-ifh.trc ~/m2/b/kline-….jsonl… [--at N]
 *
 * Several recordings (one run's, in order: their names sort by time) are joined into one. IFH.trc
 * keeps earlier sessions, so compare starts at the trace exchange whose request is the recording's
 * first and from which the most exchanges match (or at exchange N with --at), and lists the
 * other candidates.
 *   node dev/telegrams.ts timing ~/m2/b/*.jsonl
 *
 * Telegrams are compared without checksums (the trace's INPUT has none) and without the
 * K-line echo (the recording has it). Recordings and traces stay local under ~/m2/: a
 * C_FA_LESEN reply holds the VIN.
 */
import { readFileSync } from "node:fs";
import { basename } from "node:path";
import { bestStart, compareExchanges, startCandidates, hex, parseIfhTrace, parseRecording, timing, type Exchange, type Stats } from "./telegrams-lib.ts";

const USAGE = "usage: telegrams.ts compare IFH.trc RECORDING.jsonl… [--at N] | telegrams.ts timing RECORDING.jsonl…";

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

function main(argv: string[]): number {
  const [cmd, ...rest] = argv;
  if (cmd === "compare") {
    const i = rest.indexOf("--at");
    const at = i >= 0 && /^\d+$/.test(rest[i + 1] ?? "") ? Number(rest[i + 1]) : null;
    const files = i >= 0 ? [...rest.slice(0, i), ...rest.slice(i + 2)] : rest;
    if ((i < 0 || at !== null) && files.length >= 2) return compare(files[0]!, files.slice(1), at);
  }
  if (cmd === "timing" && rest.length >= 1) return timingTable(rest);
  console.error(USAGE);
  return 2;
}

process.exitCode = main(process.argv.slice(2));
