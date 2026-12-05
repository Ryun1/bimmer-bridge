# Spike: the Bluetooth OBD reader, its transport and its tools (2026-12-05)

Issues: #39 (the reader, at the car), #40 (transport and allowlist), #41 (tools). Tracking: #38.

**Question:** what can be settled at the desk before the owner tests a reader at the car, and
what should the Mac-side transport, allowlist and tools look like?

**Answer in one line:** no OBD reader is paired with this Mac yet, so the SPP-or-BLE choice
waits on #39; everything else can be settled now. The 2005 E61 talks generic OBD over K-line
(pin 7), so expect a few requests a second. A gate on the exact line written, with a policy
file and a case file, works and is tested in a throwaway prototype (130 tests). Plain Node
(`fs` and `tty`) can drive an SPP port with no new dependency.

Nothing here touched the car, the VM, a reader or any serial or Bluetooth device. The
prototype ran against a scripted fake and a pseudo-terminal.

## 1. What is known at the desk about the reader

### What is paired with this Mac (read-only system queries)

`system_profiler SPBluetoothDataType` and `ls /dev/cu.* /dev/tty.*` on 2026-12-05 (macOS 26.6.2):

| Name | Address prefix (vendor) | Kind | `/dev/cu.*` port |
|---|---|---|---|
| Chaffinch | `A4:F8:41` (Apple) | no class or vendor given; an Apple device | none |
| MX Master 3S | `D3:7F:1C` (random, BLE) | mouse | none |
| Puffin | `04:52:C7` | headphones | `/dev/cu.Puffin` |
| Robins | `74:77:86` (Apple) | headphones | none |

**No OBD reader is paired.** None of the names, vendors or ports looks like one. So the
reader's make, chip, and SPP or BLE are still unknown.

One useful fact: macOS 26 on this Mac **does** create `/dev/cu.<name>` for a paired Classic
device that offers a serial port (`/dev/cu.Puffin`). So an SPP reader should show up as
`/dev/cu.<reader name>` once paired.

### The car's OBD protocol

| Point | What the desk says | Confidence |
|---|---|---|
| Bus on the OBD port | K-line on pin 7. The E60/E61 moved to D-CAN in 03/2007; AiM's E60 (2003–2010) OBD guide names pin 7 K-line only | high |
| Generic OBD protocol | ISO 14230-4 KWP, fast init (ELM protocol 5) is most likely; ISO 9141-2 (protocol 3) possible. AiM configures E60 OBD as "ISO9141_2"; EdiabasLib's `N62_TUE` file uses KWP2000\* (`B8 12 F1 …`) on the same line for BMW diagnosis | medium: `ATDPN` at the car decides |
| CAN on pins 6/14 | not expected on a 2005 car | high |
| DME | Bosch ME9.2.x (`N62_TUE`: "ME9.2.2 TUE fuer NG-Motoren") | high (from the SGBD file) |
| Who answers 0100 | the DME, and maybe the gearbox module if the car is an automatic. Headers on (`ATH1`) shows which | to check |
| Service 01 PIDs | ME9.2 is not documented anywhere I found. Expect the usual 2004–2006 European set: 01, 03, 04, 05, 06–09 (two banks), 0B?, 0C, 0D, 0E, 0F, 10, 11, 13, 14/15/18/19 (post-cat O2), 1C, 1F, 21. Few or none above 0x40 | low: the `0100`/`0120`/`0140` bitmaps decide |
| VIN by `0902` | not required for EOBD cars of this age; may answer `NO DATA` | to check |

### What EdiabasLib says about ELM327 readers (`third_party/ediabaslib`)

- EdiabasLib (and Deep OBD) supports stock ELM327 readers on **D-CAN only** (BMW from 03/2007):
  `docs/AdapterTypes.md` "Only D-CAN is supported", and `EdElmInterface.cs` sets the reader to
  `ATSPB` (user CAN 11-bit, 500 kbit/s). So the **BMW-specific path (#43) cannot use a stock ELM327
  on this car**. K-line needs EdiabasLib's replacement ELM firmware or their own adapter.
- It reads `ATI`, `AT@1`, `AT#1` and `STI`/`STIX` to tell readers apart, and keeps
  `ATPP2COFF` commented out: "reject fake elms (disables also WGSoft adapters)".
- It treats `OK`, `STOPPED`, `NO DATA` and `DATA ERROR` as the ends of a reply, the same set the
  prototype handles.

### Poll rate, from the timings

| Step | ISO 14230-4 / 9141-2 at 10.4 kbaud |
|---|---|
| request, 6 bytes | about 6 ms |
| ECU's reply delay, P2 | 25–50 ms |
| reply, about 8 bytes | about 8 ms |
| ELM waits for more replies | `ATST` default 0x32 × 4 ms = 200 ms; less with adaptive timing (`ATAT1`, default; `ATAT2` faster); nearly 0 with a response count (`010C1`, ELM v1.3+) |
| gap before the next request, P3 min | 55 ms |
| Bluetooth round trip | 10–30 ms (SPP); BLE is similar or worse on cheap readers |
| first request after `ATSP0` | several seconds: the search, then a 5-baud init (about 2–3 s) or fast init |

Expected: **about 100–150 ms per request at best** (7–10 a second), 200–300 ms with the
default timing (3–5 a second). Eight PIDs in a round robin gives each one about 1 Hz. K-line
allows only **one PID per request** (several PIDs in one request is a CAN feature of J1979).
When idle, the reader keeps the K-line session alive with its own wake-up message every
about 3 s (`ATSW` default); a session with no traffic for 5 s ends.

### Power

| Reader | Sleep | Draw (vendor or forum figures) |
|---|---|---|
| OBDLink MX+ | sleeps 10 min after no Bluetooth or bus activity | 1.8 mA asleep, 39 mA idle (OBDLink's comparison page) |
| OBDLink LX | "BatterySaver" sleep | under 2 mA asleep (vendor) |
| Cheap ELM327 clones | often none. The ELM327 chip has a low-power mode (`PP 0E`), but whether the board's Bluetooth module and regulator power down depends on the board | 20–80 mA, all the time, no measured figure found |

Pin 16 is the permanent battery feed (KL30). 30 mA all day is about 0.7 Ah a day. A clone left
in the port is a battery drain of its own, which matters for the drain work (`batteryGuard.ts`).

## 2. At-car checklist for the owner (#39)

Ignition **position 2 (engine off)** unless a step says otherwise. Battery charger if you have
one. Write down every answer exactly as printed.

**Rules while typing to the reader**

- Type only the commands below, exactly. Never type `04`, anything starting `ATSH`, `ATPP`,
  `ATCV`, `ATWM`, `AT@3` or `ST` other than the three `ST` lines below.
- Mistyped a line? Do not press Enter on it. Type `Z` and Enter: the reader answers `?` and
  nothing reaches the car.
- An empty Enter repeats the last command. Harmless here, but it is not a new command.
- `>` means the reader is ready. Wait for it before typing the next line: a key pressed while
  it is working stops it (`STOPPED`).

### Step 0: pair and find the port (at home is fine)

1. Reader in the port, ignition position 2 (most readers need power to pair).
2. System Settings > Bluetooth. If the reader shows up there, pair it (PIN `1234` or `0000`).
3. In Terminal: `ls /dev/cu.*`. A new `/dev/cu.<name>` means **Bluetooth Classic (SPP)**.
   Write the name. `system_profiler SPBluetoothDataType` shows its address prefix: write the
   first three pairs only.
4. If it never appears in System Settings, or pairs with no `/dev/cu.*`, it is probably
   **BLE**. Install LightBlue (free, Mac App Store), find the reader, and write down its
   service UUIDs and which characteristic has "Write" and which "Notify" (common: service
   `FFF0` with `FFF1`/`FFF2`, or `FFE0` with `FFE1`). Do the steps below in LightBlue: write
   each command as text followed by `\r` (hex `0D`) to the Write characteristic and read the
   Notify one.

### Step 1: who the reader is (Q1)

`screen /dev/cu.<name> 38400` (the number does not matter over Bluetooth). Quit later with
Ctrl-A, then K, then y.

| Type | Expect | Write down / what it means |
|---|---|---|
| `ATZ` | `ELM327 v1.5` (or v2.1, v1.4b, v2.2 …) | the version string. Clones say v1.5 or v2.1 whatever is inside |
| `ATI` | same version string | as above |
| `AT@1` | `OBDII to RS232 Interpreter`, a brand, or `?` | `?` or garbage points to a clone |
| `STI` | `STN1155 v4.x` or similar on an OBDLink; `?` on an ELM or clone | `STN…` means an STN chip (good on K-line) |
| `STDI` | `OBDLink MX+ r1.x` on an OBDLink; `?` otherwise | the product |
| `ATRV` | `12.4V` | voltage at the port, ignition on, engine off |

### Step 2: the protocol and the PIDs (Q2, Q3)

| Type | Expect | Write down / what it means |
|---|---|---|
| `ATH1` | `OK` | headers on: each answer then starts with who sent it |
| `ATSP0` | `OK` | automatic protocol search |
| `0100` | `SEARCHING...` then, after up to 10 s, e.g. `48 6B 10 41 00 BE 3E B8 11 xx` or `84 F1 10 41 00 …` | **the raw line(s), all of them.** Two lines with different third bytes = two modules answer |
| `ATDP` | `AUTO, ISO 14230-4 (KWP FAST)` or `AUTO, ISO 9141-2` | the protocol |
| `ATDPN` | `A5` (KWP fast), `A4` (KWP 5-baud), `A3` (ISO 9141-2) | the number |
| `0120` | `… 41 20 …` or `NO DATA` | raw line |
| `0140` | same | raw line (only if `0120` answered) |
| `0160` | same | raw line (only if `0140` answered) |
| `0101` | `… 41 01 A B C D` | MIL and number of stored codes |
| `03` | `… 43 …` (one or more lines) | stored codes, raw |
| `07` | `… 47 …` or `NO DATA` | pending codes, raw |
| `0900` | `… 49 00 …` or `NO DATA` | which vehicle-info items exist |
| `0902` | five `49 02 01…05` lines, or `NO DATA` | VIN (raw) |

If `0100` gives `UNABLE TO CONNECT` or `BUS INIT: ...ERROR`: check the ignition is in position 2,
then try `ATSP5` and `0100`, then `ATSP3` and `0100`, and write down which worked. If neither
works, the reader cannot do this car's K-line (a common clone fault): note it, that is an answer.

### Step 3: poll rate (Q4), engine running

Quit `screen` first (Ctrl-A, K, y). Save this script as `pollrate.py` and run
`python3 pollrate.py /dev/cu.<name>`. It writes only the lines in its list (it stops if
anything else would be written) and prints the time per request. Copy the whole output.

```python
#!/usr/bin/env python3
"""Poll-rate check for #39. Sends only the fixed read-only lines below and prints ms per request."""
import os, sys, termios, time, tty

ROUND = ["010C", "010D", "0105", "010F", "0104", "0111", "0106", "0107"]  # rpm speed coolant IAT load throttle STFT LTFT
PLAN = [("ATE0", 1), ("ATH1", 1), ("ATAT1", 1), ("010C", 20), ("010C1", 20)] + [(p, 1) for p in ROUND] * 5 + [("ATAT2", 1), ("010C1", 20)]
ALLOWED = {"ATE0", "ATH1", "ATAT1", "ATAT2", "010C", "010C1", *ROUND}

fd = os.open(sys.argv[1], os.O_RDWR | os.O_NOCTTY)
tty.setraw(fd)
termios.tcflush(fd, termios.TCIOFLUSH)

def ask(line):
    assert line in ALLOWED, line  # nothing outside the list is ever written
    os.write(fd, (line + "\r").encode())
    buf, t0 = b"", time.monotonic()
    while not buf.endswith(b">"):
        if time.monotonic() - t0 > 5:
            return None, buf
        buf += os.read(fd, 256)
    return (time.monotonic() - t0) * 1000, buf

for line, n in PLAN:
    times = []
    for _ in range(n):
        ms, buf = ask(line)
        if ms is None:
            print(f"{line}: no prompt within 5 s: {buf!r}")
            break
        times.append(ms)
    if times:
        last = buf.decode("latin1").replace("\r", " ").strip()
        print(f"{line:6} x{len(times):2}  min {min(times):6.0f} ms  avg {sum(times)/len(times):6.0f} ms  max {max(times):6.0f} ms  last: {last}")
os.close(fd)
```

(Checked at the desk against a fake reader on a pseudo-terminal only.) Reading it: `010C` vs
`010C1` shows what the response count saves; the round robin gives the real rate for a logger;
`ATAT2` shows whether faster timing holds. A `?` after `010C1` means the chip is older than v1.3
or a clone.

### Step 4: power (Q5)

1. End the session: quit `screen`, turn Bluetooth off on the Mac (so nothing reconnects), key
   out, lock the car, reader left in.
2. Note the reader's LED at 0, 5, 15 and 30 minutes (on, blinking, off). An OBDLink blinks
   slowly once asleep.
3. On an OBDLink, before step 1: `STSLCS` in `screen` prints its sleep settings. Write it down.
4. Best evidence for a drain: a clamp meter on the battery's negative lead, with and without
   the reader, after the car has gone to sleep (30+ min). Without a meter: leave the reader in
   overnight, then at the next cable session read `N62_TUE` `STATUS_SYSTEMCHECK_PM_INFO_1`
   (runnable, `$22 40 22`), which keeps the closed-circuit current history, and compare with a
   night without the reader.

### Step 5: the cable path (Q6)

- Write down whether a splitter or extension is ever used. **Never use a passive splitter with
  the reader and the K+DCAN cable at once**: both drive the same K-line on pin 7. The reader's
  wake-up message every ~3 s would collide with EDIABAS's telegrams.
- Reader out before the cable goes in; check `vm_health` (or `bridge_health`) as usual.

## 3. Transport design, and what waits on #39

### Settled now

- **Mac-side, in `mac-mcp/`**, no VM, no agent, no EDIABAS. A `Port` interface (`write`,
  `onData`, `close`) with one implementation per transport and a scripted fake for tests.
- **Gate on the line, last thing before the write**: `judgeLine(policy, line)` on the exact
  bytes (minus the CR), default deny, the same role as the telegram gate. Tools never pass text:
  they pass numbers, and `buildRequest` makes the line (section 4).
- **One user at a time**: an in-process FIFO lock around "write a line, wait for `>`" (the same
  pattern as `agentClient.ts`'s `queued`), so the logger and one-shot tools never interleave.
  Across processes, an `O_EXLOCK` open (macOS `0x20`; Node passes the number through) of a lock
  file `/tmp/obd-<device>.lock`, the same idea as `kline/src/port.zig`'s `flock`. Tested: a
  second open fails with `EAGAIN`, on a lock file and on a pty device.
- **Audit**: one `audit.log` line per written line, refused ones included (`AuditEntry` gets
  `obdLine` and the verdict).
- **Battery guard**: `ATRV` at the start of each tool call and every N samples in the logger;
  same `battery.warnBelowVolts` and wording as `batteryGuard.ts`, with the source named:
  `WARNING: battery 12.1 V (ATRV, at the OBD port: reads a little under the battery) is below 12.2 V: keep this read short; there is no charger at the car.`
- **Config**: `obdReader` in `config.local.json`: `{"kind": "spp", "path": "/dev/cu.OBDII"}`
  or `{"kind": "ble", "name": "…", "service": "FFF0"}`, plus optional `protocol` (`"5"`) once
  #39 gives it, to skip the search.

### SPP: plain Node is enough (no new dependency)

mac-mcp has two runtime dependencies (`@modelcontextprotocol/sdk`, `zod`). `serialport` would add
a native addon and a prebuild per Node version. It is not needed:

- `fs.openSync(path, O_RDWR | O_NOCTTY | O_NONBLOCK)`, then `new tty.ReadStream(fd)` and
  `setRawMode(true)` for reads (libuv puts the tty in raw mode), `fs.writeSync` for writes.
  Tested against a pseudo-terminal running a fake ELM.
- Baud rate does not matter over Bluetooth SPP, so no `stty`. (Settings made with a separate
  `stty -f` may not survive its close of the device, so raw mode is set on the fd that is kept; not tested here.)
- To check with a real reader (#40): what `open` does when the reader is paired but out of range
  or asleep (it may block for seconds while macOS pages the device, which is why `O_NONBLOCK`
  and a timeout matter), and what a read returns when the link drops.

### BLE: needs a helper; decide after #39

- Node has no CoreBluetooth. `@abandonware/noble` is a native addon (the same cost as
  `serialport`, and less maintained).
- A small Swift helper (`obd-ble`, about 200 lines): scan for the configured name, connect,
  find the Write and Notify characteristics, then relay stdin to Write and Notify to stdout.
  mac-mcp spawns it like `ediabasd` and treats its stdio as the `Port`. The gate stays in
  mac-mcp, before the helper's stdin.
- macOS permission: Bluetooth access is granted to the **responsible app**. Claude Desktop's
  Info.plist has `NSBluetoothAlwaysUsageDescription` ("Claude uses Bluetooth to connect to
  hardware accessories"), so a helper started by the MCP server would prompt once for Claude.
  Terminal.app has no such key, so running the helper from a terminal may be refused or
  killed. To check when the helper exists.
- BLE writes are limited to about 20 bytes each; our lines are at most 5 characters plus CR.

### Waits on #39

| Decision | Waits on |
|---|---|
| SPP or BLE (or both) | Step 0 |
| Keep this reader or buy an OBDLink MX+/LX | Steps 1–2 (K-line works?), 3 (rate), 4 (sleep) |
| Fixed protocol (`ATSP5` or `ATSP3`) instead of `ATSP0` | Step 2 |
| Response count `010C1` on by default | Step 3 (`?` on old or clone chips) |
| Timeouts: first request and normal | Steps 2–3 |
| Logger sample plan (#42) | Step 3 |
| Whether `obd_health` must say "unplug it, it drains" | Step 4 |

## 4. The policy files (draft)

Committed as `docs/spikes/obd-policy-draft/obd.json` and `obd-cases.json`, not under `policy/`,
so nothing loads them. In #40 they move to `policy/obd.json` and `policy/obd-cases.json`, with a
row in `policy/README.md`; as with the job policy, a change to the list without a case change is
a bug.

The rule, judged on the exact line (upper case, no spaces, no CR):

| Line | Verdict |
|---|---|
| `AT…` | allowed only if in `at.exact`, or `ATST` + two hex digits from `19` (100 ms) to `FF` |
| `ST…` | allowed only `STI`, `STDI`, `STSLCS` (reads) |
| `01` + PID, `02` + PID + `00` | allowed, any PID; optional response-count digit 1–F |
| `03`, `07` | allowed, nothing after |
| `09` + info type `00`–`0B` | allowed |
| `04`, `05`, `06`, `08`, `0A` | refused, with a reason each (`service_refused`) |
| any other service | refused (`service_not_listed`) |
| empty, lower case, spaces, CR inside, non-hex | refused (`empty`, `malformed`) |

```json
"at": { "exact": ["ATZ", "ATWS", "ATD", "ATE0", "ATL0", "ATS0", "ATS1", "ATH0", "ATH1",
                  "ATI", "AT@1", "ATRV", "ATDP", "ATDPN", "ATAT0", "ATAT1", "ATAT2",
                  "ATSP0", "ATSP3", "ATSP4", "ATSP5", "ATPC"],
        "timeout": { "prefix": "ATST", "min": "19", "max": "FF" } },
"services": {
  "01": { "name": "current data", "pid": "any", "responseCount": true },
  "02": { "name": "freeze frame", "pid": "any", "frame": "00", "responseCount": true },
  "03": { "name": "stored DTCs", "pid": "none", "responseCount": false },
  "07": { "name": "pending DTCs", "pid": "none", "responseCount": false },
  "09": { "name": "vehicle information", "pid": ["00", "01", …, "0B"], "responseCount": false } },
"refused": { "04": "clears stored and pending DTCs and the freeze frame, and resets the readiness monitors",
             "08": "on-board system control: runs a test or actuator in the car", … }
```

Notes on the list:

- **Not on it**: `ATSH`/`ATCRA`/`ATFC…` (headers: could address any module with any service),
  `ATWM`/`ATSW` (the reader would then send a message of our choosing by itself), `ATMA`
  (blocks until a key), `ATBI` (skips init), `ATPP…`, `ATCV`, `AT@3`, `ATSD` (write the
  reader's EEPROM), `ATLP`, every other `ST` command.
- `ATSP0`/`ATSPn` with the reader's memory on stores the protocol in the **reader's** EEPROM.
  That is a reader setting, not the car; allowed, and said so in the case file.
- Several PIDs in one request (`010C0D`) is refused: J1979 allows it only on CAN.
- Case file: 63 line cases and 18 request cases, each with the expected verdict and reason.

## 5. Prototype findings

A throwaway prototype (not committed) in a scratch folder, TypeScript, run with mac-mcp's
vitest 5.1 and `tsc` (strict, `noUncheckedIndexedAccess`): the gate and builder, an ELM reply
parser, a PID table, DTC and VIN decoding, a session with lock, init and timeouts, a scripted
fake ELM, and a pty test of the plain-Node transport.

**Result: 130 tests passed** (4 files): every case in both draft files, three property tests
(no service other than 01/02/03/07/09 passes for any service and PID byte; every builder output
passes the gate; no `ATSH`/`ATPP`/`ATWM`/`ATCV`/`AT@3`/`ATMA`/`STSL`/`STP`/`ATSD` with any tail
passes), 34 parser and decode tests, 9 fake-ELM session and battery-guard tests, 3 pty tests.

### The builder (tools never pass text)

```ts
export function buildRequest(p: ObdPolicy, r: { service: number; pid?: number; frame?: number; responses?: number }) {
  if (!isByte(r.service)) return { refused: "shape" };
  const s = byte(r.service);
  if (s in p.refused) return { refused: "service_refused" };
  const rule = p.services[s];
  if (!rule) return { refused: "service_not_listed" };
  let line = s;
  … // PID, frame and response count appended as hex from integers, each range-checked
  const v = judgeLine(p, line); // the same gate the transport runs before writing
  return v.allowed ? { line } : { refused: v.reason };
}
```

### Tricky parts found

| # | Finding | Handling |
|---|---|---|
| 1 | `ATDPN` answers `A5`, which is valid hex: a shape-based parser read it as a data frame | Replies to `AT`/`ST` lines are always text; only OBD lines are parsed as frames. The parser takes the line that was sent |
| 2 | A bare CR repeats the last command | The gate refuses an empty line; the transport always writes a full line |
| 3 | Any character sent while the ELM works aborts it with `STOPPED`; after a timeout, sending something "to unstick it" does exactly that | On timeout write nothing; clear the buffer before the next command so the late reply is dropped; the lock means only one writer |
| 4 | `SEARCHING...` and `BUS INIT: ...OK` come on their own line or in front of the data on the same line; `BUS INIT: ...ERROR` and `UNABLE TO CONNECT` both mean "no session" | Strip as prefixes; both map to `[obd_bus_init_failed]` |
| 5 | Without headers, two modules answering `0100` cannot be told apart, and the K-line checksum is hidden | Always `ATH1`. K-line frames are `48 6B <src> … cs` (9141) or `8x F1 <src> … cs` (14230); check the checksum (sum of bytes mod 256) and drop bad frames |
| 6 | DTCs differ by bus: K-line `43` + three codes per frame, padded `00 00`, several frames; CAN `43` + a **count byte**. Reading CAN bytes as K-line turns the count into a false code (`43 02 01 71` gives `P0201`, `C3101`) | Decode by the protocol from `ATDPN`; group by source; skip `0000` |
| 7 | VIN on K-line is five frames `49 02 01`…`05` of 4 bytes each, the first padded with three `00`; they may come out of order | Sort by sequence number, drop padding, check 17 VIN characters, else `NO DATA`-style error |
| 8 | Prompt `>` can arrive in a separate chunk; line ends are CR or CRLF (`ATL1`); some clones send NUL bytes | Buffer until `>`; split on CR and LF; drop NUL |
| 9 | `ATZ` echoes and prints blank lines before the banner; echo is on again after `ATZ` until `ATE0` | Strip the echo by comparing without spaces; init sends `ATE0` straight after `ATZ` |
| 10 | Negative response `7F 01 12` comes as ordinary data | Decoded as `negative` (service or PID not supported), not as a value |
| 11 | `ATRV` prints `12.6V`, some clones `12.6 V` or `12,6V` | Parse all three; anything else is "no voltage", no warning |
| 12 | A clone may answer `?` to a valid command (`ATAT1`, `010C1`, `STI`) | `?` to an init command is `[obd_reader_error]`; `STI`'s `?` just means "not an STN" |
| 13 | Bitmap decode is easy to get wrong by hand (my own test fixture listed PID 0x10 for `BE 3E B8 11`; it is not set) | One `supported(base, bytes)` function, tested |

### The parser's shape

```ts
export type Reply =
  | { kind: "frames"; frames: Frame[]; searched: boolean }   // OBD data, per source, checksum checked
  | { kind: "text"; lines: string[] }                          // AT/ST replies
  | { kind: "status"; status: Status; text: string; searched: boolean };
// Status: no_data, stopped, unknown_command (?), bus_init_error, unable_to_connect, bus_busy,
// bus_error, fb_error, data_error, buffer_full, can_error, low_voltage_reset (LV RESET),
// activity_alert (ACT ALERT), internal_error (ERRnn). A status anywhere in the reply wins.
```

## 6. Tool design (#41)

### Tools

| Tool | Sends (all through the gate) | Shows |
|---|---|---|
| `obd_health` | init (`ATZ ATE0 ATL0 ATS0 ATH1 ATAT1 ATSPn`), `ATI`, `STI`, `ATRV`, `0100`, `0120`…, `ATDPN` | reader path, chip and version, protocol, port voltage (+ warning), who answers, supported PIDs by name |
| `obd_read` | `01xx` per PID (numbers in, from the PID table's names or hex) | one line per PID: name, value, unit; `NO DATA` per PID, not for the whole call |
| `obd_read_dtcs` | `03`, `07`, `0101`, and `02xx00` for the freeze frame | stored and pending P-codes with text, per module; MIL; freeze frame decoded with the PID table |
| `obd_vehicle_info` | `0900`, then `0902`, `0904`, `0906` as supported | VIN, calibration IDs, CVNs |

- Every tool `READ_ONLY` (`readOnlyHint: true`); there is no clear-codes tool.
- Registered in `server.ts` in their own block after the `ediabas_*` tools, only when
  `obdReader` is configured, on both backends (the reader does not need the VM or `ediabasd`).
  They share `run(...)`, so audit and the `[code]` error format come for free.
- The server instructions get one sentence: "obd_* tools read generic engine data through the
  Bluetooth OBD reader; call obd_health first; the reader and the cable cannot both be in the
  port." The `bimmer-bridge` skill gets the when-to-use split from #41.

### Error codes (`errors.ts`, added to `LOCAL_ERROR_CODES` and `docs/tools.md` "Errors")

| Code | When | Tell the user |
|---|---|---|
| `obd_not_configured` | no `obdReader` in `config.local.json` | add it (path from `ls /dev/cu.*`) |
| `obd_not_paired` | the path does not exist / BLE name not found | pair the reader in System Settings > Bluetooth |
| `obd_unreachable` | open fails or no `>` after `ATZ` | reader out of range, asleep, unplugged, or held by another app |
| `obd_in_use` | another process holds the lock file | close the other program |
| `obd_busy` | this server's own queue waited too long (the logger) | stop the log or wait |
| `obd_refused` | the gate refused a line | never retry it; nothing was sent |
| `obd_bus_init_failed` | `BUS INIT: ...ERROR`, `UNABLE TO CONNECT` | ignition to position 2; if it persists, the reader may not do K-line |
| `obd_no_data` | `NO DATA` for the whole request | not supported, or ignition off |
| `obd_timeout` | no `>` in time | ask once more; the late reply is discarded |
| `obd_stopped` | `STOPPED` | ask again |
| `obd_reader_error` | `?`, `BUFFER FULL`, `ERRnn`, other | the reader's text is passed on |
| `obd_reader_reset` | `LV RESET` | the voltage at the port dropped: check the battery |

All fit `BridgeError(code, message)` and `errorText`; `test/errorCodesDoc.test.ts` will require
each in `docs/tools.md`.

### P-code text (SAE J2012)

The SAE J2012 / ISO 15031-6 text is copyrighted; the codes themselves are facts. Sources checked:

| Source | Licence | Quality |
|---|---|---|
| `brendan-w/python-OBD`, `obd/codes.py` | GPL-2.0-or-later (file header), so it can be used in this GPL-3.0 repo | 1,767 P-codes; spot checks right (`P0171` System Too Lean, `P0300` Random/Multiple Cylinder Misfire Detected, `P0420` Catalyst System Efficiency Below Threshold) |
| `mytrile/obd-trouble-codes` | MIT | **wrong**: texts shifted by one in places (`P0300` = "Cylinder 12 Contribution/Range Fault", `P0301` = the P0300 text, `P0420` = a secondary-air relay). Do not use |
| `todrobbins/dtcdb` | MIT | not checked in depth; from the same era |

Suggestion: bundle the generic P0xxx subset of python-OBD's table as `mac-mcp/data/dtc-text.json`
with its copyright lines and licence noted, plus a small test of known codes. Its text derives from
SAE J2012, as every such list does; the repo's licence covers the compilation, not SAE's wording,
so the owner should be comfortable with that. Without a text, show the code and "generic
powertrain code; no text bundled". P1xxx (manufacturer) codes get no text: BMW's own text for
them is on the cable path (`ediabas_read_faults`).

## 7. Open questions

1. Everything in #39: the reader, SPP or BLE, the protocol (`A5` or `A3`), the PIDs, the rate,
   the sleep current. None can be answered at the desk.
2. Does an idle reader with an open K-line session (its ~3 s wake-ups) keep any module on the
   car awake after the ignition is off? Step 4's overnight comparison answers it.
3. Does an automatic gearbox module also answer generic OBD on this car? Two sources in `0100`
   would say so.
4. `open()` on a paired SPP port that is out of range: how long does macOS block, and does
   `O_NONBLOCK` help? Check in #40 with the real reader.
5. BLE: does a helper started by the MCP server under Claude Desktop get the Bluetooth prompt
   (Claude's Info.plist has the key), and what happens when run from Terminal?
6. Service 06 (monitor test results) is a read and useful for misfire counts on some cars; left
   refused until someone reviews it.
7. The P-code text source: python-OBD's table (GPL-2.0-or-later, derived from SAE wording) or
   codes only. The owner's call.

## Sources

- ELM327 data sheet (ELM Electronics) and AT command list: timings (`ATST` 4 ms steps, default
  200 ms), adaptive timing, response count, messages.
- AiM, "BMW 1 Series (E87), 5 Series (E60) OBDII+ECU Connection": E60 2003–2010, OBD on pin 7
  K-line.
- OBDLink MX+ comparison page (obdlink.com/mxp/vs-bluedriver): 1.8 mA sleep, 10 min delay,
  39 mA idle; scantool.net MX+ listing: BatterySaver under 2 mA.
- `third_party/ediabaslib`: `docs/AdapterTypes.md`, `README.md`,
  `EdiabasLib/EdiabasLib/EdElmInterface.cs`.
- `docs/sgbd/N62_TUE.md` (the DME's SGBD, ME9.2.2).
- python-OBD `obd/codes.py`; mytrile/obd-trouble-codes CSV (checked 2026-12-05).
