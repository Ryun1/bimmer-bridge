# Spike: the late first echo after a cable move (2026-12-11)

Trip F's car sequence (section 5.2, run on 2026-12-13): [m3-results, part 8](../results/m3-results.md#part-8-trip-f), [section 70](../results/m3-results.md#70-the-first-exchanges-b) for the reading against section 4's causes. Two more late first echoes, both after a USB attach, both with echo and reply in one `read()`: four late in six now, not the two in four of section 1.2.

Finding 1 of [m3-results.md, section 60](../results/m3-results.md#60-result). Earlier write-ups:
[m2-results.md, section 3](../results/m2-results.md#3-trip-bc-nve_65-ident-with-telegrams-and-echo-timing-then-session-c-ryan-at-the-car)
("The 1 ms IDENT") and [section 7](../results/m2-results.md#7-trip-d-the-first-exchange-after-the-cable-moves-planned-2026-12-04)
(trip D); m3-results sections 56, 59 and 60.

Desk only: recordings and code were read; no engine ran, nothing opened the cable. No telegram
bytes and nothing VIN-like are quoted here; the recordings stay in `~/m2`.

## Summary

**What happened.** Twice (trip BC, 2026-12-04, `nat-b1`; trip E run 1, 2026-12-11,
`net-volts`) the first exchange of a car session had no echo within the 120 ms echo wait. The
echo and a complete, correct reply then came in the drain read, and the .NET engine answered
IFH-0003 (EDIABAS error 9007). Once more (trip E run 2, `net-volts`), the first exchange was
slow but did not fail: the echo came at 16.1 ms, and the reply was already there with it. Every
other echo at 115200 baud and 1 ms latency in trips BC, D and E, 73 of them, came in 1.0 to
2.1 ms (the four at 9600 baud in 8.5 to 9.4 ms).

**Two corrections to the earlier write-ups** (section 1.3):

- The 255.6 and 264.1 ms figures are when the drain read *ended*. A read ends 30 ms after its
  last byte, so the bytes reached the engine about 226 ms (trip BC) and 234 ms (trip E run 1)
  after the send.
- "Echo and reply in one read" does not, by itself, point at the Mac side. The drain read
  tolerates a 30 ms gap between bytes, and this module answers 5 to 24 ms after the echo, so
  it would have joined echo and reply whichever side held them. The run-2 case (16.1 ms) does
  point at the Mac's receive side, because there the reply was there with the echo.

**Ranked causes** (section 4):

1. The Mac's receive path (the FT232R's latency timer, or Apple's DriverKit FTDI driver) held
   the received bytes on the first exchange after a change of state of the cable. Strongest
   for the 16 ms case; possible, not shown, for the 230 ms cases.
2. The Mac's transmit path held the request (in the driver or the chip) and sent it late. The
   230 ms recordings cannot tell this from cause 1. It does not fit the 16 ms case.
3. The bytes were in the tty's queue, but `poll` did not report them. Low.
4. The cable's own electronics, the K-line or the car. Low: without buffering, which an
   FT232R-plus-transceiver cable does not have (an assumption: the cable's insides are not
   known), a line cannot deliver bytes 230 ms late.
5. Anything the engine does differently on a first exchange. Very low: the call order and
   timing are the same in the late and the normal cases (section 1.2).

**What to do next.** Before the car: a bench 12 V supply on the cable's OBD end (no car)
gives the cable's own echo. With it, the owner can repeat "unplug, plug in, first exchange"
twenty times in a few minutes (section 5.1). Optionally, and only by the owner's decision, a
diagnostic-only addition to libkline's recorder first: one timestamp per `read()`, and the
input and output queue counts when an echo wait runs out. That splits causes 1, 2 and 3 on
the next late echo. **The Zig engine, now the default, would fail the same way**: the same
waits, the same drain, IFH-0003, error 9007, no retry and no latch (section 2.3).

## 1. Seen: the recordings

### 1.1 Timelines, side by side

Milliseconds from the recording's `t_us` 0 (libkline creates the recording right after the port
is opened and the latency is set, `session.zig:341-357`, `recording.zig:203`, so the open
itself and the latency ioctl come before 0 and their time is not recorded). A `recv` shows
"start → end (bytes)"; `start_us` exists only in format 2 recordings (from 2026-12-04, after
trip BC). Times printed by a one-off `node` script over the JSONL; `telegrams.ts timing` gives
the same echo figures.

| Event | BC `nat-b1` (late) | E run 1 `net-volts` (late) | E run 2 `net-volts` (16 ms) | D `nat-first` (normal) | E `net-ident` (normal) | E `zig-ident-1` (normal, Zig) | BC `nat-b16` (16 ms set) |
|---|---|---|---|---|---|---|---|
| Recording | `b/kline-20261204T200736Z-56721` | `e-run1/rec/net-volts/kline-20261211T194806Z-26762` | `e/rec/net-volts/kline-20261211T195537Z-27542` | `d/first/kline-20261204T212730Z-69241` | `e/rec/net-ident/kline-20261211T195554Z-27643` | `e/rec/zig-ident-1/kline-20261211T195614Z-27703` | `b/kline-20261204T200820Z-56858` |
| Engine | .NET | .NET | .NET | .NET | .NET | Zig | .NET |
| `open` (latency label) | 0 (1ms) | 0 (1ms) | 0 (1ms) | 0 (1ms) | 0 (1ms) | 0 (1ms) | 0 (16ms) |
| `concept` | 4.1 | 3.8 | 3.9 | 4.2 | 4.5 | 0.1 | 4.5 |
| `line` 115200 8N1 | 9.7 | 8.9 | 8.9 | 12.8 | 12.9 | 7.9 | 9.7 |
| `dtr` on | 11.7 | 10.9 | 10.9 | 15.8 | 15.9 | 10.9 | 11.7 |
| `rts` off | 14.6 | 13.9 | 13.8 | 20.7 | 20.9 | 15.9 | 15.6 |
| `interbyte` 0, twice | 14.7, 18.4 | 14.0, 17.1 | 14.0, 16.9 | 20.8, 24.6 | 21.0, 25.1 | 15.9, 16.0 | 15.8, 19.7 |
| `purge` | 19.7 | 17.8 | 17.8 | 26.7 | 25.8 | 19.9 | 20.7 |
| `send` (6 bytes) | 19.8 | 17.9 | 17.9 | 26.8 | 25.9 | 19.9 | 20.9 |
| Echo read, want 6, wait 120 | not recorded (format 1) | 18.2 → 139.5 (0, timeout) | 18.2 → 34.0 (6) | 27.2 → 28.5 (6) | 26.3 → 27.3 (6) | 19.9 → 21.1 (6) | → 30.7 (6) |
| Next read | drain → 275.4 (41, timeout) | drain, want 2048, wait 120: 139.5 → 282.0 (14, timeout) | header, want 4: 34.2 → 34.2 (4) | header: 28.5 → 52.3 (4) | header: 27.4 → 58.2 (4) | header: 21.2 → 51.1 (4) | → 62.6 (4) |
| Then | | | tail, want 4: → 34.2 (4) | tail: → 55.3 (31) | tail: → 61.2 (31) | tail: → 53.1 (31) | → 62.6 (31) |
| `close` | 364.9 | 320.2 | 102.2 | 94.1 | 82.2 | 95.2 | 130.1 |
| Echo, from the send | read ended 255.6 | none in 121.6; drain ended 264.1 | 16.1 | 1.6 | 1.3 | 1.2 | 9.8 |
| Bytes reached the engine, from the send (section 1.3) | about 226 (last byte) | about 234 (last byte) | 16.1 (echo and reply) | 1.6 | 1.3 | 1.2 | 9.8 |

The requests: trip BC and the three `IDENT` columns send the same `NVE_65 IDENT` request; both
trip E `net-volts` send the same `KOMB60 STATUS_KLEMMENSPANNUNG` request (checked by comparing
the recorded `send` fields, not printed).

### 1.2 What does and does not differ

The first exchange of every session in the car recordings (`b/`, `c/`, `d/*/`, `e-run1/rec/`,
`e/rec/net-*`, `e/rec/zig-*`: 41 sessions that send), the same columns:

| | Late (2) | 16 ms (1) | Normal at 1 ms (37; the 41st is trip BC's run at 16 ms) |
|---|---|---|---|
| Order of calls | open, concept, line, dtr on, rts off, interbyte ×2, purge, send | the same | the same (.NET); Zig: the same, concept 0.1 ms after the open |
| Open → send, ms | 19.8, 17.9 | 17.9 | 14.8 to 26.8 (for example `c/kline-20261204T200850Z-56969` session 1: 17.9, echo 1.2; `c/…200853Z…` session 1: 14.8, echo 1.0) |
| DTR on → send, ms | 8.2, 7.0 | 7.0 | 8.0 to 11.1 (`c/…200850Z…` session 1: 8.0, echo 1.2) |
| Purge → send, ms | 0.1, 0.1 | 0.1 | 0.0 to 0.1 |
| Echo read started after the send, ms | ? (format 1), 0.3 | 0.3 | 0.0 to 0.4 |
| Latency label | 1ms | 1ms | 1ms |

**Nothing the engine does separates the late cases from the normal ones.** Same calls, same
order, same waits; the gaps between calls overlap. The time from DTR to the send is a little
shorter in the three slow cases (7.0 to 8.2 ms against 8.0 to 11.1). But one normal case is
as short (8.0 in trip BC's session C, against trip BC's late 8.2), and the trip E run 2 case, at the same
7.0 ms, did not fail. Not a lead on this evidence.

The conditions around each first exchange after a change, as far as the logs and the owner's
notes say:

| Case | Before it | Time since the cable's last use | Car | Mac | Result |
|---|---|---|---|---|---|
| BC `nat-b1`, 20:07:35 | Cable handed from the VM to macOS (untick between 20:06:31 and 20:07:03); `free` at 20:07:04 (health, no open) | VM's last read 20:05:00, about 2.5 min | awake: the VM had read it | on power (trip BC checklist) | late, about 226 ms |
| D `nat-first`, 21:27:29 | VM handback (untick between 21:26:31 and 21:26:51); `free` (no open) | VM's last read 21:25:00, about 2.5 min | awake | not noted | on time, 1.6 ms |
| D `nat-warm`, 21:31:05 | VM handback again; the run's first open sent nothing (`UTILITY STATUS_UBATT`), its second sent IDENT | about 2 min | awake | not noted | on time, 1.0 ms |
| E run 1, 19:48:05 | USB end plugged into the Mac shortly before 19:47; OBD end in; ignition on 19:47; `check` 19:47:31 (health, no open) | never opened since the plug-in | ignition on about 1 min | on battery | late, about 234 ms |
| E run 2, 19:55:37 | No cable change (owner). Ignition off for `check` at 19:54:03, then on | 7.5 min (run 1) | ignition on 1.5 min at most | on battery | slow, 16.1 ms |
| Every later first exchange | another process seconds before | seconds | awake | | 1.0 to 2.1 ms |

So: **two of four first exchanges after a USB hand-over or attach were late** (trip D's two
were not), and one first exchange with no known cable change was 16 ms. No single condition
in this table is present in every slow case and absent from every normal one. Being the first
open since an attach is shared by the two late cases, but trip D's `nat-first` had it too and
was on time. With four samples, "intermittent" is all that can be said.

### 1.3 When the bytes actually arrived

libkline's receive (`port.zig:244-281`) waits up to `timeout_ms` for the first byte. After
each `read()` that returns bytes, it waits up to `tel_end_ms` for more, and a read that is
still short when the time runs out ends in `timeout`. EdiabasLib's drain asks for 2048 bytes,
so it always ends that way, 30 ms (`tel_end_ms`) after its last byte. A drain that gets
nothing ends 120 ms after it starts; the bare-cable desk run shows 120.2 ms
(`e-desk/rec/net/…142438Z…`: 143.5 → 263.7).

- **Trip E run 1:** the drain started at 139.5 and ended at 282.0, 142.5 ms later, with 14
  bytes. So the last bytes were read at about 252 ms from 0, **about 234 ms after the send**.
  The first of them came after 139.5 (the echo read had none). Whether the 14 came in one
  `read()` or two, the recording cannot say: one `recv` event is written per receive call,
  not per `read()`.
- **Trip BC:** format 1 did not record the empty echo read. If it started 0.3 ms after the
  send, as everywhere else, it ended at about 140, and the drain ran from about 140 to 275.4.
  So the last byte came at about 245, **about 226 ms after the send** (an estimate: it rests
  on that 0.3 ms).
- **Trip E run 2:** the echo read wanted 6 and ended at 34.0 (16.1 ms after the send) with 6.
  The header read (want 4) and the tail read (want 4) both started and ended within 0.2 ms
  after it. **The whole 8-byte reply was already in the Mac's buffer when the echo arrived.**
  This module's reply to this same request comes 5.1 ms after the echo in trip BC's session C
  (`c/…200853Z…`) and 21.0 ms after it in trip E's (`e/rec/zig-c/…195658Z…`). So the reply
  left the module several ms before 34.0, and the echo, which is on the line within a
  millisecond of the send, had been waiting in the receive path for about 10 to 15 ms. That
  is **a receive-side hold of about 16 ms**, which is what an FT232R latency timer at its 16 ms
  default would give. It is consistent with that, not proof of it: trip BC's run with 16 ms set
  had its echo at 9.8 ms, and a 16 ms timer delivers anywhere up to about 16 ms after the bytes
  arrive.

The 230 ms cases cannot be split the same way. If the request had left late, the echo would
have come at that moment and the reply 5 to 24 ms later. Both gaps are under the drain's 30 ms
between bytes, so the same drain would have joined them, exactly as it would join bytes that
were held together. "Echo and reply in one read" fits both a held receive and a held send.

## 2. Read in the code

### 2.1 libkline: the open, the latency, the purge

`Session.openDeviceOpts` (`kline/src/session.zig:341-358`) runs these steps in order:

1. `Port.open` (`kline/src/port.zig:47-100`): `realpath`; the USB identity from the IORegistry
   (`identity.zig`, `lookupDarwin`: no device open); the lock file under /tmp with `flock`,
   retried for a while; `open(O_RDWR | O_NOCTTY | O_NONBLOCK | O_CLOEXEC)` (`port.zig:84`);
   `TIOCEXCL` (`:94`); `makeRaw` (`:308-327`): `cfmakeraw`, no XON/XOFF, no `CRTSCTS`, `CLOCAL
   | CREAD`, `VMIN` 0, `VTIME` 0, one `tcsetattr(TCSANOW)`.
2. `setLatency` (`port.zig:184-196`): on macOS one `ioctl(fd, IOSSDATALAT, &ms)` with
   `ms` = 1 as an `unsigned long` (`sys/darwin.zig:19-20`; the header says microseconds,
   the project uses milliseconds, see section 3). **Its result is checked, but only as the
   label**: a failure makes the label `unsupported` and the open still succeeds
   (`session.zig:344-347`, `labelFor` `:296-304`). macOS reports no latency back
   (`port.zig:377-388`, `reportedLatencyMs` returns null off Linux), so on a Mac **"1ms" means
   only that the ioctl returned 0**. All the recordings here say `1ms` (or `16ms` where
   asked). Whether, and when, the driver passed the value on to the chip, nothing in the
   code or the recordings shows.
3. The recording is created (t = 0) and the `open` event is written.

Then the engine's calls, each recorded after it returns: concept (no port call,
`session.zig:544-567`); line (`tcsetattr` with `cfsetspeed`, `port.zig:335-353`); DTR and RTS
(`TIOCMBIS`/`TIOCMBIC`, `:283-286`); interbyte (no port call); purge (`tcflush(TCIOFLUSH)`,
`:228-230`: drops what was received and not read, and what was written and not sent). The
send is **recorded before it is written** (`session.zig:607-616`). The write is a non-blocking
`write()`, which returns once the bytes are queued, not when they are on the line
(`port.zig:201-225`). So the `send` time is when the bytes were handed to the driver.

The frame gate on open: nothing. The concept, the line and each send are judged as they come
(`session.zig:470-472`, `:544-547`, `:591-593`). None of the five sessions here has a
`refused` event.

### 2.2 The .NET engine and EdiabasLib

The binding (`engine/EdiabasLib.Native/KlineTransport.cs`): `Connect` opens with
`kline_open_ex` at the configured latency (`:335-360`); `InterfaceAdapterEchoFunc` returns true
(`:319`), so EdiabasLib reads an echo; receives go to `kline_receive` with the timeouts
EdiabasLib passes (`:450-458`).

EdiabasLib (`third_party/ediabaslib/EdiabasLib/EdiabasLib/EdInterfaceObd.cs`, submodule
5e9efc5):

- `EchoTimeout = 100` (`:164`), `AddRecTimeout = 20` (`:158`; from the config property
  `ObdAddRecTimeout`, `:358`, which the project never sets). `ReceiveData` adds
  `AddRecTimeout` to both waits before calling the binding (`:3388-3390`). Hence the recorded
  120 ms echo wait and 30 ms between bytes (`ParTimeoutTelEnd` 10 + 20).
- `TransKwp2000` (`:4110`): after the send, `ReceiveData(…, sendLength, EchoTimeout,
  ParTimeoutTelEnd)` (`:4140`). If that fails, the "drain" `ReceiveData(receiveData, 0,
  receiveData.Length, EchoTimeout, ParTimeoutTelEnd)` (`:4143`) reads whatever comes and is
  ignored, and the transmit returns `EDIABAS_IFH_0003` (`:4144`). A wrong echo: a drain with
  `ParTimeoutStd`, then IFH-0003 (`:4146-4153`).
- `ObdTrans`'s retry loop (`:3662-3677`) **breaks on IFH-0003** (`:3669`): a missing echo is
  never retried, whatever `CommRepeats` says.
- The job then fails; the .NET engine maps IFH-0003 to error 9007, `ediabas_error` (trip E
  run 1's output: "EDIABAS reported error 9007: IFH-0003").

### 2.3 The Zig engine: what it does with a missing echo

`ediabasd/src/link/obd.zig` ports the same statements:

- `add_rec_timeout = 20` (`:46`), `echo_timeout = 100` (`:48`); `receiveData` adds 20 to both
  waits (`:627-633`), so the same 120 and 30 ms.
- `sendEchoed` (`:768-786`): the regeneration wait, the inter-byte time, the purge, the send
  (`sendPrefix`, `:599-621`); then the echo read with `echo_timeout` (`:776`); on failure
  `drainThen(echo_timeout, timeout_tel_end, ifh_0003)` (`:778`), a read of the whole
  0x800-byte receive buffer whose result is ignored (`:1054-1059`); a wrong echo drains with
  `timeout_std` (`:782-784`).
- `retryLoop` (`:718-735`) **breaks on IFH-0003** (`:729`), as upstream does. No retry.
- The job fails. `engine_runner.zig:935` turns IFH-0003 with libkline's reason `ok` (as here:
  a receive timeout is not a cable reason) into `native.echo_mismatch`, error 9007.
  `error_map.zig:44` answers it as `ediabas_error` with "No valid answer on the K-line
  (IFH-0003). Check the cable switch is on K-line and the ignition is on."
- **Nothing latches.** Only `gate_refused` and `not_recorded` latch (`obd.zig:83-85`
  `latches`; `engine_runner.zig:738-742`). The next request opens the port afresh and starts
  over.
- On the wire it is the .NET engine's, call for call. The bare-cable desk run shows it: the
  Zig recording `e-desk/rec/zig/kline-20261209T142439Z-50039` has the echo read (want 6,
  wait 120, 0 bytes) and then the drain (want 2048, wait 120, 0 bytes), like the .NET one
  beside it.

So a late first echo on the Zig engine, had it been first in trip E run 1, would have given
the same IFH-0003, the same 9007 and the same message, with no latch. The Zig engine has
not met one at the car. Its first car exchange came after two .NET sessions (m3-results,
section 60).

### 2.4 What `health` touches

`ediabasd health` (`ediabasd/src/health.zig:71-102`) and the .NET engine's
(`engine/ediabasd-net/Front.cs:262-267`, `KlineLibrary.CableState`) call libkline's
`cableState` (`kline/src/cable_state.zig:1-3`: "Never opens the tty"). That is an IORegistry
lookup for the USB identity, a non-blocking `flock` try on the lock file (`:43-56`), and the
holder list through `proc_listpidspath` (`holders.zig:87-96`). **No health check opens the
device, sets the latency, or moves DTR or RTS.** So the `check` at 19:47:31 cannot have
"warmed" the cable, and the `free` steps of trips BC and D did not either.

`bridge_health`'s "latency not applied yet (no session since the engine started)"
(`mac-mcp/src/format.ts:295`) says only that this engine process has not opened a session.
Its value is the last open's label (`health.zig:36-37`, `KlineTransport.LastOpenLatency`). It
says nothing about the chip.

## 3. FTDI on macOS: established, general, not known

**Established here:**

- The driver is Apple's DriverKit extension `com.apple.DriverKit-AppleUSBFTDI.dext`, matching
  0403:6001 (checked locally on 2026-11-22,
  [serial_ftdi_macos_linux.md](../research/native-engine/notes/serial_ftdi_macos_linux.md),
  line 11). Not re-checked today.
- `IOSSDATALAT` with 1 takes effect at some point: echoes at 1 ms latency take 1.0 to 2.1 ms;
  with 16 set, 9.8 ms (trip BC). Setting it is prompt mid-session. Trip BC's `nat-b16` came
  straight after a 1 ms run and showed 9.8 ms, and session C straight after that was back at
  about 1.3 ms. So the value changed within about 21 ms of the ioctl, both ways, that
  evening.
- In one first exchange (trip E run 2), received bytes were held about 16 ms with 1 ms
  "applied" (section 1.3).

**General knowledge, not verified here** (web search 2026-12-11; FTDI's documents were not
read in full, the PDF did not render):

- The FT232R's latency timer defaults to 16 ms and can be set from 1 to 255 ms. The chip sends
  received data to the host when its buffer is full or when the timer runs out, and the timer
  counts from the last time data went to the host. Sources: the
  [FTDI knowledge base](https://www.ftdichip.com/Support/Knowledgebase/an232beffectbuffsizeandlatency.htm)
  and AN232B-04 "Data Throughput, Latency and Handshaking"
  ([a mirror](https://mikrocontroller.net/attachment/287526/AN232B-04_DataLatencyFlow.pdf)),
  as quoted by the search engine.
- The latency value is chip state and resets to 16 on replug (libftdi users;
  [report.md](../research/native-engine/report.md) line 71). Whether Apple's driver restores
  it, or sets anything, on its own (on attach, on first open, on last close, after a USB
  suspend), nothing public says.
- Apple's developer forum thread on the AppleUSBFTDI latency timer has no Apple answer
  ([thread 690306](https://developer.apple.com/forums/thread/690306)). One report says
  `open()`/`close()` on an FTDI port took about 2 s on macOS 15.1.1 (search result, not
  read). Nothing found describes a slow first read after an attach.

**Not known:**

- When the dext forwards `IOSSDATALAT` to the chip (at once, or later and asynchronously),
  and whether the ioctl's return waits for it.
- Whether the dext starts its USB IN reads at the first open, and how long that takes after
  an attach.
- Whether macOS suspends the idle cable (USB selective suspend) between opens, and what a
  resume does to the chip's latency timer and to the first transfers.
- What is inside this cable besides the FT232R and the K-line transceiver (a microcontroller
  would change cause 4).
- Whether the Mac's USB path (a hub or an adapter) was the same on every trip.

## 4. Candidate causes, ranked

| # | Cause | For | Against | One observation that confirms or kills it |
|---|---|---|---|---|
| 1 | **The Mac's receive path held received bytes** (the chip's latency timer not yet at 1 ms, or at some larger value; or the dext slow to deliver) on the first exchange after a change of state | The 16 ms case is a receive hold of about the default timer (1.3). Both late cases were the first open after a USB hand-over or attach. Later exchanges are fine, as a setting that sticks would make them | Trip D's `nat-first`, also first after a hand-over, was on time. 230 ms is not 16. Trip BC's 16 ms run shows `IOSSDATALAT` taking effect within about 21 ms | With a per-`read()` record: echo and reply arriving in **one** `read()` at the same instant, about 230 ms late, confirms it. Arriving 5 to 24 ms apart (the module's normal gap) kills it for that case |
| 2 | **The Mac's transmit path held the request** (in the dext's output queue or the chip's) and it went out about 230 ms late | Fits the 230 ms cases as well as cause 1 (1.3). The write is non-blocking, so libkline never sees when bytes leave | Does not fit the 16 ms case, where the reply was already there with the echo. No flow control is set (`port.zig:321-323`) | `TIOCOUTQ` read right after the send and again when the echo wait runs out: bytes still queued at 120 ms confirms it. Or echo and reply arriving one module-gap apart (see 1) |
| 3 | **The bytes were readable, but `poll` did not report them** until later (a driver or tty wake-up problem on a first open) | libkline reads only after `poll` reports input (`port.zig:256-268`) | Nothing points at it beyond being possible. The drain did wake when bytes were there | `FIONREAD` when the echo wait runs out: more than 0 confirms it |
| 4 | **The cable, the K-line or the car** (transceiver power, bus pull-up after the ignition comes on, a module asleep) | Trip E run 1 came about 1 min after the OBD end went in and the ignition came on. Run 2 came 1.5 min after an ignition cycle | Trip BC's car was awake (the VM read it 2.5 min before). The echo is the transceiver's, not a module's. A line cannot hold bytes for 230 ms and deliver them whole without a buffer (assumption: no microcontroller in the cable) | A late first echo on a bench supply with no car (5.1) kills the car part. A late echo with no USB change, only an ignition cycle, keeps it alive |
| 5 | **The engine's own first exchange** (call order, gaps, .NET start-up) | Both late cases were on .NET (but .NET always ran first) | Same calls and gaps as the normal cases (1.2). The waiting is native: libkline's echo read ran and timed out on time (121.6 ms), and nothing was readable | A late first echo on the Zig engine kills ".NET only" |

**Confidence:** cause 1 medium for the 16 ms case and low-to-medium for the 230 ms cases;
cause 2 low-to-medium, not separable from 1 with today's recordings; cause 3 low; cause 4 low;
cause 5 very low. It is possible that more than one is at work: the 16 ms and the 230 ms cases
need not share a cause.

## 5. Experiments

### 5.1 At the desk, without the car

Anything that opens the real cable is **for the owner to run, with his go**. This spike ran
none of it.

- **A bare cable proves nothing about timing.** With no 12 V on the OBD end the transceiver
  does not echo: the bare-cable run (`~/m2/e-desk/`, 2026-12-09) shows echo reads and drains
  of 0 bytes, exactly 120 ms each.
- **A bench 12 V supply gives the cable's echo with no car.** 12 V to OBD pin 16, ground to
  pins 4/5, nothing on pin 7 (as M0 section 9 planned; never run, no supply then). The
  transceiver then echoes what the Mac sends. There is no reply, but the echo is the part that
  was late. That it echoes this way is expected, not verified. This arrangement can reproduce
  the timing of the first echo after an attach, which is the question, and can do it twenty
  times in ten minutes:
  1. Before each cycle: USB unplugged for at least 1 min; then plugged in; wait 60 s (as trip E
     run 1).
  2. The first exchange. Two ways, the owner's choice:
     - `kline loopback <dev> --bench --latency 1 --count 20` (`kline/src/cli.zig:279-317`):
       one byte at a time, 500 ms wait. A late first echo shows as `max` (or as 1 timeout if
       it is over 500 ms). It opens through `Port`, not the gated session, and sets the line
       before the latency, with no DTR/RTS change. So it is close to the engine's sequence,
       but not the same.
     - The engine itself (`ediabasd` with `recordDir`), one read job (for example `KOMB60
       STATUS_KLEMMENSPANNUNG`). The sequence and recording are the real ones; the echo comes,
       then no header (IFH-0009 after 820 ms, retried per `CommRepeats`). Each frame is one
       the gate allows, sent into no car.
  3. Controls: cycles with no replug (the same open 1 min later), a cycle after a UTM tick and
     untick (trips BC and D), and the Mac on battery against on power.
  Reading: late first echoes on the bench → causes 1, 2 or 3, not the car (cause 4 is out).
  None in 20 attaches → the car or the ignition is involved, or the rate is low. Either way
  the trip below is better aimed.
- **Recorder additions (source changes; not made here; the owner decides).** Without them, a
  late echo at the car will look like the two we have. Diagnostic only, with no change on
  the wire:
  1. In `Port.receiveCancellable`: the time and byte count of each `read()` (separates causes
     1 and 2).
  2. When a receive gets nothing in its wait: `ioctl(FIONREAD)` (cause 3).
  3. After each send, and when an echo wait runs out: `ioctl(TIOCOUTQ)` (cause 2).
  These add fields to `recv`/`send` events. The recording format, `telegrams.ts`, replay
  (which must ignore the new fields) and the recording comparisons would need checking. A
  replay must not treat them as calls.
- **What a loopback cannot do:** a pty or a TX-RX jumper on the FTDI's own pins does not go
  through the K-line transceiver and is not a K+DCAN cable. A jumper on the OBD side (K-line
  to itself) is what the transceiver already does. The bench supply is the closest desk
  arrangement.

### 5.2 At the car: one ignition window

For the next trip, in the style of trip D (m2-results, section 7). Every step is one command
in a script that refuses to run a step twice. **Stop rules as before:** nothing is retried
after a failure; after a failed step only the planned `after` runs; no `ediabasd unlatch` at
the car; ignition off within 10 minutes. With the recorder additions if the owner has approved
them, otherwise as today (and then a late echo will tell less).

| Step | What | Why |
|---|---|---|
| Before (desk) | USB end unplugged from the Mac for at least 10 min; VM off; note the Mac's power (battery or charger) and the USB path (port, hub, adapter) | Repeat trip E run 1's conditions, and record the ones nobody noted |
| At the car | OBD end in; ignition on; **then** USB end into the Mac; note both times. Wait 60 s | The order of trip E run 1 |
| `check` | Both engines' `health` (opens nothing, 2.4) | |
| `zig-first` | **Zig**, `KOMB60 STATUS_KLEMMENSPANNUNG` (the request of both trip E `net-volts`) | The first exchange after an attach, on the default engine. Late: the stop rule ends the trip here. That still shows the Zig engine's handling at the car: 9007, no latch |
| `replug` | Ignition stays on. USB end out of the Mac for 30 s, back in, wait 60 s | A second attach with the car awake and the OBD end untouched |
| `zig-replug` | Zig, the same read | Is it the USB attach, or the car or ignition? |
| `zig-again` | Zig, the same read, at once | Control: no change before it |
| `net-again` | .NET, the same read | Parity with trip E |
| Ignition off, `after` | Both engines `ready`, no latch | |

Reading the answer:

| `zig-first` | `zig-replug` | Reading |
|---|---|---|
| late (stop) | – | Reproduced on Zig after a fresh attach. Zig's handling is confirmed. The cause is split by the recorder additions if they were in; otherwise still causes 1 to 3 |
| on time | late (stop) | The USB attach triggers it, with the car and ignition settled: causes 1 to 3, cause 4 out |
| on time | 16 ms or so | As trip E run 2: the first delivery after an attach is held about one default latency period. Cause 1, the latency timer |
| on time | on time | Not reproduced; now 2 late in 6 first exchanges after an attach. Intermittent: go to the bench supply (5.1) for numbers |
| 16 ms or so | any | As trip E run 2. Read `zig-replug` as above |
| any | any, with `zig-again` or `net-again` slow | Not tied to an attach. Compare the recordings with these, and look at the car side |

One sample per row. A single on-time step does not rule the delay out.

## 6. What the engines could do (not chosen)

The decision is the owner's. The project treats timing rules as safety-relevant: they are
part of what the parity tests and the IDENT tripwire compare call for call (the recordings
hold every `timeout_ms`), and a refused frame latches the bridge.

| Option | On the wire | For | Against | To test |
|---|---|---|---|---|
| **A. Nothing** | No change | Both engines stay EdiabasLib's statement for statement; the first job fails cleanly (9007, no latch) and nothing more is sent | The first read of a car session can fail (2 of the 4 first exchanges after an attach or hand-over so far, section 1.2). Users and Claude see "Check the cable switch is on K-line and the ignition is on", which here is wrong. A user who runs it again sends the same read again by hand | Nothing; perhaps a sentence in `docs/at-the-car.md` or the skill |
| **B. A longer echo wait on the first exchange of a session** (say 300 ms instead of 120) | No extra frames. The engine waits longer, then reads echo and reply as usual | The two late cases would have passed (last byte at about 226 and 234 ms). Nothing is sent twice | Diverges from EdiabasLib/EDIABAS. Both engines must change identically, or their recordings differ (`timeout_ms`). A real fault (cable switch on D-CAN, no 12 V) takes 180 ms longer to report. Where to draw "first exchange" (per process, per open, per attach) is a choice. Raising `ObdAddRecTimeout` instead would lengthen **every** wait, the 30 ms between bytes included, which moves where frames end: not that | Unit tests with the fake clock in both engines; the IDENT tripwire and recording comparisons updated; the bench supply (5.1) for the attach case |
| **C. Let the first exchange fail and send it again once**, only after IFH-0003 with no echo | The request is sent a second time; the module answered the first, and that answer is thrown away | The job succeeds. Only gate-allowed (read-only) frames are ever sent, so a repeat sends nothing new | Upstream breaks the retry loop on IFH-0003 deliberately (`EdInterfaceObd.cs:3669`, `obd.zig:729`). A double send is exactly what trip rules forbid. It hides the fault. It is a policy change: "a read may be repeated" | Gate and policy review of "repeat"; both engines; replay fixtures for a late echo then a normal one |
| **D. Open and settle before the first send**: open, set the latency, wait some ms (or do an empty receive), then go on | No frames. The line and DTR are set that much earlier; nothing else moves | Helps if the cause is "the latency or the dext is not ready just after the open" (cause 1) | No help for causes 2 or 3, or for the attach case if it needs traffic. Trip D's `nat-warm` (an open with no send, then IDENT) was on time but proves nothing: `nat-first` was on time too. Adds time to every job, or needs "first after what" logic | The bench supply with and without it, many attaches |
| **E. Diagnostics only** (5.1's recorder additions) and a better message for 9007 when the drain got the echo late ("the cable answered late; the first read after plugging in can do this") | No change | Answers the question at the next occurrence; the message stops sending the user to the cable switch | Changes the recording format and the tools that read it; the message has to be the same on both engines | Recording, replay and `telegrams.ts` tests; both engines' error maps |

Options B, C and D change behaviour that the .NET reference engine shares with EdiabasLib.
Each would need its own entry in `ediabasd/README.md`'s list of differences from upstream, and
a matching change in the .NET binding or a recorded, accepted difference.

## 7. Open questions for the owner

1. Is there a bench 12 V supply (or an OBD pigtail and an adapter) for 5.1? That is the
   cheapest way to get numbers: no car, no ignition time.
2. Should libkline's recorder get the diagnostic fields (5.1) before the next car trip? Without
   them, a third late echo will look like the first two.
3. In trips BC, D and E, was the cable on the same Mac port, directly or through a hub or
   adapter? Was the Mac on power for trip D?
4. Trip E run 2: was the USB end really untouched between the runs (no knock, no reseat)? Did
   the Mac sleep or lock between 19:48 and 19:55?
5. Should the next trip start on the Zig engine (5.2's `zig-first`)? It is the default now and
   has never met a late first echo.
6. Of section 6's options, which are worth a design, if any? The 9007 message's advice ("check
   the cable switch … ignition") is wrong for this case whichever is chosen.
