# Native engine M2: at the car

Plan: [M2 plan](../superpowers/plans/2026-11-23-native-engine-m2.md). Design:
[native engine](../superpowers/specs/2026-11-22-native-engine-design.md), "Milestones and
acceptance", M2, with its "M1 amendments". M1's results and notes for M2:
[m1-results.md](m1-results.md), section 5. M0's echo-timing question:
[m0-results.md](m0-results.md), section 6.

The spec's M2 list:

1. `IDENT` on one BMW-FAST module (`NVE_65`). Results match the VM's, and the telegrams in the
   native recording match those in the VM's IFH trace.
2. `FS_LESEN` on the [at-the-car](../at-the-car.md) modules, then vehicle status, then the E60
   whole-car reads, all matching the VM in the same session. Count IFH-0003 and short reads.
3. One fast-init module, if M0 found any (it found none: dropped).
4. A shorter repeat on Linux (dropped in M0, section 9).

**Rules for every session below.** Nothing talks to the car unless Ryan is there and has said go
for that session. A charger is on the car for the whole session and its voltage is noted.
Ignition-on time stays under 10 minutes per trip; anything left over goes to another trip.
[at-the-car.md](../at-the-car.md)'s rules hold: no retry after a refusal or a lost request, and
restart the VM if a job will not stop. `kline loopback` never runs on a car. The 24 reads the
gate refuses natively (M1, section 2) are in no native job list. Recordings, traces and run
outputs stay under `~/m2/`, never in the repo: a `C_FA_LESEN` reply holds the VIN.

Status: procedures written; trip A done as Phase 6 (2026-11-23, section 2); the desk rehearsal
done (2026-11-24, section 1); trip BC not run yet. The plan's "Amendments after Phase 6" (2026-11-24) changed what
follows: merge main (0.7.0) first, screen the answering modules' jobs against the gate, and
run trips B and C as one ignition-on session, trip BC (Ryan, 2026-11-24).

Commands below use:
```sh
export DOTNET_ROOT=/opt/homebrew/opt/dotnet@10/libexec
EDIABASD=engine/ediabasd-net/bin/Release/net10.0/ediabasd
```

---

## 1. Desk rehearsal: the cable on the Mac, no car (Ryan, Claude)

The cable is plugged into the Mac, unticked in UTM, and **not in the car**. With no 12 V on
pin 16 there is no echo and no module, so nothing here reaches a car.

### Before

- [ ] Release builds: `/opt/homebrew/opt/dotnet@10/bin/dotnet build -c Release engine/ediabasd-net`
      and `cd mac-mcp && npm run build`, with no warnings.
- [ ] Two configs, `~/m2/desk/ediabasd-1.json` and `~/m2/desk/ediabasd-16.json`:
      `{"ecuPath": "~/ediabas-ecu/Ecu" (absolute), "recordDir": "~/m2/desk" (absolute), "latencyMs": 1}` (and 16).

### Steps (Ryan's go)

1. `$EDIABASD health --config ~/m2/desk/ediabasd-1.json`: `cable.state` is `free`; the port is
   the FTDI cable.
2. `$EDIABASD job NVE_65 IDENT --config ~/m2/desk/ediabasd-1.json`, then the same with
   `ediabasd-16.json`. Expected: an error with no reply (no car), a recording whose `open` says
   `1ms` / `16ms`, one `send` of `IDENT`'s telegram, and no `refused` event.
3. `node dev/telegrams.ts timing ~/m2/desk/*.jsonl`: runs, zero echoes.
4. While a job runs, `$EDIABASD health` from a second shell says `locked`.
5. Tick the cable for the VM in UTM: `health` says `absent`; a native job is `cable_not_found`.
   Untick it again.
6. A scratch MCP registration with `EDIABAS_BACKEND=native` (and `dotnetRoot` in
   `config.local.json`, or `DOTNET_ROOT` in its environment): `bridge_health` answers, and
   `ediabas_describe NVE_65` works (offline). Restore the production registration afterwards.

### Results

Run 2026-11-24 at the desk (Ryan, Claude), Release builds of this branch after the 0.7.0 merge
(`ediabasd-net` 0.1.0, libkline 0.1.0, `mac-mcp` 0.7.0), policy version 4 (`5d0afef1659b…`).

| Check | Result |
|---|---|
| `health`: state and port | `free`, `/dev/cu.usbserial-A50285BI` (the FTDI cable), latency `null` before any session |
| Job at latency 1: error, `open` latency label, sends, refused events | `IFH-0003` (`ediabas_error` 9007) after 0.46 s; `open` says `1ms`; one `send` `82 57 F1 1A 80 64` (checksum 0x64 correct), then `close` 0.29 s later; no `refused` |
| Job at latency 16: the same | The same at 0.53 s; `open` says `16ms`; the same single `send`; no `refused` |
| `telegrams.ts timing` | Runs; both recordings 0 echoes, 0 replies, 0 short reads, 0 refused |
| `health` during a job | `locked` four times in a row while the job held the port, `free` before and after (this left a third desk recording) |
| Cable ticked for the VM: `health`, then a native job | `absent`, port `null`; the job is `cable_not_found` (9001, `libkline: no_device`) and opens no recording. Unticked again: `free` |
| `bridge_health` and `ediabas_describe NVE_65` on the native backend | Both answer. `bridge_health`: server 0.7.0, backend native, Ecu folder, cable `free` on the FTDI port, engine and Mac policy both version 4 `5d0afef1659b`. `ediabas_describe NVE_65`: 59 jobs, 21 runnable through the bridge, offline. The tool list is `bridge_health` and the six `ediabas_*` tools, with no `vm_*` |

Notes:
- Step 6 ran the built server over stdio from a scratch script, with `EDIABAS_BACKEND=native`,
  `DOTNET_ROOT`, and `XDG_CONFIG_HOME` pointing at a scratch copy of `ediabasd-1.json`. The
  production MCP registration was never changed, so nothing needed restoring.
- `ediabasd` prints `K\u002BDCAN` in its CLI JSON (System.Text.Json escapes `+`). The MCP side
  parses the JSON and shows `K+DCAN`. Cosmetic only.
- `describe` counts `NVE_65`'s gate-refused `STATUS_` reads as runnable (policy by name). Natively
  they fail as `frame_refused`, and they are in no native job list.
- The gate-refused `NVE_65 STATUS_BORDNETZSPANNUNG` is the only `voltageSources` entry in the
  worktree's `config.local.json`. A native `ediabas_vehicle_status` through the MCP server would
  try it and get a gate refusal. Trip BC's `car-compare` runs read `dev/m2/session-c.json`, not
  `voltageSources`, so the trip is unaffected.
  - Note (2026-11-30): gate-refused when written. `57` / `30 91 01 01` and `78` / `30 45 01` are
    on the allow-list (`policy/telegrams.json`) since 2026-11-24 (`25548a9`), so `NVE_65
    STATUS_BORDNETZSPANNUNG` and `IHKA60 STATUS_VERBRAUCHERREDUZIERUNG` pass the gate now.

---

## 2. Trip A: Phase 6, the VM only (done 2026-11-23)

Trip A was the VM bridge's Phase 6, run from Claude Desktop with the recording server, on
0.6.2 with policy version 4 (SHA-256 `5d0afef1659b…`). Sources, all on main: the feedback
response (`docs/superpowers/specs/2026-11-23-phase6-feedback-response.md`),
`docs/history/changes.md`, `skills/bimmer-bridge/references/ecu-map.md`, and the fixtures
`dev/fixtures/battery` and `dev/fixtures/nve-faults` (recording numbers below).

### Results

| | |
|---|---|
| Date, charger voltage | 2026-11-23; charger voltage not recorded |
| Ignition-on time | about 18 minutes, over the 10-minute target; mostly a Claude Desktop link drop of 3 minutes on mobile data (the agent was unaffected) |
| Modules `IDENT_FUNKTIONAL` showed answering | 43 named modules plus one set without a name (`0029`); the table is in ecu-map.md. Not answering: `MPM_60` (`IFH-0009`, `0016`) and `d_0012` (`IFH-0009`, `0018`). SINE (0x50) answers `FS_LESEN_FUNKTIONAL` only. The light module is `LM_AHL` (0x70), not `LM_60` |
| `IDENT_FUNKTIONAL` / `FS_LESEN_FUNKTIONAL` durations | 3,925 ms (44 sets) / 3,964 ms (45 sets, 24 codes in 15 modules; `VVT`, `VVT2` answer `ERROR_ECU_SERVICE_NOT_SUPPORTED`) |
| Other timings (agent `durationMs`) | `FS_LESEN`: `CAS` 18, `KGM_60` 31, `D_KBM` 126, `D_PGS` 163, `D_MOTOR` 670; `D_MOTOR` `IDENT` 253; vehicle status items 1–581; the 12-item battery batch 19,154 in all |
| Anything that failed | Ignition-on time (link drop). Three pinned `CAS` reads answered "not supported" (`ERROR_ECU_SUBFUNCTION_NOT_SUPPORTED__INVALID_FORMAT`); their approvals and `MPM_60`'s were removed afterwards. No bridge fault |

Group resolution at the car: `D_MOTOR` → `N62_TUE` (`0024`), `D_PGS` → `PGS_65_2`, `D_KBM` →
`KBM_60` (`0018`). `NVE_65` fault and info memory were empty (`0014`, `0020`).

### Session C's list

`dev/m2/session-c.json` holds Phase 6's reads that a native run can repeat, under the names
Phase 6 used: vehicle status's four fixed readings, the two functional jobs (60 s each),
`NVE_65` `FS_LESEN` and `IS_LESEN`, `D_MOTOR` `IDENT` and `FS_LESEN`, `FS_LESEN` on `D_PGS`,
`CAS`, `KGM_60` and `D_KBM`, the battery reads the gate screen passed (below), `KOMB60`
`STATUS_KLEMMENSPANNUNG`, and `CAS` `C_FA_LESEN` (not run in Phase 6; its reply holds the VIN).
Left out: `NVE_65` `STATUS_BORDNETZSPANNUNG` and `IHKA60` `STATUS_VERBRAUCHERREDUZIERUNG`
(gate-refused natively), and the modules that did not answer.

Note (2026-11-30): gate-refused when written. `57` / `30 91 01 01` and `78` / `30 45 01` are on
the allow-list since 2026-11-24 (`25548a9`), so both pass the gate now. Session C's list was not
changed.

### Gate screen of the answering modules (plan task 7b, 2026-11-24, no device)

`dev/gate-screen` (new) ran every policy-allowed (by name), argument-free job of the 43 SGBDs
that answered `IDENT_FUNKTIONAL`, plus `E60` (its two functional jobs without their optional
arguments), `UTILITY`, `TMODE` and the groups `D_MOTOR`, `D_PGS`, `D_KBM`, through EdiabasLib
and `KlineInterface` into an empty libkline replay, as M1's probe did. It reproduces M1 on
`NVE_65` and `CAS` exactly (4 and 3 refused, same services). Policy version 4. Raw report:
`~/m2/gate-screen.json`; the refused pairs: `dev/m2/gate-refused.json`, which the job-list
test now checks every list against.

**Outcome:** 930 jobs run; the gate let 618 first telegrams through, refused **264**, and 48
sent nothing. Every refusal is a policy-allowed `STATUS_` job: 232 × 0x30 (210 of them with
the byte after the local identifier 01, "report current state"), 25 × 0x31, 5 × 0x33, one
0x2E and one 0x3B.

| SGBD | Allowed | With arguments | Run | Refused (service) | Note |
|---|---|---|---|---|---|
| `ACC2` | 20 | 4 | 16 | none |  |
| `ACSM60` | 23 | 3 | 20 | 5 × 0x30, 1 × 0x2E |  |
| `AFS_90` | 51 | 5 | 46 | 33 × 0x30, 1 × 0x33 |  |
| `AHM_E65` | 18 | 3 | 15 | 2 × 0x30 |  |
| `ALBV60B` | 20 | 3 | 17 | 5 × 0x31 |  |
| `ALBV60F` | 20 | 3 | 17 | 5 × 0x31 |  |
| `AMP_60` | 19 | 3 | 16 | 1 × 0x30 |  |
| `ANT_60` | 30 | 3 | 27 | 10 × 0x30 |  |
| `ASK_60` | 20 | 3 | 17 | 4 × 0x31 |  |
| `BFS_PLX` | 35 | 3 | 32 | 20 × 0x30 |  |
| `CAS` | 63 | 11 | 52 | 1 × 0x30, 2 × 0x31 |  |
| `CCC_60` | 30 | 4 | 26 | 1 × 0x31 |  |
| `CCCA60` | 37 | 3 | 34 | none |  |
| `CCCG60` | 42 | 4 | 38 | none |  |
| `CDC_E65` | 17 | 3 | 14 | none |  |
| `CID_60` | 18 | 2 | 16 | 5 × 0x30 |  |
| `DWA_E65` | 20 | 3 | 17 | 3 × 0x30 |  |
| `DXC8_P` | 25 | 2 | 23 | none |  |
| `EHC_E65` | 16 | 4 | 12 | 1 × 0x30 |  |
| `FAS_PLX` | 35 | 3 | 32 | 20 × 0x30 |  |
| `FLA_65` | 18 | 3 | 15 | 1 × 0x3B |  |
| `GS19B` | 114 | 4 | — | — | INITIALISIERUNG sends first (let through); jobs not screened past it |
| `HKL_65_2` | 31 | 3 | 28 | 16 × 0x30 |  |
| `HUD_60` | 26 | 3 | 23 | 6 × 0x30 |  |
| `IHKA60` | 33 | 2 | 31 | 17 × 0x30 |  |
| `KBM_60` | 24 | 3 | 21 | 3 × 0x30, 2 × 0x31 |  |
| `KGM_60` | 33 | 4 | 29 | 14 × 0x30 |  |
| `KOMB60` | 37 | 3 | 34 | none |  |
| `LM_AHL` | 43 | 9 | 34 | 16 × 0x30 |  |
| `N62_TUE` | 85 | 2 | — | — | INITIALISIERUNG sends first (let through); jobs not screened past it |
| `NVC_65` | 24 | 4 | 20 | 1 × 0x30 |  |
| `NVE_65` | 22 | 4 | 18 | 2 × 0x30, 2 × 0x31 |  |
| `PDC_65_2` | 22 | 2 | 20 | 8 × 0x30 |  |
| `PGS_65_2` | 59 | 13 | 46 | 32 × 0x30, 1 × 0x31 |  |
| `RLS_E65` | 19 | 2 | — | — | INITIALISIERUNG sends first (let through); jobs not screened past it |
| `SD_KWP` | 22 | 6 | 16 | 3 × 0x31 |  |
| `SZL_60` | 20 | 3 | — | — | INITIALISIERUNG sends first (let through); jobs not screened past it |
| `SZM_60` | 21 | 2 | 19 | 5 × 0x30 |  |
| `TELE60_2` | 20 | 3 | 17 | none |  |
| `VID_65_2` | 34 | 5 | 29 | 4 × 0x30, 4 × 0x33 |  |
| `VVT_B1_0` | 9 | 1 | 8 | none |  |
| `VVT_B2_0` | 9 | 1 | 8 | none |  |
| `ZBEH60` | 22 | 4 | 18 | 7 × 0x30 |  |
| `E60` | 3 | 0 | 3 | none |  |
| `UTILITY` | 3 | 0 | 3 | none |  |
| `TMODE` | 5 | 0 | 5 | none |  |
| `D_MOTOR` | — | — | — | — | group: identification let through; jobs on its variant |
| `D_PGS` | — | — | — | — | group: identification let through; jobs on its variant |
| `D_KBM` | — | — | — | — | group: identification let through; jobs on its variant |

**Session C's reads all pass:** `FS_LESEN` (0x18) on `NVE_65`, `CAS`, `KGM_60`, `KBM_60`,
`PGS_65_2`; `NVE_65` `IS_LESEN` and `CAS` `C_FA_LESEN` (0x22); `E60` `IDENT_FUNKTIONAL` (0x1A)
and `FS_LESEN_FUNKTIONAL` (0x18), both functionally addressed (`C2 EF F1 …`); vehicle status
sends nothing (`UTILITY`, `TMODE` are interface jobs). The groups' identification telegrams
pass. **Not screened past INITIALISIERUNG** (it sends `1A 80` first, which passes): `N62_TUE`,
`GS19B`, `RLS_E65`, `SZL_60`; so `D_MOTOR` `IDENT` and `FS_LESEN` stay in session C as Phase 6
ran them, and a refusal at the car would fail them safely (`[frame_refused]`).

**Phase 6's battery reads:** `KGM_60` history blocks 1–3, `CAS` `STATUS_WUP` and
`STATUS_PA_WUP`, `KOMB60` `STATUS_KL30_H_ZAEHLER` pass and are added to session C;
`IHKA60` `STATUS_VERBRAUCHERREDUZIERUNG` is refused (0x30) and stays out. `KOMB60`
`STATUS_KLEMMENSPANNUNG` (main's planned first voltage source) passes, so it is a voltage source
the native backend can use, unlike `NVE_65` `STATUS_BORDNETZSPANNUNG`; it is added to session C
to compare it against the VM.

Note (2026-11-30): refused when written. `57` / `30 91 01 01` and `78` / `30 45 01` are on the
allow-list since 2026-11-24 (`25548a9`), so `IHKA60` `STATUS_VERBRAUCHERREDUZIERUNG` and `NVE_65`
`STATUS_BORDNETZSPANNUNG` pass the gate now. Session C's list was not changed.

**Found for the VM backend (no frame gate there):** two `STATUS_` jobs that policy version 4
allows and the description screen passes send **write** services. `ACSM60` (airbag)
`STATUS_ROC`, described "KWP2000: $22 ReadDataByCommonIdentifier", sends
`85 01 F1 2E 99 02 FF FF` (0x2E WriteDataByCommonIdentifier). `FLA_65` `STATUS_SENSORPARAMETER`,
"Auslesen diverser Imager-parameter", sends `83 5F F1 3B FA 01` (0x3B
WriteDataByLocalIdentifier). Neither has been run on the car. Natively the gate refuses both.
Whether to deny them in the policy is Ryan's call (main's policy); this branch does not change
the policy.

---|---|---|---|
| | | | |

## 3. Trip BC: `NVE_65 IDENT` with telegrams and echo timing, then session C (Ryan at the car)

One ignition-on session (Ryan, 2026-11-24). The VM runs B, then C. The cable moves once. Then
`ediabasd` runs B at 1 ms, B at 16 ms, then C. By Phase 6's timings each side takes under a
minute. Every command is in `~/m2/trip.sh`, one per step. A stop therefore always falls at a
job boundary, and Ryan can run the commands directly if Claude's link drops.

### Before

- [x] Plan tasks 5b (main merged), 6 (desk rehearsal) and 7b (gate screen) are done, and
      `dev/m2/session-c.json` holds only reads the screen passed.
- [x] In the VM, with Ryan's OK for this change: back up `C:\EDIABAS\Bin\EDIABAS.INI` and set
      `IfhTrace = 3` (as M0, section 4). Note the backup's SHA-256.
      Done 2026-11-24 by Ryan with `~/m2/ini-trace-on.ps1`, run over the dev shell. The backup
      `EDIABAS.INI.m2backup` is the original, SHA-256 `27CB98B3…F7AC1` (the same as M0's). The INI
      with `IfhTrace = 3` is SHA-256 `1F41E552…535E84E3`, the same 26,255 bytes, with one byte
      changed (offset 462, `0` → `3`).
- [x] Three configs, each with `ecuPath`:
      - `~/m2/ediabasd-1.json`: `recordDir` `~/m2/b/`, `latencyMs` 1.
      - `~/m2/ediabasd-16.json`: `recordDir` `~/m2/b/`, `latencyMs` 16.
      - `~/m2/ediabasd-c.json`: `recordDir` `~/m2/c/`, `latencyMs` 1.
- [x] `mac-mcp` built; `ediabasd` Release built. `trip.sh` runs each step under `caffeinate -i`;
      the Mac stays on power.
- [x] `~/m2/trip.sh` written; its `check` step passes. Ryan still has to read it through.
- [x] The VM side through the gate (plan amendment 10): session C's 22 reads ran at the desk
      on 2026-11-29, through the bridge's MCP tools (not `car-compare.ts`; session B's
      `NVE_65 IDENT` was not in the run), with `GATE:OBD`, `XGate.ini` `Mode=enforce` and the
      agent's check `enforce`, cable in the VM and no car. Nothing was refused or latched (main's
      `gate/README.md`, "Desk dry run"). `trip.sh check-ini` passes.
- [x] Agent 0.7.1 in the VM (2026-11-29). A second desk run through `car-compare.ts --side vm`
      latched agent 0.7.0 at session C's read 11 on a trace rename (plan amendment 10); 0.7.1
      reads across it. Then, cable in the VM and no car, session C eight times on 0.7.1: each
      run 4 OK (`UTILITY`, `TMODE`) and 18 IFH-0003, no `telegram_*`, about 66.7 KB of trace per
      run. `IFH.trc` was renamed to `ifhold.trc` inside a request in run 8 (13:34:49, agent log
      "was started again during the request"), and `XGate.log` rolled to `XGate.log.1`: no
      finding, no gate refusal. `trip.sh check` then passed ("ready").
- [x] After that, 13:43:05: an `ediabas_describe` of `N62_TUE` from another Claude session, no
      car. Loading the SGBD sent a fallback `B8 12 F1 02 1A 80` with no concept; the gate refused
      it (not sent) and the agent latched (`no_concept`). Restart the agent before the trip, and
      describe nothing with the car absent (`docs/at-the-car.md`).
      Cleared: on 2026-12-01 the agent (0.11.0) has run since 12:46 UTC with `latch none`, and
      `trip.sh check` at 22:37 says "ready".

### Checklist before trip BC (added 2026-11-30)

The native engine changed after the parity review (2026-11-30): the frame gate is rule v2, a
refusal latches until the owner clears it, and the engine refuses a cable another process
holds ([safety.md, "Native engine"](../safety.md#native-engine)). Before the trip, with the cable
on the Mac and not in the car:

- [x] `ediabasd` and `mac-mcp` rebuilt from this checkout after the parity fixes.
      Desk, 2026-12-01, `38ef012`, cable on the Mac: both Release
      builds, no warnings.
      Again after the merge of main 0.14.0 (policy v7): desk, 2026-12-04, `873e887`: the Zig
      engine, the .NET Release build (no warnings) and the Mac server.
- [x] `bridge_health` on the native backend shows no line starting `WARNING`, and its gate line
      reads `Frame gate: rule v2, list <12 hex>; Mac list <the same 12 hex>.` In particular no
      `WARNING: LATCHED …` and no `WARNING: <name> (pid N) has the cable open. Close it before a
      session.`
      Desk, 2026-12-01, `38ef012`, cable on the Mac: no `WARNING`
      line; `Frame gate: rule v2, list 5582f713aa89; Mac list 5582f713aa89.` (the VM agent's rule
      sha256 too); policy 6 `6230bf2cddf9` on both sides. The same from Claude Desktop on the
      native backend (23:26).
      Again 2026-12-04, `873e887`, cable on the Mac, the Mac server started over stdio with
      `EDIABAS_BACKEND=native`: no `WARNING` line; `Frame gate: rule v2, list 5582f713aa89; Mac list
      5582f713aa89.`; policy 7 `5af134c63915` on both sides; 17 tools, no `vm_*`. Claude Desktop
      runs the main checkout on the VM backend, so its run was not repeated.
- [x] Nothing else has the cable open: no terminal (`screen`, `cu`), no `kline` run, the cable
      unticked in UTM. `$EDIABASD health --config ~/m2/ediabasd-1.json` shows `cable.state`
      `free`, `cable.holders` `[]`, `gate.matches` `true` and `latch` `null`. The holder list
      sees only Ryan's own processes; the lock file and the exclusive open cover the rest.
      Desk, 2026-12-01, `38ef012`, cable on the Mac: with each of
      the three configs `free` on `/dev/cu.usbserial-A50285BI`, holders `[]`, `gate.matches`
      `true`, `latch` `null`, exit 0.
      Again 2026-12-04, `873e887`: the same with each config (`free`, holders `[]`, policy 7,
      `gate.matches` `true`, `latch` `null`, exit 0); `lsof` shows nothing on either node.
- [x] `recordDir` is set in each of the three configs, under `~/m2/` (`~/m2/b/`, `~/m2/c/`), and
      the folders exist: libkline creates the recording file, not its folder.
      Desk, 2026-12-01, `38ef012`, cable on the Mac: set; both
      folders exist and are empty.
      Again 2026-12-04: both folders exist and are empty; no `~/m2/*.jsonl` yet.
- [x] The state directory (`~/.local/state/bimmer-bridge`, or `$XDG_STATE_HOME/bimmer-bridge`)
      is owner-only. A new one is created 0700 with 0600 files; the folder and `audit.log` from
      an older build keep their mode: `chmod 700` the folder and `chmod 600` the files in it.
      Desk, 2026-12-01, `38ef012`, cable on the Mac: it was 0755
      with `audit.log` 0644 (from 2026-11-23); now 0700 and 0600.
      Again 2026-12-04: 0700 and 0600, no latch file.
- [x] Any `reviewedJobs` change in the three configs is saved with the whole file valid: the
      engine applies a change (a removal too) at the next request only when the file validates.
      `$EDIABASD health --config <file>` exits 0 and its `approvals` shows the list.
      Desk, 2026-12-01, `38ef012`, cable on the Mac: no config has
      `reviewedJobs`; each health exits 0 with `approvals` empty and `approvalsProblem` `null`.
      Again 2026-12-04: still no `reviewedJobs`; `approvals` empty, `approvalsProblem` `null`.
- [ ] After any `frame_refused` (`[frame_refused]` through the MCP server), the session ends: the
      ignition goes off, and no further step runs. The latch stays until the recording has been
      read at the desk. Only then the owner runs `ediabasd unlatch`, with `XDG_STATE_HOME` and
      `HOME` as the run that latched had them (they choose the state directory; `--config` does
      not). `bridge_health` prints the command with the server's `ediabasd` and `--config`, not
      its environment ("Every job is refused until the owner runs "…" in a terminal."). If unlatch
      prints `not latched (<path>)`, it looked at another directory and the latch stays: compare
      the path with the latch file `bridge_health` names ("The latch file is …").
- [x] (Added 2026-12-01.) Desk check of the holder lookup's sibling node: with
      `screen /dev/tty.usbserial-…` open in a terminal (the `tty.` node), `bridge_health` on the
      native backend, whose port is the `cu.` node, shows `WARNING: screen (pid N) has the cable
      open. Close it before a session.` Then close `screen`.
      Desk, 2026-12-01, `38ef012`, cable on the Mac: `screen -dmS`
      on `/dev/tty.usbserial-A50285BI` (lsof: `screen` pid 5028 on the `tty.` node); `bridge_health`
      showed `WARNING: screen (pid 5028) has the cable open. Close it before a session.` and
      `ediabasd health` listed the holder. After closing `screen`, holders `[]`.
- [x] (Added 2026-12-01.) After quitting Claude Desktop, `pgrep ediabasd` finds nothing: the
      engine stops with the server.
      Desk, 2026-12-01: Claude Desktop's entry pointed at this worktree with
      `EDIABAS_BACKEND=native` (and `ediabasdConfig`, `dotnetRoot` in `config.local.json`).
      `bridge_health` from Desktop at 23:26:12 ran `ediabasd` (audit line `stdio health`); after
      Cmd+Q (servers shut down 23:28:00) neither `ediabasd` nor the server is running.
      2026-12-04: not repeated in Desktop (see above); after the stdio client closed the
      server, `pgrep ediabasd` found nothing.
- [ ] (Added 2026-12-01.) To watch in the recording after the trip: a job on `N62_TUE` with no
      module answering sends nothing without a declared concept.

- [x] (Added 2026-12-04, after policy v7.) `dev/m2/session-b.json` and `session-c.json` against
      the Mac's policy v7 and the pre-flight, offline on the SGBD copy: all 21 jobs allowed, none
      `would_latch`; 7 `clear` (the three KGM_60 history blocks, CAS `STATUS_WUP` and
      `STATUS_PA_WUP`, KOMB60 `STATUS_KL30_H_ZAEHLER` and `STATUS_KLEMMENSPANNUNG`); `not_checked`
      for the reads whose bytes are set at run time (`IDENT`, `FS_LESEN`, `IS_LESEN`,
      `C_FA_LESEN`) and the group files with no stored variant (`D_MOTOR`, `D_PGS`, `D_KBM`); the
      four `UTILITY`/`TMODE` jobs read the cable and have no SGBD code.
- [x] (2026-12-04.) The holder lookup's sibling-node check was not repeated: neither libkline nor
      the engine's holder lookup changed in the merge.

- [x] (2026-12-04.) No ssh into the VM during the trip: sshd stays off at the car
      ([at-the-car.md](../at-the-car.md)). `trip.sh` copies `IFH.trc` and `ifhold.trc` with
      `~/m2/fetch-trace.mjs` through the agent's `/logs/read` (64 KB ranges; a copy whose size is
      not the file's is not kept): desk test 206822 and 524189 bytes, the sizes the VM lists, ASCII
      with CRLF kept. `vm-state.mjs` (the `check` and `check-ini` steps) is not ready while a remote
      shell runs or the agent cannot check for one. The `EDIABAS.INI` checksum is no longer
      checked. `trip.sh check` at the desk: VM agent ready.

`~/m2/trip.sh <step>` runs the steps one at a time, in this order:
`check`, `vm-b`, `trace-b`, `vm-c`, `vm-idle`, `free`, `nat-b1`, `nat-b16`, `nat-c`, then, with
the ignition off, `trace-bc` and `check-ini`. Each step appends to `~/m2/trip.log` and refuses
to run if its output already exists. Two changes from the plan:
- `trace-b` copies `IFH.trc` to `~/m2/b-ifh.trc` straight after the VM's B. `TraceSize` is 1024
  and loading `NVE_65` alone traced 47 KB in M0, so C's functional jobs could wrap the trace
  and lose B's telegrams before the copy after the trip.
- `vm-idle` (`~/m2/vm-idle.mjs`) polls the agent's `/health` until EDIABAS is released, so
  amendment 5's wait does not depend on Claude's link.
- `check-ini` (2026-11-29) replaces `restore-ini`: it only checks that `EDIABAS.INI` still has
  `IfhTrace = 3` and is the 2026-11-24 trace-on file, because the agent's telegram check
  refuses everything below 3 (plan amendment 9). The same day `nat-b1` and `nat-c` were fixed
  to call the script's `cc` (they called `cmp`, which would have failed at the car).
- Also 2026-11-29: `check` fails unless the agent shows a `GATE:` interface, `requireGate`, the
  check enforcing and no latch (`~/m2/vm-state.mjs`); `trace-b` and `trace-bc` also copy
  `ifhold.trc` (`b-ifh-old.trc`, `bc-ifh-old.trc`), since session C can cross the rename.

### Steps (Ryan's go)

1. **VM side:** cable ticked for the VM, charger on and its voltage noted. Ignition on; note
   the time. Then run:
   `node dev/car-compare.ts run --side vm --jobs dev/m2/session-b.json --out ~/m2/b-vm.jsonl`, then
   `node dev/car-compare.ts run --side vm --jobs dev/m2/session-c.json --out ~/m2/c-vm.jsonl`.
2. **Move the cable:**
   - Wait until `vm_health` shows EDIABAS not loaded (about 20 s after the last VM read).
   - Untick the cable in UTM.
   - Check that `$EDIABASD health --config ~/m2/ediabasd-1.json` says `free`.
3. **Native side:**
   `node dev/car-compare.ts run --side native --ediabasd-config ~/m2/ediabasd-1.json --jobs dev/m2/session-b.json --out ~/m2/b-native-1.jsonl`,
   the same with `ediabasd-16.json` and `b-native-16.jsonl`, then
   `node dev/car-compare.ts run --side native --ediabasd-config ~/m2/ediabasd-c.json --jobs dev/m2/session-c.json --out ~/m2/c-native.jsonl`.
   **Ignition off.** Note the total time.
4. If the 10 minutes run out: stop at a job boundary, switch the ignition off, and note the
   last job each side completed. The rest goes to another trip.

### Afterwards (ignition off)

- [ ] Copy `C:\EDIABAS\TRACE\ifh.trc` to `~/m2/bc-ifh.trc` (`trip.sh trace-bc`, through the agent's
      read-only log access since 2026-12-04, not the dev shell).
- [ ] `~/m2/trip.sh check-ini`: the agent still ready (telegram check enforcing, no latch, no sshd).
      Since 2026-12-04 it cannot read `EDIABAS.INI` (outside the bridge's log folders); the agent
      refuses every request with `IfhTrace` below 3 (plan amendment 9). Do not restore the backup.
- [ ] Unplug the cable from the car, then take the charger off.

### Compare (desk)

- **Session B:**
  - `node dev/car-compare.ts compare ~/m2/b-vm.jsonl ~/m2/b-native-1.jsonl`, and the same for
    `-16`.
  - `node dev/telegrams.ts compare ~/m2/b-ifh.trc <the latency-1 recording>` (or `bc-ifh.trc`
    if `trace-b` could not copy). `bc-ifh.trc` also holds session C, so with it expect B's
    exchanges to match and then "the native side ended".
  - `node dev/telegrams.ts timing ~/m2/b/*.jsonl`.
- **Session C:**
  - `node dev/car-compare.ts compare ~/m2/c-vm.jsonl ~/m2/c-native.jsonl` (it counts IFH-0003
    per side).
  - `node dev/telegrams.ts timing ~/m2/c/*.jsonl` for short reads.

### Results: the trip

| | |
|---|---|
| Date, charger voltage, ignition-on time | 2026-12-04; 12.07 V with the charger on, so the charger was probably not charging; ignition on about 20:03:57, off about 20:09:28 (5.5 min) |
| Completed: all, or the last job on each side | All steps ran once, in order, with no retries: check, vm-b, trace-b, vm-c, vm-idle (EDIABAS released after about 70 s, not 20 s), free, nat-b1, nat-b16, nat-c, trace-bc, check-ini. Ryan typed each step in Terminal; Claude Code read the outputs (Desktop has no shell). |
| `EDIABAS.INI` checked (`check-ini`): `IfhTrace` 3, SHA-256 unchanged | Agent 0.14.0 ready: `GATE:OBD`, telegram check enforcing, latch none. Since 2026-12-04 the INI is not read; the agent enforces `IfhTrace` itself. |
| `XGate.log` for the trip: any `REFUSED`, `LATCHED` or new `fkt=` | Read 2026-12-04 (whole file, 513 KB): every call `verdict=allow fwd=yes`, nothing refused or latched. The trip's VM reads end at 20:05:00 (`vm-c`). **Not the trip:** at 20:12:38–20:13:03 Ryan ran his own diagnostic reads through the bridge from Claude Code (NVE `30 91 01 01`, DME, gateway, `22 40 2x` battery reads), all allowed. |

### Results: session B

| | |
|---|---|
| Results, native (1 ms) against VM | **native_error**: `IFH-0003` (see "The 1 ms IDENT" below). The ECU's reply did reach the Mac, complete and with the right checksum. |
| Results, native (16 ms) against VM | **match** |
| Telegrams: matched, first divergence | Request `82 57 F1 1A 80` and the 35-byte reply `9F F1 57 5A 80 … 39 26` are byte for byte the same in the VM's trace (`b-ifh.trc` line 5351) and in both native recordings. Since 2026-12-04 `telegrams.ts compare` finds the trip's place in `IFH.trc` (it holds earlier sessions): "Starting at trace exchange 121 … All 1 exchanges match". |

| Recording | Latency | Echoes | Echo ms min/median/max | Replies | Reply ms min/median/max | Short reads |
|---|---|---|---|---|---|---|
| `kline-20261204T200736Z-56721` | 1ms | 1 | 255.6 / 255.6 / 255.6 | 1 | (arrived with the echo) | 1 (EdiabasLib's drain) |
| `kline-20261204T200820Z-56858` | 16ms | 1 | 9.8 / 9.8 / 9.8 | 1 | 31.9 / 31.9 / 31.9 | 0 |

The VM's reply time for the same IDENT was 32 ms (trace timestamps 46 → 78), the same as native at 16 ms.

**The 1 ms IDENT (`nat-b1`).** This was the first open of the cable on the Mac after it was unticked from the VM. libkline sent the request at 19.8 ms. EdiabasLib then asked for the 6-byte echo with its fixed 100 ms `EchoTimeout` (`TransKwp2000`, EdInterfaceObd.cs:4140), and no byte came. It drained (`ReceiveData(…, receiveData.Length, …)`, which always ends in a timeout), got the echo and the whole reply together in one read (41 bytes), and returned `IFH-0003` ("No echo received"). Every other 1 ms exchange on this trip, 35 of them in session C, had its echo in 1.0–9.3 ms (median about 1.3 ms). So the bytes reached the Mac about 250 ms late, once, on the first exchange after the cable moved. Neither libkline's framing nor EdiabasLib's is at fault: libkline reads exactly the length asked for.

Not explained yet: why that first exchange was late. The recording cannot show when the echo receive started or gave up, because the recorder then wrote nothing for a receive that got no bytes. **Changed 2026-12-04 (Ryan: log as much as possible):** libkline now records every receive, including one that got nothing, with `want`, `timeout_ms`, `tel_end_ms` and `start_us`. `telegrams.ts timing` counts those separately as "empty receives". Hypothesis, to test on the next trip: the first exchange after the USB device is handed from the VM back to macOS (latency timer just set on a freshly attached device, or the cable's state left by the VM). Test: on the next trip, put a short read (`UTILITY STATUS_UBATT`, no telegram) and then one IDENT at 1 ms first, (zero-byte receives are now recorded).

If latency 1 is no faster than 16, M0's open risk 3 is real; the fallback is a longer
`ObdAddRecTimeout`, for M3.

---

## 4. Session C: fault memory, vehicle status and the whole-car reads (from trip BC)

`car-compare compare`: **match 16, both_error 1, differ 3**, out of 20. Native took 11 s, the VM 17 s.

**Telegrams:** `node dev/telegrams.ts compare ~/m2/bc-ifh.trc ~/m2/c/kline-*.jsonl` aligns at trace
exchange 122. All 35 requests are byte for byte the same, D_PGS's included: its SGBD tries
KWP2000* (0x010D, 9600 baud, XOR checksum) as well as BMW-FAST, on both sides. The replies differ in
two exchanges only, the two data changes below (KGM block 2, KOMB60 voltage).

| ECU | Job | Outcome | Difference, explained |
|---|---|---|---|
| `D_PGS` | `FS_LESEN` | both_error | `IFH-0009` (no response) on both sides, after about 3.8 s. Comfort access did not answer either engine: the module, not the bridge. Worth a look on its own. |
| `KGM_60` | `STATUS_HISTORIENSPEICHER_LESEN_BLOCK_2` | differ | Only the raw `_TEL_ANTWORT`, bytes 88–96 (end of the block); every decoded result matches. The gateway's history changed in the four minutes between the reads. |
| `KGM_60` | `STATUS_HISTORIENSPEICHER_LESEN_BLOCK_3` | differ | Same values, different case: the VM gives `STAT_WECKER_CAN_ID_HEX_*` as `0x03d5`, native as `0x03D5`. **An interpreter difference**: EdiabasLib formats this hex in upper case where EDIABAS uses lower case. Harmless to a reader, but anything that compares strings across backends (the fault history, `ediabas_changes`) must not count it as a change. For M3. |
| `KOMB60` | `STATUS_KLEMMENSPANNUNG` | differ | Live value: 12.021 V on the VM, 12.047 V native. |

| | VM | Native |
|---|---|---|
| IFH-0003 errors | 0 | 0 (session C); 1 in session B at 1 ms, above |
| Short reads | — | 0 in session C |

Live values such as voltages may differ between the two reads; fault entries and identities may
not.

---

## 5. Results against the spec's M2 list

| Item | Evidence | Status |
|---|---|---|
| 1. `IDENT` on `NVE_65`: results and telegrams match | Section 3: telegrams byte for byte; results match at 16 ms; the 1 ms run failed once on a late echo. Section 7 (trip D): not reproduced, three 1 ms IDENTs on time and matching | met |
| 2. Fault memory, vehicle status, whole-car reads match; IFH-0003 and short reads counted | Section 4: 16 match, 1 failed on both sides alike, 3 differ (live data, changed history, hex case); 0 IFH-0003 and 0 short reads at 1 ms | met |
| 3. Fast init | M0: no module uses 0x010C | dropped |
| 4. Linux repeat | M0, section 9 | dropped |

**Native is the default backend** (Ryan, 2026-12-04; [design](../superpowers/specs/2026-12-04-native-default-design.md)).
On 2026-11-23 the VM stayed the default because the strict gate refused reads natively that the VM
allowed (M1, section 2). That reason is gone: since 0.10 the VM runs `XGate32.dll`, and the native
frame gate (`kline/src/gate.zig`) is built from the same rule (`gate/src/rule.zig`) and list
(`policy/telegrams.json`), so both backends refuse exactly the same telegrams. The 264 refusals of
section 2 apply on the VM too; widening the rule (0x30 "report current state") is separate work
for both. `EDIABAS_BACKEND=vm` keeps the VM until M4.

---

## 6. For M3

- The M2 recordings, as replay fixtures (kept local unless scrubbed).
- The latency answer (section 3).
- The gate's real cost on this car is larger than M1's 24: 264 policy-allowed `STATUS_` reads
  on the 43 answering modules (section 2), 210 of them 0x30 with "report current state". A
  gate rule for 0x30 with that option (M1's suggestion) would recover most; it needs its own
  test cases, and the 0x30 option bytes are SGBD-specific, so each concept is checked first.
- `KOMB60` `STATUS_KLEMMENSPANNUNG` passes the gate: the native voltage source.
- Any telegram divergence found (sections 3 and 4): none in the telegrams. One result difference: EdiabasLib's upper-case hex (`STAT_WECKER_CAN_ID_HEX_*`, section 4).
- The late first echo at 1 ms (section 3): test the first exchange after the cable moves, with the fuller receive records.
- ~~`telegrams.ts compare` should start at the trip's part of `IFH.trc`~~ Done 2026-12-04: it aligns itself, takes one run's recordings together, and knows KWP2000*'s XOR checksum.

---

## 7. Trip D: the first exchange after the cable moves (planned 2026-12-04)

**Question.** In trip BC, the native engine's first IDENT at 1 ms (`nat-b1`) failed. Its echo
came about 255 ms after the send, past EdiabasLib's 100 ms `EchoTimeout`. That was the first
exchange after the cable moved from the VM to the Mac. The other 35 echoes at 1 ms took 1–9 ms
(section 3). Does the delay come back, and is it tied to the first port open after the move or
to the first telegram?

**What is new since trip BC.** Since `f7d9768`, libkline records every receive, including an
empty one, with `want`, `timeout_ms`, `tel_end_ms` and `start_us`. A late echo now shows when
EdiabasLib started waiting and when it gave up.

**One ignition-on session, about 4 minutes.** Every step is in `~/m2/trip-d.sh`; outputs go to
`~/m2/d/` (they hold the VIN and stay local). Ryan runs each step in Terminal; Claude reads the
output and advises.

| Step | What | Why |
|---|---|---|
| `check` | Build, configs, empty output folders, libkline with the new recorder, VM agent ready (no sshd) | |
| Ignition on | Cable ticked for the VM; charger on | |
| `vm-1` | VM: `NVE_65 IDENT` | The VM has just used the cable, as in trip BC |
| `vm-idle`, untick, `free` | EDIABAS released (wait up to 150 s; trip BC took 70 s), cable free on the Mac | |
| `nat-first` | Native `IDENT` at 1 ms: the first open after the move | Repeats `nat-b1` |
| `nat-second` | Native `IDENT` at 1 ms: the second open | Was the delay only the first time? |
| Tick for the VM, about 10 s, `vm-2` | VM: `NVE_65 IDENT` | Moves the cable back. If it fails, do not repeat it: the move is what matters |
| `vm-idle`, untick, `free` | As above | |
| `nat-warm` | Native `UTILITY STATUS_UBATT` (opens the port, sends no telegram), then `IDENT` at 1 ms, in one run | Is the delay about the first open, or the first telegram? |
| Ignition off | Note the time | |
| `trace-d`, `check-ini` | The VM's traces; the agent still ready | |

The rules are trip BC's: no retry after a refusal, a lost request or an error; stop at the next
step boundary after 10 minutes of ignition; after any `frame_refused`, ignition off and stop,
never `ediabasd unlatch` at the car.

**Reading the answer (desk).** `node dev/telegrams.ts timing ~/m2/d/*/*.jsonl` and the `recv`
lines of each recording:

| `nat-first` | `nat-second` | `nat-warm` IDENT | Reading |
|---|---|---|---|
| late | on time | on time | The first open after the move is slow: a port open with no telegram is a fix to try (M3) |
| late | on time | late | The first telegram after the move is slow, whatever opened the port: a longer first echo wait is the fix to try |
| on time | on time | on time | Not reproduced. Keep logging; the cause stays open |
| late | late | late | Not about the move: compare the `start_us` and `t_us` lines with trip BC |
| any other mix | | | Intermittent: one sample per case cannot tell. Note it and plan repeats |

One sample per case: a single on-time `nat-first` does not rule the delay out. If the 10 minutes
allow, nothing here is repeated; a repeat needs its own plan.

**Before the trip (desk).**
- [x] `telegrams.ts compare` starts at the trip's part of `IFH.trc` (2026-12-04).
- [x] Read trip BC's `XGate.log` (2026-12-04: clean; see section 3 for the after-trip reads at 20:12).
- [x] ~~Install `@modelcontextprotocol/sdk`~~ Not needed: the dev suite runs from `mac-mcp`
      (`npm run test:dev`), whose config maps the SDK; plain `npx vitest` at the root does not.
- [x] Charger: fine (Ryan, 2026-12-04); no need to note its voltage on trip D.
- [ ] Other diagnostics through the bridge wait until after `check-ini` (as on 2026-12-04, when they came after the trip).
- [ ] `~/m2/trip-d.sh check` passes on the day.

Not on this trip: `D_PGS` (no answer to `FS_LESEN` on either side). Look at it at the desk first
(`ediabas_list_ecus`, the fault history) before any read at the car.

### Results

| | |
|---|---|
| Date, charger voltage, ignition on/off | 2026-12-04; ignition on about 21:24:57, off about 21:31:28 (6.5 min). Every step ran once, in order; `vm-idle` took 74 s and 70 s. |
| `vm-1`, `vm-2` | Both `NVE_65 IDENT` ok (1513 ms, 627 ms). The VM picked the cable up at once after the re-tick. |
| `nat-first` echo ms, empty receives | 1.6 ms, 0 (reply 23.9 ms, IDENT ok in 381 ms) |
| `nat-second` echo ms, empty receives | 1.2 ms, 0 (reply 23.9 ms) |
| `nat-warm` IDENT echo ms, empty receives | 1.0 ms, 0 (reply 27.9 ms). `STATUS_UBATT` opened and closed the port with no other event, as planned. |
| Telegrams and results | All three native IDENTs match the VM's trace (`d-ifh.trc`, exchange 205) byte for byte; `car-compare` match against `vm-1` and `vm-2`. |
| `XGate.log`, `check-ini` | Only `vm-1` and `vm-2` in the VM (21:24:59, 21:28:54), every call allowed; agent ready, latch none. |
| Reading (table above) | **Not reproduced** (on time, on time, on time). Trip BC's 255 ms echo stays unexplained, a one-off. The full receive records stay on, so a repeat would show its own timeline. |

The recordings also show EdiabasLib's real echo wait: `timeout_ms` 120 for the echo (its 100 ms
`EchoTimeout` plus 20 ms added by the interface), 820 for the header (`ParTimeoutStd` 800 + 20)
and 30 between bytes (`ParTimeoutTelEnd` 10 + 20). Trip BC's echo, at about 255 ms, was late
against the real 120 ms too.

**M2 is complete:** `IDENT` and session C match the VM in results and telegrams (sections 3, 4,
7). Native is the default backend from 2026-12-04: both backends enforce one gate (section 5).
