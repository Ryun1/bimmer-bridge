import type { ElmInfo, ElmSession } from "./session.js";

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
  /** Settles when the log has ended and closed its session. */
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
      return s.name === "ready" ? held(s.link, e.for) : s;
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
      return s.name === "logging" && s.log === e.log ? { name: "closing", link: s.link } : s;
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
