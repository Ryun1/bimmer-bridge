import { BridgeError, cleanText } from "../errors.js";
import { parseVolts, protocolFromDpn } from "./decode.js";
import type { Port } from "./port.js";
import { holdsData, parseReply, type Protocol, type Reply, type Status } from "./reply.js";

/**
 * One conversation with an ELM327 over a `Port`: write a line, collect everything up to the `>`
 * prompt, parse it. The pitfalls it handles are the transport spike's §5
 * (docs/history/spikes/2026-12-05-obd-reader-and-transport.md):
 * - the prompt can come in a chunk of its own (#8): replies are buffered until `>`;
 * - any character written while the ELM works aborts it with `STOPPED` (#3): one line at a time
 *   (an in-process FIFO), and after a timeout nothing is written "to unstick" it;
 * - a reply that comes after its timeout is owed: it is read and dropped, never handed to the next
 *   command. The next command waits (up to one timeout) for that late prompt first and, while a bus
 *   search may still run, then fails unsent. Once the time a search is given is over the prompt
 *   counts as lost and the session resyncs; no answer to that is a lost session (`lost`);
 * - a line is a request only as a whole: a reader that is written to while it works stops, and can
 *   drop the start of the line, and what is then left can be another request (of `0104`, `04`: clear
 *   codes), past the port's gate. So a request is written only when every line before it has had its
 *   own answer (`judge`), or after a resync, which writes `ATI` alone: no part of that is a request.
 *   A new session knows nothing of what the last one left running, so `init` starts with a resync;
 * - echo is on again after `ATZ` until `ATE0` (#9): the parser strips an echo of the sent line.
 */

export interface ElmSessionOptions {
  /** Per-line reply timeout (default 3000 ms). */
  timeoutMs?: number;
  /** The timeout of the reader's first reply (`ATZ`: 5 to 7 s on 2026-12-20) and of the first OBD request, which includes the ELM's bus search (default 12000 ms). */
  firstTimeoutMs?: number;
  /** An `ATSP` protocol digit (e.g. "5") to skip the search; default `0` (automatic). */
  protocol?: string;
}

export interface ElmInfo {
  /** `ATI`'s answer, e.g. "ELM327 v1.5". */
  elm: string;
  /** From `ATDPN`; null when the ELM did not settle on a protocol this bridge reads. */
  protocol: Protocol | null;
  /** `ATDPN`'s raw answer, e.g. "A5". */
  dpn: string;
}

/** In a resync the reader must say nothing more for this part of a timeout (500 ms of 3 s: no `AT` line needs the bus). */
const QUIET_PART = 6;

/** Whether a reply can be the answer to its line: `own`; `foreign`, another line's or a stopped one's; `unsure`, `?` or nothing for an `AT` line. */
type Verdict = "own" | "unsure" | "foreign";

/** The name an ELM327 or a clone of one gives itself. The car's reader: `ELM327 v2.2` (docs/history/results/2026-12-20-obd-first-run.md). */
const READER_NAME = /ELM|OBD|\bv\d+\.\d/i;
/** The lines a reader answers with `OK`. */
const SETTING = /^AT(E|L|S|H|AT|SP|PC)[0-9A-C]?$/;

const names = (r: Reply): boolean => r.kind === "text" && READER_NAME.test(r.lines.join(" "));
/** A name in one form, however the reader spaces it or breaks it into lines. */
const plain = (lines: string) => lines.replace(/\s+/g, "").toUpperCase();

/** What a reply to `ATI` calls the reader when that is no ELM327's name; "" when it is one, or is no name at all but another line's answer. */
function otherName(raw: string): string {
  const r = parseReply("ATI", raw, null);
  if (r.kind !== "text" || names(r)) return "";
  const name = r.lines.join(" ");
  return /^(OK|[0-9A-F\s]*)$/i.test(name) || parseVolts(name) !== null ? "" : name;
}

/** The statuses that end a request: what the reader says of the bus once it has run one. */
const REQUEST_ENDS: ReadonlySet<Status> = new Set([
  "no_data",
  "bus_init_error",
  "unable_to_connect",
  "bus_busy",
  "bus_error",
  "fb_error",
  "data_error",
  "buffer_full",
  "can_error",
]);

/**
 * The one place that says whether a reply is in step with its line. For a request it names what its
 * own answer can be, and all else is foreign, no text at all too: a reader that restarts by itself
 * prints its banner and a prompt, and may then run the request it had been sent meanwhile. `raw` is
 * the reply before it was parsed, which drops what is not a frame.
 */
function judge(line: string, r: Reply, raw = ""): Verdict {
  if (r.kind === "status") {
    if (!line.startsWith("AT") && !line.startsWith("ST")) return REQUEST_ENDS.has(r.status) ? "own" : "foreign";
    return r.status === "unknown_command" ? "unsure" : "foreign";
  }
  if (r.kind === "frames") {
    const service = Number.parseInt(line.slice(0, 2), 16);
    const pid = line.length > 2 ? Number.parseInt(line.slice(2, 4), 16) : null;
    const own = r.frames.some(({ bytes: b }) => (b[0] === 0x7f ? b[1] === service : b[0] === service + 0x40 && (pid === null || b[1] === pid)));
    // Data that failed the frame check (a bad checksum) is this request's answer, damaged.
    return own || (r.frames.length === 0 && holdsData(raw)) ? "own" : "foreign";
  }
  if (r.lines.length === 0) return "unsure";
  const first = r.lines[0] ?? "";
  let own = true;
  if (line === "ATZ" || line === "ATI") own = names(r);
  else if (line === "ATRV") own = parseVolts(first) !== null;
  else if (line === "ATDPN") own = /^A?[0-9A-C]$/i.test(first);
  else if (SETTING.test(line)) own = r.lines.some((l) => l.toUpperCase() === "OK");
  return own ? "own" : "foreign";
}

/** A line that was not written, because the reader still owes the prompt of an earlier one: an `[obd_timeout]`, but no sign of what the car would have answered. */
export class UnsentError extends BridgeError {
  constructor(message: string) {
    super("obd_timeout", message);
  }
}

const DEFAULT_TIMEOUT_MS = 3000;
const DEFAULT_FIRST_TIMEOUT_MS = 12_000;

interface Pending {
  resolve: (raw: string) => void;
  reject: (e: BridgeError) => void;
}

export class ElmSession {
  private readonly timeoutMs: number;
  private readonly firstTimeoutMs: number;
  private readonly spLine: string;
  private protocol: Protocol | null = null;
  private buf = "";
  private pending: Pending | null = null;
  /** A command timed out: its `>` has not come yet, and everything up to it is dropped. */
  private owed = false;
  private owedWaiter: (() => void) | null = null;
  /** When the last line was written (monotonic ms): an owed prompt is lost `firstTimeoutMs` after it. */
  private writtenAt = 0;
  /** The last reply was not its own line's: nothing but a resync is written next. */
  private outOfStep = false;
  /** `resync` is reading: what comes is kept also between two of its reads. */
  private recovering = false;
  private isLost = false;
  /** `ATI`'s answer, from `init`, in its `plain` form. */
  private identity = "";
  /** What the reader called itself in a resync that failed, when that is a name, but not one of an ELM327. */
  private unknownName: string | null = null;
  private queue: Promise<unknown> = Promise.resolve();
  private closedWhy: string | null = null;
  private readonly port: Port;

  constructor(port: Port, opts: ElmSessionOptions = {}) {
    this.port = port;
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.firstTimeoutMs = opts.firstTimeoutMs ?? DEFAULT_FIRST_TIMEOUT_MS;
    this.spLine = `ATSP${opts.protocol ?? "0"}`;
    port.onData((chunk) => this.onData(chunk));
    port.onClose((why) => this.onClosed(why));
  }

  /**
   * Resets and sets up the ELM, lets it find the bus with `0100`, then reads the protocol. `ATZ` and
   * `0100` get the first timeout. `[obd_reader_unavailable]` when the reader's
   * answers cannot be brought in step with the lines: before `0100`, so with no request written, or
   * at `ATDPN`, after it.
   */
  init(): Promise<ElmInfo> {
    return this.enqueue(() => this.open());
  }

  private async open(): Promise<ElmInfo> {
    await this.settled("ATZ", this.firstTimeoutMs);
    // Also after a good banner: it can be that of an ATZ the last session left running. And of ATE0
    // `E0` can be left, a request, so not even that is written to a reader that may be busy.
    await this.inStep();
    for (const line of ["ATE0", "ATL0", "ATS1", "ATH1", "ATAT1", this.spLine]) await this.settled(line);
    const ati = await this.settled("ATI");
    const elm = ati.kind === "text" ? ati.lines.join(" ") : "";
    this.identity = plain(elm);
    const first = await this.exchange("0100", this.firstTimeoutMs);
    if (first.kind === "status" && (first.status === "bus_init_error" || first.status === "unable_to_connect")) {
      throw new BridgeError(
        "obd_bus_init_failed",
        `The OBD reader answered but found no car on the bus (${cleanText(first.text, 80)}). ` +
          "The user needs to turn the ignition on (position 2, or the engine running) and ask again.",
      );
    }
    const dpnReply = await this.settled("ATDPN");
    const dpn = dpnReply.kind === "text" ? (dpnReply.lines[0] ?? "") : "";
    this.protocol = protocolFromDpn(dpn);
    return { elm, protocol: this.protocol, dpn };
  }

  /** One of `init`'s lines: an answer that is not surely its own gets one resync and the line again, where `?` or nothing is then the reader's answer. */
  private async settled(line: string, timeoutMs: number = this.timeoutMs): Promise<Reply> {
    if (this.outOfStep) await this.inStep();
    const once = await this.exchange(line, timeoutMs);
    if (judge(line, once) === "own") return once;
    this.outOfStep = true;
    await this.inStep();
    const again = await this.exchange(line, timeoutMs);
    if (judge(line, again) === "foreign") throw this.notInStep();
    return again;
  }

  /** `init`'s resync: longer than in a session, as the reader may still be resetting. */
  private async inStep(): Promise<void> {
    if (!(await this.resync(this.firstTimeoutMs))) throw this.notInStep();
  }

  /**
   * Writes one line (after the lines queued before it) and returns its parsed reply. Throws
   * `[obd_line_refused]` from the port's gate (nothing written), `[obd_timeout]` when no prompt came
   * in time (nothing more written), an `UnsentError` (also `[obd_timeout]`) when an earlier line's is
   * still owed or the session is lost (this one not written),
   * `[obd_reader_unavailable]` once the link is closed.
   */
  send(line: string, timeoutMs: number = this.timeoutMs): Promise<Reply> {
    return this.enqueue(() => this.exchange(line, timeoutMs));
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn);
    this.queue = run.catch(() => {});
    return run;
  }

  /** The reader has stopped answering: only a new session can tell more. Its owner closes it. */
  get lost(): boolean {
    return this.isLost;
  }

  /** A line's prompt has not come, or the last reply was not its line's: the reader may be working, so nothing is to be written. */
  get promptOwed(): boolean {
    return this.owed || this.outOfStep;
  }

  /** The longest a `send` with the ordinary timeout takes: the wait for an owed prompt, the resync, then its own. */
  get longestSendMs(): number {
    return 3 * this.timeoutMs;
  }

  /** `ATRV` as volts; null when the reader's answer is not a voltage. */
  async volts(): Promise<number | null> {
    const r = await this.send("ATRV");
    return r.kind === "text" ? parseVolts(r.lines[0] ?? "") : null;
  }

  close(): void {
    this.port.close();
    // A port that reports nothing on close still ends the session.
    this.onClosed("closed");
  }

  private async exchange(line: string, timeoutMs: number): Promise<Reply> {
    if (this.closedWhy !== null) throw this.unavailable();
    if (this.isLost) throw this.stoppedAnswering(line);
    const searchLeft = this.owed ? this.writtenAt + this.firstTimeoutMs - performance.now() : 0;
    if (this.owed && searchLeft > 0) await this.waitOwed(Math.min(this.timeoutMs, searchLeft));
    if (this.closedWhy !== null) throw this.unavailable();
    if (this.owed && searchLeft > this.timeoutMs) {
      throw new UnsentError(
        `The OBD reader is still working on an earlier line, so ${cleanText(line, 40)} was not sent (waited ${this.timeoutMs} ms). ` +
          "Ask again once; if it keeps timing out, the car may have switched the bus off or the reader lost power.",
      );
    }
    if ((this.owed || this.outOfStep) && !(await this.resync(this.timeoutMs))) throw this.stoppedAnswering(line);
    // Whatever came after the last prompt (stray output) is not this line's.
    this.buf = "";
    const raw = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending = null;
        this.owed = true;
        reject(
          new BridgeError(
            "obd_timeout",
            `The OBD reader did not answer ${cleanText(line, 40)} within ${timeoutMs} ms. Nothing more was sent to it. ` +
              "Ask again once; if it keeps timing out, the car may have switched the bus off or the reader lost power.",
          ),
        );
      }, timeoutMs);
      this.pending = {
        resolve: (r) => {
          clearTimeout(timer);
          resolve(r);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      };
      try {
        this.port.write(line);
        this.writtenAt = performance.now();
      } catch (e) {
        clearTimeout(timer);
        this.pending = null;
        reject(e);
      }
    });
    const reply = parseReply(line, raw, this.protocol);
    this.outOfStep = judge(line, reply, raw) === "foreign";
    return reply;
  }

  /**
   * Brings a reader that may be working, or be a line behind, back to its prompt; false, and the
   * session `lost`, when that fails within `ms`. Only `ATI` is written. It is in step when the first
   * thing the reader says to an `ATI` is its name and it then says nothing more for a while: another
   * line's late reply, `STOPPED` or the answer to what was left of a cut line all make that false,
   * and the `ATI` is asked again once the reader is quiet. Each pause is twice the last: what was
   * left of a line can be a new reset or search, which an `ATI` too soon would only start again. The
   * name has to be followed by as long a quiet: a slow reader's name can be the last `ATI`'s.
   */
  private async resync(ms: number): Promise<boolean> {
    const until = performance.now() + ms;
    const left = () => until - performance.now();
    const quietMs = this.timeoutMs / QUIET_PART;
    let pauseMs = quietMs;
    /** Reads until nothing has come for `forMs`; whether nothing came at all, for that whole time. */
    const silence = async (forMs: number): Promise<boolean> => {
      for (let none = true; left() > 0; ) {
        const whole = left() >= forMs;
        if ((await this.nextPrompt(Math.min(left(), forMs))) !== null) none = false;
        // Text with no prompt yet is a reply on its way.
        else if (this.buf.replace(/[\0\s]/g, "") === "") return none && whole;
      }
      return false;
    };
    let before = "";
    this.unknownName = null;
    this.owed = false;
    this.buf = "";
    this.recovering = true;
    try {
      // After an answer that was not its line's, what is left of that line may be about to start.
      if (this.outOfStep) await silence(quietMs);
      while (left() > 0) {
        this.buf = "";
        this.port.write("ATI");
        const first = await this.nextPrompt(Math.min(left(), this.timeoutMs));
        if (first !== null && this.isName(first) && (await silence(pauseMs))) {
          this.outOfStep = false;
          this.unknownName = null;
          return true;
        }
        // The same name twice running: that is what it is called, not another line's late answer.
        const name = first === null ? "" : otherName(first);
        this.unknownName = name !== "" && name === before ? name : null;
        before = name;
        await silence(pauseMs);
        pauseMs *= 2;
      }
    } finally {
      this.recovering = false;
    }
    this.owed = true;
    this.isLost = true;
    return false;
  }

  private isName(raw: string): boolean {
    const r = parseReply("ATI", raw, null);
    return r.kind === "text" && (this.identity === "" ? names(r) : plain(r.lines.join("")).includes(this.identity));
  }

  /** What comes up to the next `>`; null when none comes within `ms`. */
  private nextPrompt(ms: number): Promise<string | null> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending = null;
        resolve(null);
      }, ms);
      this.pending = {
        resolve: (r) => {
          clearTimeout(timer);
          resolve(r);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      };
      this.deliver();
    });
  }

  private notInStep(): BridgeError {
    this.outOfStep = true;
    if (this.unknownName !== null) {
      return new BridgeError(
        "obd_reader_unavailable",
        `The OBD reader answered "${cleanText(this.unknownName, 40)}" to ATI, the question for its name. The bridge does not know it as an ELM327, ` +
          "so it was not used and the car was asked nothing more. The user needs an ELM327 reader, or one that says it is one.",
      );
    }
    return new BridgeError(
      "obd_reader_unavailable",
      "The OBD reader's answers are out of step with what it is sent, so it was not used and the car was asked nothing more. " +
        "The user needs to unplug the reader, plug it back in with the ignition on, then ask again.",
    );
  }

  private stoppedAnswering(line: string): UnsentError {
    return new UnsentError(
      `The OBD reader has stopped answering, so ${cleanText(line, 40)} was not sent. ` +
        "Ask again once; if it keeps timing out, the car may have switched the bus off or the reader lost power.",
    );
  }

  /** Waits for a timed-out command's late prompt, writing nothing; gives up after `ms`. */
  private waitOwed(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.owedWaiter = null;
        resolve();
      }, ms);
      this.owedWaiter = () => {
        clearTimeout(timer);
        this.owedWaiter = null;
        resolve();
      };
    });
  }

  private onData(chunk: Buffer): void {
    let s = chunk.toString("latin1");
    if (this.owed) {
      const i = s.indexOf(">");
      if (i < 0) return;
      s = s.slice(i + 1);
      this.owed = false;
      this.owedWaiter?.();
    }
    // Output with no command waiting (unsolicited, or after a prompt) is dropped.
    if (this.pending === null && !this.recovering) return;
    this.buf += s;
    this.deliver();
  }

  /** Hands what came up to a `>` to the one that waits for it. */
  private deliver(): void {
    const p = this.pending;
    const i = this.buf.indexOf(">");
    if (p === null || i < 0) return;
    const raw = this.buf.slice(0, i);
    this.buf = this.buf.slice(i + 1);
    this.pending = null;
    p.resolve(raw);
  }

  private onClosed(why: string): void {
    if (this.closedWhy !== null) return;
    this.closedWhy = why;
    const p = this.pending;
    this.pending = null;
    p?.reject(this.unavailable());
    this.owedWaiter?.();
  }

  private unavailable(): BridgeError {
    return new BridgeError(
      "obd_reader_unavailable",
      `The link to the OBD reader is closed (${cleanText(this.closedWhy ?? "closed", 120)}). ` +
        "The user needs to check the reader is in the OBD port with the ignition on, then ask again.",
    );
  }
}
