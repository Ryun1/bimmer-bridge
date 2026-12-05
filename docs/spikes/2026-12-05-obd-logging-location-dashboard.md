# Spike: OBD logging, location overlay and live dashboard (2026-12-05)

Design spike for #42 (logger), #44 (location) and #45 (dashboard), under the Bluetooth OBD
tracking issue #38. Desk work only: no car, no VM, no reader. The rates below are from published
timings and a simulation, not a measurement; #39 measures them on the E61.

## Questions

1. Where does the recorder live, and what does it survive (Claude Desktop quitting, a new chat,
   lid close)? How does it fit #40's one-user-at-a-time lock?
2. File format: JSONL or CSV, header, timestamps, gaps, round-robin rates.
3. What rate does K-line generic OBD give per PID, for the three presets in #42?
4. Summaries within the text budget, downsampling, events, comparing sessions; how charts are made.
5. Prototype: fake ELM, scheduler, writer, summariser, a 10-minute simulated session.
6. Location: GPX from the phone or CoreLocation; clock offset; privacy; map tiles.
7. Dashboard: a local page, loopback only; can a Claude artifact show the stream?

## Answers in one line each

| # | Answer |
|---|---|
| 1 | **Not in the MCP server process.** Claude Desktop runs the server for as long as the app is open (not per chat), runs **two copies** of it at once, and kills both on quit; Claude Code sessions add their own copies. A small recorder daemon (`obdlogd`) owns the reader, the file and the dashboard; the MCP tools and a CLI are its clients over a Unix socket. It survives Desktop quitting and new chats. Nothing survives lid close: the Mac sleeps, the file shows a gap. |
| 2 | **JSONL**, one sample per line with a wall-clock time and a monotonic ms, a header line, `gap` and `end` lines. CSV is an export. About 1.5 MiB per hour. |
| 3 | About **160 ms per request** with the ELM's response-count digit (`010C1`), about **230 ms** without: **6 vs 4.4 requests/s** shared by all PIDs. A preset of 7–8 PIDs gives 0.3–1.2 samples/s per PID. |
| 4 | A per-PID table (n, rate, min, mean, max, last), events (thresholds, steps, gaps) and min/mean/max buckets: 4 kB for 10 minutes. Charts: the dashboard page in replay mode (local, full resolution); a Claude artifact from LTTB points when wanted. `mcp__easel__chart` is a Claude Code plugin and is not in Claude Desktop. |
| 5 | Works: 6.1–6.2 samples/s total, a 26 s Bluetooth drop recorded as one gap, 260 KiB per 10 min, a 3,989-character summary that finds the injected lean event. |
| 6 | **GPX from the phone**, merged afterwards; offset found by cross-correlating PID `0D` with GPS speed (prototype: −4.5 s found for −4.7 s true, r 0.95). Location lives in a sidecar file, never in a tool result or an artifact. Map on the local page with **no tiles** first; an offline tile extract later. |
| 7 | A local page served by `obdlogd` with Node `http` and Server-Sent Events on `127.0.0.1`, with a Host-header check. An artifact **cannot** show it: the artifact page's CSP blocks fetch, XHR and WebSocket to any other host. |

## 1. Recorder architecture

### What the MCP server's lifetime actually is

Read from Claude Desktop's own logs (`~/Library/Logs/Claude/mcp-server-bimmer-bridge.log`,
`main.log`) and `ps` on this Mac on 2026-12-05:

| Fact | Evidence |
|---|---|
| One server start per **app launch**, not per chat | 32 `initialize` calls since 2026-11-22; each shutdown is followed within seconds by a new start, and each lines up with `beforeQuit` → `onQuitCleanup: mcp-shutdown` in `main.log` (e.g. 17:25:11 on 2026-12-04). Lifetimes of 11 min to 3.4 h; nothing else starts it between launches |
| Desktop runs **two copies** of the server | `ps`: pids 74329 and 74333, both `node …/mac-mcp/dist/index.js`, both started at the 22:10:32 launch, each under `Claude.app/Contents/Helpers/disclaimer --pgroup` (own process group) |
| Claude Code runs one more copy per session | four more `index.js` processes at the same moment, parents `claude --resume …` |
| Quit kills the server within 4 s | the MCP SDK's client `close()` (`@modelcontextprotocol/sdk` 1.32.2, `client/stdio.js`): end stdin, wait 2 s, `SIGTERM`, wait 2 s, `SIGKILL`. Our `index.ts` already exits on stdin `end`/`close` |
| A config reload or extension toggle restarts it | same shutdown/start pair without a quit |
| Lid close sleeps the Mac | `keepAwake.ts` holds `caffeinate -i`, which stops **idle** sleep only. On battery a closed lid always sleeps (clamshell needs power and an external display). Sleep stops every process and drops the Bluetooth link |

So an in-process recorder:

- dies when Desktop quits, updates itself or reloads its config;
- can start twice (two Desktop copies, plus any Claude Code session), and `obd_log_status`
  may land in the copy that does not hold the recorder;
- needs a cross-process lock anyway, which is half of a daemon already.

### Options

| Option | Survives Desktop quit / new chat | Survives lid close | One owner of the port | Cost |
|---|---|---|---|---|
| A. In the MCP server process (#42's first idea) | no / yes | no | no: up to 6 copies; needs a file lock, and status is per copy | least code |
| **B. `obdlogd`, started on demand** (detached child, `setsid`), MCP tools and CLI as clients over a Unix socket | **yes / yes** | no (gap, then reconnect) | **yes**: the daemon holds the lock and the port | one more entry point (`dist/obdlogd.js`), a small socket protocol |
| C. Same daemon as a `launchd` LaunchAgent (`KeepAlive`) | yes / yes | no | yes | an install step and a plist naming the Node path; restarts after a crash; Bluetooth permission is attributed to `node`, not Claude (matters for BLE, not for SPP: #39) |
| D. CLI only | yes (terminal open) | no | the CLI is the owner | no Claude control, no status from Claude |

**Recommendation: B**, with C as a later option if crashes show up.

- `obd_log_start` (or `node dist/obdlog.js start …`) connects to
  `~/Library/Application Support/ediabas-bridge/obd/obdlogd.sock`; if nobody answers it spawns
  `process.execPath dist/obdlogd.js` with `detached: true`, `stdio: "ignore"`, `unref()`. A
  detached child is in its own session, so Desktop's process-group kill does not reach it.
- The daemon takes an `flock` on `obd/obdlogd.lock` and exits if it cannot: one daemon per user.
  The socket is mode 0600 in the user's data folder.
- The daemon owns: the reader transport from #40 (allowlist inside it, so every client is covered),
  the scheduler, the file writer, the battery and ignition guard, `caffeinate -i -w <own pid>`
  while recording, and the dashboard (#45).
- **The #40 lock becomes the daemon's queue.** One-shot tools from #41 (`obd_read_dtcs`, …) send
  their request to the daemon too; it runs them between two logger requests (one slot, 160–400 ms).
  No client ever opens the port, so nothing interleaves inside a request and there is no lock to
  wait on. A direct opener (a second daemon, a stray script) is stopped by the `flock` plus an
  exclusive open of the device.
- It exits when it is idle (no recording, no client, no dashboard viewer for 5 minutes).
- Audit: one `audit.log` line per start, stop and one-shot call, with the PID list. Logging every
  service-01 request would be 6 lines a second; the session file is the per-request record.
  #40 says "each request is logged": decide there.

What survives what, with B:

| Event | Recording |
|---|---|
| New chat, Desktop quit, Desktop update, config reload | goes on; a new MCP copy reconnects to the socket and `obd_log_status` sees it |
| Bluetooth drop (out of range, reader asleep) | `gap` line, reconnect with 1, 2, 4, 8 s backoff (capped) |
| Lid closed / Mac sleeps | paused; on wake the link is gone, so a `gap` (reason `mac slept`, from the wall-clock jump against the monotonic clock) and a reconnect |
| `obdlogd` crash | file ends without an `end` line; the reader can tell (a torn last line is skipped). C would restart it |

## 2. File format

JSONL, because one file holds several kinds of line (header, sample, gap, error, end), an
append is crash-safe (only the last line can be torn), and Node writes it with no dependency.
Long format (one sample per line) because the PIDs are sampled at different times; a wide CSV
would invent values. CSV is an export: `obd_log_export` or `obdlog export --csv`, long or wide
(wide with each PID's last value held, and the hold age).

Path: `~/Library/Application Support/ediabas-bridge/obd-logs/2026-12-05T0900-warmup.jsonl`.

From the prototype (a real run, trimmed):

```jsonl
{"type":"header","format":"bimmer-bridge-obdlog","version":1,"session":"2026-12-05T0900-warmup","label":"cold start","started":"2026-12-05T09:00:00.000Z","clock":"mac (UTC, NTP); m = ms since start, monotonic","reader":{"name":"fake ELM","elm":"ELM327 v1.4b","transport":"bt-spp"},"protocol":"ISO 14230-4 KWP (fast init, 10.4 kbaud)","preset":"warmup","pids":[{"pid":"0C","name":"Engine speed","unit":"rpm","weight":2},{"pid":"05","name":"Coolant temp","unit":"°C","weight":1},…],"voltageEverySec":10}
{"t":"2026-12-05T09:00:00.023Z","m":24,"pid":"ATRV","v":13.9,"lat":24}
{"t":"2026-12-05T09:00:00.103Z","m":103,"pid":"0C","v":780.75,"lat":158}
{"t":"2026-12-05T09:00:00.267Z","m":268,"pid":"06","v":0,"lat":171}
{"type":"gap","from":"2026-12-05T09:05:00.075Z","to":"2026-12-05T09:05:25.619Z","m0":300076,"m1":325619,"reason":"bluetooth link lost (write failed)","attempts":4}
{"type":"end","t":"2026-12-05T09:10:00.134Z","m":600135,"reason":"duration reached","samples":3542,"gaps":1}
```

- `t` is the real time of the sample, stamped at the **middle** of the request (the ECU read the
  value between our send and its answer); `lat` is the request's round trip, so the end time can
  be rebuilt. `m` is monotonic ms since start (`performance.now()`), so an NTP step or a sleep
  does not reorder samples; a jump between `t` and `m` is how a sleep is detected.
- `v` is the decoded value in the header's unit. The raw bytes are not kept by default (they
  double the file); a `raw: true` option for debugging #39 answers.
- `ATRV` (voltage at the port) is a sample like any other, every 10 s; it costs no bus time.
- The header later carries `car` (VIN from service 09, if #39 finds the DME answers it) and the
  reader's `ATI`/`STI` strings. No location in this file (section 6).

Size: 260 KiB per 10 minutes at 6 samples/s, about **1.5 MiB per hour**. A long-format CSV would
be about half; not worth a second writer.

## 3. Rates

### What one request costs on K-line

Generic OBD on the 2005 E61 is K-line (ISO 9141-2 or ISO 14230-4 KWP; #39 confirms which) at
10.4 kbaud. Service 01 allows only **one PID per request** outside CAN (SAE J1979 multi-PID
requests are an ISO 15765-4 feature). Per request, through an ELM327/STN over Bluetooth SPP:

| Step | Time | Source |
|---|---|---|
| Bluetooth SPP, Mac → reader | 4–15 ms | typical classic-BT serial latency; measure in #39 |
| P3: tester waits after the ECU's last byte | ≥ 55 ms | ISO 9141-2 / ISO 14230-2 timing (P3 min 55 ms) |
| Request, 6 bytes at 10.4 kbaud with P4 = 5 ms between bytes | ≈ 31 ms | 0.96 ms per byte; P4 5 ms per [OBD9141](https://github.com/iwanders/OBD9141) ("a 5 millisecond delay between each symbol") |
| P2: ECU response time | 25–50 ms | ISO 9141-2 / 14230-2; OBD9141: "at least 30 milliseconds … cannot be influenced" |
| Response, 7–8 bytes with P1 0–20 ms between bytes | ≈ 7–30 ms | ISO P1 |
| ELM waits for more ECUs to answer | **0 ms with the count digit**, else its adaptive timeout (40–90 ms) | ELM327 datasheet: a digit after the request (`010C1`) tells it how many answers to wait for; `AT AT1`/`AT AT2` adaptive timing |
| Bluetooth SPP, reader → Mac | 4–15 ms | as above |
| **Total** | **≈ 160 ms with the digit, ≈ 230 ms without** | |

That is **6.2 or 4.4 requests per second**, shared by every PID. It matches the one public
measurement found: OBD9141's author got "6 readings per second … maximum with the Bluetooth
dongle" on an ISO 9141 car, and up to 20 per second only with a direct K-line interface and
shortened inter-byte times. Faster STN timing settings exist but are `ST` commands: each needs a
review under #40's allowlist.

The count digit is only safe when the number of ECUs that answer is known: the E61's DME, and
possibly the gearbox, may both answer some PIDs. #39 must find out with `ATH1` per PID. A wrong
digit cuts the wait short and the late answer garbles the next request.

### Scheduler

**Smooth weighted round-robin** (the nginx algorithm): each pick adds every PID's weight to its
credit, takes the PID with most credit, and charges it the total. A PID of weight w gets w/Σw of
the requests, spread evenly (weights 4:2:1 give `A B A C A B A`, not `A A A A B B C`), and the
real rate follows whatever the bus gives without timers.

```ts
next(): string {
  let best = "", bestC = -Infinity;
  for (const [k, w] of Object.entries(this.weights)) {
    const c = this.credit.get(k)! + w;
    this.credit.set(k, c);
    if (c > bestC) { bestC = c; best = k; }
  }
  this.credit.set(best, bestC - this.total);
  return best;
}
```

A "target rate" from `obd_log_start` caps the total (a sleep between requests), never raises it.
`obd_log_status` reports the real rate per PID.

### Expected rates for the presets (simulated, 10 min, one 26 s drop)

| Preset | PIDs and weights | Total, digit on / off | Per PID with the digit on |
|---|---|---|---|
| warm-up | RPM `0C`×2, coolant `05`×1, IAT `0F`×1, STFT B1/B2 `06`/`08`×2, LTFT B1/B2 `07`/`09`×1 | 6.17 / 4.39 per s | RPM and STFTs 1.23/s; coolant, IAT, LTFTs 0.62/s |
| fuel trims | STFT `06`/`08`×3, O2 B1S1/B2S1 `14`/`18`×3, MAF `10`×2, load `04`×2, LTFT `07`/`09`×1 | 6.13 / 4.38 | STFTs and O2 1.02/s; MAF, load 0.68/s; LTFTs 0.34/s |
| drive | RPM `0C`×4, speed `0D`×4, load `04`×3, throttle `11`×3, MAF `10`×2, timing `0E`×2, coolant `05`×1, IAT `0F`×1 | 6.16 / 4.38 | RPM, speed 1.23/s; load, throttle 0.92/s; MAF, timing 0.62/s; coolant, IAT 0.31/s |

About 1 Hz for the fast PIDs is enough for trims, warm-up and a drive log; it is not enough to see
a single misfire or an O2 sensor's switching (narrowband sensors switch at 1–2 Hz). The O2 PIDs
in the trims preset are the narrowband form (`14`–`1B`); if the N62's upstream sensors report as
wideband (`24`–`2B` or `34`–`3B`), the preset changes after #39 reads the supported-PID bitmaps.

## 4. Summaries and charts

### The summariser

`trend.ts` and the session report work on one value per read; a time series needs its own
module. It reads the JSONL and gives:

- a header line: label, preset, start, length, samples, real rate while connected, gaps, `NO DATA`s;
- per PID: n, rate, min, mean, max, last (with `formatCommon`'s `localTime` for times);
- **events**, by time: a run beyond a threshold is one event with its peak (coolant above
  110 °C, STFT past ±15 %, LTFT past ±10 %, port voltage below `battery.warnBelowVolts`); a
  step (the median of 3 samples moved more than a per-PID amount within 10 s, so one bad read is
  not a step); gaps; later, engine off for N minutes;
- **min/mean/max buckets** over time (20 by default), one column per PID, the range printed only
  where it is wide. A bucket's mean would hide a 12-second lean spike; its max does not.

The prototype's 10-minute warm-up gives 3,989 characters, so even 2 hours at 60 buckets stays
well inside `TEXT_BUDGET` (60,000) and `fitText` still guards it. Excerpt:

```
OBD log "cold start" (preset warmup), started 2026-12-05T09:00:00.000Z, 10:00 long, 3542 samples, 6.2 per second while connected; 1 gap(s), 26 s; 7 NO DATA.

PID  name               unit    n    per s  min      mean     max      last
0C   Engine speed       rpm      708   1.23  639      2042     3087     2974
05   Coolant temp       °C       355   0.62  8.00     58.8     84.0     84.0
06   STFT bank 1        %        707   1.23  -2.34    0.38     21.1     -1.56
ATRV voltage at port    V         59   0.10  13.8     13.9     14.0     13.9

Events:
- +03:08 07 step 0.00 → 3.13 within 10 s
- +05:00–+05:26 gap 26 s: bluetooth link lost (write failed) (4 reconnect attempts)
- +07:01–+07:12 STFT bank 1 past ±15 % (peak 21.1)

time    0C                  05                  0F                  06
+06:30  2326 916..2883      74.3                16.6                -0.17 -2.34..2.34
+07:00  2647                76.2                16.9                7.20 -2.34..21.1
```

### Downsampling

| Use | Method | Why |
|---|---|---|
| text (summary, `obd_log_read`) | min/mean/max per time bucket | keeps spikes; a reader can scan it |
| chart data | **LTTB** (largest-triangle-three-buckets), 300 points per PID | keeps the shape; 708 RPM samples → 300 points = 4.3 kB of JSON, so 8 PIDs fit the budget |
| dashboard and replay page | none: the page reads the file | full resolution, no budget |

### Comparing two sessions

Not by time: two drives never line up. By operating condition, with each fast sample joined to
the other PIDs' values held from at most 1 s before:

- only closed loop and warm (coolant ≥ 80 °C);
- cells by RPM and load (idle; 1,500–2,500 rpm light load; cruise; high load);
- per cell and bank: n, mean STFT + LTFT (total trim) in each session, and the difference.

That answers "fuel trims before and after the repair" directly, and says when a cell has too
few samples to compare.

### Charts

| Way | Where it works | Data path | Verdict |
|---|---|---|---|
| `mcp__easel__chart` | Claude Code only (the `cc-plugin-easel` plugin); Claude Desktop's config has only `bimmer-bridge` | through Claude | not for car sessions |
| Claude artifact | Desktop and claude.ai | LTTB points through Claude, page hosted on claude.ai (private to the owner by default) | fine for engine data when asked; never for location |
| **Local page from `obdlogd`** (`/session/<id>`, the dashboard in replay mode) | any browser on the Mac | the file, read locally | **default**: full resolution, no budget, same code as #45 |
| Summary text only | everywhere | through Claude | always given |

`obd_log_stop` and `obd_log_read` return the summary and the local link
(`http://127.0.0.1:<port>/session/2026-12-05T0900-warmup`).

## 5. Prototype results

Throwaway TypeScript, run with mac-mcp's vitest (node_modules symlinked), outside the repo and
not committed: `pids.ts` (encode/decode table), `fakeElm.ts` (virtual-clock ELM with the latency
model above, 0.3 % `NO DATA`, a Bluetooth drop from 300 s to 318 s during which reopening the
port times out after 3 s), `recorder.ts` (weighted round-robin, JSONL writer, reconnect with
1/2/4/8 s backoff, `ATRV` every 10 s), `summary.ts` (reader, events, buckets, LTTB),
`offset.ts` (clock offset), and two test files. 11 tests pass in 0.3 s; the 10-minute sessions
run in virtual time.

| Run (10 min) | Total rate | ms/request | Samples | File | Gap |
|---|---|---|---|---|---|
| warm-up, digit off | 4.39/s | 227 | 2,523 | 187 KiB | 25.5 s, 4 attempts |
| warm-up, digit on | 6.17/s | 162 | 3,542 | 260 KiB | 25.5 s, 4 attempts |
| fuel trims, digit on | 6.13/s | 163 | 3,524 | 260 KiB | same |
| drive, digit on | 6.16/s | 162 | 3,538 | 261 KiB | same |

- The drop is one `gap` line, from the first failed write to the first good answer; the gap is
  7.5 s longer than the outage because of the backoff (the reader came back at 318 s, the next
  try was at 320.5 s). A shorter cap trades this against Bluetooth retries.
- The summary found the injected lean event (STFT bank 1 at +19 % for 12 s) and the closed-loop
  step in the LTFTs; the 4 kB summary fits the budget 15 times over.
- The fake vehicle model (2 min idle, town stop-go, then a faster road) makes `0D` usable for the
  clock-offset test in section 6.

## 6. Location (#44)

### GPX from the phone vs CoreLocation on the Mac

| | GPX from the phone (merge afterwards) | CoreLocation on the Mac |
|---|---|---|
| Accuracy | phone GPS, about 5 m, 1 Hz | the Mac has no GPS; Wi-Fi positioning in a moving car is sparse and coarse; a tethered iPhone does not hand its GPS to the Mac |
| Works with the laptop shut | yes (the phone records on) | no |
| Build cost | a GPX parser and a merge | a signed Swift helper with a location usage string and a TCC prompt, attributed to whichever process launches it |
| Live | no | yes, but coarse |

**GPX.** Free iPhone apps with no account: **Open GPX Tracker** (open source, GPL, App Store
privacy label "Data Not Collected", background tracking, exports GPX by share sheet), and
**OsmAnd** (trip recording, GPX export; no account needed for that). Strava and similar need an
account and upload the track: not recommended.

Timestamps: GPX 1.1 `<time>` is `xsd:dateTime`, nearly always UTC with `Z`
(`2026-12-05T09:00:01Z`), sometimes with fractions or a `+01:00` offset. Parse the zone; refuse a
time without one rather than guess. GPX 1.1 has no `<speed>` (1.0 had); apps that write speed put
it in `<extensions>`. Otherwise speed comes from consecutive points (haversine distance over
time, smoothed over 3 points).

### Clock offset from speed

The Mac's NTP time and the phone's GPS time normally agree within a second, but the phone's speed
lags (filtering) and a zone mistake shows up as whole hours. Algorithm (in the prototype,
`offset.ts`):

1. Resample OBD `0D` and GPS speed onto one 250 ms grid (linear, no interpolation across a gap
   over 5 s).
2. Take the first difference (acceleration), so a long steady cruise does not dominate.
3. Pearson correlation for every lag in ±120 s; keep lags with at least 30 s of overlap.
4. Best lag = offset. Confidence: the best r, and the best r at least 5 s away. Accept when
   r ≥ 0.8 and the margin is ≥ 0.3; otherwise say so and ask. Try ±1 h and ±2 h first if
   nothing fits (zone mistakes).

Prototype: GPS at 1 Hz, its clock 3.7 s ahead, 1 s of phone smoothing lag, ±0.6 km/h noise,
against the simulated drive's `0D` at 1.23 Hz with the 26 s gap. Found **−4.5 s** for a true
−4.7 s, r = 0.950, runner-up r = 0.398, 571 s of overlap. The 0.2 s error is about what 1.2 Hz
sampling and 1 km/h steps allow (at 100 km/h, 0.2 s is 6 m). It needs speed changes: a
motorway-only log at a steady speed may not correlate, and then the plain clock (offset 0) is
the fallback.

### Privacy

- Location is stored only in a **sidecar** next to the log, `…/obd-logs/<session>.loc.jsonl`
  (time, lat, lon, elevation, from the GPX). The main log stays location-free, so sharing it
  shares no places. "Strip" deletes the sidecar; CSV export leaves location out unless asked.
- Every tool result goes to the model, so **no `obd_*` tool returns a coordinate**, an address or
  a place name, and the summariser never reads the sidecar. Events are given by time only.
- The merge tool takes a GPX path, copies the points into the sidecar, and tells the user the
  GPX itself is still in Downloads (or Files) to delete.
- The map is drawn only by the local page. Not as an artifact: the artifact would be hosted on
  claude.ai, and its data would pass through the conversation.

### Map tiles

Any online tile request names the area: a tile's z/x/y is a place, so a tile server sees where
the drive was.

| Option | What leaks | Cost |
|---|---|---|
| **No tiles**: the track as SVG on a plain grid with a scale bar, coloured by a PID | nothing | none; v1 |
| Offline vector tiles: a Protomaps PMTiles extract of the owner's region, downloaded once, served by `obdlogd` from disk, drawn by a vendored MapLibre GL JS | the region's bounding box, once, at download | a large file (size depends on region and max zoom: to check) and a vendored library; v2 |
| openstreetmap.org tiles | every tile: the route at street level, to OSM and its CDN; heavy use is against the tile policy | not recommended |
| A commercial tile API | the same, plus an account key | not recommended |

The artifact route cannot load tiles anyway: the artifact CSP allows images only from `data:` and
`blob:`.

## 7. Dashboard (#45)

### The local page

`obdlogd` serves it, so it reads the samples the recorder already has and adds no request to the
car. Node's `http` module only, no dependencies:

- `server.listen(port, "127.0.0.1")`, never `0.0.0.0` or `localhost` (which may be `::1` or
  more). Port from config (`obd.dashboardPort`) or a free one, shown by `obd_log_status`.
- `GET /` the page: inline HTML, CSS and JS; gauges as SVG, rolling charts on a canvas; current
  values, real rate per PID, port voltage, connection state; thresholds drawn on the gauges.
- `GET /events` Server-Sent Events: `sample`, `gap`, `status` events, `retry: 2000`, and
  `Last-Event-ID` to replay from a ring buffer after the page reconnects. EventSource reconnects
  by itself, so a page that lost the stream comes back.
- `GET /session/<id>` the same page fed from a file (replay and charts, section 4).
- **Host check**: any `Host` other than `127.0.0.1:<port>` or `localhost:<port>` gets 421. This
  stops DNS rebinding (a web page in the browser whose name is re-pointed at 127.0.0.1 would
  otherwise read the stream, location included once #44 lands).
- No `Access-Control-Allow-Origin` header, so other sites' scripts cannot read responses.
- Controls (start, stop, preset), if added: `POST` with a random token that the page gets from
  `/` and sends in a custom header (`X-OBD-Token`), and an `Origin` check. A custom header forces
  a CORS preflight that the server never answers, so a cross-site form cannot start a log. They
  go to the daemon's own start/stop, through the same allowlist. v1 can ship with no controls.

Tested in the prototype (`dashboard.test.ts`): samples arrive over SSE on 127.0.0.1; a request with
`Host: evil.example` gets 421; a TCP connect to the Mac's own LAN address on the same port gets
`ECONNREFUSED`. That last test (connect to each non-internal IPv4 address from
`os.networkInterfaces()`) is the acceptance check for "unreachable from the network"; it needs no
second machine, because a socket bound to 127.0.0.1 does not accept on any other address.

### Can a Claude artifact show the stream?

No.

- The artifact page runs under a CSP where "fetch, XMLHttpRequest and WebSocket to other hosts
  are blocked" (the artifacts server's own page rules); that includes `http://127.0.0.1`, and
  EventSource falls under the same `connect-src`.
- Even without the CSP: the page is HTTPS on claude.ai in a sandboxed frame, so a request to
  `http://127.0.0.1` is mixed content in Safari and needs Chrome's local-network-access permission.
- The only route would be pushing samples through claude.ai (an artifact database): car data, and
  later location, leaving the Mac every second. Against #44's rule and not needed.

**Recommendation:** the local page. Claude gives its link from `obd_log_start` and
`obd_log_status`.

## 8. Open questions

Waiting on **#39** (the reader and what the E61 answers):

- K-line protocol (ISO 9141-2 or 14230-4), and the real ms per request through the chosen reader
  (ELM clone vs OBDLink/STN) over SPP: the 160/230 ms here is a model.
- How many ECUs answer each PID (`ATH1`), so the count digit is safe; supported-PID bitmaps
  (`0100`, `0120`, `0140`); narrowband or wideband O2 PIDs; whether service 09 gives the VIN.
- SPP (`/dev/cu.*`, no Bluetooth permission prompt) or BLE (CoreBluetooth, a helper, and a
  permission attributed to the daemon's process): affects option B vs C.
- The reader's own sleep and keepalive behaviour (ELM wakeup messages every 2–3 s when idle).

Waiting on **#40** (the transport):

- The transport runs inside `obdlogd`; the MCP tools and the CLI are clients. The allowlist must
  cover the count-digit form (`010C1`) and `ATRV`, and any STN timing command needs review.
- Audit granularity for logging (per session, not per request).
- The battery guard with `ATRV` (#40) is the logger's stop rule too: below
  `battery.warnBelowVolts` with RPM 0, warn and then stop.

Still open here:

- Does `caffeinate -s` on AC keep a lid-closed Mac awake? Untested; on battery it does not.
- Detached daemon (B) vs LaunchAgent (C): start with B; move to C if crashes or the spawn
  environment (Node path from `process.execPath`) cause trouble.
- Offline tile extract size for the owner's region, and whether MapLibre is worth vendoring.

## Not done in this spike

- No reader, car or VM was touched; no Bluetooth device was opened.
- The prototype is not in the repo; nothing in `mac-mcp/src` changed.
- The ELM327 datasheet's exact wording on the count digit and adaptive timing was not quoted
  (its PDF did not extract here); the behaviour is as widely documented, and #39 tests it.
