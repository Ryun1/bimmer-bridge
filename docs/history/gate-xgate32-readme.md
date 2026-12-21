# XGate32.dll (removed after 0.15.0)

> Historical record: `gate/README.md` as it was up to release 0.15.0, when `gate/` also built
> `XGate32.dll` for the VM backend. The DLL and the VM backend that loaded it were removed after
> 0.15.0, and nothing in the bridge loads it any more. Kept as written; only its relative links
> were changed, to resolve from here. The current page is [gate/README.md](../../gate/README.md),
> the telegram rule's; the rule is enforced now by libkline's frame gate
> ([kline/README.md](../../kline/README.md)).

`XGate32.dll` is a Win32 x86 EDIABAS interface handler (IFH) that sits between EDIABAS and its
real one, `XStd32.dll`. It forwards every call, except that it refuses any telegram the shared
telegram rule does not allow, refuses every IFH function that can write, reprogram or switch
the cable into a raw mode, and after a refusal refuses everything else until EDIABAS shuts the
interface down. It is what guarantees that the bridge never writes to a car: the job policy and
the agent's IFH-trace check only refuse early or prove afterwards; this stops the bytes.

Only the bridge uses it: the agent opens EDIABAS with `apiInitExt("GATE:OBD", …)`. INPA, NCS
Expert and Tool32 keep `STD:OBD` and `XStd32.dll`, untouched. Why and how it was chosen:
[docs/spikes/2026-11-24-write-gate.md](spikes/2026-11-24-write-gate.md) (option A).

It fails closed: no `XStd32.dll` (or a missing export) → every call fails; no `XGate.ini` →
enforce; an unknown or older `MESSAGE` layout → every call refused; a failed safety check
inside the gate traps before anything is forwarded (ending the EDIABAS process unless it catches the exception).

## The rule

[docs/api.md "Telegram rule"](../api.md#telegram-rule), version 2, from
[`policy/telegrams.json`](../../policy/telegrams.json). `src/rule.zig` implements it as a pure
function, `check(concept, frame, list) ?Refusal`, with the reasons `no_concept`,
`unknown_concept`, `ds2`, `malformed`, `adapter`, `service`, `ambiguous`. The allow-list is compiled in:
`tools/gen_allowlist.zig` validates `policy/telegrams.json` at build time (`src/allowlist_json.zig`:
unknown, missing or duplicate keys, a version other than 2, anything but two-digit hex bytes,
an empty `note`, or `10`/`30`/`31` in `readServices` fail the build) and emits Zig source.
Nothing is read at run time, so changing the allow-list means rebuilding and reinstalling the
DLL. `zig build test` runs every case in
[`policy/telegram-cases.json`](../../policy/cases/telegram-cases.json).

## What each IFH function gets

`dllCallIFH(msgIn, msgOut)`, by `msgIn->fktNo`:

| Functions | Decision |
|---|---|
| 29 ifhSendTelegram | `msgIn` data judged as a telegram, under the channel's concept |
| 27 ifhSetParameter | forwarded only when its concept is `010F`, `010D` or `0110`, else refused with the rule's reason (`unknown_concept`, `ds2`, or `no_concept` for fewer than two data bytes) |
| 28 ifhSetTelPreface | the answer-length setter (`SETTELPARAMETER` in `IFH.trc`, EdiabasLib's `CommAnswerLen`): allowed only when `msgIn` is empty or all zero bytes (EDIABAS sets `00 00 00 00` before every job); anything else is refused (`function`) |
| 1–5, 8, 11–14, 20–24, 32, 33, 35, 37, 40, 48, 49 | allowed without inspection, logged: the functions seen in use at the desk or at the car, plus 2 ifhGetVersion, 11 ifhPassSetConfig, 21 ifhDisconnect, 33 ifhRequestKeyBytes, 35 ifhRequestState, 37 ifhGetPort and 40 ifhVersion (version, configuration, state and port queries and disconnect), which have not been seen; 33 is safe to leave because 27 lets only `010F`, `010D` and `0110` through |
| 25, 26, 30, 31, 34, 36, 38, 39, 41–47, 50, 51, 54, and every other number | refused (`function`); 30, 31, 34, 43, 46, 47 and 51 because none has been seen in use; 54 IfhSetParameterRaw because it could set the protocol without the gate seeing the concept |

The concept is taken from each forwarded `ifhSetParameter` (27): its first two data bytes,
little-endian, read before the call is forwarded (whatever the IFH leaves in the message). The
channel's concept is cleared before the call is forwarded and set after it returns 0, so a call
that never returns, or fails, leaves none. It is kept **per `MESSAGE` channel** (a telegram on a
channel whose concept was never set is `no_concept`; at most 16 channels are tracked, and once a
17th is used no channel has a concept until they are cleared), but a telegram is judged by it only when
every channel with a concept has the same one; otherwise it is judged with none
(`no_concept`), because whether `XStd32.dll` keeps one concept per channel or one in all is not
known. Concepts are cleared by `ifhInit` (1), `ifhEnd` (8), `ifhConnect` (20), `ifhDisconnect`
(21), `ifhOpenChannel` (48), `ifhCloseChannel` (49), `dllStartupIFH` and `dllShutdownIFH`;
EDIABAS sets the concept before every job (`SETECUCOMM` in the desk trace; the desk logs show
`1, 1, 20, 48, 27…29…, 49, 8` per job, one channel open at a time), so this costs nothing.

Whether `XStd32.dll` keeps its old protocol when it rejects a new one is not known either (the
return code is logged). The rule's step 7 makes a wrong guess between BMW-FAST and KWP2000\*
harmless: a frame that the other framing would read as something refused is refused
(`ambiguous`).

Other refusal reasons, besides the rule's: `function` (above), `compat` (the `MESSAGE` layout
is not known to be compatibility 5/6), `no_message` (`msgIn` is null), `ifh_name` (the
`dllStartupIFH` name is over 263 bytes).

`dllStartupIFH(iniPath, ifhName)` logs both and forwards; an `ifhName` starting with `GATE:`
(any case) is forwarded as `STD:` plus the rest (`GATE:OBD` → `STD:OBD`), anything else
unchanged. `dllCheckIFH(compat)` records the compatibility number and forwards.
`dllLockIFH`, `dllUnlockIFH`, `dllShutdownIFH` and `dllExitIFH` are forwarded and logged.

### The latch

A refusal latches: from then until `dllShutdownIFH` or `dllStartupIFH`, every `dllCallIFH`
returns failure without reaching `XStd32.dll`, except 3 ifhGetIfhStatus, 4 ifhGetIfhError,
5 ifhGetResult, 8 ifhEnd, 21 ifhDisconnect and 49 ifhCloseChannel, which are still forwarded
so that EDIABAS can read its status and close cleanly. (With 49 refused, EDIABAS 7.3.0
skipped `ifhEnd` and `dllExitIFH` altogether: desk run, 2026-11-25.)

A refused call returns `-1` and, when the layout is known, sets `msgOut->len` to 0. EDIABAS
reports it as error 2, `ERRORCODE OUT OF RANGE` (desk run, 2026-11-25), which says nothing
about the refusal; the agent detects refusals from the log, not from EDIABAS's error.

A latch lasts until EDIABAS shuts the interface down. The agent latches its own telegram check
on the same refusal, and that one lasts until the agent restarts (restart Windows in the VM).

## Modes: `XGate.ini`

Next to the DLL (`C:\EDIABAS\BIN\XGate.ini`), read once when the DLL is first called; see
`XGate.ini.example`:

    Mode=enforce
    LogPath=C:\EDIABAS\TRACE\XGate.log

- `Mode=enforce` (the default; also with no file, no `Mode` key, a file of 4 KB or more, or any value
  other than `log`; if `Mode` appears more than once, every one must say `log`): refusals stop
  the call and latch.
- `Mode=log`: the same decisions are computed and logged (`WOULD_REFUSE`, `WOULD_LATCH`,
  `verdict=latched judged=…`), but everything is forwarded. Two exceptions: with a
  compatibility number below 5 calls are refused in log mode too (the layout cannot be read
  safely), and if `dllCheckIFH` has not been called yet, log mode forwards and logs only
  `fktNo` and `wParam` (`layout=unknown`), where enforce refuses (`compat`).
- `LogPath` (default `C:\EDIABAS\TRACE\XGate.log`): ANSI path. If it cannot be opened the
  gate still enforces, but the agent will not see its refusals.

## The log

One line per event, local time, CRLF, written straight to the file with no buffering (it is
in the file when the call returns). When a line would take the file past 1 MiB it is renamed
to `<LogPath>.1` (replacing an older one) and a new file is started; if the rename fails
(someone has it open without delete sharing) the file is truncated instead. Readers should
expect the file to shrink, and read `.1` for the rest. Hex is uppercase without spaces; `-` is
no bytes, `(null)` a null pointer with a non-zero length, `+<n>` means `n` more bytes were not
logged (data is capped at 256 bytes, `msgOut` data at 64).

    2026-11-24 10:00:00.000 LOAD XGate32 pid=1234 mode=enforce ini=read rule=v2 list=5582f713aa89 inner=XStd32.dll
    2026-11-24 10:00:00.001 CHECK compat=6 fwd=yes rc=1 mode=enforce rule=v2 list=5582f713aa89
    2026-11-24 10:00:00.002 STARTUP ini=C:\EDIABAS\BIN\EDIABAS.INI ifh=GATE:OBD as=STD:OBD fwd=yes rc=0
    2026-11-24 10:00:00.010 CALL fkt=27 ifhSetParameter wParam=0 ch=0 len=12 data=0F01… concept=none verdict=allow fwd=yes rc=0 newConcept=010F outLen=0 out=-
    2026-11-24 10:00:00.020 CALL fkt=29 ifhSendTelegram wParam=0 ch=0 len=5 data=8212F11A80 concept=010F verdict=allow fwd=yes rc=0 outLen=3 out=C2F112
    2026-11-24 10:00:00.030 REFUSED service fkt=29 frame=8312F114FFFF
    2026-11-24 10:00:00.030 LATCHED
    2026-11-24 10:00:00.030 CALL fkt=29 ifhSendTelegram wParam=0 ch=0 len=6 data=8312F114FFFF concept=010F verdict=refuse:service fwd=no rc=-1
    2026-11-24 10:00:00.040 CALL fkt=29 ifhSendTelegram wParam=0 ch=0 len=5 data=8212F11A80 concept=010F verdict=latched judged=allow fwd=no rc=-1

`list=` is the first 12 hex digits of the SHA-256 of `policy/telegrams.json` as built, so the
example's value (`5582f713aa89`, the file at version 2) changes whenever that file does.

| Line | When |
|---|---|
| `LOAD … mode= ini= rule=v<n> list=<hash> inner=` | first call into the DLL; `inner=none: every call fails: <why>` if `XStd32.dll` did not load |
| `CHECK compat=<n> fwd=<yes\|no> rc=<n> mode=<enforce\|log> rule=v<n> list=<hash>` | `dllCheckIFH`, before every request; then `(XStd32.dll not loaded)` with `fwd=no`, and `layout=unsupported …` outside 5–6. `list=` is the first 12 lower-case hex digits of the SHA-256 of the `policy/telegrams.json` the DLL was built from (as `shasum -a 256` prints it) |
| `STARTUP ini= ifh= as= fwd= rc=` | `dllStartupIFH`, with the name forwarded (`as=`) |
| `CALL fkt=<n> <name> wParam= ch= len= data= concept= verdict= [judged=] fwd= rc= [newConcept=] [outLen= out=]` | every `dllCallIFH`, after it returns; `layout=unknown` replaces `ch`…`concept` when the layout is not known |
| `REFUSED <reason> fkt=<n> frame=<hex>` then `LATCHED` | a refusal in enforce mode (written before that call's `CALL` line) |
| `WOULD_REFUSE <reason> …` / `WOULD_LATCH` | the same in log mode |
| `SHUTDOWN`, `EXIT eax=`, `LOCK rc=`, `UNLOCK` | the other entry points |
| `PANIC <message>` | a failed safety check inside the gate, just before the process ends |

## Build

Zig 0.16.0.

    cd gate
    zig build test        # the tests, natively (macOS is fine)
    zig build             # the tests, then zig-out/bin/XGate32.dll (x86-windows-gnu, ReleaseSafe), then checks its exports

`zig build` installs no DLL unless the tests pass. It (and `zig build check-exports` alone)
parses the built DLL's PE export table and fails unless it is an i386 DLL exporting all seven
entry points under both names, each pair at the same address: `_dllCallIFH@8`/`dllCallIFH`, `_dllCheckIFH@4`/`dllCheckIFH`,
`_dllExitIFH@0`/`dllExitIFH`, `_dllLockIFH@0`/`dllLockIFH`, `_dllShutdownIFH@0`/`dllShutdownIFH`,
`_dllStartupIFH@8`/`dllStartupIFH`, `_dllUnlockIFH@0`/`dllUnlockIFH` (all `__stdcall`). The
table also lists Zig's own `_DllMainCRTStartup@12` and TLS symbols (`_tls_index`, …), which
EDIABAS does not look up. The DLL imports only `KERNEL32.dll`.

| File | What |
|---|---|
| `src/rule.zig` | the telegram rule (pure) |
| `src/allowlist_json.zig`, `tools/gen_allowlist.zig`, `src/policy.zig` | `policy/telegrams.json` → compiled-in allow-list |
| `src/gate.zig` | function decisions, concepts, latch, modes, log lines; forwards through an abstract inner IFH |
| `src/ini.zig` | `XGate.ini` |
| `src/dll.zig` | the Windows side: exports, loading `XStd32.dll`, the log file, locking |
| `src/*_test.zig`, `tools/check_exports.zig` | tests: the cases file, a fake inner IFH, the export table |

## Install (in the VM; the owner's call)

1. Copy `zig-out/bin/XGate32.dll` and `XGate.ini.example` (renamed `XGate.ini`) into
   `C:\EDIABAS\BIN`. Nothing there is replaced or renamed; `XStd32.dll` stays as it is.
2. For the first install set `Mode=log` and verify the points below with a read session.
3. Set `Mode=enforce` (or delete the `Mode` line). The setting is read when the DLL is loaded.
   The agent unloads EDIABAS, and with it `XGate32.dll`, after `ediabasIdleReleaseSeconds`
   (20 s by default) without a request, so once `vm_health` says EDIABAS is not loaded, the next
   request loads the DLL and reads `XGate.ini` again: no restart is needed. The same holds for a
   new `XGate32.dll`, copied in while EDIABAS is not loaded (desk, 2026-11-29: the agent's one
   process logged a `LOAD` line at 10:55 and again at 11:07, and `LOAD` is written only by a
   freshly loaded DLL, `src/dll.zig`). A latched agent still needs Windows restarted.

Uninstall: delete `XGate32.dll`, `XGate.ini` and `XGate.log*` from `C:\EDIABAS\BIN` /
`C:\EDIABAS\TRACE`, and switch the agent back to `STD:OBD`. With the DLL gone, `GATE:OBD`
fails to open (`IFH-0027: IFH NOT FOUND`), so the agent does not silently run ungated
(confirmed at the desk, below).

## Desk run, 2026-11-25 (EDIABAS 7.3.0, K+DCAN cable in the VM, no car)

Confirmed, first in log mode and then in enforce mode:

- `apiInitExt("GATE:OBD", …)` loads `XGate32.dll` in the agent's process. EDIABAS passes the name
  in lower case (`gate:obd`), and it is forwarded as `STD:obd` with `rc=0`.
- `dllCheckIFH` comes after `dllStartupIFH` and before any `dllCallIFH`, with compatibility 6,
  and the `MESSAGE` layout is as
  assumed: `fkt=`, `ch=`, `len=` and `data=` are sensible throughout.
- 27 carries the concept as UINT16 LE (`0F01…` → `010F`, the same as `SETECUCOMM` in `IFH.trc`) and
  returns `rc=0` on success. 28 is the trace's `SETTELPARAMETER`, always `00000000`. 29 carries
  the exact telegram (`8457F130910101`, `8257F11A80`). No 54 or 30/31/34 appear in these jobs.
- Each `ifhConnect` (20) opens a new channel (48, numbered 1, 2, 3, …). The concept is set on
  that channel before its telegrams, and 49 closes it.
- **Refusal:** `-1` from 29 gives EDIABAS error 2, `ERRORCODE OUT OF RANGE`, with no hang, and the
  telegram is not forwarded. With 49 refused by the latch, EDIABAS skipped `ifhEnd` and
  `dllExitIFH`, so 49 now passes the latch; EDIABAS then closes and unloads normally.
- **A rejected concept:** after an error that EDIABAS has fetched with 4 ifhGetIfhError,
  `XStd32.dll` answers the next call with `rc=4` and does not carry it out: it is not in
  `IFH.trc`. EDIABAS ignores that. So `ME9N62_2`, `N62_TUE2` and `GS19B`, whose SGBDs fall back
  from BMW-FAST to KWP2000\* when the module does not answer, switch nothing, and their
  `B8 12 F1 02 1A 80` goes out under BMW-FAST (a frame BMW-FAST reads as malformed). The same
  happens with `apiInit` and `STD:OBD`, without the gate. The gate now records a concept only on
  `rc=0`; otherwise the channel has none, and the `B8` frame is refused (`no_concept`).
- A refused telegram never reaches `IFH.trc` (`XStd32.dll` writes it), so the agent reads this log
  for refusals.
- EDIABAS sometimes sends the same telegram again at once, after a `rc=4` from 29. Each send is
  judged, and only the forwarded ones appear in `IFH.trc`.

### Desk checks after the merge, 2026-11-25 (agent 0.7.0 at `ed952e6`, same setup)

- **Both checks enforcing:** with `Mode=enforce` here and the agent's `telegramCheck` at
  `enforce`, `ediabas_vehicle_status` ran its adapter reads normally (`UTILITY`, `TMODE`). The
  gate allowed the three sends of `NVE_65 STATUS_BORDNETZSPANNUNG`'s `8457F130910101` (an exact
  entry in `policy/telegrams.json`; no module answered, so `IFH-0003`). Nothing was refused or
  latched, and the agent's check stayed open.
- **No DLL, no EDIABAS:** with `XGate32.dll` renamed (EDIABAS unloaded first), the agent's
  `apiInitExt("GATE:OBD")` failed with error 37, `IFH-0027: IFH NOT FOUND`, and no job ran. With
  the DLL back (same SHA-256) the next request went through the gate as before.

### Desk dry run with a whole session's reads, 2026-11-29 (agent 0.7.0 at `a51f7d0`, same setup)

`Mode=enforce`, the agent's `telegramCheck` `enforce` and `requireGate` on; the cable in the VM
and not in a car (`STAT_ZUENDUNG` 0, the cable's KL15 `00000000`). The reads planned for the
next session at the car, through the bridge's tools:

- `ediabas_vehicle_status` (`UTILITY`, `TMODE`, and `NVE_65 STATUS_BORDNETZSPANNUNG` as a
  voltage source);
- `E60` `IDENT_FUNKTIONAL` and `FS_LESEN_FUNKTIONAL`, each on its own;
- `ediabas_read_faults` with the info memory on `NVE_65`, `D_MOTOR`, `D_PGS`, `CAS`, `KGM_60`
  and `D_KBM`;
- one `ediabas_jobs` batch: `D_MOTOR IDENT`, `KGM_60 STATUS_HISTORIENSPEICHER_LESEN_BLOCK_1`
  to `_3`, `CAS STATUS_WUP` and `STATUS_PA_WUP`, `KOMB60 STATUS_KL30_H_ZAEHLER` and
  `STATUS_KLEMMENSPANNUNG`, `CAS C_FA_LESEN`.

Confirmed:

- **Nothing refused.** All 645 `CALL` lines are `verdict=allow`; there is no `REFUSED`,
  `WOULD_REFUSE`, `LATCHED` or `PANIC` line, and `vm_health` showed the agent's check still
  open afterwards. The adapter reads ran; every module read was `IFH-0003` (no car).
- **The functions such a session uses:** 1, 3, 4, 5, 8, 13, 14, 20, 22, 23, 24, 27, 28, 29, 32,
  48 and 49. No 30, 31, 34 or 54.
- **One `LOAD` and `STARTUP` for the five requests,** then `CHECK compat=6` before each request's
  first call and `EXIT` after its `ifhEnd`.
- **Functional addressing passes:** `E60`'s `C2EFF11A80` and `C4EFF11802FFFF` under `010F`.
- **The fallback went the other way this time.** `D_MOTOR`, `D_PGS` and `D_KBM` (group files)
  fell back after no answer under `010F`: 27 to `010D` returned `rc=0`, and their `B8 … 02 1A 80`
  frames were judged under `010D` and allowed. On 2026-11-25 (`ME9N62_2`, `N62_TUE2`, `GS19B`
  by SGBD name) `XStd32.dll` rejected the same switch with `rc=4`, and once the gate recorded a
  concept only on `rc=0`, `ME9N62_2`'s `B812F1021A80` was refused (`no_concept`). So with no answer from a module, whether the fallback latches depends on
  `XStd32.dll`; at the car, a module that answers under `010F` takes no fallback. `D_MOTOR`
  also set concept `0110` and sent `8212F11A80` under it, allowed.

Still to see at the car: the functions a session uses when modules answer (any `REFUSED
function` or unknown trace name needs a decision), and whether any fallback happens there
(seen in the session below).

## Session at the car, 2026-11-29 (agent 0.9.0, rule version 1, enforce)

From the VM's `XGate.log`. 15:16 to 16:55, modules answering; 17 requests.

- **Per request:** one `CHECK compat=6`, two `ifhInit` (`wParam` 1, then 2), its calls,
  `ifhEnd`, `EXIT`. Six `LOAD` lines: the DLL is loaded again after each idle release.
- **The functions used:** 1, 3, 4, 5, 8, 12, 13, 14, 20, 22, 23, 24, 27, 28, 29, 32, 48 and 49.
  12 `ifhPassGetConfig` is the only one not seen at the desk. None of 30, 31, 33, 34, 43, 46,
  47, 51 or 54.
- **No fallback with modules answering:** all 45 calls of 27 set `010F` and returned 0, so no
  switch to KWP2000\*. All 44 calls of 28 carried `00000000`.
- **One refusal:** of 82 calls of 29, one had no data (`len=0`), at 15:44:35, after `E60`
  `FS_LESEN_FUNKTIONAL`'s `C4 EF F1 18 02 FF FF`: EDIABAS collecting the next reply to a
  functional request. It was refused (`malformed`) and latched. 0.9.1 refuses the two
  functional jobs (`IDENT_FUNKTIONAL`, `FS_LESEN_FUNKTIONAL`) in the job policy.
- **Channels:** the channel numbers reached 16; one channel was open at a time.

## Not verified yet

Everything the first version of this table listed was confirmed at the desk (2026-11-25 and
2026-11-29, above) except the rows below. That a session with modules answering uses no other
function was confirmed at the car on 2026-11-29 (above), for the reads that session ran.

| Assumption | How the log confirms it |
|---|---|
| 30, 31, 34, 43, 46, 47 and 51 are refused | a `REFUSED function` line for one of them at the car needs a decision |
| 2, 11, 21, 33, 35, 37 and 40 are allowed without having been seen | none appears in the desk or the car logs; a `CALL` line for one of them is the first sight of it |
| 54 IfhSetParameterRaw is not used in a read session | no `fkt=54` lines (it is refused); none at the desk or at the car (2026-11-29) |
| reads the 2026-11-29 session did not run use no other function | at the car: no `REFUSED function` line; one needs a decision before the next session |
| what `XStd32.dll` does with a concept switch after a module did not answer | the `rc=` on `fkt=27`: `rc=0` (2026-11-29) and `rc=4` (2026-11-25) have both been seen at the desk |

## Licence

MIT, like the rest of `main`. Written from the IFH ABI facts (function numbers, signatures,
`MESSAGE` layout) only; no EdiabasLib (GPL-3.0) code is used.
