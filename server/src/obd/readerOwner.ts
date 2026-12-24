import { BridgeError } from "../errors.js";
import { LogEndedError } from "./logger.js";
import type { Port } from "./port.js";
import { ElmSession, type ElmInfo, type ElmSessionOptions } from "./session.js";

/**
 * Who holds the open reader, as one value. Every state but `idle` names the one link there is, so
 * there is never a second: a link is made only from `idle`, or by a log whose last one is gone.
 */
export type ReaderState =
  /** No link: the reader is released. */
  | { name: "idle" }
  /** The reader is being opened and set up (seconds; a Bluetooth LE scan up to ~20). */
  | { name: "opening"; link: ReaderLink; for: "one-shot" | "log" }
  /** Open, with no log. Not in use, it is closed after a while. */
  | { name: "ready"; link: ReaderLink; inUse: boolean }
  /** A log's, from its start on (`log` null: it has the reader, and is not a log yet). The link may be down, or a new one on its way. */
  | { name: "logging"; link: ReaderLink; log: RunningLog | null }
  /** Being released: `ATPC` and the port's close, or an open nobody wants any more, which is closed when it comes. */
  | { name: "closing"; link: ReaderLink }
  /** The recorder is on its way out: no link is made any more. The one there is ends with the work in flight. */
  | { name: "shutdown"; link: ReaderLink | null };

export type ReaderEvent =
  | { type: "open"; link: ReaderLink; for: "one-shot" | "log" }
  | { type: "opened"; link: ReaderLink }
  /** A one-shot, or a log's start, takes the reader that is open. */
  | { type: "take"; for: "one-shot" | "log" }
  /** The one-shot is done. */
  | { type: "done" }
  /** The start has become a log. */
  | { type: "begun"; log: RunningLog }
  /** The start came to nothing. `keep`: the reader was open before it, and stays so. */
  | { type: "not begun"; keep: boolean }
  /** The log's link was lost: a new one. */
  | { type: "reopen"; link: ReaderLink }
  | { type: "log ended"; log: RunningLog }
  /** `obd_log_stop`. A log that runs ends by itself and says so (`log ended`). */
  | { type: "stop" }
  /** The link closed from the reader's side. */
  | { type: "dropped"; link: ReaderLink }
  /** The port is released, or was never opened. */
  | { type: "gone"; link: ReaderLink }
  /** Not used for a while. */
  | { type: "unused" }
  | { type: "shutdown" };

/** An open reader. */
export interface OpenReader {
  session: ElmSession;
  info: ElmInfo;
}

/** One open of the reader, from the asking to the release of its port. */
export interface ReaderLink {
  /** Rejects when the open or the set-up failed, the port then released. */
  readonly opened: Promise<OpenReader>;
  /** Settles once the port is released, or could not be opened. Never rejects. */
  readonly gone: Promise<void>;
  /** Still being opened. */
  readonly opening: boolean;
  /** Open, not on its way to its close, and the reader has not stopped answering. */
  readonly usable: boolean;
  /** Releases the reader; one that is still being opened, as soon as it is open. */
  close(): void;
}

/** What the reader's owner needs of a log. */
export interface RunningLog {
  /** Its name. */
  readonly session: string;
  /** What the reader said of itself when the log began. */
  readonly info: ElmInfo;
  readonly logger: {
    /** Rejects with a `LogEndedError` when the log has ended. */
    runOneShot<T>(fn: (s: ElmSession) => Promise<T>): Promise<T>;
    stop(reason: string): void;
  };
  /** Settles when the log has ended, and has closed its session or left it open for the next call. */
  readonly done: Promise<void>;
}

/** An event that a state does not know leaves it as it is (the same object). */
export function nextState(s: ReaderState, e: ReaderEvent): ReaderState {
  if (s.name === "shutdown") return e.type === "gone" && e.link === s.link ? { name: "shutdown", link: null } : s;
  switch (e.type) {
    case "open":
      return s.name === "idle" ? { name: "opening", link: e.link, for: e.for } : s;
    case "opened":
      return s.name === "opening" && s.link === e.link ? held(s.link, s.for) : s;
    case "take":
      if (s.name !== "ready") return s;
      if (s.inUse) throw new Error("the open reader was taken while in use: every use has its turn in ReaderOwner.serial");
      return held(s.link, e.for);
    case "done":
      return s.name === "ready" ? released(s.link) : s;
    case "begun":
      return s.name === "logging" && s.log === null ? { ...s, log: e.log } : s;
    case "not begun":
      if (s.name !== "logging" || s.log !== null) return s;
      return e.keep ? released(s.link) : { name: "closing", link: s.link };
    case "reopen":
      return s.name === "logging" ? { ...s, link: e.link } : s;
    case "log ended":
      // `usable` says whether the log left its session open.
      return s.name === "logging" && s.log === e.log ? released(s.link) : s;
    case "stop":
      return s.name === "opening" && s.for === "log" ? { name: "closing", link: s.link } : s;
    case "dropped":
      return s.name === "ready" && s.link === e.link ? { name: "closing", link: s.link } : s;
    case "gone":
      // A log goes on without a link, and asks for a new one.
      return s.name === "idle" || s.name === "logging" || s.link !== e.link ? s : { name: "idle" };
    case "unused":
      return s.name === "ready" && !s.inUse ? { name: "closing", link: s.link } : s;
    case "shutdown":
      return { name: "shutdown", link: s.name === "idle" ? null : s.link };
  }
}

function held(link: ReaderLink, by: "one-shot" | "log"): ReaderState {
  return by === "log" ? { name: "logging", link, log: null } : { name: "ready", link, inUse: true };
}

/** Kept open for the next one, unless the link is no more use. */
function released(link: ReaderLink): ReaderState {
  return link.usable ? { name: "ready", link, inUse: false } : { name: "closing", link };
}

const ATPC_TIMEOUT_MS = 1000;

/**
 * An ElmSession that closes the protocol (`ATPC`, so the ELM stops its keep-alives on the K-line
 * and the DME can sleep) before it closes the port, unless a line's prompt is still owed: after a
 * timeout nothing is written "to unstick" the reader. `onGone` is called when the port is released
 * (`Port.released`: the Bluetooth LE helper has exited), so the next session never meets the last
 * one's helper on the reader.
 */
class GentleSession extends ElmSession {
  closing = false;
  private readonly link: Port;
  private readonly onGone: () => void;

  constructor(port: Port, opts: ElmSessionOptions, onGone: () => void) {
    super(port, opts);
    this.link = port;
    this.onGone = onGone;
  }

  override close(): void {
    if (this.closing) return;
    this.closing = true;
    const quiet = this.promptOwed;
    const end = () => {
      super.close();
      return this.link.released;
    };
    void (quiet ? Promise.resolve(end()) : super.send("ATPC", ATPC_TIMEOUT_MS).then(end, end)).then(this.onGone, this.onGone);
  }
}

/** The one place the reader is opened. */
class OpeningLink implements ReaderLink {
  readonly opened: Promise<OpenReader>;
  readonly gone: Promise<void>;
  opening = true;
  private setGone: () => void = () => {};
  private session: GentleSession | null = null;
  private closeAsked = false;

  constructor(openPort: () => Promise<Port>, opts: ElmSessionOptions, onDropped: () => void, openError: (e: unknown) => unknown = (e) => e) {
    this.gone = new Promise((resolve) => {
      this.setGone = resolve;
    });
    this.opened = this.open(openPort, opts, onDropped)
      .catch((e: unknown) => {
        throw openError(e);
      })
      .finally(() => {
        this.opening = false;
      });
    // Whoever asked for it may have gone.
    this.opened.catch(() => {});
  }

  get usable(): boolean {
    return this.session !== null && !this.session.closing && !this.session.lost;
  }

  close(): void {
    this.closeAsked = true;
    this.session?.close();
  }

  private async open(openPort: () => Promise<Port>, opts: ElmSessionOptions, onDropped: () => void): Promise<OpenReader> {
    let port: Port;
    try {
      port = await openPort();
    } catch (e) {
      this.setGone();
      throw e;
    }
    const session = new GentleSession(port, opts, this.setGone);
    port.onClose(() => {
      session.close();
      onDropped();
    });
    let info: ElmInfo;
    try {
      info = await session.init();
    } catch (e) {
      session.close();
      await this.gone;
      throw e;
    }
    // Only now: a close asked for meanwhile finds the reader set up, and its protocol to be closed (`ATPC`).
    this.session = session;
    if (this.closeAsked) session.close();
    return { session, info };
  }
}

export interface ReaderOwnerOptions {
  /** Opens the reader's port. */
  openPort: () => Promise<Port>;
  session: ElmSessionOptions;
  /** With no log, the reader is released after this long without a one-shot. */
  unusedMs: number;
  /** Puts an open's failure in words for this kind of reader (default: as it is). */
  openError?: ((e: unknown) => unknown) | undefined;
}

/** A `logStart` that has been asked for and is not a log yet: waiting its turn, or opening the reader. */
interface LogStart {
  /** `stop` ended it: it must not become a log. */
  cancelled: boolean;
}

/**
 * The one owner of the reader: it alone opens it, holds it, lends it to a one-shot or a log and
 * releases it, so there is never a second session on the reader, and the next open starts only once
 * the last port is released. What it holds is `state`, which only `transition` changes.
 */
export class ReaderOwner {
  private state: ReaderState = { name: "idle" };
  private readonly opts: ReaderOwnerOptions;
  /** Runs in `ready` while the reader is not in use. */
  private unusedTimer: ReturnType<typeof setTimeout> | undefined;
  private queue: Promise<unknown> = Promise.resolve();
  /** The starts in flight: a stop reaches those that still wait their turn too. */
  private readonly starts = new Set<LogStart>();

  constructor(opts: ReaderOwnerOptions) {
    this.opts = opts;
  }

  /** Whether a log is on its way (a start that `stop` has already ended is not). */
  get startPending(): boolean {
    return [...this.starts].some((s) => !s.cancelled);
  }

  /** The one place the state changes, with what goes with the new one. */
  private transition(e: ReaderEvent): void {
    const last = this.state;
    const next = nextState(last, e);
    if (next === last) return;
    this.state = next;
    clearTimeout(this.unusedTimer);
    if (next.name === "ready" && !next.inUse) this.unusedTimer = setTimeout(() => this.transition({ type: "unused" }), this.opts.unusedMs);
    if (next.name === "closing") next.link.close();
    if (next.name === "idle" || next.link === null) return;
    // A log goes on when its link is gone: whoever has that link after the log is told again.
    const { link } = next;
    const isNew = last.name === "idle" || last.link !== link;
    if (isNew || next.name === "closing" || next.name === "shutdown") void link.gone.then(() => this.transition({ type: "gone", link }));
  }

  /** A new link. The one before it is gone: `reader` and `reopen` see to that. */
  private connect(): ReaderLink {
    const link: ReaderLink = new OpeningLink(this.opts.openPort, this.opts.session, () => this.transition({ type: "dropped", link }), this.opts.openError);
    return link;
  }

  /** One thing at a time on the reader (a log's start included), in arrival order. */
  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn);
    this.queue = run.catch(() => {});
    return run;
  }

  /** The open reader, taken for `use`: the one there is, or a new link once the last one is gone. `check` throws when it is no longer wanted after that wait. */
  private async reader(use: "one-shot" | "log", check: () => void = () => {}): Promise<{ link: ReaderLink; open: OpenReader }> {
    for (;;) {
      check();
      const s = this.state;
      if (s.name === "shutdown") throw closing();
      if (s.name === "ready") {
        this.transition({ type: "take", for: use });
        return { link: s.link, open: await s.link.opened };
      }
      if (s.name === "idle") {
        const link = this.connect();
        this.transition({ type: "open", link, for: use });
        const open = await link.opened;
        this.transition({ type: "opened", link });
        return { link, open };
      }
      await s.link.gone;
    }
  }

  /**
   * Runs a one-shot op: between two requests of the log that runs, else on the reader itself. A log
   * that has ended is no log: the op then has the reader the log left open, or opens it again once the log's session has closed.
   * `[obd_no_daemon]` once the recorder is closing.
   */
  oneShot<T>(fn: (s: ElmSession, info: ElmInfo) => Promise<T>): Promise<T> {
    return this.serial(async () => {
      const s = this.state;
      if (s.name === "logging" && s.log !== null) {
        const { log } = s;
        try {
          return await log.logger.runOneShot((session) => fn(session, log.info));
        } catch (e) {
          if (!(e instanceof LogEndedError)) throw e;
          this.transition({ type: "log ended", log });
        }
      }
      const { open } = await this.reader("one-shot");
      try {
        return await fn(open.session, open.info);
      } finally {
        this.transition({ type: "done" });
      }
    });
  }

  /**
   * Gives the reader to a new log. `prepare` is awaited with the reader open; `begin` then makes the
   * log and starts it on the session it is given. A stop or a shutdown that comes before `begin`
   * (opening takes seconds) is not missed: it is looked for before and after each wait, and from the last
   * look to the log nothing is awaited. A reader that was open before is asked for the car first, as an open
   * asks: the ignition may be off since, and a log that has started counts as recording. A start that comes to nothing releases what it opened, and leaves open what was open before it.
   */
  startLog<T>(prepare: () => Promise<void>, begin: (reader: OpenReader) => { log: RunningLog; result: T }): Promise<T> {
    const start: LogStart = { cancelled: false };
    const check = () => {
      if (this.state.name === "shutdown") throw closing();
      if (start.cancelled) throw new BridgeError("cancelled", "The log was stopped (obd_log_stop) before it had started: nothing was recorded.");
    };
    this.starts.add(start);
    return this.serial(async () => {
      check();
      if (this.state.name === "logging") {
        throw new BridgeError("obd_busy", `An OBD log is already running (${this.state.log?.session ?? "starting"}). Stop it first (obd_log_stop).`);
      }
      // On classic Bluetooth only the first open after a pairing carries data: the log goes on with an open reader.
      const wasOpen = this.state.name === "ready";
      const unlessStopped = (e: unknown): never => {
        // A start the user stopped says so, whether or not the reader would have opened, or the car answered.
        if (start.cancelled) check();
        throw e;
      };
      const { link, open } = await this.reader("log", check).catch(unlessStopped);
      try {
        check();
        if (wasOpen) await open.session.findCar().catch(unlessStopped);
        check();
        await prepare();
        check();
        const { log, result } = begin(open);
        this.transition({ type: "begun", log });
        return result;
      } catch (e) {
        this.transition({ type: "not begun", keep: wasOpen });
        if (!wasOpen) {
          link.close();
          await link.gone;
        }
        throw e;
      }
    }).finally(() => this.starts.delete(start));
  }

  /** The log's link was lost: a new session, once the lost one's port is released. */
  async reopen(): Promise<ElmSession> {
    const lost = this.state;
    if (lost.name !== "logging") throw closing();
    lost.link.close();
    await lost.link.gone;
    const s = this.state;
    if (s.name !== "logging" || s.link !== lost.link) throw closing();
    const link = this.connect();
    this.transition({ type: "reopen", link });
    return (await link.opened).session;
  }

  /**
   * The log has ended. When it left its session open the reader is `ready` again, and this settles at once.
   * When it has closed it: settles when the port is released, or at once when a new link was still on its
   * way (a stop does not wait for a scan; that link is closed when it comes, and the next open waits for it).
   */
  async logEnded(log: RunningLog): Promise<void> {
    const s = this.state;
    this.transition({ type: "log ended", log });
    // Left open: nothing to wait for. In a shutdown it is `shutdown` that closes it, after this.
    if (s.name !== "idle" && s.link?.usable === true) return;
    if ((s.name === "logging" || s.name === "closing" || s.name === "shutdown") && s.link !== null && !s.link.opening) await s.link.gone;
  }

  /** Ends the log that runs with `reason`, and every start that is not a log yet; says whether there was such a start. */
  stop(reason: string): { starting: boolean } {
    const starting = this.startPending;
    for (const s of this.starts) s.cancelled = true;
    if (this.state.name === "logging") this.state.log?.logger.stop(reason);
    this.transition({ type: "stop" });
    return { starting };
  }

  /** Releases the reader for good: the log ends with `reason`, the op in flight finishes, and nothing opens the reader after it. */
  async shutdown(reason: string): Promise<void> {
    const log = this.state.name === "logging" ? this.state.log : null;
    this.transition({ type: "shutdown" });
    log?.logger.stop(reason);
    await log?.done;
    await this.queue;
    if (this.state.name !== "shutdown") return;
    const { link } = this.state;
    link?.close();
    await link?.gone;
  }
}

/** Refuses reader work once the recorder is closing: what it opened or started would outlive the close. */
function closing(): BridgeError {
  return new BridgeError("obd_no_daemon", "The OBD recorder (obdlogd) is closing, so this was not done. Ask again once: the next call starts a new recorder.");
}
