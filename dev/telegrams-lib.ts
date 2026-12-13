/**
 * Telegrams from EDIABAS's IFH trace (the VM, IfhTrace = 3) and from libkline's recordings (the
 * native engine), compared as telegrams, and the echo and reply times a recording shows.
 * The CLI is telegrams.ts.
 *
 * IFH trace (C:\EDIABAS\TRACE\ifh.trc): CRLF lines like `_STD     [   16] SENDECUTEL` (a call),
 * `_STD     [   16]  INPUT: 82 12 F1 1A 80 ` (its input; no checksum), `…  ERROR: IFH_0003` or
 * `ERROR: NO ERROR`, then `…  OUTPUT: --` (no reply) or the reply's bytes. Driver lines
 * (`   I -> D:`, `   D -> I:`) are indented one more. A value that wraps continues on lines with
 * no `[n]`. Tab-indented `#@n;…#` lines are markers and are skipped.
 *
 * Recording (kline/src/recording.zig): JSON lines `{"t_us","op",…}`; a `send` starts an
 * exchange, the K-line echoes it back (the first bytes received after it), and what follows up
 * to the next send is the reply. A device recording's `recv` may carry diagnostics (`reads`,
 * `reads_dropped`, `outq_start`, `inq_end`, `outq_end`; recording.zig, "Diagnostics"): they are
 * never part of a call, and `firstExchange` reads them.
 *
 * Recordings against recordings (parseSessions, compareSessions): every event but open and close
 * is a cable call, written as text without its time, so two engines doing the same thing on the
 * line give the same texts.
 */

import { closeSync, constants, fstatSync, openSync, readFileSync, statSync, type Stats as FileStats } from "node:fs";

/** A path the tools read that is not a regular file; its CLI says so with the path, exit 2. */
export class NotARegularFile extends Error {
  readonly path: string;
  constructor(path: string, st: FileStats) {
    const what = st.isDirectory() ? "a folder" : st.isFIFO() ? "a FIFO" : st.isSocket() ? "a socket" : st.isCharacterDevice() || st.isBlockDevice() ? "a device" : "something else";
    super(`not a regular file (${what})`);
    this.path = path;
  }
}

/**
 * The text of path, which must be a regular file (a link to one is read): a folder, FIFO, socket
 * or device throws NotARegularFile. It is checked before it is opened, so a device is never
 * opened and a FIFO never waits for a writer, and again on the descriptor, opened without
 * blocking, for a path swapped in between.
 */
export function readRegularFile(path: string, encoding: BufferEncoding): string {
  const before = statSync(path);
  if (!before.isFile()) throw new NotARegularFile(path, before);
  const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) throw new NotARegularFile(path, st);
    return readFileSync(fd, encoding);
  } finally {
    closeSync(fd);
  }
}

export interface Exchange {
  request: number[];
  response: number[] | null;
  error: string | null;
  /** Recording only: the send's time (µs since open). */
  tUs?: number;
  /**
   * Recording only: from the send to the end of its echo. Not comparable across recording
   * formats: from format 3 libkline stamps `send` before the write, so this includes the paced
   * write itself (inter-byte time times the frame's length); format 2 stamped it after the write.
   */
  echoUs?: number;
  /** Recording only: from the end of the echo to the first reply byte. */
  replyUs?: number;
}

export interface Stats {
  n: number;
  minMs: number;
  medianMs: number;
  maxMs: number;
}

const ENTRY = /^\S+\s+\[\s*\d+\]( +)(.*)$/;
const CONTINUATION = /^\S+\s+((?:[0-9A-Fa-f]{2}\s*)+)$/;

function hexBytes(text: string): number[] {
  const t = text.trim();
  if (t === "" || t === "--") return [];
  return t.split(/\s+/).map((b) => {
    if (!/^[0-9A-Fa-f]{2}$/.test(b)) throw new Error(`not a hex byte: ${b}`);
    return Number.parseInt(b, 16);
  });
}

/** One exchange per SENDECUTEL block, in trace order. */
export function parseIfhTrace(text: string): Exchange[] {
  const out: Exchange[] = [];
  let current: { request: number[]; output: number[] | null; error: string | null } | null = null;
  // Which field a continuation line extends.
  let field: "input" | "output" | "other" = "other";
  const flush = () => {
    if (current) out.push({ request: current.request, response: current.output && current.output.length ? current.output : null, error: current.error });
    current = null;
  };

  for (const raw of text.split(/\r?\n/)) {
    if (raw.trim() === "" || /^\t+#@/.test(raw)) continue;
    const m = ENTRY.exec(raw);
    if (!m) {
      const c = CONTINUATION.exec(raw);
      if (c && current) {
        if (field === "input") current.request.push(...hexBytes(c[1]!));
        else if (field === "output" && current.output) current.output.push(...hexBytes(c[1]!));
      }
      continue;
    }
    const indent = m[1]!.length;
    const body = m[2]!.trimEnd();
    if (indent === 1) {
      // A call. Only SENDECUTEL is a telegram exchange.
      flush();
      field = "other";
      if (body === "SENDECUTEL") current = { request: [], output: null, error: null };
      continue;
    }
    if (!current || indent !== 2) {
      field = "other";
      continue;
    }
    const [key, ...rest] = body.split(":");
    const value = rest.join(":").trim();
    if (key === "INPUT") {
      current.request.push(...hexBytes(value));
      field = "input";
    } else if (key === "OUTPUT") {
      current.output = value === "--" ? null : hexBytes(value);
      field = "output";
    } else if (key === "ERROR") {
      current.error = value === "NO ERROR" ? null : value;
      field = "other";
    } else {
      field = "other";
    }
  }
  flush();
  return out;
}

interface RecEvent {
  t_us: number;
  op: string;
  hex?: string;
  reason?: string;
  latency?: string;
  /** Diagnostics (device recordings from 2026-12-11): each read()'s [t_us, bytes]. */
  reads?: unknown;
  outq_start?: unknown;
  inq_end?: unknown;
  outq_end?: unknown;
}

/** What the diagnostics say about a recording's first exchange (its first send). */
export interface FirstExchange {
  /** From the send to the first read() that returned bytes, in µs; null when no recv after it has `reads` with an entry. */
  readUs: number | null;
  /** The queue counts its first receive recorded, as text (`unsent 6 at start; unread 0, unsent 0 at end`, `?` for a query that failed); null when it has none. */
  queues: string | null;
}

function fromHex(hex: string): number[] {
  const out: number[] = [];
  for (let i = 0; i + 1 < hex.length; i += 2) out.push(Number.parseInt(hex.slice(i, i + 2), 16));
  return out;
}

function startsWith(a: number[], prefix: number[]): boolean {
  return prefix.length <= a.length && prefix.every((b, i) => a[i] === b);
}

/**
 * The exchanges in a recording, with echo and reply times; plus its latency, short reads (a failed
 * receive that got some bytes), empty receives (a failed receive that got none, such as an echo
 * that never came; recorded since 2026-12-04) and refusals.
 */
export function parseRecording(jsonl: string): { exchanges: Exchange[]; latency: string | null; shortReads: number; emptyReceives: number; refused: number; first: FirstExchange } {
  const events: RecEvent[] = [];
  jsonl.split("\n").forEach((line, i) => {
    if (!line.trim()) return;
    let e: unknown;
    try {
      e = JSON.parse(line);
    } catch {
      throw new Error(`recording line ${i + 1} is not JSON`);
    }
    const ev = e as RecEvent;
    if (typeof ev !== "object" || ev === null || typeof ev.t_us !== "number" || typeof ev.op !== "string") throw new Error(`recording line ${i + 1} is not an event`);
    events.push(ev);
  });

  let latency: string | null = null;
  let shortReads = 0;
  let emptyReceives = 0;
  let refused = 0;
  const exchanges: Exchange[] = [];
  let send: { bytes: number[]; t: number } | null = null;
  let received: number[] = [];
  let echoEnd: number | null = null;
  let firstReply: number | null = null;

  const flush = () => {
    if (!send) return;
    const echoed = echoEnd !== null;
    const response = echoed ? received.slice(send.bytes.length) : received;
    const x: Exchange = { request: send.bytes, response: response.length ? response : null, error: null, tUs: send.t };
    if (echoEnd !== null) x.echoUs = echoEnd - send.t;
    if (echoEnd !== null && firstReply !== null) x.replyUs = firstReply - echoEnd;
    exchanges.push(x);
    send = null;
  };

  for (const ev of events) {
    if (ev.op === "open" && typeof ev.latency === "string") latency = ev.latency;
    else if (ev.op === "refused") refused++;
    else if (ev.op === "send") {
      flush();
      send = { bytes: fromHex(ev.hex ?? ""), t: ev.t_us };
      received = [];
      echoEnd = null;
      firstReply = null;
    } else if (ev.op === "recv") {
      if (ev.reason) {
        if (ev.hex) shortReads++;
        else emptyReceives++;
      }
      if (!send) continue;
      const bytes = fromHex(ev.hex ?? "");
      if (bytes.length === 0) continue;
      const before = received.length;
      received.push(...bytes);
      if (echoEnd === null) {
        // The echo is the send's bytes, first, in one receive or several.
        if (received.length >= send.bytes.length && startsWith(received, send.bytes)) {
          echoEnd = ev.t_us;
          if (received.length > send.bytes.length) firstReply = ev.t_us;
        } else if (!startsWith(send.bytes, received)) {
          // Not an echo after all: everything received is the reply.
          if (firstReply === null) firstReply = ev.t_us;
        }
      } else if (firstReply === null && received.length > before) {
        firstReply = ev.t_us;
      }
    }
  }
  flush();
  return { exchanges, latency, shortReads, emptyReceives, refused, first: firstExchange(events) };
}

const count = (v: unknown) => (typeof v === "number" ? String(v) : "?");

/** The first send's first read() with bytes, and its first receive's queue counts (recording.zig, "Diagnostics"). */
function firstExchange(events: RecEvent[]): FirstExchange {
  const at = events.findIndex((e) => e.op === "send");
  const none: FirstExchange = { readUs: null, queues: null };
  if (at < 0) return none;
  const sendT = events[at]!.t_us;
  const recvs: RecEvent[] = [];
  for (const e of events.slice(at + 1)) {
    if (e.op === "send" || e.op === "open" || e.op === "close") break;
    if (e.op === "recv") recvs.push(e);
  }
  let readUs: number | null = null;
  for (const r of recvs) {
    const first = Array.isArray(r.reads) ? r.reads[0] : undefined;
    if (Array.isArray(first) && typeof first[0] === "number") {
      readUs = first[0] - sendT;
      break;
    }
  }
  const r = recvs[0];
  const parts: string[] = [];
  if (r && "outq_start" in r) parts.push(`unsent ${count(r.outq_start)} at start`);
  if (r && ("inq_end" in r || "outq_end" in r)) parts.push(`unread ${count(r.inq_end)}, unsent ${count(r.outq_end)} at end`);
  return { readUs, queues: parts.length ? parts.join("; ") : null };
}

/**
 * Drops the last byte when it is the telegram's checksum: the 8-bit sum of the others (BMW-FAST,
 * 0x010F) or their XOR (KWP2000*, 0x010D, EdInterfaceObd.cs:4772).
 */
export function stripChecksum(t: number[]): number[] {
  if (t.length < 2) return t;
  const body = t.slice(0, -1);
  const last = t[t.length - 1];
  const sum = body.reduce((a, b) => (a + b) & 0xff, 0);
  const xor = body.reduce((a, b) => a ^ b, 0);
  return sum === last || xor === last ? body : t;
}

function same(a: number[] | null, b: number[] | null): boolean {
  if (a === null || b === null) return a === b;
  const x = stripChecksum(a);
  const y = stripChecksum(b);
  return x.length === y.length && x.every((v, i) => v === y[i]);
}

/** Pairwise, checksums aside; the first exchange where requests or replies differ, or one side ends. */
/**
 * Compares the trace's exchanges from index start (default 0) with the recording's, in order.
 * A divergence's index is the trace's own index, so it can be found in IFH.trc.
 */
export function compareExchanges(vm: Exchange[], native: Exchange[], start = 0): { matched: number; firstDivergence: null | { index: number; vm: Exchange | null; native: Exchange | null } } {
  const n = Math.max(vm.length - start, native.length);
  for (let i = 0; i < n; i++) {
    const a = vm[start + i] ?? null;
    const b = native[i] ?? null;
    if (!a || !b || !same(a.request, b.request) || !same(a.response, b.response)) return { matched: i, firstDivergence: { index: start + i, vm: a, native: b } };
  }
  return { matched: n, firstDivergence: null };
}

/**
 * The trace's exchange indices whose request is the recording's first (checksums aside): where
 * the recording's read may start in an IFH.trc that also holds earlier sessions.
 */
export function startCandidates(vm: Exchange[], native: Exchange[]): number[] {
  const first = native[0];
  if (!first) return [];
  return vm.flatMap((x, i) => (same(x.request, first.request) ? [i] : []));
}

/**
 * Where the recording's read starts in the trace: the candidate (startCandidates) from which the
 * most exchanges match, the later one on a tie (the newer session); null when there is none.
 */
export function bestStart(vm: Exchange[], native: Exchange[]): number | null {
  let best: number | null = null;
  let bestMatched = -1;
  for (const c of startCandidates(vm, native)) {
    const m = compareExchanges(vm, native, c).matched;
    if (m >= bestMatched) {
      best = c;
      bestMatched = m;
    }
  }
  return best;
}

function stats(us: number[]): Stats {
  if (us.length === 0) return { n: 0, minMs: 0, medianMs: 0, maxMs: 0 };
  const s = [...us].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  const median = s.length % 2 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
  return { n: s.length, minMs: s[0]! / 1000, medianMs: median / 1000, maxMs: s[s.length - 1]! / 1000 };
}

/** Echo and reply times over the exchanges that have them. */
export function timing(exchanges: Exchange[]): { echo: Stats; reply: Stats } {
  return {
    echo: stats(exchanges.flatMap((x) => (x.echoUs === undefined ? [] : [x.echoUs]))),
    reply: stats(exchanges.flatMap((x) => (x.replyUs === undefined ? [] : [x.replyUs]))),
  };
}

/** Bytes as `82 12 F1`. */
export function hex(bytes: number[] | null): string {
  return bytes === null ? "--" : bytes.map((b) => b.toString(16).toUpperCase().padStart(2, "0")).join(" ");
}

function isOpen(line: string): boolean {
  try {
    const e: unknown = JSON.parse(line);
    return typeof e === "object" && e !== null && (e as { op?: unknown }).op === "open";
  } catch {
    return false;
  }
}

/**
 * One array of lines per session: a session starts at each "open" event. Lines before the first
 * open go with the first session. No line is dropped, changed or parsed beyond its `op`: a line
 * that is not JSON, or blank, stays in its session. No lines is no session; lines with no open
 * are one session.
 */
export function splitSessions(lines: string[]): string[][] {
  const sessions: string[][] = [];
  // Whether the last session has its open yet.
  let opened = false;
  for (const line of lines) {
    const open = isOpen(line);
    const current = sessions.at(-1);
    if (current === undefined || (open && opened)) sessions.push([line]);
    else current.push(line);
    opened ||= open;
  }
  return sessions;
}

/** A file's text as lines: split on "\n", without the empty piece after its last newline; "" is no lines. */
export function recordingLines(text: string): string[] {
  const lines = text.split("\n");
  if (lines.at(-1) === "") lines.pop();
  return lines;
}

/** One cable call of a session, as an engine made it. */
export interface RecCall {
  /** The call without its time or what it returned; two engines doing the same thing give the same text. */
  text: string;
  /**
   * A send that carries a concept (recording format 3): its text without the concept, what a
   * format 3 send is compared by against an older recording's (compareSessions). Else absent.
   */
  bytesOnly?: string;
  /** What the call returned: a recv's bytes as spaced hex, then " (reason)" when it failed; a dsr's "on"/"off"; else "". */
  data: string;
  tUs: number;
}

export interface RecSession {
  latency: string | null;
  /** The recording format of its open (`v`; 1 when the open has none). */
  version: number;
  calls: RecCall[];
  /** Whether the session ended at its close (not at the next open or the end of the file). */
  closed: boolean;
}

/** The fields each op's text is written from; any other field (but op, t_us, start_us, and a recv's diagnostics) is added as JSON. */
const CALL_FIELDS: Record<string, string[]> = {
  concept: ["params"],
  line: ["baud", "bits", "parity"],
  dtr: ["on"],
  rts: ["on"],
  break: ["on"],
  dsr: ["on"],
  interbyte: ["ms"],
  purge: [],
  send: ["hex"],
  recv: ["hex", "want", "timeout_ms", "tel_end_ms", "reason"],
};
/** Never part of a call's text: when it happened. */
const TIME_FIELDS = new Set(["op", "t_us", "start_us"]);
/** Never part of a recv's text: the recorder's diagnostics of how its bytes reached the host (recording.zig, "Diagnostics"). */
const RECV_DIAGNOSTICS = new Set(["reads", "reads_dropped", "outq_start", "inq_end", "outq_end"]);

/** A field as text: `?` when the event lacks it. */
function field(v: unknown): string {
  if (v === undefined) return "?";
  if (typeof v === "string") return v;
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  return JSON.stringify(v);
}

const onOff = (v: unknown) => (v === true ? "on" : v === false ? "off" : field(v));

/** Fields other than the time and those named, in the order recorded, as JSON. */
function otherFields(e: Record<string, unknown>, skip: string[]): Record<string, unknown> {
  // fromEntries defines each key as its own, a "__proto__" field included.
  return Object.fromEntries(Object.entries(e).filter(([k]) => !TIME_FIELDS.has(k) && !skip.includes(k)));
}

/** Spaced upper-case hex of a recorded `hex` field; throws when it is not hex. */
function spacedHex(v: unknown): string {
  if (v === undefined) return "?";
  if (typeof v !== "string" || !/^(?:[0-9A-Fa-f]{2})*$/.test(v)) throw new Error(`hex is not bytes: ${JSON.stringify(v)}`);
  return hex(fromHex(v));
}

function call(e: Record<string, unknown> & { op: string; t_us: number }): RecCall {
  const known = Object.hasOwn(CALL_FIELDS, e.op) ? CALL_FIELDS[e.op] : undefined;
  if (known === undefined) {
    // refused, and any op newer than this tool: compared by all it carries.
    return { text: `${e.op} ${JSON.stringify(otherFields(e, []))}`, data: "", tUs: e.t_us };
  }
  let text: string;
  let data = "";
  switch (e.op) {
    case "concept":
      text = `concept ${Array.isArray(e.params) ? e.params.map(field).join(",") : field(e.params)}`;
      break;
    case "line":
      text = `line ${field(e.baud)} ${field(e.bits)} ${field(e.parity)}`;
      break;
    case "dsr":
      text = "dsr";
      data = onOff(e.on);
      break;
    case "dtr":
    case "rts":
    case "break":
      text = `${e.op} ${onOff(e.on)}`;
      break;
    case "interbyte":
      text = `interbyte ${field(e.ms)}`;
      break;
    case "send":
      text = `send ${spacedHex(e.hex)}`;
      break;
    case "recv":
      text = `recv want ${field(e.want)} timeout ${field(e.timeout_ms)} telEnd ${field(e.tel_end_ms)}`;
      data = (e.hex === undefined ? "" : spacedHex(e.hex)) + (e.reason === undefined ? "" : ` (${field(e.reason)})`);
      break;
    default:
      text = e.op;
  }
  const withExtra = (skip: string[]) => {
    const extra = otherFields(e, skip);
    return Object.keys(extra).length > 0 ? `${text} ${JSON.stringify(extra)}` : text;
  };
  const full = withExtra(e.op === "recv" ? [...known, ...RECV_DIAGNOSTICS] : known);
  // A format 3 send's concept (recording.zig, "Version 3"): left out only of bytesOnly.
  if (e.op === "send" && Object.hasOwn(e, "concept")) return { text: full, bytesOnly: withExtra([...known, "concept"]), data, tUs: e.t_us };
  return { text: full, data, tUs: e.t_us };
}

/**
 * A recording's sessions: each starts at an "open" (its latency is the session's) and ends at a
 * "close" (closed) or at the next open or the end of the file (not closed: a recording cut short
 * still parses); every other event is a call. An event before the first open, or after
 * a close and before the next open, is an error naming its line, as is a line that is not an event.
 */
export function parseSessions(jsonl: string): RecSession[] {
  const sessions: RecSession[] = [];
  let current: RecSession | null = null;
  jsonl.split("\n").forEach((line, i) => {
    if (!line.trim()) return;
    let e: unknown;
    try {
      e = JSON.parse(line);
    } catch {
      throw new Error(`recording line ${i + 1} is not JSON`);
    }
    if (typeof e !== "object" || e === null || Array.isArray(e)) throw new Error(`recording line ${i + 1} is not an event`);
    const ev = e as Record<string, unknown>;
    // An op is one word: one with a space could pass for a recv or a dsr in a call's text.
    if (typeof ev.t_us !== "number" || typeof ev.op !== "string" || !/^\S+$/.test(ev.op)) throw new Error(`recording line ${i + 1} is not an event`);
    const op = ev.op;
    if (op === "open") {
      const v = ev.v === undefined ? 1 : ev.v;
      if (typeof v !== "number" || !Number.isInteger(v) || v < 1) throw new Error(`recording line ${i + 1}: open's v is not a format version: ${JSON.stringify(ev.v)}`);
      current = { latency: typeof ev.latency === "string" ? ev.latency : null, version: v, calls: [], closed: false };
      sessions.push(current);
      return;
    }
    if (current === null) throw new Error(`recording line ${i + 1}: ${op} ${sessions.length === 0 ? "before any open" : "after a close, before the next open"}`);
    if (op === "close") {
      current.closed = true;
      current = null;
      return;
    }
    try {
      current.calls.push(call(ev as Record<string, unknown> & { op: string; t_us: number }));
    } catch (err) {
      throw new Error(`recording line ${i + 1}: ${err instanceof Error ? err.message : String(err)}`);
    }
  });
  return sessions;
}

export interface RecordingComparison {
  sessions: { a: number; b: number };
  callsCompared: number;
  /** The first call that differs, sessions paired in order; a side that has no such call is null. */
  firstCallDifference: null | { session: number; index: number; a: string | null; b: string | null };
  /** Calls that are the same call but returned something else. Empty with requestsOnly. */
  dataDifferences: { session: number; index: number; call: string; a: string; b: string }[];
  /** The first session, of those both sides have, that reached its close on one side only. */
  firstCloseDifference: null | { session: number; a: boolean; b: boolean };
  /** Sessions, of those compared, that reached their close on neither side: both recordings are incomplete. */
  unclosedOnBoth: number;
  same: boolean;
}

/** The format whose sends carry the concept in force (PR #95; kline/src/recording.zig, "Version 3"). */
export const SEND_CONCEPT_FORMAT = 3;

/**
 * Whether a session pair compares its sends by their bytes alone: exactly one of the two is
 * format 3 or later, so only one side could record a send's concept. Between two format 3
 * sessions the concept is part of the send; between two older ones nothing is left out.
 */
export function crossesFormats(a: RecSession, b: RecSession): boolean {
  return a.version >= SEND_CONCEPT_FORMAT !== b.version >= SEND_CONCEPT_FORMAT;
}

/** How many of the session pairs (sessions paired in order, as compareSessions does) cross formats, of how many. */
export function formatCrossings(a: RecSession[], b: RecSession[]): { crossed: number; pairs: number } {
  const pairs = Math.min(a.length, b.length);
  let crossed = 0;
  for (let s = 0; s < pairs; s++) if (crossesFormats(a[s]!, b[s]!)) crossed++;
  return { crossed, pairs };
}

/** What --requests leaves out: what the line returned, not what the engine did to it. */
const isReceive = (c: RecCall) => c.text.startsWith("recv ") || c.text === "dsr" || c.text.startsWith("dsr ");

/**
 * Sessions paired by index, and their calls by index, up to the first call that differs. With
 * requestsOnly, recv and dsr calls are dropped from both sides first and no data is compared.
 * Same only when both sides have as many sessions, at least one call was compared, no call
 * differs, every session reached its close on both sides or on neither, and (without
 * requestsOnly) nothing returned differs: two sides with nothing to compare are not the same.
 * In a pair whose formats cross (crossesFormats), a send is compared by its bytesOnly text.
 */
export function compareSessions(a: RecSession[], b: RecSession[], opts: { requestsOnly: boolean }): RecordingComparison {
  const calls = (s: RecSession | undefined) => (s === undefined ? [] : opts.requestsOnly ? s.calls.filter((c) => !isReceive(c)) : s.calls);
  let callsCompared = 0;
  let firstCallDifference: RecordingComparison["firstCallDifference"] = null;
  const dataDifferences: RecordingComparison["dataDifferences"] = [];
  let firstCloseDifference: RecordingComparison["firstCloseDifference"] = null;
  let unclosedOnBoth = 0;
  outer: for (let s = 0; s < Math.max(a.length, b.length); s++) {
    const x = calls(a[s]);
    const y = calls(b[s]);
    // Across formats a send is its bytes alone (crossesFormats); every other call is its whole text.
    const bytesOnly = a[s] !== undefined && b[s] !== undefined && crossesFormats(a[s]!, b[s]!);
    const text = (c: RecCall | undefined) => (c === undefined ? null : bytesOnly ? (c.bytesOnly ?? c.text) : c.text);
    for (let i = 0; i < Math.max(x.length, y.length); i++) {
      const p = x[i];
      const q = y[i];
      if (p === undefined || q === undefined || text(p) !== text(q)) {
        firstCallDifference = { session: s, index: i, a: text(p), b: text(q) };
        break outer;
      }
      callsCompared++;
      if (!opts.requestsOnly && p.data !== q.data) dataDifferences.push({ session: s, index: i, call: text(p)!, a: p.data, b: q.data });
    }
    const sa = a[s];
    const sb = b[s];
    if (sa === undefined || sb === undefined) continue;
    if (sa.closed !== sb.closed) firstCloseDifference ??= { session: s, a: sa.closed, b: sb.closed };
    else if (!sa.closed) unclosedOnBoth++;
  }
  const same = a.length === b.length && callsCompared > 0 && firstCallDifference === null && firstCloseDifference === null && dataDifferences.length === 0;
  return { sessions: { a: a.length, b: b.length }, callsCompared, firstCallDifference, dataDifferences, firstCloseDifference, unclosedOnBoth, same };
}

/** For every send with a recv before it in the same session since the previous send: the time from that last recv to the send. */
export function gapStats(sessions: RecSession[]): Stats {
  const gaps: number[] = [];
  for (const s of sessions) {
    let lastRecv: number | null = null;
    for (const c of s.calls) {
      if (c.text.startsWith("recv ")) lastRecv = c.tUs;
      else if (c.text.startsWith("send ")) {
        if (lastRecv !== null) gaps.push(c.tUs - lastRecv);
        lastRecv = null;
      }
    }
  }
  return stats(gaps);
}
