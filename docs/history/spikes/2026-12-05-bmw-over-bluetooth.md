# Spike: BMW diagnostics over a Bluetooth reader (2026-12-05)

Issue #43, part of the Bluetooth OBD work (#38). Desk research only: source code, docs and the
web. No VM, car, cable or Bluetooth device was touched.

**Question:** can a Bluetooth reader carry BMW diagnostics (fault memory in every module,
`STATUS_` jobs) for the 2005 E61 550i, and keep the read-only guarantees?

**Answer in one line:** not with a stock ELM327 or OBDLink (STN) reader: the car's modules speak
BMW-FAST at 115200 baud on the K-line, which neither chip can send. A Deep OBD adapter (a
PIC18F25K80 ELM327 clone with Holeschak's replacement firmware) can, and the native engine's
gate would carry over byte for byte. But it needs new transport code in `kline/`, and a reader
left in the port is a wireless way onto the diagnostic bus. For now, keep the cable for BMW data.

## 1. Where the bridge stands today

| Path | Runs on | Reaches the cable through | Gate |
|---|---|---|---|
| VM (`EDIABAS_BACKEND=vm`) | Windows VM in UTM | EDIABAS, USB passthrough | `XGate32.dll` (`gate/`) and the agent's trace check |
| Native engine (the default backend) | the Mac | `ediabasd` (EdiabasLib on .NET) → `libkline` (`kline/`) → `/dev/cu.usbserial-*` | `kline/src/gate.zig`, on every send |
| Zig `ediabasd` (`ediabasd/`) | the Mac | nothing: describe only, never opens the device (docs/safety.md, "The describe engine") | n/a |

So the native engine already runs on the Mac and talks to a serial device. That is the closest
starting point for a Bluetooth path. Three things tie it to the FTDI cable today:

- `kline/src/port.zig:23-24,57-64`: `Port.open` refuses anything but USB `0403:6001`
  (`NotFtdi`). A Bluetooth serial port has no USB identity.
- `engine/EdiabasLib.Native/KlineTransport.cs:210-230`: the binding sets all of EdiabasLib's
  transport delegates, so EdiabasLib's own Bluetooth code never runs. The upstream Bluetooth
  files are compiled in (`EdiabasLib.Native.csproj:28-42`, with the comment that their
  `SerialPort` is "constructed but never opened"), but they are unreachable. That is good:
  a `BLUETOOTH:` port string cannot slip around the gate.
- Timing: libkline and EdiabasLib's K+DCAN path expect the cable's echo within 100 ms
  (docs/native/m2-results.md, `nat-b1`). EdiabasLib's own Bluetooth transport allows 500 ms for
  the echo and adds 100–1000 ms to read timeouts (`EdBluetoothInterface.cs:18-22`).

## 2. What the car needs

| Fact | Source |
|---|---|
| Every E61 module the census checked is BMW-FAST (`0x010F`) at 115200 baud | docs/native/m0-results.md:69-107 |
| Some SGBDs also try KWP2000\* (`0x010D`) at 9600, e.g. `D_PGS` | docs/native/m2-results.md:466-469 |
| No E61 module uses DS2 or KWP2000 BMW (`0x010C`) | docs/native/m0-results.md:105-107, 363 |
| Pre-03/2007 E60/E61: K-line on pin 7, no D-CAN | K+DCAN vendor listings, docs/research/native-engine/notes/alternative_interfaces.md:57 |

So any reader must put **BMW-FAST frames on the K-line at 115200 baud**. Generic OBD-II
(ISO 9141 / ISO 14230 at 10400) is a different thing: it reaches only the DME's emissions data
(#38 v1).

## 3. EdiabasLib's interfaces

Source: submodule `third_party/ediabaslib` at `5e9efc5` (upstream uholeschak/ediabaslib).
Paths below are under `EdiabasLib/EdiabasLib/`, `EdiabasLib/CanAdapterElm/CanAdapterElm.X/`
and `docs/`.

| Adapter | DS2 | BMW-FAST | How EdiabasLib drives it | E61 pre-2007 |
|---|---|---|---|---|
| FTDI USB K+DCAN (our cable) | yes | yes | raw serial, DTR/RTS line switching (`EdInterfaceObd.cs`) | **yes** (in use) |
| ELM327 (Bluetooth or WiFi) | no | D-CAN only | AT commands, BMW-FAST turned into CAN frames | **no** |
| Custom (FTDI cable + HC-05) | yes | yes | Deep OBD adapter protocol | yes, but "not supported any more" |
| Deep OBD (ELM327 clone, replacement firmware) | yes | yes (K-line and D-CAN) | Deep OBD adapter protocol | **yes** |
| Deep OBD ENET | no | no | HSFZ/DoIP | no (F-series) |

From `docs/AdapterTypes.md:5-30`: ELM327 "Only D-CAN is supported (BMW vehicles starting from
3/2007)", recommended versions are on a PIC18F25K80, fake PIC18F25K80 v1.5 chips "will not
work", and ARM adapters must be stated "Deep OBD compatible" by the maker.

**ELM327 path (`EdElmInterface.cs`).** The init sets `ATSH6F1`, `ATSPB` and a user CAN protocol
(`ATPBC001`, or `ATPBC101` "CAN B Custom Protocol 11/500", lines 56-84). Each request sets
`ATSH` to `0x600 | source` and puts the target address in the first CAN data byte
(lines 481-527, 575-606). There is no K-line code. The ELM transports accept only "UART 115200
8N1" and refuse every other setting (`EdElmWifiInterface.cs:170-182`,
`EdBluetoothInterfaceAndroid.cs:634-640`), then send it on CAN.

**Deep OBD path (`EdBluetoothInterface.cs`, `EdCustomAdapterCommon.cs`).**
- Port string `BLUETOOTH:<serial port>` opens a plain serial port (`EdBluetoothInterface.cs:85-100`),
  so on a desktop it works with any paired SPP port, such as `/dev/cu.<name>` on macOS.
- **BMW-FAST at 115200 is sent as the raw telegram**, the same bytes as on the cable, and the
  adapter echoes it back; EdiabasLib checks the echo (`EdCustomAdapterCommon.cs:966-1015`).
- Other bauds (KWP2000\* at 9600, DS2) are wrapped in an adapter telegram: `00`, type, baud/2,
  flags (parity, L-line, fast init), inter-byte time, length, the telegram, checksum
  (`EdCustomAdapterCommon.cs:210-298`, `CreateAdapterTelegram`). The adapter does the K-line
  timing; the host only sends whole telegrams.
- DTR, RTS and break do nothing, DSR always reads true (`EdBluetoothInterface.cs:343-374`);
  ignition comes from a query telegram instead (`InterfaceHasIgnitionStatus`).
- Before the first request EdiabasLib queries the adapter with `F1 → F1` telegrams
  (`EdCustomAdapterCommon.cs:610-720`): `FE` ignition, `06` escape mode (**sets** the
  adapter's escape-mode state), `FD` firmware version, `FB` serial id, `FC` battery voltage.
- A send that fails with a broken link is retried once after a reconnect
  (`EdBluetoothInterface.cs:458-487`), so a telegram can go out twice.

## 4. The Deep OBD adapter firmware

`CanAdapterElm.X/main.c` (firmware version `0x000F`, line 92). What it does on its own, and what
a host can make it do:

| Behaviour | Where | Matters because |
|---|---|---|
| CAN mode `0xFF` "auto K-LINE, CAN mode" sends one CAN frame (ID `0x6F1`, data `F1 00 …`) to detect the bus; mode `0x00` is K-line only | lines 233-236, 1629-1665 | a frame the host never asked for. Set the adapter to K-line ("CAN off" in the Deep OBD app, `docs/Deep_OBD_for_BMW_and_VAG.md:61-62`) and it does not happen. Factory reset sets D-CAN mode (`docs/Replacement_firmware_for_ELM327.md:34`) |
| Inverted key-byte replies and KWP1281 block acknowledges on the K-line | lines 1195-1290 | only under 5-baud / VAG KWP1281 flags; BMW-FAST never sets them |
| `F1 F1 00`–`05` with bit 7 clear **write EEPROM** (block size, separation time, CAN mode, Bluetooth PIN and name) | lines 2282-2384 | adapter configuration writes |
| `81 00 00 xx` writes the CAN mode to EEPROM | lines 2264-2275 | a second config write, not `F1`-addressed |
| `F1 F1 06` sets escape mode (RAM) | lines 2388-2418 | EdiabasLib sends it at every connect |
| `F1 F1 FF FF` resets the adapter | line 2472 | |
| `FA`, `FB`, `FC`, `FD`, `FE` are reads (clamp, id, voltage, version, ignition) | lines 2419-2470 | `FC` is the adapter's battery voltage |
| Sleeps when idle | lines 476-505 | lower drain left in the port (still to measure, #39 q5) |

None of these reaches the car except the CAN probe. All of them answer from inside the adapter.

## 5. ELM327 and STN without EdiabasLib

Could the bridge drive a stock reader itself with `ATSH` and BMW headers? No, for this car:

- ELM327 sets the K-line rate only to 10400, 9600 or 4800 (`AT IB 10/96/48`; ELM327 datasheet
  and AT command list, links below). BMW-FAST needs 115200.
- STN11xx (OBDLink) sets the ISO rate with `ST IBR`, "Supported baud rates are 612 to 65535 bps"
  (STN1100 reference manual, ISO-specific ST commands). Also short of 115200.
- On ISO protocols both chips run their own bus init and send periodic wake-up (keep-alive)
  messages (`AT SW`, `AT WM`). Those are frames the host never sends, so no host-side gate sees
  them.

KWP2000\* at 9600 might fit an ELM's `AT IB 96` in theory, but no E61 module needs it as its only
protocol, and I found no project doing it. Treat it as out.

## 6. Can the native engine use a Bluetooth adapter?

Only a Deep OBD adapter, and only with new code. What would change:

| | K+DCAN cable today | Deep OBD over SPP |
|---|---|---|
| Device | `/dev/cu.usbserial-*`, FTDI checked | `/dev/cu.<paired name>`, no USB identity |
| K-line timing | host: line settings, DTR/RTS mode switch, break, 1 ms latency timer | adapter firmware |
| BMW-FAST bytes on the wire | the telegram | the same telegram |
| KWP2000\* / other bauds | host sets 9600 8E1 etc. | wrapped in the adapter's `00 00 …` header |
| Echo | the K-line's own echo, < 10 ms | the adapter's echo, over Bluetooth (EdiabasLib waits up to 500 ms) |
| Ignition | DSR line | `F1 F1 FE` query |
| Lock | `flock` + `TIOCEXCL` | same on the tty; the adapter itself can be paired to another phone |

The shape that keeps the guarantee: a second port kind in `libkline` (an SPP serial port named
in the config, not discovered), with the gate **before** any framing. `kline_send` already
judges the whole telegram with the declared concept (`kline/src/gate.zig:19-24`); for BMW-FAST
the bytes it judged are exactly the bytes sent. For KWP2000\* libkline would add the adapter
header after the gate, in Zig, so the gate never has to parse adapter framing. The C# binding
stays as it is. EdiabasLib's own `EdBluetoothInterface` must stay unbound: it would put the
framing and the adapter queries above the gate.

Two smaller gaps: macOS Bluetooth SPP ports are reported as flaky after power cycles and on
Sequoia (Apple and Arduino forum threads, below), and the native engine's latency assumptions
(100 ms echo) would need the adapter's longer timeouts.

## 7. Safety

**The telegram rule carries over unchanged for car-bound frames.** On a Deep OBD adapter every
telegram to a module is a BMW-FAST (or KWP2000\*) frame the host builds, so `gate.zig` and
`policy/telegrams.json` (version 2) judge exactly what goes to the car, the same way they do for
the cable, and the Mac pre-flight (`mac-mcp/src/telegramRule.ts`) screens the job code as before.

**Adapter telegrams.** The rule's adapter step allows `F1 → F1` only with `FA`, `FD`, `FE`
(`policy/telegrams.json`, `adapterReads`; docs/api.md "Telegram rule" step 3). That already
refuses every EEPROM write (`00`–`05`), the escape-mode set (`06`) and reset (`FF`). The
`81 00 00 xx` write fails the frame check (source is not `F1`). To read the adapter's voltage
and id, `FB` and `FC` would be added to `adapterReads`, with cases. `06` should never be sent: a
libkline transport does not need escape mode.

**What the gate cannot cover:**

| Risk | ELM327 clone | OBDLink (STN) | Deep OBD |
|---|---|---|---|
| Frames the adapter sends by itself | ISO init and wake-up keep-alives | same | one CAN probe in auto mode only; none in K-line mode |
| Host can set arbitrary headers | yes (`ATSH`, `ATWM`); a raw `ATSH` path means the gate must rebuild header + data and judge the pair, and a header left set changes the meaning of later sends | yes, plus `ST` commands and NVM writes | adapter telegrams carry the full frame; no hidden header state |
| Firmware you can read | no (clone, closed) | no (closed) | yes (open source, in the submodule) |
| Firmware changes over the air | some clones | vendor updates | yes: bootloader, update over Bluetooth from the Deep OBD app |
| Anyone nearby can pair | often a fixed PIN (`1234`) | button or PIN | PIN `1234` by default; 16-digit PIN only with the modified Bluetooth firmware (`docs/Replacement_firmware_for_ELM327.md:11-12`) |

The last row is the new risk. The gates live on the Mac. A reader left in the port answers any
paired phone, which can send any telegram, clear faults or code modules, with none of the
bridge's checks. The cable has no such door: it is only live while plugged into the Mac.

For #38 v1 (generic OBD) the same applies, and the allow-list in #40 already forbids `ATSH`.
Nothing here needs `ATSH`: the BMW path, if built, uses Deep OBD telegrams, not AT commands.

## 8. Recommendation

**Stay with the cable for BMW data.** The Bluetooth work (#38) stays generic OBD-II.

By the reader #39 finds:

| Reader | BMW data on this car | Do |
|---|---|---|
| Cheap ELM327 clone, not PIC18F25K80 (ARM or fake chip) | no | use for #38 generic OBD only |
| ELM327 clone on a genuine PIC18F25K80 | not as is | could be reflashed to Deep OBD (PICkit 3, opening the case, `docs/Replace_ELM327_HC04_Firmware.md`). Not recommended: it turns the everyday reader into a full diagnostic interface |
| OBDLink LX / MX+ / CX (STN) | no (K-line max 65535 baud) | use for #38 generic OBD only |
| Deep OBD adapter | yes, with new libkline code | only if wireless BMW data becomes worth a dedicated adapter. Buy a second one for BMW work, set it to K-line mode, unplug it after the session, and keep the everyday reader for generic OBD |

If it is ever built, the order would be: a libkline SPP port kind with the gate before framing
and the adapter's timeouts; replay tests from a recorded Deep OBD session; `FB`/`FC` in
`adapterReads` with cases; a rule in `docs/safety.md` that the adapter is unplugged after a
session. It is a plan of its own, after native default (#49) and the roadmap plans.

Rough costs (from the listings, December 2026): Deep OBD Bluetooth adapter from
shop.ibus-app.de €31.99, out of stock, with a fixed pin 7+8 bridge that the shop says may need
removing on newer E-models; a preprogrammed one on eBay (the listing the docs link to refused
automated access). OBDLink MX+ and CX are sold by OBDLink and BimmerCode retailers; they do not
help here.

## 9. Open questions

For #39, at the car:

1. **The reader's chip:** `ATI`, `AT@1`, `STI` (answers only on STN), and if it can be opened,
   the processor marking (PIC18F25K80 or not) and the Bluetooth chip (BC417, BK3231, other).
2. **Classic SPP or BLE:** does pairing create `/dev/cu.<name>` on this Mac, and does it come
   back after the reader powers off and on?
3. **Does the car answer generic OBD on K-line** (`ATSP0`, `ATDPN`)? That settles #38, not this
   issue: BMW-FAST is out of reach of a stock reader either way.
4. **Power:** does the reader sleep with the ignition off?
5. **Pins 6 and 14 on the car's socket:** wired or not (a look or a meter, no adapter needed).
   Only matters for a Deep OBD adapter left in auto mode.

Desk questions left open:

- Whether a Deep OBD adapter needs the pin 7+8 bridge on a pre-2007 E61. EdiabasLib lists the
  bridge for DS2 cars only; forum posts say pre-2007 E60s need it. The cable has a switch.
- BMW-FAST response times through a Deep OBD adapter over SPP on macOS: no measurements found.
- Which firmware a preprogrammed eBay adapter carries: `F1 F1 FD` gives the version, not proof
  of the image.

## Sources

- EdiabasLib: [AdapterTypes.md](https://github.com/uholeschak/ediabaslib/blob/master/docs/AdapterTypes.md),
  [Replacement_firmware_for_ELM327.md](https://github.com/uholeschak/ediabaslib/blob/master/docs/Replacement_firmware_for_ELM327.md),
  [Deep_OBD_for_BMW_and_VAG.md](https://github.com/uholeschak/ediabaslib/blob/master/docs/Deep_OBD_for_BMW_and_VAG.md)
  (local copies at `third_party/ediabaslib/docs/`), and the source files cited above.
- [Deep OBD adapter, shop.ibus-app.de](https://shop.ibus-app.de/detail/index/sArticle/258)
- ELM327: [AT command list (SparkFun copy)](https://cdn.sparkfun.com/assets/4/e/5/0/2/ELM327_AT_Commands.pdf),
  [datasheet (scantool.net)](https://www.scantool.net/scantool/downloads/103/elm327dsh.pdf),
  [Wikipedia](https://en.wikipedia.org/wiki/ELM327)
- STN: [STN1100 reference manual, ISO-specific ST commands](https://www.manualsdir.com/manuals/710473/scantool-stn1100-frpm.html?page=12)
- macOS SPP: [Apple Discussions, HC-05 on Sequoia](https://discussions-kr-prz.apple.com/thread/256019651),
  [Arduino forum, Monterey reconnect](https://forum.arduino.cc/t/macos-monterey-cant-reconnect-to-hc-05-bluetooth-without-remove-re-add/1016587),
  [ST community, RFCOMM reconnect](https://community.st.com/others-stm32-mcus-related-142/rn4678-macos-rfcomm-spp-reconnect-port-opens-but-no-data-until-restarting-bluetoothd-156837)
- Earlier repo research: docs/research/native-engine/notes/alternative_interfaces.md (sections 1–3),
  docs/research/native-engine/report.md.
