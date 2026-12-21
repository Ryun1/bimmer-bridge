# OBD live dashboard: design (2026-12-21)

Issue #45. Builds on the logging spike, section 7
([2026-12-05-obd-logging-location-dashboard.md](../spikes/2026-12-05-obd-logging-location-dashboard.md)),
and the recorder as built ([2026-12-15-obd-bluetooth-logging-design.md](2026-12-15-obd-bluetooth-logging-design.md)).

## 1. Intent

A page that shows a running OBD log live: a dial and a rolling chart per PID, the real sample
rate, the voltage at the port and the state of the link. It is for a passenger, or for a laptop
beside a parked car while the engine idles. It is not for the driver to watch.

## 2. Goals, non-goals, anti-goals

Goals:

- The recorder (`obdlogd`) serves the page on `127.0.0.1` only.
- The page shows the samples the recorder writes to the session file, as they are written. It adds
  no request to the reader and nothing to the read-only path.
- The page survives a dropped Bluetooth link (it shows the link down, then the gap) and a dropped
  page connection (it reconnects by itself).
- `obd_log_start` and `obd_log_status` give the page's address.

Non-goals (this version):

- No controls. The page cannot start or stop a log or choose a preset; the tools and the CLI do
  that. Every HTTP request the listener answers is a `GET`.
- No replay of a finished session file (`/session/<id>` in the spike), no location (#44).
- No Claude artifact: the spike showed an artifact cannot reach `127.0.0.1`.

Anti-goals:

- The page or its listener must never make a log fail, stall or lose a sample. Every failure on the
  dashboard side is logged and the log goes on.
- Nothing reachable from another machine, and nothing another web site's script can read.

## 3. Approaches

1. **The recorder serves the page (chosen).** The recorder already holds every sample; a listener
   in the same process needs no second reader of the file and no second protocol. This is the
   spike's design.
2. A separate viewer process that tails the session file. No listener in the recorder, but the
   link state is not in the file until the link is back (the gap line is written then), a second
   process has to be started and stopped, and it would still need a loopback listener.
3. A Claude artifact fed through claude.ai. Ruled out by the spike: car data would leave the Mac
   every second.

## 4. The parts

### 4.1 The logger's observer (`server/src/obd/logger.ts`)

`LoggerDeps` gains an optional `observer`:

```ts
export interface LoggerObserver {
  /** Every line the logger appends to the session file, after it is written. */
  line(l: SessionLine): void;
  /** The link to the reader: false when it is lost (a reconnect begins), true when a new session is open. */
  link(up: boolean, reason?: string): void;
}
```

- `line` is called from `append`, after `writer.append` returned.
- `link(false, reason)` is called at the start of `reconnect` (with the reason the gap line will
  carry); `link(true)` when the reconnect has a session.
- A throw from the observer is swallowed: the logger's behaviour with an observer is the same as
  without one.

### 4.2 The dashboard server (`server/src/obd/dashboard.ts`)

A class `Dashboard`, with no knowledge of the reader or the logger.

```ts
export interface DashboardOptions {
  /** A fixed port (1024-65535); a free port when unset or when this one cannot be listened on. */
  port?: number | undefined;
  /** Diagnostics. */
  log?: ((message: string) => void) | undefined;
  /** Test seam: the heartbeat interval (default 15 000 ms). */
  heartbeatMs?: number | undefined;
}
export class Dashboard {
  static start(opts?: DashboardOptions): Promise<Dashboard>;   // rejects when no port can be listened on
  readonly url: string;                                        // "http://127.0.0.1:<port>/"
  readonly port: number;
  beginLog(meta: DashboardLog): void;                          // clears the ring, stores and sends `log`
  publish(event: "sample" | "readfail" | "gap" | "link" | "end", data: object): void;
  close(): Promise<void>;                                      // ends every connection
}
```

**Listener.** Node's `http` module only, no dependency. `server.listen(port, "127.0.0.1")`: never
`0.0.0.0`, `::` or the name `localhost`. A configured port that cannot be listened on falls back to
a free one (`listen(0, "127.0.0.1")`), with a line to `log`.

**Request rules**, checked in this order; each refusal has an empty or one-line plain-text body:

| Check | Answer |
|---|---|
| `Host` is not exactly `127.0.0.1:<port>` or `localhost:<port>` | `421` |
| an `Origin` header that is not `http://127.0.0.1:<port>` or `http://localhost:<port>` | `403` |
| a `Sec-Fetch-Site` header that is neither `same-origin` nor `none`, unless the request is a top-level navigation to the page (path `/`, `Sec-Fetch-Mode: navigate`, `Sec-Fetch-Dest: document`) | `403` |
| method is not `GET` | `405`, `Allow: GET` |
| path (query string ignored) is `/` | the page |
| path is `/events` | the event stream |
| anything else | `404` |

The `Sec-Fetch-Site` rule is for requests that carry no `Origin`: another site's `<img>`, `<script>` or
no-cors `fetch` to `/events` could not read the stream, but eight of them would fill the stream
cap and keep the owner's own tab out. A browser that sends no `Sec-Fetch-Site` (an old one, or
`curl`) is not refused by this rule; a link to the page clicked on another site still opens it.

No request body is ever acted on (the handlers never read one). No response has an `Access-Control-Allow-Origin` header. Every
response has `Cache-Control: no-store`, `X-Content-Type-Options: nosniff` and
`Referrer-Policy: no-referrer`. The page's response also has
`Content-Type: text/html; charset=utf-8` and

```
Content-Security-Policy: default-src 'none'; script-src 'nonce-<nonce>'; style-src 'nonce-<nonce>'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'
```

with a fresh random nonce (16 bytes, base64) per response. `server.headersTimeout` and
`server.requestTimeout` are 10 000 ms and `server.maxHeadersCount` 64.

**Event stream** (`GET /events`): `Content-Type: text/event-stream`. At most 8 streams at once; a
ninth gets `503`. Each message is `event: <name>` and `data: <one line of JSON>`; no `id`. `retry:
2000` is sent once at the start. A connection gets, in order:

1. `hello`: `{"v": 1, "running": <a log is running>}`.
2. `log`, when a log has begun since the recorder started.
3. Every event in the ring, oldest first.
4. Live events as they are published, and a comment line (`: hb`) every `heartbeatMs`.

The page clears what it holds on every `hello`, so a reconnect is a full replay; there is no
`Last-Event-ID`.

**The ring** holds the last 20 000 `sample`, `readfail`, `gap`, `link` and `end` events of the current
log (about 80 minutes at 4 a second). `beginLog` empties it. `running` is true from `beginLog` to
the `end` event.

**A slow viewer.** A stream whose unsent bytes (`res.writableLength`) pass 8 MiB is destroyed. The
heartbeat timer is `unref`ed. `close()` ends every stream and connection
(`server.closeAllConnections()`), so the recorder's shutdown never waits for a browser.

**Events.** No event is named `error`: an `EventSource` gives that name to its own connection
failures, and the page must tell a failed reading from a lost stream.

| Event | Data |
|---|---|
| `hello` | `v` (1), `running` |
| `log` | `session`, `label`, `preset`, `started` (ISO), `reader` (the reader's label; for a serial reader the device's file name only, never its folder), `protocol`, `voltageEverySec`, `maxMinutes?`, `pids` |
| `sample` | the file's sample line: `t`, `m`, `pid`, `v`, `lat` |
| `readfail` | the file's `error` line (a request that gave no value): `t`, `m`, `pid`, `status` |
| `gap` | `from`, `to`, `m0`, `m1`, `reason`, `attempts`, `lastError?` |
| `link` | `up`, `t` (ISO, the recorder's clock), `reason?` |
| `end` | `t`, `m`, `reason`, `samples`, `gaps` |

`log.pids` lists every `pid` a sample of this log can carry, in display order: the log's own PIDs
in the header's order, then engine speed (`0C`) when the log does not hold it (the logger reads it
with every voltage for the engine-off rule), then the port voltage (`ATRV`). Each entry:

```ts
{ pid: string;        // the file's pid: "0C", "ATRV"
  key: string;        // "rpm"; "volts" for ATRV
  name: string; unit: string;
  weight: number;     // 0 for the two the logger adds
  min?: number; max?: number;            // the dial's scale; absent: no dial
  warnAbove?: number; warnBelow?: number // a threshold, display only
}
```

### 4.3 Scales and thresholds (`server/src/obd/dashboardMeta.ts`)

`dashboardPids(defs, opts)` builds `log.pids`. Dial scales, by PID key:

| Key | min | max |
|---|---|---|
| `rpm` | 0 | 7000 |
| `speed` | 0 | 260 |
| `load`, `throttle`, `fuel_level` | 0 | 100 |
| `coolant` | 0 | 130 |
| `iat`, `ambient` | -20 | 80 |
| `stft_b1`, `stft_b2`, `ltft_b1`, `ltft_b2` | -30 | 30 |
| `maf` | 0 | 300 |
| `map` | 0 | 255 |
| `baro` | 60 | 110 |
| `timing` | -20 | 60 |
| `o2_b*s*` | 0 | 1.275 |
| `lambda_b*s*` | 0 | 2 |
| `ecu_volts`, `volts` | 10 | 16 |

Any other PID (the coded ones, counters) has no dial: the page shows its number and its chart.

Thresholds come from the summary's (`DEFAULT_THRESHOLDS`, `server/src/obd/summary.ts`), so the page
and the summary agree: `coolant` `warnAbove` 110; `stft_*` `warnAbove` 15 and `warnBelow` -15;
`ltft_*` `warnAbove` 10 and `warnBelow` -10; `volts` `warnBelow` `warnBelowVolts` when the recorder
has one, else 12.2. Display only: nothing acts on them.

### 4.4 The page (`server/src/obd/dashboardPage.ts`)

`renderDashboardPage(nonce: string): string`: one self-contained HTML document, inline CSS and JS
(each tag carrying the nonce), no external resource of any kind (no font, image, script or style
URL). It opens `new EventSource("/events")`.

The script is two parts, both plain browser JavaScript held as string constants:

- **`DASHBOARD_CORE`** (exported): pure functions with no DOM, testable in a `node:vm` context. It
  defines one global object `DashCore` with at least: `newState()`, `apply(state, eventName, data,
  nowMs)` (the reducer for the events above; `hello` resets the state), `rates(state, pid, nowMs)`
  (samples a second over the last 30 s), `windowSeries(state, pid, nowMs, windowMs)` (the points
  and the gaps of the chart window), `beyond(pidMeta, value)` (whether a value is past a
  threshold), and `fraction(pidMeta, value)` (the dial position, clamped 0 to 1).
- **The view**: DOM and canvas only, calling `DashCore`.

What the page shows:

- A header: the session's label and preset, the reader, a state mark with its text (`Recording`,
  `Reconnecting to the reader` with the reason, `Ended` with the reason, `No log yet`, `Recorder not
  reachable` when the stream is down), the time so far, samples, gaps, requests a second over the
  last 30 s, and the port voltage.
- One tile per entry of `log.pids`: its name, the last value with its unit, its real rate (a
  second, over the last 30 s), a dial when it has a scale (an SVG arc, with a mark at each
  threshold), and a rolling chart (canvas) of the chart window with each gap shaded and each
  threshold as a line. A value past a threshold marks the tile, by more than colour (a word or a
  symbol as well). A value is shown as stale when it is older than the larger of 5 s and three
  times that PID's own interval (the time between its last two samples), or older than 30 s when
  the PID has had one sample only: the port voltage is read every 10 s and a low-weight PID every
  few seconds, and neither is stale between two readings (`DashCore.staleAfterMs(state, pid)`).
- A choice of chart window: 2, 5 or 15 minutes (default 5).
- Light and dark by `prefers-color-scheme`; readable at a laptop's width and at a phone's.

Text from the stream (label, reason, names, `lastError`) reaches the DOM only through
`textContent` or attribute setters, never `innerHTML` or `document.write`. Samples older than the
largest window (15 minutes) are dropped from the page's memory.

### 4.5 The recorder (`server/src/obd/daemon.ts`, `protocol.ts`)

- `DaemonOptions.dashboard?: { port?: number }`. Absent: no listener, as today.
  `DaemonConfigSchema` gains `dashboard: z.strictObject({ port: z.number().int().min(1024).max(65535).optional() }).optional()`,
  passed through by `server/src/obdlogd.ts`.
- The listener is started at the first `logStart` (inside the serial section, before the logger is
  made), never for `health`, `read` or `dtcs`. It then stays up until the recorder exits. A start
  that fails, or has not come within 2 s, is logged and tried again at the next `logStart`; the log
  starts either way, and a listener that comes after the limit is closed.
- One audit line when the listener starts: tool `obdlogd:dashboard`, outcome `ok` (or the error's
  code), `job` `127.0.0.1:<port>`.
- `logStart` calls `beginLog` with the meta of 4.2 and gives the logger an observer that publishes
  each appended line (a sample as `sample`, an `error` line as `readfail`, `gap`, `end`; never the header) and each `link` change.
- The `logStart` result and the `logStatus` result gain `dashboardUrl` (a string) while the
  listener is up. `PROTOCOL_VERSION` stays 1: the field is an addition.
- A viewer does not keep the recorder alive: the idle exit (five minutes with no log and no socket
  client) is unchanged. `shutdown()` closes the dashboard.

### 4.6 Settings, tools and text

- `obdReader` gains two keys, for both kinds: `dashboard` (boolean, default `true`) and
  `dashboardPort` (integer, 1024 to 65535). A value that breaks its rule is a start-up warning and
  that key is ignored, as for `protocol`.
- `ObdActions.daemonConfig()` passes `dashboard: {}` or `dashboard: {port}` unless `dashboard` is
  `false`.
- `formatLogStart` and `formatLogStatus` (running, and ended while the recorder is still up) add
  one line when the result has a `dashboardUrl` that matches `^http://127\.0\.0\.1:\d{1,5}/$`:

  ```
  Live page, on this Mac only (for a passenger or a parked car, not for the driver to watch): http://127.0.0.1:<port>/
  ```

- The descriptions of `obd_log_start` and `obd_log_status` say they give the live page's address.

### 4.7 The demo (`tools/obd-dashboard-demo.ts`)

A desk tool that talks to nothing: it starts a `Dashboard` on a free port (or `--port N`), feeds it
a made-up warm-up and drive (the `warmup` preset's PIDs and the voltage, a link drop and its gap
about once a minute, coolant passing its threshold once), prints the address and runs until
Ctrl-C. With `--end-after <seconds>` it sends `end` and keeps serving. No reader, no recorder, no
session file.

## 5. Safety

The recorder's rule 6 in [docs/safety.md](../../safety.md) ("listens on a Unix socket only")
changes: with the dashboard on, the recorder also listens on a TCP port of `127.0.0.1` from a
log's start until it exits. What holds:

- Loopback only; a connect to any other address of the Mac is refused by the kernel.
- `GET` only, no body read, no controls: no HTTP request can start, stop or change a log or send
  anything to the reader.
- The `Host` check stops DNS rebinding; the `Origin` check and the absence of CORS headers stop
  another site's script from reading the stream.
- Any program run by any user of this Mac can read the page while it is up. It carries the same
  readings the session file holds (no VIN, no location).
- `"dashboard": false` in `obdReader` keeps the recorder on the Unix socket alone.

## 6. Tests

- `server/test/obd/dashboard.test.ts`: the request rules (each row of 4.2), the headers, the
  stream's order, the ring's cap and its reset, the stream cap, the slow-viewer rule, `close()`,
  the port fallback, and a TCP connect to each non-internal IPv4 address of
  `os.networkInterfaces()` on the same port getting `ECONNREFUSED`.
- `server/test/obd/logger.test.ts`: the observer sees each line and each link change; a throwing
  observer changes nothing.
- `server/test/obd/daemon.test.ts`, with the fake ELM: a log's samples arrive on the stream; a
  dropped link gives `link` down, then `link` up and `gap` (the gap line is written once the link
  is back); no listener without `dashboard`, and
  none for `health` or `read`; `dashboardUrl` in the `logStart` and `logStatus` results; a
  dashboard that cannot start does not stop the log.
- `server/test/obd/dashboardPage.test.ts`: `DASHBOARD_CORE` in a `node:vm` context (the reducer,
  the rate, the window, the thresholds); the whole script parses; the page names no external URL
  and uses no `innerHTML`.
- Config, format and tool-doc tests for 4.6.

## 7. Left to the builder

The page's look (within 4.4), the names of private helpers, and how the tests reach the stream.

## 8. Not yet run at the car

Everything here is built and tested against the fake ELM. The page has not shown a real log.
