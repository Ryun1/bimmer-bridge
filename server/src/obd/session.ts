import { BridgeError, cleanText } from "../errors.js";
import { parseVolts, protocolFromDpn } from "./decode.js";
import type { Port } from "./port.js";
import { echoes, holdsData, parseReply, type Protocol, type Reply, type Status } from "./reply.js";

/**
 * One conversation with an ELM327 over a `Port`: write a line, collect everything up to the `>`
 * prompt, parse it. The pitfalls it handles are the transport spike's §5
 * (docs/history/spikes/2026-12-05-obd-reader-and-transport.md):
 * - the prompt can come in a chunk of its own (#8): text is kept until `>`;
 * - any character written while the ELM works aborts it with `STOPPED` (#3): one line at a time
 *   (an in-process FIFO), and after a timeout nothing is written "to unstick" it;
 * - a line is a request only as a whole: a reader that is written to while it works can drop the
 *   start of the line, and what is then left can be another request (of `0104`, `04`: clear codes),
 *   past the port's gate. So a request is written only while the session is `in step`: every line
 *   before it has had its own answer;
 * - a prompt ends a line in one place, `onPrompt`, with all the text before it, whenever it comes: in
 *   time, late, or with no line open. Unless `judge` finds it the open line's own answer, the
 *   session is out of step, and only `resync`, which writes `ATI` alone (no part of it is a
 *   request), brings it back. A new session knows nothing of what the last one left running, so it
 *   starts out of step, and `init` with a resync;
 * - an answer that comes after its timeout is never handed to the next line. That one waits for it (up
 *   to one timeout) and, while a bus search may still run, then fails unsent. Once the time a search
 *   is given is over the prompt counts as lost and the session resyncs; no answer to that is a lost
 *   session (`lost`);
 * - echo is on again after `ATZ` until `ATE0` (#9): the parser strips an echo of the sent line. In a
 *   session in use an echo means that the reader has restarted by itself (a voltage dip while the
 *   engine is cranked) and has lost its settings: the resync is then followed by the same settings;
 * - every setting is answered `OK`, so a stray one among them leaves the session a line behind with
 *   nothing to show it. Both set-ups therefore end with `ATI`, whose answer no setting gives, and
 *   with a pause after it, as a reader that restarts gives the same name in its banner.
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

/** What a setting is given of a timeout (1 s of 3 s) when a reader is set up again: none needs the bus, and one lost prompt must not use up the time of the others. */
const SETTING_PART = 3;

/** Whether a reply can be the answer to its line: `own`; `foreign`, another line's or a stopped one's; `unsure`, `?` or nothing for an `AT` line, or one whose answer is not known. */
type Verdict = "own" | "unsure" | "foreign";

/** The name an ELM327 or a clone of one gives itself. The car's reader: `ELM327 v2.2` (docs/history/results/2026-12-20-obd-first-run.md). */
const READER_NAME = /ELM|OBD|\bv\d+\.\d/i;
/** The lines a reader answers with `OK`. */
const SETTING = /^AT((E|L|S|H|AT|SP)[0-9A-C]|PC|D|ST[0-9A-F]{2})$/;

const names = (r: Reply): boolean => r.kind === "text" && READER_NAME.test(r.lines.join(" "));
const saysNothing = (text: string): boolean => /^[\0\s]*$/.test(text);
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
 * the reply before it was parsed, which drops what is not a frame; `identity` is the reader's own
 * name in its `plain` form, "" before it is known.
 */
function judge(line: string, r: Reply, raw: string, identity: string): Verdict {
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
  let own: boolean;
  if (line === "ATI" && identity !== "") own = plain(r.lines.join("")).includes(identity);
  else if (line === "ATI" || line === "ATZ" || line === "ATWS") own = names(r);
  else if (line === "ATRV") own = parseVolts(first) !== null;
  else if (line === "ATDPN") own = /^A?[0-9A-C]$/i.test(first);
  else if (SETTING.test(line)) own = r.lines.some((l) => l.toUpperCase() === "OK");
  // A line the session does not send itself: nothing here says what its answer looks like.
  else return "unsure";
  return own ? "own" : "foreign";
}

/** A line that was not written, because the reader still owes the prompt of an earlier one: an `[obd_timeout]`, but no sign of what the car would have answered. */
export class UnsentError extends BridgeError {
  constructor(message: string) {
    super("obd_timeout", message);
  }
}

/** The statuses that say the reader found no car, however often it is asked. */
const NO_CAR: ReadonlySet<Status> = new Set(["bus_init_error", "unable_to_connect"]);

/** The settings `init` makes, before the protocol's. */
const SETTINGS = ["ATE0", "ATL0", "ATS1", "ATH1", "ATAT1"];
/** The protocols policy/obd.json lets a session choose, as `ATDPN` names them (`A`: found by a search). */
const KNOWN_PROTOCOL = /^A?([345])$/;

const DEFAULT_TIMEOUT_MS = 3000;
const DEFAULT_FIRST_TIMEOUT_MS = 12_000;

/** A line that was written and has had no prompt yet. */
interface OpenLine {
  text: string;
  /** When it was written (monotonic ms): its prompt is lost `firstTimeoutMs` after it. */
  at: number;
  /** An `unsure` answer is taken for its own: the line was asked again right after a resync. */
  unsureIsOwn: boolean;
  /** Its timeout is over, and nobody is given its answer. */
  late: boolean;
}

/** What came before one prompt, judged against the line that was open. */
interface Ended {
  reply: Reply;
  raw: string;
  verdict: Verdict;
}

/** `[obd_timeout]` from `init`: the port opened, and the reader has not said one thing since, `ATZ` included. */
export class SilentReaderError extends BridgeError {
  constructor(message: string) {
    super("obd_timeout", message);
  }
}

export class ElmSession {
  private readonly timeoutMs: number;
  private readonly firstTimeoutMs: number;
  /** The protocol's line: as asked for, then with the protocol `init` found, so that a reader set up again need not search for it. */
  private spLine: string;
  private protocol: Protocol | null = null;
  /** All the reader has said since its last prompt. */
  private text = "";
  /** The line the next prompt ends; null: the reader has nothing to answer. */
  private open: OpenLine | null = null;
  /** `new`: not yet in step. `onPrompt` and `onData` alone take it out of step; `resync` alone brings it in step; it or `ready` finds it lost. */
  private step: "new" | "in step" | "out of step" | "lost" = "new";
  /** The last prompt there was. */
  private last: Ended | null = null;
  /** Told of the next prompt, or (null) of the link's end. */
  private waiter: ((e: Ended | null) => void) | null = null;
  /** `init`'s `ATE0` was obeyed, so an echo is news. */
  private echoOff = false;
  /** What a reader that has restarted has yet to be sent again: its settings, then `ATI`. */
  private settingsDue: string[] = [];
  /** The settings this reader answered with `?` or nothing, twice. */
  private readonly unknownSettings = new Set<string>();
  /** Told when a reader that had restarted is set up again, before the next line is written. */
  onSetUpAgain: (() => void) | null = null;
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
    return this.enqueue(() => this.setUp());
  }

  private async setUp(): Promise<ElmInfo> {
    try {
      await this.settled("ATZ", this.firstTimeoutMs);
    } catch (e) {
      if (e instanceof BridgeError && e.code === "obd_timeout" && this.last === null && saysNothing(this.text)) throw new SilentReaderError(e.message);
      throw e;
    }
    // Also after a good banner: it can be that of an ATZ the last session left running. And of ATE0
    // `E0` can be left, a request, so not even that is written to a reader that may be busy.
    await this.inStep();
    for (const line of [...SETTINGS, this.spLine]) await this.settled(line);
    // The settings' answers are all alike: the name, and a pause after it, before the first request.
    this.step = "new";
    await this.inStep();
    const ati = this.last;
    this.echoOff = ati !== null && !echoes("ATI", ati.raw);
    const elm = ati?.reply.kind === "text" ? ati.reply.lines.join(" ") : "";
    this.identity = plain(elm);
    await this.askCar();
    const dpnReply = await this.settled("ATDPN");
    const dpn = dpnReply.kind === "text" ? (dpnReply.lines[0] ?? "") : "";
    this.protocol = protocolFromDpn(dpn);
    const known = KNOWN_PROTOCOL.exec(dpn)?.[1];
    if (known !== undefined) this.spLine = `ATSP${known}`;
    return { elm, protocol: this.protocol, dpn };
  }

  /**
   * Whether the car is still there, for a session that has been open a while: `[obd_bus_init_failed]`,
   * as from `init`, when it is not. `NO DATA` is asked once more: a reader whose bus went quiet may
   * only then try to open it again.
   */
  findCar(): Promise<void> {
    return this.enqueue(async () => {
      if (this.answers(await this.askCar())) return;
      const again = await this.askCar();
      if (this.answers(again)) return;
      if (again.kind === "status" && REQUEST_ENDS.has(again.status)) throw noCar(again.text);
      throw this.notInStep();
    });
  }

  /** The reply just had is the car's: its data, damaged or not. */
  private answers(r: Reply): boolean {
    return r.kind === "frames" && this.last?.verdict === "own";
  }

  /** `0100`, with the time for a bus search. */
  private async askCar(): Promise<Reply> {
    const r = await this.exchange("0100", this.firstTimeoutMs);
    if (r.kind === "status" && NO_CAR.has(r.status)) throw noCar(r.text);
    return r;
  }

  /**
   * One of `init`'s lines: an answer that is not surely its own gets one resync and the line again,
   * where `?` or nothing is then the reader's answer. `ATZ` alone goes out whatever the reader is
   * doing: it is no request, and no part of it is one.
   */
  private async settled(line: string, timeoutMs: number = this.timeoutMs): Promise<Reply> {
    if (line !== "ATZ" && this.step !== "in step") await this.inStep();
    const once = await this.answered(line, timeoutMs);
    if (once.verdict === "own") return once.reply;
    await this.inStep();
    const again = await this.answered(line, timeoutMs, true);
    if (again.verdict === "foreign") throw this.notInStep();
    if (again.verdict === "unsure") this.unknownSettings.add(line);
    return again.reply;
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
    return this.step === "lost";
  }

  /** A line's prompt has not come in time, or the session is not in step: the reader may be working, so nothing is to be written. */
  get promptOwed(): boolean {
    return this.open?.late === true || this.step !== "in step";
  }

  /** The longest a `send` with the ordinary timeout takes: the wait for an owed prompt, the resync and any new set-up (two timeouts), then its own. */
  get longestSendMs(): number {
    return 4 * this.timeoutMs;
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

  /** Writes `line` once the session is in step, and gives its reply. */
  private async exchange(line: string, timeoutMs: number): Promise<Reply> {
    if (this.closedWhy !== null) throw this.unavailable();
    if (this.step === "lost") throw this.stoppedAnswering(line);
    if (this.open !== null) {
      const searchLeft = this.open.at + this.firstTimeoutMs - performance.now();
      if (searchLeft > 0) await this.nextPrompt(Math.min(this.timeoutMs, searchLeft));
      if (this.open !== null && searchLeft > this.timeoutMs) {
        throw new UnsentError(
          `The OBD reader is still working on an earlier line, so ${cleanText(line, 40)} was not sent (waited ${this.timeoutMs} ms). ` +
            "Ask again once; if it keeps timing out, the car may have switched the bus off or the reader lost power.",
        );
      }
    }
    // A lost session cannot always be opened again (classic Bluetooth), so there is time for a second ATI.
    await this.ready(line, 2 * this.timeoutMs);
    return (await this.answered(line, timeoutMs)).reply;
  }

  /** `write`, with no prompt in time as `[obd_timeout]`: the line then stays open. */
  private async answered(line: string, timeoutMs: number, unsureIsOwn = false): Promise<Ended> {
    const ended = await this.write(line, timeoutMs, unsureIsOwn);
    if (ended !== null) return ended;
    throw new BridgeError(
      "obd_timeout",
      `The OBD reader did not answer ${cleanText(line, 40)} within ${timeoutMs} ms. Nothing more was sent to it. ` +
        "Ask again once; if it keeps timing out, the car may have switched the bus off or the reader lost power.",
    );
  }

  /** The one place a line is written: it is then the open one. Gives what ended it; null when no prompt comes within `ms`. */
  private async write(text: string, ms: number, unsureIsOwn = false): Promise<Ended | null> {
    if (this.closedWhy !== null) throw this.unavailable();
    const before = this.open;
    // The callers see to this; it is here so that no path can miss it.
    if (text !== "ATI" && text !== "ATZ" && (before !== null || this.step !== "in step")) throw this.stoppedAnswering(text);
    const line: OpenLine = { text, at: performance.now(), unsureIsOwn, late: false };
    this.open = line;
    try {
      this.port.write(text);
    } catch (e) {
      this.open = before;
      throw e;
    }
    // A port may hand over the answer inside its write.
    const ended = this.open === line ? await this.nextPrompt(ms) : this.last;
    if (ended === null) line.late = true;
    return ended;
  }

  /**
   * Makes the reader ready for `line`: a resync when it is not in step, then the settings again when it
   * has restarted. Throws, `line` unsent, when that takes over `ms`. A reader that took some of its
   * settings is given the rest before the next line; one that was asked and took none is `lost`.
   */
  private async ready(line: string, ms: number): Promise<void> {
    const until = performance.now() + ms;
    let asked = 0;
    let taken = 0;
    for (;;) {
      if ((this.open !== null || this.step !== "in step") && !(await this.resync(until - performance.now()))) throw this.stoppedAnswering(line);
      // `ATPC` is the last line there is: it needs no settings.
      if (this.settingsDue.length === 0 || line === "ATPC") return;
      if (!this.timeForSetting(until)) {
        if (asked > 0 && taken === 0) {
          this.step = "lost";
          throw this.stoppedAnswering(line);
        }
        throw new UnsentError(`The OBD reader restarted by itself and is still being set up again, so ${cleanText(line, 40)} was not sent. Ask again once.`);
      }
      asked++;
      taken += await this.setAgain(until);
    }
  }

  /** Sends the reader what is due, up to a line that does not get its own answer (a resync comes first, then that one again); how many it took. */
  private async setAgain(until: number): Promise<number> {
    let taken = 0;
    for (let line = this.settingsDue[0]; line !== undefined; line = this.settingsDue[0]) {
      // Not begun: a line cut short by the clock would put a reader that answers out of step.
      if (!this.timeForSetting(until)) return taken;
      const ended = await this.write(line, this.timeoutMs / SETTING_PART, this.unknownSettings.has(line));
      if (ended === null || this.step !== "in step") return taken;
      // The name can be the banner of a reader that has restarted again, and is about to run this ATI.
      if (line === "ATI" && !((await this.quiet(this.timeoutMs / QUIET_PART, until - performance.now())) && this.last === ended)) return taken;
      this.settingsDue.shift();
      taken++;
    }
    this.onSetUpAgain?.();
    return taken;
  }

  /** Whether the next line that is due, `ATI` with its pause, can be done by `until`. */
  private timeForSetting(until: number): boolean {
    const pauseMs = this.settingsDue[0] === "ATI" ? this.timeoutMs / QUIET_PART : 0;
    return until - performance.now() >= this.timeoutMs / SETTING_PART + pauseMs;
  }

  /**
   * Brings a reader that may be working, or be a line behind, back to its prompt; false, and the
   * session `lost`, when that fails within `ms`. Only `ATI` is written. It is in step when the first
   * thing the reader says to an `ATI` is its name and it then says nothing more for a while: another
   * line's late reply, `STOPPED` or the answer to what was left of a cut line all make that false,
   * and the `ATI` is asked again once the reader is quiet. Each pause is twice the last: what was
   * left of a line can be a new reset or search, which an `ATI` too soon would only start again. The
   * name has to be followed by as long a quiet: a slow reader's name can be the last `ATI`'s.
   * This is the one place that puts a session back in step.
   */
  private async resync(ms: number): Promise<boolean> {
    const until = performance.now() + ms;
    const left = () => until - performance.now();
    let pauseMs = this.timeoutMs / QUIET_PART;
    let before = "";
    this.unknownName = null;
    // After an answer that was not its line's, what is left of that line may be about to start.
    if (this.step === "out of step") await this.quiet(pauseMs, left());
    this.step = "out of step";
    while (left() > 0) {
      const first = await this.write("ATI", Math.min(left(), this.timeoutMs));
      const quiet = await this.quiet(pauseMs, left());
      if (quiet && first?.verdict === "own" && this.last === first) {
        this.unknownName = null;
        this.step = "in step";
        return true;
      }
      // The same name twice running: that is what it is called, not another line's late answer.
      const name = first === null ? "" : otherName(first.raw);
      this.unknownName = name !== "" && name === before ? name : null;
      before = name;
      pauseMs *= 2;
    }
    this.step = "lost";
    return false;
  }

  /**
   * Waits until the reader has said nothing for `ms`; false when that takes over `limitMs`, or over a
   * timeout more than `ms`: text whose prompt never comes must not use up the time for the next `ATI`.
   */
  private async quiet(ms: number, limitMs: number): Promise<boolean> {
    const until = performance.now() + Math.min(limitMs, ms + this.timeoutMs);
    for (;;) {
      const left = until - performance.now();
      if (left <= 0) return false;
      const ended = await this.nextPrompt(Math.min(left, ms));
      // Text with no prompt yet is a reply on its way.
      if (ended === null && saysNothing(this.text)) return left >= ms;
    }
  }

  /** What the next prompt ends; null when none comes within `ms`. */
  private async nextPrompt(ms: number): Promise<Ended | null> {
    const ended = await new Promise<Ended | null>((resolve) => {
      const timer = setTimeout(() => this.waiter?.(null), ms);
      this.waiter = (e) => {
        clearTimeout(timer);
        this.waiter = null;
        resolve(e);
      };
    });
    if (this.closedWhy !== null) throw this.unavailable();
    return ended;
  }

  private notInStep(): BridgeError {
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

  private onData(chunk: Buffer): void {
    const parts = (this.text + chunk.toString("latin1")).split(">");
    this.text = parts.pop() ?? "";
    for (const raw of parts) this.onPrompt(raw);
    // Nobody asked: the reader restarted, or is a line behind.
    if (this.open === null && !saysNothing(this.text)) this.outOfStep();
  }

  /** The one place a prompt ends a line. `raw` is all the reader said since the prompt before. */
  private onPrompt(raw: string): void {
    const line = this.open;
    this.open = null;
    const reply = parseReply(line?.text ?? "", raw, this.protocol);
    const verdict = line === null ? "foreign" : judge(line.text, reply, raw, this.identity);
    // Not `ATE0`'s own: the echo is still on when the reader reads it.
    if (line !== null && line.text !== "ATE0" && this.echoOff && echoes(line.text, raw)) {
      this.settingsDue = [...SETTINGS, this.spLine, "ATI"];
      this.outOfStep();
    }
    if (verdict === "foreign" || (verdict === "unsure" && line?.unsureIsOwn !== true)) this.outOfStep();
    this.last = { reply, raw, verdict };
    this.waiter?.(this.last);
  }

  private outOfStep(): void {
    if (this.step !== "lost") this.step = "out of step";
  }

  private onClosed(why: string): void {
    if (this.closedWhy !== null) return;
    this.closedWhy = why;
    this.waiter?.(null);
  }

  private unavailable(): BridgeError {
    return new BridgeError(
      "obd_reader_unavailable",
      `The link to the OBD reader is closed (${cleanText(this.closedWhy ?? "closed", 120)}). ` +
        "The user needs to check the reader is in the OBD port with the ignition on, then ask again.",
    );
  }
}

function noCar(answer: string): BridgeError {
  return new BridgeError(
    "obd_bus_init_failed",
    `The OBD reader answered but found no car on the bus (${cleanText(answer, 80)}). ` +
      "The user needs to turn the ignition on (position 2, or the engine running) and ask again.",
  );
}
