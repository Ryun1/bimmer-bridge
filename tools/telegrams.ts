#!/usr/bin/env node
/**
 * Telegrams (M2): compare EDIABAS's IFH trace from the VM with a libkline recording of the same
 * read, compare one recording with another call by call, measure echo, reply and gap times, and
 * split a recording into one file per session. Talks to nothing; only split writes, and only new
 * files.
 *
 *   node tools/telegrams.ts compare ~/m2/b-ifh.trc ~/m2/b/kline-….jsonl… [--at N]
 *
 * Several recordings (one run's, in order: their names sort by time) are joined into one. IFH.trc
 * keeps earlier sessions, so compare starts at the trace exchange whose request is the recording's
 * first and from which the most exchanges match (or at exchange N with --at), and lists the
 * other candidates.
 *   node tools/telegrams.ts recordings ~/m2/d/first/*.jsonl --with ~/m2/d/second/*.jsonl [--requests] [--labels a,b]
 *
 * recordings pairs the two sides' sessions in order, and their calls (every event but open and
 * close, without its time) in order. Each side's files are parsed one by one and their sessions
 * joined in the order given. It exits 0 only when both sides have as many sessions, at least one
 * call was compared, every call is the same and so is everything it returned, and each session
 * reached its close on both sides or on neither (said in one line); 1 when they are not the same,
 * or nothing was compared; 2 on a usage error (the same file on both sides is one: a recording is
 * never compared with itself) or a file it cannot read or parse. The open event's fields are not
 * compared.
 * --requests drops receives and DSR reads from both sides first: what is left is what the engine
 * did to the line and what it sent.
 * Recording formats: in a session pair where exactly one side's open has v 3 or more (format 3
 * writes the concept in force on every send), a send is compared by its bytes alone, its
 * concept left out on both sides, and one line after the counts says so with each side's formats.
 * Between two format 3 sessions the concept is part of the send; between older ones nothing changes.
 *   node tools/telegrams.ts timing ~/m2/b/*.jsonl
 *
 * timing's tenth column is the gap from the last receive before a send to that send. The last two
 * read the recorder's diagnostics (device recordings from 2026-12-11; "-" in older ones): from the
 * file's first send to the first read() that returned bytes, and the queue counts its first
 * receive recorded (unsent at its start; unread and unsent when it ran out of time). A file whose
 * sessions cannot be read is an error on stderr, and exit 1 (the other rows still print): an event
 * before its first open or after a close, a send or recv whose hex is not whole bytes, an op with
 * a space, a line that is not an event, or a file that cannot be read.
 *   node tools/telegrams.ts split ~/m2/b/kline-….jsonl… --out DIR
 *
 * split writes each input's sessions (a session starts at each "open" event) to
 * DIR/<stem>-s<N>.jsonl, N from 1, even a file with one session, and prints `<file>: N sessions`
 * per input. An empty input has no session and writes nothing; one with no open is one session.
 * It never changes an input and never overwrites a file: if any output exists, two inputs share
 * a stem, or an input cannot be read, it writes nothing and exits 1.
 *
 * Every command reads only regular files: a folder, FIFO, socket or device given as a trace or a
 * recording is named on stderr and exits 2 (telegrams-lib.ts readRegularFile).
 *
 * Telegrams are compared without checksums (the trace's INPUT has none) and without the
 * K-line echo (the recording has it). Recordings and traces stay local under ~/m2/: a
 * C_FA_LESEN reply holds the VIN.
 */
import { existsSync, mkdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, extname, join } from "node:path";
import { startScript } from "./entry-mode.ts";
import { bestStart, compareExchanges, compareSessions, formatCrossings, gapStats, startCandidates, hex, NotARegularFile, parseIfhTrace, parseRecording, parseSessions, readRegularFile, recordingLines, splitSessions, timing, type Exchange, type RecSession, type Stats } from "./telegrams-lib.ts";

const USAGE = "usage: telegrams.ts compare IFH.trc RECORDING.jsonl… [--at N] | telegrams.ts recordings A.jsonl… --with B.jsonl… [--requests] [--labels a,b] | telegrams.ts timing RECORDING.jsonl… | telegrams.ts split RECORDING.jsonl… --out DIR";

function side(name: string, x: Exchange | null): string[] {
  if (!x) return [`  ${name}: (none: this side ended)`];
  const out = [`  ${name} request:  ${hex(x.request)}`, `  ${name} response: ${hex(x.response)}`];
  if (x.error) out.push(`  ${name} error:    ${x.error}`);
  return out;
}

function compare(tracePath: string, recordingPaths: string[], at: number | null): number {
  let vm: Exchange[];
  let recs: ReturnType<typeof parseRecording>[];
  try {
    vm = parseIfhTrace(readRegularFile(tracePath, "latin1"));
    recs = recordingPaths.map((p) => parseRecording(readRegularFile(p, "utf8")));
  } catch (e) {
    if (!(e instanceof NotARegularFile)) throw e;
    console.error(`telegrams: ${e.path}: ${e.message}`);
    return 2;
  }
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
  console.log(["recording", "latency", "echoes", "echo ms min/median/max", "replies", "reply ms min/median/max", "short reads", "empty receives", "refused", "gap ms min/median/max", "first read ms", "first receive's queues"].join("\t"));
  let code = 0;
  for (const p of paths) {
    let row: (string | number)[];
    try {
      const text = readRegularFile(p, "utf8");
      const r = parseRecording(text);
      const t = timing(r.exchanges);
      const first = r.first;
      row = [basename(p), r.latency ?? "-", t.echo.n, ms(t.echo), t.reply.n, ms(t.reply), r.shortReads, r.emptyReceives, r.refused, ms(gapStats(parseSessions(text))), first.readUs === null ? "-" : (first.readUs / 1000).toFixed(1), first.queues ?? "-"];
    } catch (e) {
      // A file that cannot be read whole is an error, never a row of dashes; one that is not a
      // regular file is exit 2.
      console.error(`telegrams: ${p}: ${e instanceof Error ? e.message : String(e)}`);
      code = e instanceof NotARegularFile ? 2 : Math.max(code, 1);
      continue;
    }
    console.log(row.join("\t"));
  }
  return code;
}

/** The recordings command line: A… --with B… [--requests] [--labels a,b] (two different names), in any order; null on a usage error. */
function parseRecordingsArgs(args: string[]): { a: string[]; b: string[]; requestsOnly: boolean; labels: [string, string] } | null {
  const a: string[] = [];
  const b: string[] = [];
  let withSeen = false;
  let requestsOnly = false;
  let labels: [string, string] | null = null;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--with") {
      if (withSeen) return null;
      withSeen = true;
    } else if (arg === "--requests") {
      requestsOnly = true;
    } else if (arg === "--labels") {
      const names = args[i + 1]?.split(",");
      if (labels !== null || names === undefined || names.length !== 2 || names.some((n) => n === "" || n.startsWith("--")) || names[0] === names[1]) return null;
      labels = [names[0]!, names[1]!];
      i++;
    } else if (arg.startsWith("--")) {
      return null;
    } else {
      (withSeen ? b : a).push(arg);
    }
  }
  if (!withSeen || a.length === 0 || b.length === 0) return null;
  return { a, b, requestsOnly, labels: labels ?? ["a", "b"] };
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
/** What a call returned, readable when it returned nothing. */
const returned = (data: string) => (data === "" ? "(nothing)" : data.startsWith(" ") ? `(nothing)${data}` : data);
const MAX_DATA_DIFFERENCES = 20;

/** Exit 0 when the two sides are the same, 1 when not (or nothing was compared), 2 when a file cannot be read or parsed. */
function recordings(aPaths: string[], bPaths: string[], requestsOnly: boolean, [la, lb]: [string, string]): number {
  // A recording compared with itself is never a pass: the same file on both sides, through any
  // spelling, symbolic link or hard link (one device and inode), is a usage error. A file that
  // cannot be stat'ed is left to the read below.
  const fileId = (p: string) => {
    try {
      const st = statSync(p);
      return `${st.dev}:${st.ino}`;
    } catch {
      return null;
    }
  };
  const aIds = new Map<string, string>();
  for (const p of aPaths) {
    const id = fileId(p);
    if (id !== null) aIds.set(id, p);
  }
  for (const p of bPaths) {
    const id = fileId(p);
    const twin = id === null ? undefined : aIds.get(id);
    if (twin !== undefined) {
      console.error(`telegrams: ${p} is on both sides (as ${twin}): a recording is never compared with itself`);
      return 2;
    }
  }
  const read = (paths: string[]): RecSession[] | null => {
    const out: RecSession[] = [];
    for (const p of paths) {
      try {
        out.push(...parseSessions(readRegularFile(p, "utf8")));
      } catch (e) {
        console.error(`telegrams: ${p}: ${e instanceof Error ? e.message : String(e)}`);
        return null;
      }
    }
    return out;
  };
  const a = read(aPaths);
  const b = a === null ? null : read(bPaths);
  if (a === null || b === null) return 2;

  const count = (label: string, s: RecSession[]) => `${label}: ${plural(s.length, "session", "sessions")}, ${plural(s.reduce((n, x) => n + x.calls.length, 0), "call", "calls")}`;
  console.log(`${count(la, a)}; ${count(lb, b)}.`);
  const cross = formatCrossings(a, b);
  if (cross.crossed > 0) {
    const formats = (side: RecSession[]) => {
      const vs = [...new Set(side.map((x) => x.version))].sort((x, y) => x - y);
      return vs.length === 1 ? `format ${vs[0]}` : `formats ${vs.slice(0, -1).join(", ")} and ${vs.at(-1)}`;
    };
    const which = `Recording formats differ (${la}: ${formats(a)}, ${lb}: ${formats(b)})`;
    const what = "each send is compared by its bytes alone, without the concept recorded since format 3.";
    console.log(cross.crossed === cross.pairs ? `${which}: ${what}` : `${which} in ${cross.crossed} of ${cross.pairs} session pairs: in those, ${what}`);
  }
  const r = compareSessions(a, b, { requestsOnly });
  if (r.same) {
    console.log(requestsOnly ? `All ${r.callsCompared} line changes and sends are the same; receives and what they returned were not compared.` : `All ${r.callsCompared} calls are the same, and so is everything they returned.`);
    if (r.unclosedOnBoth > 0) console.log(`${r.unclosedOnBoth === 1 ? "1 session ended without its" : `${r.unclosedOnBoth} sessions ended without their`} close on both sides: both recordings are incomplete.`);
    return 0;
  }
  if (r.dataDifferences.length > 0) {
    const n = r.dataDifferences.length;
    console.log(`${n === 1 ? "1 call is" : `${n} calls are`} the same call but returned something else:`);
    for (const d of r.dataDifferences.slice(0, MAX_DATA_DIFFERENCES)) {
      console.log(`  session ${d.session}, call ${d.index}: ${d.call}`);
      console.log(`    ${la}: ${returned(d.a)}`);
      console.log(`    ${lb}: ${returned(d.b)}`);
    }
    if (n > MAX_DATA_DIFFERENCES) console.log(`  … and ${n - MAX_DATA_DIFFERENCES} more.`);
  }
  const c = r.firstCloseDifference;
  if (c !== null) {
    const [closed, open] = c.a ? [la, lb] : [lb, la];
    console.log(`Session ${c.session} reached its close on ${closed} but not on ${open}.`);
  }
  const d = r.firstCallDifference;
  if (d !== null) {
    console.log(`The calls differ at session ${d.session}, call ${d.index}:`);
    console.log(`  ${la}: ${d.a ?? "(none: this side has no call here)"}`);
    console.log(`  ${lb}: ${d.b ?? "(none: this side has no call here)"}`);
  } else if (r.sessions.a !== r.sessions.b) {
    console.log(`The sides have different numbers of sessions: ${la} ${r.sessions.a}, ${lb} ${r.sessions.b}.`);
  } else if (r.callsCompared === 0 && c === null) {
    const what = requestsOnly ? "a line change or send" : "a call";
    console.log(`Nothing was compared: ${r.sessions.a === 0 ? "neither side has a session" : `no session has ${what}`}.`);
  }
  return 1;
}

function split(paths: string[], outDir: string): number {
  const plan: { path: string; stem: string; sessions: string[][] }[] = [];
  for (const p of paths) {
    let text: string;
    try {
      text = readRegularFile(p, "utf8");
    } catch (e) {
      console.error(`telegrams: ${p}: ${e instanceof Error ? e.message : String(e)}: nothing written`);
      return e instanceof NotARegularFile ? 2 : 1;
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
  if (cmd === "recordings") {
    const o = parseRecordingsArgs(rest);
    if (o !== null) return recordings(o.a, o.b, o.requestsOnly, o.labels);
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

// On a Node too old to tell whether this is the script, it refuses, exit 1 (ruling P6-R4).
startScript(import.meta, "telegrams.ts", async (argv) => main(argv));
