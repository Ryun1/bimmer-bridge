import { BridgeError, cleanText } from "../errors.js";
import { parseVolts, protocolFromDpn } from "./decode.js";
import type { Port } from "./port.js";
import { parseReply, type Protocol, type Reply } from "./reply.js";

/**
 * One conversation with an ELM327 over a `Port`: write a line, collect everything up to the `>`
 * prompt, parse it. The pitfalls it handles are the transport spike's §5
 * (docs/history/spikes/2026-12-05-obd-reader-and-transport.md):
 * - the prompt can come in a chunk of its own (#8): replies are buffered until `>`;
 * - any character written while the ELM works aborts it with `STOPPED` (#3): one line at a time
 *   (an in-process FIFO), and after a timeout nothing is written "to unstick" it;
 * - a reply that comes after its timeout is owed: it is read and dropped, never handed to the next
 *   command. The next command waits (up to one timeout) for that late prompt first and, while a bus
 *   search may still run, then fails unsent. Once the time a search is given is over the prompt counts as lost
 *   and `recover` asks the reader for a new one, with `ATI` only; no answer to that is a lost session (`lost`);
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

/**
 * After a prompt that was not the `ATI`'s own, its answer follows within this part of a timeout
 * (500 ms of 3 s: `ATI` needs no bus); else the reader dropped the `ATI` when it stopped the old line.
 */
const SETTLE_PART = 6;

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
  /** `recover` is reading: what comes is kept also between two of its reads. */
  private recovering = false;
  private isLost = false;
  /** `ATI`'s answer, from `init`. */
  private identity = "";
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

  /** Resets and sets up the ELM, lets it find the bus with `0100`, then reads the protocol. `ATZ` and `0100` get the first timeout. */
  async init(): Promise<ElmInfo> {
    await this.send("ATZ", this.firstTimeoutMs);
    for (const line of ["ATE0", "ATL0", "ATS1", "ATH1", "ATAT1", this.spLine]) await this.send(line);
    const ati = await this.send("ATI");
    const elm = ati.kind === "text" ? ati.lines.join(" ") : "";
    this.identity = elm;
    const first = await this.send("0100", this.firstTimeoutMs);
    if (first.kind === "status" && (first.status === "bus_init_error" || first.status === "unable_to_connect")) {
      throw new BridgeError(
        "obd_bus_init_failed",
        `The OBD reader answered but found no car on the bus (${cleanText(first.text, 80)}). ` +
          "The user needs to turn the ignition on (position 2, or the engine running) and ask again.",
      );
    }
    const dpnReply = await this.send("ATDPN");
    const dpn = dpnReply.kind === "text" ? (dpnReply.lines[0] ?? "") : "";
    this.protocol = protocolFromDpn(dpn);
    return { elm, protocol: this.protocol, dpn };
  }

  /**
   * Writes one line (after the lines queued before it) and returns its parsed reply. Throws
   * `[obd_line_refused]` from the port's gate (nothing written), `[obd_timeout]` when no prompt came
   * in time (nothing more written), an `UnsentError` (also `[obd_timeout]`) when an earlier line's is
   * still owed or the session is lost (this one not written),
   * `[obd_reader_unavailable]` once the link is closed.
   */
  send(line: string, timeoutMs: number = this.timeoutMs): Promise<Reply> {
    const run = this.queue.then(() => this.exchange(line, timeoutMs));
    this.queue = run.catch(() => {});
    return run;
  }

  /** The reader has stopped answering: only a new session can tell more. Its owner closes it. */
  get lost(): boolean {
    return this.isLost;
  }

  /** A line timed out and its prompt has not come: the reader may still be working on it, so nothing is to be written. */
  get promptOwed(): boolean {
    return this.owed;
  }

  /** The longest a `send` with the ordinary timeout takes: the wait for an owed prompt, `recover`, then its own. */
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
    if (this.owed) await this.recover(line);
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
    return parseReply(line, raw, this.protocol);
  }

  /**
   * Gets a reader whose prompt is lost back to one, or finds that it has stopped answering. Only
   * `ATI` is written: should the reader be working after all, it stops, and can drop the start of what
   * it is sent, and what is then left of a request can be another one (of `0104`, `04`: clear codes),
   * past the port's gate. No part of `ATI` is a request. Its answer names the reader, so a prompt that
   * comes for the old line now is told apart: everything before that answer is dropped.
   */
  private async recover(line: string): Promise<void> {
    const until = performance.now() + this.timeoutMs;
    const own = this.identity === "" ? "ELM" : this.identity;
    this.owed = false;
    this.buf = "";
    this.recovering = true;
    try {
      this.port.write("ATI");
      let otherPrompt = false;
      let askedAgain = false;
      for (;;) {
        const left = until - performance.now();
        if (left <= 0) break;
        const raw = await this.nextPrompt(otherPrompt ? Math.min(left, this.timeoutMs / SETTLE_PART) : left);
        if (raw?.includes(own)) {
          // Asked twice, the first answer may only have been slow: the second's is not the next line's.
          if (askedAgain) await this.nextPrompt(this.timeoutMs / SETTLE_PART);
          return;
        }
        if (raw !== null) otherPrompt = true;
        else if (otherPrompt && performance.now() < until) {
          // The reader is at its prompt and the ATI was dropped: ask again.
          this.port.write("ATI");
          askedAgain = true;
          otherPrompt = false;
        } else break;
      }
    } finally {
      this.recovering = false;
    }
    this.owed = true;
    this.isLost = true;
    throw this.stoppedAnswering(line);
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
