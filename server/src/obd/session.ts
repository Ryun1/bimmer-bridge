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
 *   command. The next command waits (up to one timeout) for that late prompt first, and when it has
 *   not come (a bus search can outlast both) times out unsent: written, it would abort the search,
 *   be lost itself, and get the search's `STOPPED` as its answer;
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

/** This many timeouts in a row are a lost link: the reader is dead or stuck, and only a new session can tell. */
export const TIMEOUTS_FOR_LOST = 3;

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
  private queue: Promise<unknown> = Promise.resolve();
  private closedWhy: string | null = null;
  private timeouts = 0;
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
   * in time (nothing more written) or while an earlier line's is still owed (this one not written),
   * `[obd_reader_unavailable]` once the link is closed.
   */
  send(line: string, timeoutMs: number = this.timeoutMs): Promise<Reply> {
    const run = this.queue.then(async () => {
      try {
        const reply = await this.exchange(line, timeoutMs);
        this.timeouts = 0;
        return reply;
      } catch (e) {
        if (e instanceof BridgeError && e.code === "obd_timeout") this.timeouts++;
        throw e;
      }
    });
    this.queue = run.catch(() => {});
    return run;
  }

  /** Sends that timed out since the last one that was answered. */
  get timeoutsInARow(): number {
    return this.timeouts;
  }

  /** The longest a `send` with the ordinary timeout takes: the wait for an owed prompt, then its own. */
  get longestSendMs(): number {
    return 2 * this.timeoutMs;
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
    if (this.owed) await this.waitOwed(this.timeoutMs);
    if (this.closedWhy !== null) throw this.unavailable();
    if (this.owed) {
      throw new BridgeError(
        "obd_timeout",
        `The OBD reader is still working on an earlier line, so ${cleanText(line, 40)} was not sent (waited ${this.timeoutMs} ms). ` +
          "Ask again once; if it keeps timing out, the car may have switched the bus off or the reader lost power.",
      );
    }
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
      } catch (e) {
        clearTimeout(timer);
        this.pending = null;
        reject(e);
      }
    });
    return parseReply(line, raw, this.protocol);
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
    if (this.pending === null) return;
    this.buf += s;
    const i = this.buf.indexOf(">");
    if (i < 0) return;
    const raw = this.buf.slice(0, i);
    this.buf = "";
    const p = this.pending;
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
