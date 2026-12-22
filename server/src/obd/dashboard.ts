import { randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { renderDashboardPage } from "./dashboardPage.js";

/**
 * The OBD live dashboard's server (spec 4.2, docs/history/specs/2026-12-21-obd-live-dashboard-design.md):
 * a page and a server-sent event stream on 127.0.0.1, fed by the recorder through `beginLog` and
 * `publish`. It knows nothing of the reader or the logger, and nothing it does can reach them:
 * - `GET` only, no request body read, no control of any kind; `Host` and `Origin` are checked so
 *   neither DNS rebinding nor another site's script can read the stream (no CORS header, ever).
 * - `beginLog` and `publish` never throw: a viewer's failure is logged and dropped, so a log never
 *   fails, stalls or changes because of a page.
 * - A slow viewer (more than 8 MiB unsent) is cut off; `close()` ends every connection at once.
 */

/** One entry of `log.pids`: a `pid` a sample of this log can carry, in display order. */
export interface DashboardPid {
  /** The file's pid: "0C", "ATRV". */
  pid: string;
  /** The PID key: "rpm"; "volts" for ATRV. */
  key: string;
  name: string;
  unit: string;
  /** The scheduler weight; 0 for the two the logger adds (engine speed when not in the log, ATRV). */
  weight: number;
  /** The dial's scale; absent: no dial. */
  min?: number | undefined;
  max?: number | undefined;
  /** Thresholds, display only. */
  warnAbove?: number | undefined;
  warnBelow?: number | undefined;
}

/** The `log` event's data: what the page needs to lay out a log. */
export interface DashboardLog {
  session: string;
  label: string;
  preset: string;
  /** ISO. */
  started: string;
  /** The reader's label. */
  reader: string;
  protocol: string;
  voltageEverySec: number;
  maxMinutes?: number | undefined;
  pids: DashboardPid[];
}

/**
 * The stream's event names. A session file's `error` line goes out as `readfail`: an EventSource
 * gives the name `error` to its own lost-connection event, so the page could not tell them apart.
 */
export type DashboardEvent = "sample" | "readfail" | "gap" | "link" | "end";

export interface DashboardOptions {
  /** A fixed port (1024-65535); a free port when unset or when this one cannot be listened on. */
  port?: number | undefined;
  /** Diagnostics. */
  log?: ((message: string) => void) | undefined;
  /** Test seam: the heartbeat interval (default 15 000 ms). */
  heartbeatMs?: number | undefined;
}

/** One stored event: its message as sent, and what the counts need of it. */
interface RingEntry {
  text: string;
  event: DashboardEvent;
  data: object;
}

/** A log's events that have left the ring, counted: `hello`'s `before`, so a page that replays the ring still shows the whole log's counts. */
interface Before {
  samples: number;
  gaps: number;
  /** By pid: its failed readings and the last one's status. */
  fails: Map<string, { n: number; last: string }>;
}
const nothingBefore = (): Before => ({ samples: 0, gaps: 0, fails: new Map() });

const HOST = "127.0.0.1";
/** The ring's size: about 80 minutes at 4 samples a second. A full replay must stay well under MAX_UNSENT_BYTES (20 000 events are about 1.6 MB today), or every new viewer is cut off. */
const RING_MAX = 20_000;
const MAX_STREAMS = 8;
/** A stream with more unsent bytes than this is a viewer that stopped reading: it is destroyed. Keep it well above a full replay of RING_MAX events. */
const MAX_UNSENT_BYTES = 8 * 1024 * 1024;
const HEARTBEAT_MS = 15_000;
const REQUEST_TIMEOUT_MS = 10_000;
const MAX_HEADERS = 64;

/** The headers every response carries. */
const COMMON_HEADERS = {
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
} as const;

const describeError = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** One server-sent event: `event:` and one `data:` line of JSON (JSON.stringify never emits a raw newline). */
const message = (event: string, data: unknown) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;

/**
 * A request a browser says came from another site: a `Sec-Fetch-Site` that is neither `same-origin`
 * nor `none`. Such a request with no `Origin` (an `<img>`, a `<script>`, a no-cors `fetch`) passes
 * the Origin check; it could not read the stream, but eight would fill the stream cap. The values
 * are compared exactly, as browsers send them (Node joins a repeated header with ", ", which then
 * matches nothing). No header at all (an old browser, curl) is not refused by this rule.
 */
function crossSite(req: IncomingMessage): boolean {
  const site = req.headers["sec-fetch-site"];
  return site !== undefined && site !== "same-origin" && site !== "none";
}

/** A top-level navigation (a link to the page clicked on another site): it must still open the page. */
function topLevelNavigation(req: IncomingMessage): boolean {
  return req.headers["sec-fetch-mode"] === "navigate" && req.headers["sec-fetch-dest"] === "document";
}

/** Listens on 127.0.0.1:`port`; rejects with the listen error. */
function listen(server: Server, port: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const onError = (e: Error) => {
      server.off("listening", onListening);
      reject(e);
    };
    const onListening = () => {
      server.off("error", onError);
      resolve();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(port, HOST);
  });
}

export class Dashboard {
  readonly url: string;
  readonly port: number;
  private readonly server: Server;
  private readonly logLine: (message: string) => void;
  /** The open event streams. */
  private readonly streams = new Set<ServerResponse>();
  /** The current log's events, already serialised; a circular buffer of at most RING_MAX. */
  private ring: RingEntry[] = [];
  private ringStart = 0;
  /** The current log's events the ring no longer holds. */
  private before = nothingBefore();
  /** The current log's `log` message, once a log has begun. */
  private logMessage: string | null = null;
  private running = false;
  private readonly heartbeat: ReturnType<typeof setInterval>;
  private closing: Promise<void> | null = null;

  private constructor(server: Server, port: number, logLine: (message: string) => void, heartbeatMs: number) {
    this.server = server;
    this.port = port;
    this.url = `http://${HOST}:${port}/`;
    this.logLine = logLine;
    this.heartbeat = setInterval(() => this.broadcast(": hb\n\n"), heartbeatMs);
    this.heartbeat.unref();
  }

  /** Starts the listener on `opts.port`, or a free port when unset or when that one cannot be listened on. Rejects when no port can be. */
  static async start(opts: DashboardOptions = {}): Promise<Dashboard> {
    const logLine = (m: string) => {
      try {
        opts.log?.(m);
      } catch {
        // Diagnostics must not fail the dashboard.
      }
    };
    let handler: (req: IncomingMessage, res: ServerResponse) => void = (_req, res) => res.destroy();
    // requireHostHeader off: a request with no Host gets this server's 421, not Node's 400.
    const server = createServer({ requireHostHeader: false }, (req, res) => handler(req, res));
    server.headersTimeout = REQUEST_TIMEOUT_MS;
    server.requestTimeout = REQUEST_TIMEOUT_MS;
    server.maxHeadersCount = MAX_HEADERS;

    let listened = false;
    const wanted = opts.port;
    if (wanted !== undefined) {
      if (!Number.isInteger(wanted) || wanted < 1024 || wanted > 65535) {
        logLine(`dashboard: port ${String(wanted)} is not in 1024-65535; listening on a free port instead`);
      } else {
        try {
          await listen(server, wanted);
          listened = true;
        } catch (e) {
          logLine(`dashboard: cannot listen on ${HOST}:${wanted} (${describeError(e)}); listening on a free port instead`);
        }
      }
    }
    if (!listened) await listen(server, 0);

    const port = (server.address() as AddressInfo).port;
    const dashboard = new Dashboard(server, port, logLine, opts.heartbeatMs ?? HEARTBEAT_MS);
    handler = (req, res) => dashboard.handle(req, res);
    server.on("error", (e) => logLine(`dashboard: server error (${describeError(e)})`));
    server.on("clientError", (e, socket) => {
      logLine(`dashboard: client error (${describeError(e)})`);
      socket.destroy();
    });
    return dashboard;
  }

  /** A new log: empties the ring, stores the `log` message for every later stream and sends it to the open ones. Never throws. */
  beginLog(meta: DashboardLog): void {
    try {
      const text = message("log", meta);
      this.ring = [];
      this.ringStart = 0;
      this.before = nothingBefore();
      this.logMessage = text;
      this.running = true;
      this.broadcast(text);
    } catch (e) {
      this.logLine(`dashboard: log not sent (${describeError(e)})`);
    }
  }

  /** Stores an event in the ring and sends it to every open stream. `end` marks the log as not running. Never throws. */
  publish(event: DashboardEvent, data: object): void {
    try {
      const text = message(event, data);
      if (this.ring.length < RING_MAX) {
        this.ring.push({ text, event, data });
      } else {
        this.countGone(this.ring[this.ringStart]);
        this.ring[this.ringStart] = { text, event, data };
        this.ringStart = (this.ringStart + 1) % RING_MAX;
      }
      if (event === "end") this.running = false;
      this.broadcast(text);
    } catch (e) {
      this.logLine(`dashboard: ${String(event)} not sent (${describeError(e)})`);
    }
  }

  /** Counts an event that is leaving the ring. */
  private countGone(e: RingEntry | undefined): void {
    if (e?.event === "sample") this.before.samples++;
    else if (e?.event === "gap") this.before.gaps++;
    else if (e?.event === "readfail") {
      const { pid, status } = e.data as { pid?: unknown; status?: unknown };
      // `reader_busy`: that PID was never asked, so it is no failed reading of it.
      if (typeof pid === "string" && status !== "reader_busy") this.before.fails.set(pid, { n: (this.before.fails.get(pid)?.n ?? 0) + 1, last: String(status) });
    }
  }

  /** `hello`'s `before`: nothing while the ring still holds the whole log. */
  private beforeField(): { before?: object } {
    const { samples, gaps, fails } = this.before;
    return samples + gaps + fails.size === 0 ? {} : { before: { samples, gaps, fails: Object.fromEntries(fails) } };
  }

  /** Ends every stream and connection and stops listening; a browser cannot hold it up. */
  close(): Promise<void> {
    this.closing ??= new Promise<void>((resolve) => {
      clearInterval(this.heartbeat);
      for (const res of this.streams) {
        try {
          res.end();
        } catch {
          // Already gone.
        }
      }
      this.streams.clear();
      this.server.close(() => resolve());
      this.server.closeAllConnections();
    });
    return this.closing;
  }

  /** Writes `text` to every open stream, cutting off any that has stopped reading. */
  private broadcast(text: string): void {
    for (const res of this.streams) this.send(res, text);
  }

  private send(res: ServerResponse, text: string): void {
    try {
      if (res.destroyed || res.writableEnded) {
        this.streams.delete(res);
        return;
      }
      res.write(text);
      if (res.writableLength > MAX_UNSENT_BYTES) {
        this.logLine(`dashboard: a viewer stopped reading (more than 8 MiB unsent); its stream is closed`);
        this.streams.delete(res);
        res.destroy();
      }
    } catch (e) {
      this.streams.delete(res);
      this.logLine(`dashboard: a stream failed (${describeError(e)}); it is closed`);
      try {
        res.destroy();
      } catch {
        // Already gone.
      }
    }
  }

  private handle(req: IncomingMessage, res: ServerResponse): void {
    try {
      this.route(req, res);
    } catch (e) {
      this.logLine(`dashboard: request failed (${describeError(e)})`);
      res.destroy();
    }
  }

  /** The request rules, in the spec's order: Host, Origin, Sec-Fetch-Site, method, path. */
  private route(req: IncomingMessage, res: ServerResponse): void {
    const allowedHosts = [`${HOST}:${this.port}`, `localhost:${this.port}`];
    if (req.headers.host === undefined || !allowedHosts.includes(req.headers.host)) {
      return this.refuse(res, 421, "Misdirected request: this page answers at http://127.0.0.1 only.");
    }
    const origin = req.headers.origin;
    if (origin !== undefined && !allowedHosts.map((h) => `http://${h}`).includes(origin)) {
      return this.refuse(res, 403, "Forbidden: another site's page cannot read this one.");
    }
    const path = (req.url ?? "").split("?")[0];
    if (crossSite(req) && !(path === "/" && topLevelNavigation(req))) {
      return this.refuse(res, 403, "Forbidden: another site cannot load this page's stream or embed it; open the page itself.");
    }
    if (req.method !== "GET") {
      return this.refuse(res, 405, "Method not allowed: GET only.", { Allow: "GET" });
    }
    if (path === "/") return this.page(res);
    if (path === "/events") return this.events(res);
    return this.refuse(res, 404, "Not found.");
  }

  /** A refusal: one line of plain text, and the connection closed (any body is never read). */
  private refuse(res: ServerResponse, status: number, text: string, extra: Record<string, string> = {}): void {
    res.writeHead(status, {
      ...COMMON_HEADERS,
      ...extra,
      "Content-Type": "text/plain; charset=utf-8",
      Connection: "close",
    });
    res.end(`${text}\n`);
  }

  private page(res: ServerResponse): void {
    const nonce = randomBytes(16).toString("base64");
    const csp = [
      "default-src 'none'",
      `script-src 'nonce-${nonce}'`,
      `style-src 'nonce-${nonce}'`,
      "connect-src 'self'",
      "base-uri 'none'",
      "form-action 'none'",
      "frame-ancestors 'none'",
    ].join("; ");
    res.writeHead(200, {
      ...COMMON_HEADERS,
      "Content-Type": "text/html; charset=utf-8",
      "Content-Security-Policy": csp,
    });
    res.end(renderDashboardPage(nonce));
  }

  /** The event stream: retry, hello, log (if any), the ring oldest first, then live events. */
  private events(res: ServerResponse): void {
    if (this.closing !== null) return this.refuse(res, 503, "The recorder is shutting down.");
    if (this.streams.size >= MAX_STREAMS) {
      return this.refuse(res, 503, `Too many viewers: at most ${MAX_STREAMS} at once.`);
    }
    res.writeHead(200, { ...COMMON_HEADERS, "Content-Type": "text/event-stream" });
    res.on("close", () => this.streams.delete(res));
    res.on("error", (e) => {
      this.streams.delete(res);
      this.logLine(`dashboard: a stream failed (${describeError(e)})`);
    });
    this.streams.add(res);
    let backlog = `retry: 2000\n\n${message("hello", { v: 1, running: this.running, ...this.beforeField() })}`;
    if (this.logMessage !== null) backlog += this.logMessage;
    this.send(res, backlog);
    // The ring in order, in chunks, each through the slow-viewer check.
    const n = this.ring.length;
    let chunk = "";
    for (let i = 0; i < n && this.streams.has(res); i++) {
      chunk += this.ring[(this.ringStart + i) % n]?.text ?? "";
      if (chunk.length >= 64 * 1024) {
        this.send(res, chunk);
        chunk = "";
      }
    }
    if (chunk !== "" && this.streams.has(res)) this.send(res, chunk);
  }
}
