import { BridgeError } from "../../src/errors.js";
import { defaultObdPolicyPath, judgeLine, loadObdPolicy, type ObdPolicy } from "../../src/obd/policy.js";
import type { Port } from "../../src/obd/port.js";

/** A reply: the text the ELM prints for a line (no echo, no prompt), or a function of how many times the line has been sent (1 for the first); null: it prints nothing, and is ready again. */
export type FakeReply = string | ((n: number) => string | null);

export interface FakeElmOptions {
  /** Delay before every reply, ms (default 0: the next macrotask). */
  delayMs?: number;
  /** Per-line delay that overrides `delayMs` (e.g. a reply that arrives after the session's timeout). */
  delayFor?: Record<string, number | ((n: number) => number)>;
  /** `[line, n]`: the n-th time this line is sent its reply and prompt are lost; the reader itself is ready again. */
  losePromptOf?: [string, number];
  /** From the first time this line is sent on, nothing is answered at all: a dead reader. */
  dieOn?: string;
  /**
   * How many characters of a line written while it works are lost; what is left of it is then run
   * (nothing left but the CR: the last line again, as the ELM327 does). Unset: the whole line is lost.
   */
  cut?: number;
  /** How long after `STOPPED` what is left of such a line runs, ms (default 0). */
  cutDelayMs?: number;
  /** How long a line takes to the reader and its answer back, ms each (default 0: at once). */
  linkMs?: number;
  /** A closed link leaves the reader working, as a real one: see `relink`. */
  worksOn?: boolean;
  /** Lines that get no reply at all (no `>` either). */
  silentFor?: string[];
  /** What `ATDPN` answers when the script does not say (default `A5`, ISO 14230-4 fast init). */
  protocol?: string;
  /** The line policy (default: the repo's policy/obd.json). */
  policy?: ObdPolicy;
}

/** `0100` from the engine ECU (0x10) over ISO 14230-4, headers and spaces on, checksum right. */
export const KWP_0100 = "86 F1 10 41 00 BE 3E B8 11 8D";

const DEFAULTS: Record<string, string> = {
  ATZ: "\r\rELM327 v1.5",
  ATI: "ELM327 v1.5",
  ATRV: "12.6V",
  "0100": `SEARCHING...\r${KWP_0100}`,
};

/**
 * A scripted ELM327 for tests. It behaves like the real one where the session depends on it:
 * echo is on after `ATZ` until `ATE0`; the `>` prompt comes in its own chunk; a character written
 * while it is still working on a line aborts that line with `STOPPED` (spike §5 #3) and the new
 * line is lost. It runs every written line through `judgeLine` first, so a test using it proves
 * the gate is in the port: a refused line throws `[obd_line_refused]` and is not recorded.
 */
export class FakeElm implements Port {
  /** Every line written that passed the gate, in order. */
  readonly written: string[] = [];
  /** Lines written while the fake was still working on an earlier one (each aborted it). */
  readonly overlapped: string[] = [];
  /** What it ran, in order: each line as it reached it, so a cut line is here as what was left of it. */
  readonly executed: string[] = [];
  private lastRun = "";
  /** While it restarts: what arrives, run when it is up. */
  private booting: string[] | null = null;
  /** After a restart the first request searches the bus for this long, ms. */
  private searchMs = 0;
  private readonly policy: ObdPolicy;
  private readonly counts = new Map<string, number>();
  private dataCbs: ((chunk: Buffer) => void)[] = [];
  private closeCbs: ((why: string) => void)[] = [];
  private echo = true;
  /** Off after a restart, until `ATH1`: a frame is then its data bytes alone. */
  private headers = true;
  private busy: ReturnType<typeof setTimeout> | null = null;
  private closed = false;
  private dead = false;
  private readonly script: Record<string, FakeReply>;
  private readonly opts: FakeElmOptions;

  constructor(script: Record<string, FakeReply> = {}, opts: FakeElmOptions = {}) {
    this.script = script;
    this.opts = opts;
    this.policy = opts.policy ?? loadObdPolicy(defaultObdPolicyPath());
  }

  write(line: string): void {
    if (this.closed) throw new BridgeError("obd_reader_unavailable", "the fake reader is closed");
    const v = judgeLine(this.policy, line);
    if (!v.allowed) throw new BridgeError("obd_line_refused", `refused (${v.reason}): ${line}`);
    this.written.push(line);
    if (this.opts.linkMs === undefined) this.arrive(line);
    else setTimeout(() => this.arrive(line), this.opts.linkMs);
  }

  /**
   * It restarts by itself (a voltage dip) and has lost its settings: echo on, headers off. For `bootMs` it
   * runs nothing, then it prints its banner and runs what has arrived. The banner's prompt comes `splitMs` after the banner; the first request then takes `searchMs`.
   */
  restart(o: { bootMs: number; splitMs?: number; searchMs: number }): void {
    if (this.busy !== null) clearTimeout(this.busy);
    this.busy = null;
    this.booting = [];
    this.searchMs = o.searchMs;
    this.echo = true;
    this.headers = false;
    setTimeout(() => {
      this.push("\r\rELM327 v1.5\r\r");
      setTimeout(() => {
        this.push(">");
        const waiting = this.booting ?? [];
        this.booting = null;
        for (const line of waiting) this.arrive(line);
      }, o.splitMs ?? 0);
    }, o.bootMs);
  }

  private arrive(line: string): void {
    if (this.booting !== null) {
      this.booting.push(line);
      return;
    }
    if (this.busy !== null) {
      // The real ELM: any character while it works stops it; the new line is not run.
      clearTimeout(this.busy);
      this.busy = null;
      this.overlapped.push(line);
      this.emitReply("STOPPED");
      const { cut } = this.opts;
      if (cut !== undefined && cut <= line.length) setTimeout(() => this.run(line.slice(cut)), this.opts.cutDelayMs ?? 0);
      return;
    }
    this.run(line);
  }

  /** A new link to the same reader (with `worksOn`: still on what it was doing). */
  relink(): void {
    this.closed = false;
    this.dataCbs = [];
    this.closeCbs = [];
  }

  private run(asked: string): void {
    const line = asked === "" ? this.lastRun : asked;
    this.lastRun = line;
    this.executed.push(line);
    const n = (this.counts.get(line) ?? 0) + 1;
    this.counts.set(line, n);
    const echoed = this.echo ? `${line}\r` : "";
    if (line === "ATZ") this.echo = true;
    if (line === "ATE0") this.echo = false;
    if (line === "ATH1") this.headers = true;
    if (line === this.opts.dieOn) this.dead = true;
    if (this.dead || this.opts.silentFor?.includes(line)) return;
    if (this.opts.losePromptOf?.[0] === line && this.opts.losePromptOf[1] === n) return;
    const reply = this.replyFor(line, n);
    if (reply === null) return;
    const text = this.headers ? reply : reply.replace(/^8. F1 .. (.*) ..$/gm, "$1");
    const own = this.opts.delayFor?.[line];
    let delay = (typeof own === "function" ? own(n) : own) ?? this.opts.delayMs ?? 0;
    if (this.searchMs > 0 && /^[0-9A-F]+$/.test(line)) {
      delay = this.searchMs;
      this.searchMs = 0;
    }
    // What is left of a cut line can start after the next line has: both are answered.
    const mine = setTimeout(() => {
      if (this.busy === mine) this.busy = null;
      this.emitReply(text, echoed);
    }, delay);
    this.busy = mine;
  }

  onData(cb: (chunk: Buffer) => void): void {
    this.dataCbs.push(cb);
  }

  onClose(cb: (why: string) => void): void {
    this.closeCbs.push(cb);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.opts.worksOn !== true) {
      if (this.busy !== null) clearTimeout(this.busy);
      this.busy = null;
    }
    for (const cb of this.closeCbs) cb("closed");
  }

  /** The link drops (reader switched off): close callbacks run with `why`. */
  drop(why = "link dropped"): void {
    if (this.closed) return;
    this.closed = true;
    if (this.busy !== null) clearTimeout(this.busy);
    this.busy = null;
    for (const cb of this.closeCbs) cb(why);
  }

  /** Pushes raw bytes as if the reader printed them (unsolicited output). */
  push(text: string): void {
    for (const cb of this.dataCbs) cb(Buffer.from(text, "latin1"));
  }

  private replyFor(line: string, n: number): string | null {
    const s = this.script[line];
    if (typeof s === "function") return s(n);
    if (typeof s === "string") return s;
    if (line === "ATDPN") return this.opts.protocol ?? "A5";
    const d = DEFAULTS[line];
    if (d !== undefined) return d;
    if (line.startsWith("AT")) return "OK";
    // A request the car does not answer; anything else is no line at all.
    return /^([0-9A-F]{2})+$/.test(line) ? "NO DATA" : "?";
  }

  /** Body then the prompt, the prompt in a chunk of its own (spike §5 #8). */
  private emitReply(text: string, echoed = ""): void {
    const print = () => {
      if (this.closed) return;
      this.push(`${echoed}${text}\r\r`);
      this.push(">");
    };
    if (this.opts.linkMs === undefined) print();
    else setTimeout(print, this.opts.linkMs);
  }
}
