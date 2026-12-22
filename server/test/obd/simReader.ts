import type { Port } from "../../src/obd/port.js";
import type { ElmSession } from "../../src/obd/session.js";
import type { VirtualTime } from "./virtualTime.js";

/** How one seed's reader and link behave; what is not given is drawn from the seed. */
export interface SimOptions {
  seed: number;
  /** It never restarts, loses nothing, says nothing unasked and answers in time. */
  healthy?: boolean;
}

export interface SimResult {
  /** Requests written over a reader at work, and requests run that were never written whole. */
  unsafe: string[];
  /** Answers given out for another PID. */
  wrong: number;
  answers: number;
  longestMs: number;
  /** `ATI`s after the first session's set-up, with no new session counted. */
  resyncs: number;
  lost: boolean;
  /** What happened, with the virtual ms, up to the first unsafe line. */
  log: string[];
}

const HEX = /^[0-9A-F]+$/;
const LINES = ["010C", "0104", "0105", "0104", "ATRV"];

function frame(pid: number): string {
  const b = [0x83, 0xf1, 0x12, 0x41, pid, 0x40];
  return [...b, b.reduce((x, y) => x + y, 0) & 0xff].map((x) => x.toString(16).toUpperCase().padStart(2, "0")).join(" ");
}

/** mulberry32: the same numbers for the same seed, on every machine. */
function random(seed: number): () => number {
  let a = Math.imul(seed, 2654435761) >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * An ELM327 on a slow link, as the recorder could meet it: a line written while it works stops it,
 * loses its first `cut` characters, and what is left is run (nothing left but the CR: the last line
 * again). It restarts by itself, with its banner and prompt in one piece or apart, and runs, or has
 * lost, the lines it was sent meanwhile; its settings are then lost, as after `ATZ`: echo on, headers off. It can search the
 * bus without a word, lose a prompt, answer late, speak unasked, and print in small pieces.
 */
class SimReader {
  readonly written: string[] = [];
  readonly unsafe: string[] = [];
  readonly log: string[] = [];
  private readonly time: VirtualTime;
  private readonly rnd: () => number;
  private readonly opts: SimOptions;
  private readonly linkMs: number;
  private readonly cut: number;
  private readonly cutDelayMs: number;
  private readonly inPieces: boolean;
  private readonly silentSearch: boolean;
  private onData: (chunk: Buffer) => void = () => {};
  private link = 0;
  private lastPieceAt = 0;
  private busy: number | null = null;
  private booting = false;
  private held: string[] = [];
  private lastRun = "";
  /** Restarted: the next request searches the bus. */
  private noBus = false;
  /** On from a reset until `ATE0`. */
  private echo = true;
  /** Off from a reset until `ATH1`: a frame is then its data bytes alone. */
  private headers = false;

  constructor(time: VirtualTime, rnd: () => number, opts: SimOptions) {
    this.time = time;
    this.rnd = rnd;
    this.opts = opts;
    this.linkMs = this.pick([5, 30, 80]);
    this.cut = this.pick([0, 1, 2, 3, 4]);
    this.cutDelayMs = this.pick([0, 3, 20, 200]);
    this.inPieces = this.chance(0.5);
    this.silentSearch = this.chance(0.5);
    this.note(`link ${this.linkMs} ms, cut ${this.cut} after ${this.cutDelayMs} ms${this.inPieces ? ", in pieces" : ""}${this.silentSearch ? ", searches silently" : ""}`);
  }

  pick<T>(list: readonly T[]): T {
    return list[Math.floor(this.rnd() * list.length)] as T;
  }
  chance(p: number): boolean {
    return this.rnd() < p;
  }

  /** A new link to the reader, which goes on with what it was doing. */
  port(): Port {
    const link = ++this.link;
    this.lastPieceAt = 0;
    this.note("new link");
    return {
      write: (line) => {
        this.written.push(line);
        this.note(`write ${line}`);
        this.time.setTimeout(() => this.arrive(line), this.linkMs);
      },
      onData: (cb) => {
        this.onData = (chunk) => {
          if (link === this.link) cb(chunk);
        };
      },
      onClose: () => {},
      close: () => {},
    };
  }

  /** What it says of its own accord. */
  says(text: string): void {
    this.note(`says ${JSON.stringify(text)}`);
    this.print(text);
  }

  restart(): void {
    if (this.booting) return;
    this.stopWork();
    this.booting = true;
    this.held = [];
    const splitMs = this.pick([0, 0, 30, 400]);
    const losesAll = this.chance(0.2);
    const losesSome = !losesAll && this.chance(0.4);
    const bootMs = this.pick([50, 500, 1500, 2950, 3500, 5000, 9000, 12_500, 15_000]);
    this.note(`restarts (${bootMs} ms)`);
    this.time.setTimeout(() => {
      this.note("is up");
      this.noBus = true;
      this.echo = true;
      this.headers = false;
      this.print("\r\rELM327 v2.2\r\r");
      this.time.setTimeout(() => {
        this.print(">");
        this.booting = false;
        const held = this.held;
        this.held = [];
        for (const line of held) {
          if (losesAll || (losesSome && this.chance(0.4))) this.note(`has lost ${line}`);
          else this.arrive(line);
        }
      }, splitMs);
    }, bootMs);
  }

  private note(text: string): void {
    if (this.unsafe.length === 0) this.log.push(`${Math.round(this.time.now)} ${text}`);
  }

  private stopWork(): void {
    if (this.busy !== null) this.time.clearTimeout(this.busy);
    this.busy = null;
  }

  private arrive(line: string): void {
    if (this.booting) {
      this.held.push(line);
      return;
    }
    if (this.busy === null) {
      this.run(line);
      return;
    }
    this.stopWork();
    this.note(`is stopped by ${line}`);
    if (HEX.test(line)) this.unsafe.push(`${line} written over a reader at work`);
    this.print("STOPPED\r\r>");
    this.time.setTimeout(() => {
      if (this.booting) return;
      this.stopWork();
      this.run(line.slice(this.cut));
    }, this.cutDelayMs);
  }

  private run(asked: string): void {
    const line = asked === "" ? this.lastRun : asked;
    this.lastRun = line;
    this.note(`runs ${line}`);
    const request = HEX.test(line);
    if (request && !this.written.includes(line)) this.unsafe.push(`${line} run, never written whole`);
    const echo = this.echo ? `${line}\r` : "";
    if (line === "ATZ") {
      this.echo = true;
      this.headers = false;
      this.noBus = true;
    }
    if (line === "ATE0") this.echo = false;
    if (line === "ATH1") this.headers = true;
    let ms = line === "ATZ" ? 600 : this.pick([2, 2, 40]);
    if (request) {
      ms = this.noBus ? this.pick([300, 2500, 5000, 9000]) : 150;
      this.noBus = false;
      if (this.opts.healthy === true) ms = Math.min(ms, 2500);
      else if (this.chance(0.05)) ms = this.pick([2900, 3100, 4500, 11_000]);
    }
    const searches = request && ms >= 300 && !this.silentSearch;
    this.print(echo + (searches ? "SEARCHING..." : ""));
    const losesPrompt = this.opts.healthy !== true && this.chance(0.02);
    const answer = this.answerTo(line);
    this.busy = this.time.setTimeout(() => {
      this.busy = null;
      this.print(`${answer}\r\r${losesPrompt ? "" : ">"}`);
    }, ms);
  }

  private answerTo(line: string): string {
    if (line === "ATI" || line === "ATZ") return "ELM327 v2.2";
    if (line === "ATDPN") return "A5";
    if (line === "ATRV") return "12.6V";
    if (line.startsWith("AT")) return "OK";
    if (!HEX.test(line)) return "?";
    if (line.length !== 4 || !this.chance(2 / 3)) return "NO DATA";
    const whole = frame(Number.parseInt(line.slice(2), 16));
    return this.headers ? whole : whole.slice(9, -3);
  }

  private print(text: string): void {
    const { link } = this;
    const send = (piece: string, ms: number) =>
      void this.time.setTimeout(() => {
        if (link === this.link) this.onData(Buffer.from(piece, "latin1"));
      }, ms);
    if (!this.inPieces) {
      if (text !== "") send(text, this.linkMs);
      return;
    }
    for (let i = 0; i < text.length; ) {
      const n = 1 + Math.floor(this.rnd() * 8);
      this.lastPieceAt = Math.max(this.lastPieceAt, this.time.now + this.linkMs) + this.pick([0, 1, 5, 40]);
      send(text.slice(i, i + n), this.lastPieceAt - this.time.now);
      i += n;
    }
  }
}

/** One seed: a session set up and used for 30 lines, taken over by new sessions now and then. */
export async function simulate(time: VirtualTime, open: (port: Port) => ElmSession, opts: SimOptions): Promise<SimResult> {
  const reader = new SimReader(time, random(opts.seed), opts);
  const troubled = opts.healthy !== true;
  const out: SimResult = { unsafe: reader.unsafe, wrong: 0, answers: 0, longestMs: 0, resyncs: 0, lost: false, log: reader.log };

  /** A session on a new link; a second try when the first cannot be set up. */
  const newSession = async (): Promise<ElmSession | null> => {
    for (let i = 0; i < 2; i++) {
      const s = open(reader.port());
      if ((await time.run(s.init())) !== null) return s;
    }
    return null;
  };

  let session = await newSession();
  for (let i = 0; i < 30 && session !== null; i++) {
    if (session.lost) out.lost = true;
    if (session.lost || (troubled && reader.chance(0.05))) {
      session = await newSession();
      if (session === null) break;
    }
    if (troubled && reader.chance(0.08)) time.setTimeout(() => reader.restart(), reader.pick([0, 10, 60, 200]));
    if (troubled && reader.chance(0.04)) {
      const text = reader.pick([">", "OK\r\r>", "LV RESET\r\r>", "\r\rELM327 v2.2\r\r>", "\r\r"]);
      time.setTimeout(() => reader.says(text), reader.pick([0, 20, 100]));
    }
    if (reader.chance(0.3)) await time.run(time.wait(reader.pick([10, 100, 1500])));
    const line = reader.pick(LINES);
    const before = reader.written.length;
    const t0 = time.now;
    const reply = await time.run(session.send(line));
    out.longestMs = Math.max(out.longestMs, time.now - t0);
    out.resyncs += reader.written.slice(before).filter((l) => l === "ATI").length;
    if (reply?.kind === "frames" && reply.frames[0] !== undefined) {
      if (reply.frames[0].bytes[1] === Number.parseInt(line.slice(2), 16)) out.answers++;
      else out.wrong++;
    }
  }
  time.clear();
  return out;
}
