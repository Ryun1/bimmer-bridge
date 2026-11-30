# Safety review before the next session at the car (2026-11-29)

**Question:** can anything the bridge does write to, actuate, code or flash the car, and is the
VM set up so that it cannot?

**Method:** four independent adversarial reads (the gate's Zig source, the agent, the Mac
server with the setup scripts and skills, and the design's factual assumptions against
EdiabasLib's source and a public ISO/DIS 14230-3 draft), plus a read of the VM's live state.
State reviewed: `main` at `361b5f0` (0.8.0). Suites at that commit: gate 38, agent 1,826,
Mac 923 + 127, `dev/test_serve.py` 80, all passing.

**Answer:** with the VM as it stood (`ediabasInterface` `GATE:OBD`, `requireGate` true,
`telegramCheck` `enforce`, `XGate.ini` `Mode=enforce`, `IfhTrace = 3`, and an `XGate32.dll`
byte-identical to a build from `361b5f0`, SHA-256 `cf29e718…`), no path was found by which a
bridge tool sends a telegram outside `policy/telegrams.json`. The findings below are what
keeps that from being a guarantee, most important first.

## Findings this plan fixes

| # | Finding | Evidence |
|---|---|---|
| F1 | **A shell into the VM goes around every layer.** `sshd` runs in the VM (automatic start) and gives a session on the Mac an administrator PowerShell: it can edit `config.json`, `XGate.ini` or `EDIABAS.INI`, or load `api32.dll` itself. Only a written rule stops that. `safety.md` rule 1 says there is no route into the VM | VM, 2026-11-29: `Get-Service sshd` Running / Automatic |
| F2 | **`requireGate` proves a name, not an enforcing gate.** The agent checks that the interface starts with `GATE:` and reads only `LogPath` from `XGate.ini`. With `Mode=log` the gate forwards everything, `vm_health` prints the same "only a GATE: interface is allowed" line, and the first refused-class telegram reaches the car before the agent latches. `Mode=log` is install step 2 | `EdiabasService.cs` `RequestRefusal`, `GateLog.cs`, `mac-mcp/src/format.ts` `telegramLines`, `gate/README.md` "Install" |
| F3 | **Nothing ties a running `XGate32.dll` to an allow-list.** Its `LOAD` line says only `rule=v1`; a DLL built from an older or different `policy/telegrams.json` looks the same | `gate/src/dll.zig` `load` |
| F4 | **KWP2000 BMW (`0x010C`) lets the interface send bytes no check sees.** In EdiabasLib the `ifhSetParameter` block for this concept carries a start-communication and a tester-present telegram that the interface transmits itself; the gate reads only the concept from function 27 and the rule accepts `0x010C` telegrams. Never seen in the VM: all 413 logged function-27 calls set `010F`, `010D` or `0110` | EdiabasLib `EdInterfaceObd.cs` (concept switch, `IdleKwp2000Bmw`); `XGate.log`, `XGate.log.1` |
| F5 | **Function 27 is forwarded for every concept.** A DS2 or unknown concept reaches `XStd32.dll`; its telegrams are refused afterwards, but 33 `ifhRequestKeyBytes` (allowed) can start a 5-baud wake-up under concepts 2 and 3 in EdiabasLib | `gate/src/gate.zig` `classify` |
| F6 | **30, 31, 34, 43, 46, 47 and 51 are allowed on assumptions.** 31 and 34 pass with empty data and no concept check (34 replays whatever `XStd32.dll` sent last, under whatever concept is set now); 30's layout is assumed; 43, 46, 47 and 51 exist in EdiabasLib as names only. None appears in about 8,400 calls logged at the desk, nor in the session at the car on 2026-11-29 (agent 0.9.0, modules answering: functions 1, 3, 4, 5, 8, 12, 13, 14, 20, 22, 23, 24, 27, 28, 29, 32, 48 and 49 only; all 45 function-27 calls set `010F`), and EdiabasLib runs BMW's SGBDs without implementing 34, 43, 46, 47 or 51 | `gate/README.md` "Not verified yet"; the VM's gate logs |
| F7 | **Rule step 7 ("ambiguous") is defeated by one pad byte.** The other framing is judged only when the frame fits it exactly, so `95 12 F1 12 2E 10 00…5A 00` is allowed under `010F` although its first 23 bytes are a complete KWP2000\* `$2E` write. It matters only if the gate's idea of the concept is wrong, which is what step 7 exists for | `gate/src/rule.zig` `check`, `frameData`; `TelegramRule.cs` `Evaluate` |
| F8 | **The gate's concept table can go stale.** A 17th channel is dropped silently while the other channels still "agree"; the concept and channel are read from the caller's message after the forward returns; 48 and 49 leave a channel's concept in place | `gate/src/gate.zig` `Concepts.set`, `finish` |
| F9 | **A duplicate config key in another case wins silently.** `{"requireGate": true, "requiregate": false}` gives `false` with no warning; the same for `telegramCheck` and `ediabasInterface` | `AgentConfig.cs` `ReadOptions` (`PropertyNameCaseInsensitive`) |
| F10 | **`vm_health` does not warn when the bridge is ungated.** A fresh `config.json` has no `ediabasInterface` or `requireGate`; the line reads "from EDIABAS.INI (apiInit)" with no warning, and `report` mode is described, not flagged | `vm-setup/install.ps1`, `format.ts` `telegramLines` |
| F11 | **`57` / `31 FA` (`NVE_65` `STATUS_PAIRING`) is a start-routine.** BMW's description says it reports the pairing status; nothing public confirms the routine only reports, and in `MRKOMB18` `$31 FA` is a control routine. It is the one allow-list entry that is not a read service or a "report current state". Not yet run on the car | `policy/telegrams.json`; `job-cookbook.md` |
| F12 | **Docs behind the code.** `at-the-car.md` still describes through EDIABAS with the ignition off (0.8.0's skill says to describe from the file, because a silent module's fallback latches the session); the gate README calls 28 a telegram preface (it is the answer-length setter, `SETTELPARAMETER`); `trace-files.md` says `IfhTrace = 0`; `install.md` says every result is flagged when approvals change (only the first is) | the files named |

## Decisions

- **`requireGate` means: a `GATE:` interface, `XGate.ini` at enforce, and a loaded DLL that
  reports enforce and this agent's allow-list.** The ini is checked before EDIABAS is opened
  (a refusal, no latch); the DLL's own report is checked after each request (a finding, which
  latches under `enforce`).
- **The gate reports itself on every `CHECK` line** (`mode=`, `rule=v`, `list=` the first 12
  hex digits of the SHA-256 of `policy/telegrams.json`), since `dllCheckIFH` is called once per
  `apiInit` and `LOAD` only when the DLL is loaded.
- **Telegram rule version 2**: `0x010C` is refused (`unknown_concept`), and step 7 reads the
  other framing as a prefix. A new version, so that a `LOAD`/`CHECK` line shows which rule a
  DLL has.
- **Function 27 is judged**: forwarded only for `010F`, `010D` and `0110`. With that, 33
  stays allowed (under those three concepts EdiabasLib's `recv_keybytes` transmits nothing).
- **30, 31, 34, 43, 46, 47, 51 are refused** until one is seen and understood. A session at the
  car that needs one latches (fails closed); that is accepted.
- **`31 FA` is removed from the allow-list** until the routine is known to only report
  (the owner's decision; task 2 of the plan can be dropped to keep it).
- **`sshd` is made visible, not removed**: `vm_health` warns while it runs, and the checklist
  stops it for a session.

## Found, not planned here

- The latch and "this request was never checked" live in memory: a watchdog restart of the
  agent clears them.
- An empty or missing `IFH.trc` before a request hides a rotation inside that one request.
- Trace written after `apiEnd` returns is logged, not judged.
- Loading an SGBD through EDIABAS runs its `INITIALISIERUNG` (0.8.0's describe-from-file
  avoids this; the EDIABAS describe remains).
- `$21`/`$22`/`$23` accept any bytes after the service ID, including a `transmissionMode`
  that starts periodic responses; `$19` is not a KWP2000 service; adapter reads match on the
  first data byte only; exact entries match under functional addressing and any concept.
- `dev/serve.py` serves whatever zip is in `release/` without comparing it with `VERSION`.
- The approvals-changed notice is one-shot and in memory.

Each is covered while the gate enforces, or is not a write path; none is needed before the
next session.
