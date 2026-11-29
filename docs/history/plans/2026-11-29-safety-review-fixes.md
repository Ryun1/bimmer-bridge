# Safety Review Fixes (0.10.0) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make "the bridge cannot write to the car" hold against the gaps the 2026-11-29 review found: an enforcing gate becomes something the agent proves rather than assumes, the gate and the rule lose their unverified allowances, and `vm_health` says so when any of it is not in place.

**Architecture:** Three layers change together. The telegram rule goes to version 2 in the shared policy files and both implementations (Zig in `gate/`, C# in the agent). `XGate32.dll` judges function 27, refuses the functions nobody has seen, and reports its mode, rule version and allow-list hash on every `CHECK` line. The agent turns `requireGate` into "a `GATE:` interface, `XGate.ini` at enforce, and a DLL that reports enforce with this agent's list", and the Mac prints warnings for every state short of that.

**Tech Stack:** Zig 0.16.0 (`gate/`), C# on .NET SDK 10.0.x per `global.json` (`vm-agent/`), TypeScript with vitest (`mac-mcp/`), shared JSON fixtures in `policy/`.

**Spec:** [docs/history/specs/2026-11-29-safety-review.md](../specs/2026-11-29-safety-review.md) (findings F1–F12 and the decisions).

## Global Constraints

- Never run an EDIABAS job, a BMW tool or anything that uses the cable over SSH or from a test. Claude runs no job that can reach a module; task 10's reads are the owner's, at the desk, with the cable not in a car.
- Nothing in this plan edits `C:\EDIABAS\BIN\EDIABAS.INI` or `obd.ini`, and the agent gains no write route, no `apiSetConfig`, and no new native export.
- `gate/` stays MIT: write from the facts in the spec (function numbers, the `MESSAGE` layout, concept numbers). Copy no EdiabasLib code (GPL-3.0).
- A policy or rule change without a case change is a bug: every rule change below lands with cases in `policy/telegram-cases.json`, which both the Zig and the C# suite run in full.
- Fail closed: every new check refuses when it cannot decide (file unreadable, line missing, value unknown).
- Version `0.10.0` in all five places `release.sh` compares: `VERSION`, `vm-agent/Directory.Build.props` `<Version>`, `mac-mcp/package.json`, and both version fields of `mac-mcp/package-lock.json`.
- Work on a branch `fix/safety-review` in its own git worktree (another session may be using the main checkout).
- The branch was cut from 0.8.0 and merged `main` at 0.9.1 on 2026-11-29 (after tasks 1–3). Line numbers in tasks 4–9 predate that merge: find each place by its content, and where 0.9.0 or 0.9.1 already made a change a task asks for (describe from the file in `at-the-car.md`, for one), check it and leave it.
- Test commands: `cd gate && zig build test`; `dotnet test vm-agent/EdiabasAgent.Tests`; `npm --prefix mac-mcp test`; `npm --prefix mac-mcp run test:dev`; `npm --prefix mac-mcp run typecheck`.

## Review Focus

1. **A real read is refused by the stricter rule or gate.** Every telegram the VM's gate has ever forwarded must stay allowed → task 1, step 1 (the desk corpus cases).
2. **The new agent meets the old DLL** (no `mode=` on its `CHECK` line): with `requireGate` the request must fail with `gate_not_enforcing` and latch, never pass → task 5, `Gate_CheckLineWithoutMode_IsAFinding`.
3. **The gate's log rotates during a request**, so its `CHECK` line is in `XGate.log.1`: the check must still find it → task 5, `Gate_CheckLineBeforeARotation_IsStillRead`.
4. **`XGate.ini` is missing, unreadable or 4 KB or more**: the gate enforces, and the agent must read it the same way (enforce), not refuse → task 5, the shared ini cases with `text: null`.
5. **A first install in `Mode=log` with `requireGate` on**: refused before EDIABAS is opened, with a message naming the file and the key, and no latch → task 5, `RequireGate_IniModeLog_RefusesBeforeEdiabas`.

---

### Task 0: Before the next session, if it comes before this ships (no code)

The owner's steps; each closes a finding by hand.

- [ ] **Step 1:** In the VM, as administrator: `Stop-Service sshd; Set-Service sshd -StartupType Disabled` (F1). Turn it back on after the session with `Set-Service sshd -StartupType Automatic; Start-Service sshd`.
- [ ] **Step 2:** Close every Claude Code session working in this repo for the duration (one deployed 0.8.0 to the VM mid-review on 2026-11-29).
- [ ] **Step 3:** Quit and reopen Claude Desktop; `vm_health` must show the same version on both sides and no WARNING.
- [ ] **Step 4:** `vm_logs_read` on `C:\EDIABAS\TRACE\XGate.log` with `grep` `LOAD`: the last line must say `mode=enforce` (F2).
- [ ] **Step 5:** Run the session's reads at the desk on the deployed version (the checklist's rehearsal); `XGate.log` gains no `REFUSED` line other than a `no_concept` `B8 …` fallback.
- [ ] **Step 6:** Do not call `NVE_65` `STATUS_PAIRING` (F11).

---

### Task 1: Telegram rule version 2

**Files:**
- Modify: `policy/telegrams.json` (`"version": 2`)
- Modify: `policy/telegram-cases.json`, `policy/telegrams-parse-cases.json`
- Modify: `gate/src/rule.zig`, `gate/src/allowlist_json.zig` (the version check at `:61` and its inline tests), `gate/src/policy.zig:26`, `gate/tools/gen_allowlist.zig:12`
- Modify: `vm-agent/EdiabasAgent.Core/TelegramRule.cs` (`SupportedVersion`, `Evaluate`, `TryData`)
- Modify: `docs/api.md` "Telegram rule" (steps 1 and 7; "version 2")
- Test: `gate/src/rule.zig` (inline), `gate/src/cases_test.zig` and `vm-agent/EdiabasAgent.Tests/TelegramRuleTests.cs` (both already run every case)

**Interfaces:**
- Produces (Zig, `rule.zig`): `pub fn conceptRefusal(concept: ?u16) ?Refusal` — `null` for `0x010F`, `0x010D`, `0x0110`; `.no_concept` for `null`; `.ds2` for `0x0006`; `.unknown_concept` for anything else, `0x010C` included. `check` calls it for step 1.
- Produces: `policy.version == 2` (Zig), `TelegramRule.SupportedVersion == 2` (C#).

- [ ] **Step 1: Add the failing cases to `policy/telegram-cases.json`**

Change the existing `010C` case (`82 12 F1 1A 80`, "KWP2000 BMW uses BMW-FAST framing") to `"allowed": false, "reason": "unknown_concept"`, note: `KWP2000 BMW: the interface sends a start-communication and a tester-present telegram from its parameter block, which no check sees; refused in version 2`. Add:

```json
{ "concept": "010F", "frame": "95 12 F1 12 2E 10 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 5A 00", "allowed": false, "reason": "ambiguous", "note": "BMW-FAST reads $12 (21 bytes); the first 23 bytes are a whole KWP2000* $2E write, and one pad byte must not hide it" },
{ "concept": "010D", "frame": "83 12 F1 14 22 FF FF 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00", "allowed": false, "reason": "ambiguous", "note": "KWP2000* reads $22 (20 bytes); the first 6 bytes are a whole BMW-FAST $14 clear" },
{ "concept": "010F", "frame": "95 12 F1 12 22 10 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 5A 00", "allowed": true, "reason": null, "note": "both readings are reads" }
```

Then the desk corpus: for each of these, add an `"allowed": true` case if the file has none with the same concept and frame (note: `forwarded by the gate at the desk, 2026-11-25/29`). Under `010F`: `82 12 F1 1A 80`, `84 57 F1 18 02 FF FF`, `83 57 F1 22 20 00`, `83 00 F1 22 EF E0`, `82 60 F1 21 0D`, `83 40 F1 22 10 10`, `83 40 F1 22 3F 00`, `82 40 F1 21 5F`, `C2 EF F1 1A 80`, `C4 EF F1 18 02 FF FF`, `84 57 F1 30 91 01 01`. Under `010D`: `B8 12 F1 02 1A 80`, `B8 27 F1 02 1A 80`. Under `0110`: `82 12 F1 1A 80`.

Then the car corpus (note: `forwarded by the gate at the car, 2026-11-29`; all `010F`): `84 12 F1 18 02 FF FF`, `84 27 F1 18 02 FF FF`, `84 00 F1 18 02 FF FF`, `84 60 F1 18 02 FF FF`, `84 21 F1 18 02 FF FF`, `84 64 F1 18 02 FF FF`; `83 12 F1 17 2E F4`, `83 12 F1 17 2D ED`, `83 27 F1 17 A0 B7`, `83 27 F1 17 A0 C7`, `83 27 F1 17 A0 97`, `83 00 F1 17 93 CC`, `83 00 F1 17 93 B2`, `83 60 F1 17 A3 C7`, `83 60 F1 17 A5 59`, `83 60 F1 17 A5 57`, `83 60 F1 17 93 17`, `83 21 F1 17 5D 14`, `83 64 F1 17 9E 3A`; `83 12 F1 22 40 22`, `83 12 F1 22 40 23`, `83 12 F1 22 40 2B`. (`82 12 F1 1A 80` and `84 57 F1 30 91 01 01` are already in the desk list.) The functional `C2 EF …` / `C4 EF …` cases stay, but since 0.9.1 the policy refuses `IDENT_FUNKTIONAL` and `FS_LESEN_FUNKTIONAL`: after `C4 EF F1 18 02 FF FF`, EDIABAS sends an empty telegram (len=0) to collect the next reply, and rule v1 refuses that as `malformed` (at the car, 2026-11-29 15:44:35). Rule v2 keeps refusing it; re-allowing those jobs is a separate decision.

- [ ] **Step 2: Move the parse cases to version 2**

In `policy/telegrams-parse-cases.json`: every valid text gets `"version": 2`; the case named "version 2" becomes "version 1" with `"version": 1` and stays `"valid": false`; add "version 3", `"valid": false`.

- [ ] **Step 3: Run both suites and see them fail**

Run: `cd gate && zig build test` and `dotnet test vm-agent/EdiabasAgent.Tests --filter "FullyQualifiedName~TelegramRule"`
Expected: FAIL — the two `ambiguous` cases and the `010C` case come back allowed, and the version 2 texts are refused. (Checked on 2026-11-29 with a model of both rule versions against all 58 existing cases: version 2 changes the verdict of the `010C` case only, and the three new frames are allowed, allowed, allowed under version 1 and `ambiguous`, `ambiguous`, allowed under version 2.)

- [ ] **Step 4: Implement version 2 in `gate/src/rule.zig`**

`conceptRefusal` as above. `frameData(frame, framing, fit: Fit) ?[]const u8` with `const Fit = enum { exact, prefix }`: `.exact` keeps today's test (`rest == len or rest == len + 1`); `.prefix` accepts `rest >= len`. `check` reads the concept's framing with `.exact` and the other framing with `.prefix`. Add an inline test `"conceptRefusal"` with one assertion per row of the Interfaces line, and update `"a frame both framings can read…"` for the two new frames. Change the version checks (`allowlist_json.zig:61`, `policy.zig:26`, their messages and inline tests) from 1 to 2.

- [ ] **Step 5: Implement version 2 in `TelegramRule.cs`**

`SupportedVersion = 2`. In `Evaluate` step 1, `ConceptKwp2000Bmw` falls to `ReasonUnknownConcept`. `TryData(ReadOnlySpan<byte> frame, bool fastFraming, bool prefix, out ReadOnlySpan<byte> data)`: with `prefix`, `frame.Length >= end` replaces the exact-fit test; step 7 passes `prefix: true`, step 2 `prefix: false`.

- [ ] **Step 6: Set `"version": 2` in `policy/telegrams.json` and rewrite `docs/api.md` steps 1 and 7**

Step 1: `0x010C` moves from the BMW-FAST framing list to "refused (`unknown_concept`): the interface sends telegrams of its own under it". Step 7: "…read once more with the other framing. If the frame is at least as long as that reading's header and data (it need not end there) and steps 3–6 would refuse it, the frame is refused (`ambiguous`)." Replace "version 1" with "version 2" in that section and in `policy/README.md`.

- [ ] **Step 7: Run every suite**

Run: `cd gate && zig build test`; `dotnet test vm-agent/EdiabasAgent.Tests`; `npm --prefix mac-mcp test`
Expected: PASS (fix any test that pinned `version 1` or the old SHA-256 of `telegrams.json`).

- [ ] **Step 8: Commit**

```bash
git add policy gate/src gate/tools vm-agent/EdiabasAgent.Core/TelegramRule.cs vm-agent/EdiabasAgent.Tests docs/api.md
git commit -m "Telegram rule v2: KWP2000 BMW (010C) refused; step 7 reads the other framing as a prefix"
```

---

### Task 2: Take `57` / `31 FA` off the allow-list (the owner's decision; drop this task to keep `STATUS_PAIRING`)

**Files:**
- Modify: `policy/telegrams.json` (remove the third `exact` entry)
- Modify: `policy/telegram-cases.json:209` (the `82 57 F1 31 FA` case), `policy/telegrams-parse-cases.json` ("the repo's own list is valid": same text as the file)
- Modify: `skills/bimmer-bridge/references/job-cookbook.md:120,143,316`

- [ ] **Step 1:** Change the `82 57 F1 31 FA` case to `"allowed": false, "reason": "service"`, note: `NVE_65 STATUS_PAIRING: a start-routine; off the list until the routine is known to only report (review 2026-11-29)`.
- [ ] **Step 2:** Run `cd gate && zig build test` — Expected: FAIL on that case.
- [ ] **Step 3:** Remove the entry from `policy/telegrams.json`; update the parse-case text to match the file.
- [ ] **Step 4:** In the cookbook, say at each of the three places that the job is not runnable since 0.10.0: its telegram `31 FA` is not on the telegram list, and the pin is removed from `reviewedJobs` (task 10).
- [ ] **Step 5:** Run `cd gate && zig build test` and `dotnet test vm-agent/EdiabasAgent.Tests` — Expected: PASS.
- [ ] **Step 6:** Commit: `git commit -am "Telegram list: 57 / 31 FA (NVE_65 STATUS_PAIRING) removed until the routine is known to only report"`

---

### Task 3: The gate judges function 27 and refuses what nobody has seen

**Files:**
- Modify: `gate/src/gate.zig` (`Class`, `classify`, `Concepts`, `Gate.call`, `Gate.finish`)
- Modify: `gate/README.md` ("What each IFH function gets", "Not verified yet")
- Test: `gate/src/gate_test.zig`

**Interfaces:**
- Consumes: `rule.conceptRefusal(concept: ?u16) ?rule.Refusal` (task 1).
- Produces: `classify` — `29 → .telegram`; `27 → .concept`; `28 → .zero_data`; `1, 2, 3, 4, 5, 8, 11, 12, 13, 14, 20, 21, 22, 23, 24, 32, 33, 35, 37, 40, 48, 49 → .allow`; everything else `.refuse` (so 30, 31, 34, 43, 46, 47, 51 are refused). `Class.telegram_or_empty` is removed.

- [ ] **Step 1: Write the failing tests in `gate/src/gate_test.zig`**

Each on a fresh `Harness` with `init(.enforce)`; `read` is `&.{ 0x82, 0x12, 0xF1, 0x1A, 0x80 }`.

- Update `"function classification"` to the Produces line.
- Replace `"telegram functions 30, 31, 34"` with `"30, 31 and 34 are refused, empty or not"`: after `h.concept(0x010F)`, `h.send(34, &.{})` returns `gate.refused_rc`, `h.lines.has("REFUSED function fkt=34")`, and `h.fake.last() != 34`; the same for 30 and 31 with `read` as data.
- `"43, 46, 47 and 51 are refused"`: each returns `refused_rc` and logs `REFUSED function fkt=<n>`.
- `"27 is forwarded only for BMW-FAST, KWP2000* and D-CAN"`: `send(27, &.{ 0x0C, 0x01, 0, 0 })` returns `refused_rc`, logs `REFUSED unknown_concept fkt=27`, and the fake never saw 27; `&.{ 0x06, 0x00, 0, 0 }` logs `REFUSED ds2 fkt=27`; `&.{0x0F}` logs `REFUSED no_concept fkt=27`; `0x010F`, `0x010D`, `0x0110` are forwarded.
- `"a 17th channel leaves no concept to judge by"`: `sendCh(27, ch, 010F bytes)` for `ch` 0 to 15, then `sendCh(27, 16, 010D bytes)` (forwarded, rc 0), then `sendCh(29, 0, read)` returns `refused_rc` with `REFUSED no_concept`.
- `"48 and 49 clear the concepts"`: `h.concept(0x010F)`, `h.send(48, &.{})`, then `h.send(29, read)` is refused `no_concept`; the same with 49.
- `"the concept is the one in the message before the forward"`: give `Fake` a `scribble: bool` that, when set, overwrites the first two bytes of `in.data` with `0D 01` inside `call`; with it set, `h.concept(0x010F)` logs `newConcept=010F` and a following `send(29, read)` is allowed.
- In the fuzz test, call `h.concept(0x010F)` after each shutdown, have `Fake` keep a copy of the last forwarded `fkt_no == 29` data, and assert `rule.check(0x010F, that, &policy.list) == null` for every forwarded 29.

- [ ] **Step 2: Run and see them fail**

Run: `cd gate && zig build test`
Expected: FAIL in the tests above (34 forwarded, 27 forwarded for `010C`, and so on).

- [ ] **Step 3: Implement in `gate/src/gate.zig`**

- `classify` as in Produces. In `call`, `.concept` judges `rule.conceptRefusal(conceptOf(msg))`: a refusal becomes `.{ .refuse = Reason.fromRule(r) }`.
- `Concepts` gains `overflow: bool = false`: `set` sets it when the table is full and the channel is new, `clear` resets it, `forTelegram` returns `null` while it is set.
- In `finish`, read `m.channel` and `conceptOf(m)` into locals before `fwd.vtable.call` and use only the locals afterwards.
- Clear the concepts after 1, 8, 20, 21, 48 and 49 (the desk logs show one open channel at a time: `1, 1, 20, 48, 27…29…, 49, 8` per job).

- [ ] **Step 4: Run the tests**

Run: `cd gate && zig build test`
Expected: PASS.

- [ ] **Step 5: Update `gate/README.md`**

The function table to match Produces; 27's row: "forwarded only when its concept is `010F`, `010D` or `0110`, else refused with the rule's reason". 28's row: it is the answer-length setter (`SETTELPARAMETER`, EdiabasLib's `CommAnswerLen`), allowed only empty or all zero. In "Not verified yet", replace the 30/31/34 row with "30, 31, 34, 43, 46, 47 and 51 are refused; a `REFUSED function` line for one of them at the car needs a decision".

- [ ] **Step 6: Commit**

```bash
git add gate
git commit -m "Gate: 27 judged by its concept; 30, 31, 34, 43, 46, 47, 51 refused; concept table fails closed on overflow, 48 and 49"
```

---

### Task 4: The gate says what it is on every `CHECK` line

**Files:**
- Modify: `gate/src/allowlist_json.zig` (the generator's output), `gate/tools/gen_allowlist.zig`, `gate/src/policy.zig`
- Modify: `gate/src/gate.zig` (`checkIfh`), `gate/src/dll.zig:222` (`LOAD`)
- Modify: `gate/build.zig` (the install step depends on the tests), `gate/README.md` ("The log")
- Test: `gate/src/allowlist_json.zig` (inline), `gate/src/gate_test.zig`

**Interfaces:**
- Produces: `policy.sha256_12: []const u8` — the first 12 lower-case hex digits of the SHA-256 of `policy/telegrams.json`'s bytes, as read at build time.
- Produces (log format, consumed by task 5): `CHECK compat=<n> fwd=<yes|no> rc=<n> mode=<enforce|log> rule=v<n> list=<12 hex>`, with the existing ` layout=unsupported …` suffix after it when it applies. `LOAD … rule=v<n> list=<12 hex> inner=…`.

- [ ] **Step 1: Write the failing tests**

- `allowlist_json.zig`: `"the generated source carries the list's hash"` — rendering a fixed text gives output containing `pub const sha256_12 = "` followed by the first 12 hex digits of that text's SHA-256 (compute it in the test with `std.crypto.hash.sha2.Sha256`).
- `gate_test.zig`: `"CHECK reports mode, rule and list"` — after `h.init(.enforce)`, `h.lines.has(" mode=enforce rule=v2 list=")`; after `h.init(.log)`, `h.lines.has(" mode=log rule=v2 list=")`; the text after `list=` is `policy.sha256_12`.

- [ ] **Step 2:** Run `cd gate && zig build test` — Expected: FAIL (no `sha256_12`, no `mode=` on `CHECK`).
- [ ] **Step 3:** Implement: the generator hashes the file text it validated and emits `sha256_12`; `policy.zig` re-exports it; `checkIfh` appends ` mode={s} rule=v{d} list={s}` after `rc=`; `LOAD` gains ` list={s}` after `rule=v{d}`.
- [ ] **Step 4:** In `build.zig`, make the install step depend on the test run step, so `zig build` cannot produce a DLL whose cases fail.
- [ ] **Step 5:** Run `cd gate && zig build test && zig build` — Expected: PASS, then `all 14 IFH exports present`.
- [ ] **Step 6:** Update the README's example lines and the table row for `CHECK` and `LOAD`.
- [ ] **Step 7:** Commit: `git commit -am "Gate: CHECK and LOAD report mode, rule version and the allow-list's hash; zig build runs the tests"`

---

### Task 5: `requireGate` means an enforcing gate with this agent's list

**Files:**
- Create: `policy/xgate-ini-cases.json`, `gate/src/ini_cases_test.zig`, `vm-agent/EdiabasAgent.Core/GateState.cs`
- Modify: `gate/build.zig` (import `xgate_ini_cases_json` into the test module), `gate/src/tests.zig`
- Modify: `vm-agent/EdiabasAgent.Core/GateLog.cs`, `TelegramCheck.cs` (`CheckGateLog`, constructor), `EdiabasService.cs` (`RequestRefusal`, constructor), `ApiModels.cs` (`EdiabasInfo`)
- Modify: `vm-agent/EdiabasAgent/AgentContext.cs`, `vm-agent/EdiabasAgent/Endpoints.cs:107`
- Modify: `docs/api.md` (`/health` fields, "Telegram check (agent)", the error table), `mac-mcp/src/errors.ts` only if a message quotes the old `requireGate` text
- Test: `vm-agent/EdiabasAgent.Tests/GateLogTests.cs`, `TelegramCheckTests.cs`, `ApiModelsTests.cs:154`

**Interfaces:**
- Consumes: the `CHECK` line format (task 4); `TelegramRule.Version`, `TelegramRule.Sha256`.
- Produces:
  - `GateLog.ModeFrom(string? iniText) : string` — `"log"` or `"enforce"`, by `gate/src/ini.zig`'s rules (`null` text → `"enforce"`).
  - `GateLog.Check(string? Mode, int? Rule, string? List)`; `GateLog.Segment(IReadOnlyList<Refusal> Refusals, int Calls, IReadOnlyList<Check> Checks)`.
  - `GateState` (thread-safe): `void Seen(GateLog.Check check)`, `GateLog.Check? Last { get; }`.
  - `TelegramCheck(…, string? gateLogPath = null, GateState? gateState = null, bool requireEnforcingGate = false)`; `TelegramCheck.ReasonGateNotEnforcing = "gate_not_enforcing"`.
  - `EdiabasService(…, bool requireGate = false, Func<string>? gateIniMode = null)`.
  - `GateInfo(string IniMode, string? LoadedMode, int? LoadedRule, string? LoadedList)`; `EdiabasInfo(…, bool RequireGate = false, GateInfo? Gate = null)`, JSON key `gate` (null unless the interface is a `GATE:` one).

- [ ] **Step 1: Write `policy/xgate-ini-cases.json`**

`{ "comment": …, "cases": [ { "name", "text", "mode", "logPath" } ] }` with `text` a string or `null` (no file) and `logPath` a string or `null` (the default). Seed it with every assertion in `gate/src/ini.zig`'s two inline tests, plus: `null` → enforce; `"Mode=log ; or enforce"` → enforce; `"[a]\nMode=log\n[b]\nMode: enforce"` → log; `"MODE=Log\r\nLogPath=D:\\g.log\r\n"` → log with `D:\g.log`.

- [ ] **Step 2: Write the failing tests**

- `gate/src/ini_cases_test.zig`: `"policy/xgate-ini-cases.json"` runs `ini.parse` on every case with a non-null text and compares `mode` and `log_path` (the pattern of `cases_test.zig`).
- `GateLogTests.Mode_AsTheGateReadsIt` and `LogPath_FromTheSharedCases`: theories over the same file (`JobPolicyTests.PolicyDir()`), including the `null` text.
- `GateLogTests.Parse_CheckLines`: `… CHECK compat=6 fwd=yes rc=0 mode=enforce rule=v2 list=703efcbd63c0` → `Check("enforce", 2, "703efcbd63c0")`; `… CHECK compat=6 fwd=yes rc=0` → `Check(null, null, null)`; a segment with two `CHECK` lines gives two.
- `TelegramCheckTests`, with `Service(gateLog: GateLogFile, requireGate: true, ediabasInterface: "GATE:OBD")` and the test rule's own `Version` and `Sha256[..12]` in the good line:
  - `Gate_EnforcingWithThisList_Passes`: one good `CHECK` line and one allowed `CALL` → `Ok`.
  - `Gate_LogModeDll_IsAFinding`: `mode=log` → failure code `telegram_check_unavailable`, reason `gate_not_enforcing`, message contains `mode=log`; a second request is refused by the latch.
  - `Gate_OtherList_IsAFinding`: `list=000000000000` → the same, message contains both hashes.
  - `Gate_OtherRuleVersion_IsAFinding`: `rule=v1` → the same.
  - `Gate_CheckLineWithoutMode_IsAFinding`: the old `CHECK compat=6 fwd=yes rc=0` → the same, message says the DLL does not report its mode and names `XGate32.dll`.
  - `Gate_NoCheckLine_IsAFinding`: `CALL` lines and no `CHECK` → the same.
  - `Gate_CheckLineBeforeARotation_IsStillRead`: the good `CHECK` line is written, the log is moved to `XGate.log.1` and a new one started with the `CALL` line (the set-up of `Gate_LogRotatedDuringTheRequest_RefusalBeforeTheRotationIsFound`) → `Ok`.
  - `Gate_LogModeDll_WithoutRequireGate_Passes`: `requireGate: false` and `mode=log` → `Ok`.
  - `RequireGate_IniModeLog_RefusesBeforeEdiabas`: `Service(…, requireGate: true)` with `gateIniMode: () => "log"` → failure code `ediabas_unavailable`, message contains `Mode=log` and `XGate.ini`, the fake API saw no init, and the latch is not set.
- `ApiModelsTests`: the `ediabas` object's keys end with `"requireGate", "gate"`.

- [ ] **Step 3: Run and see them fail**

Run: `cd gate && zig build test`; `dotnet test vm-agent/EdiabasAgent.Tests --filter "FullyQualifiedName~GateLog|FullyQualifiedName~TelegramCheck|FullyQualifiedName~ApiModels"`
Expected: FAIL (the cases file is not imported; `ModeFrom`, `Checks`, `gateIniMode` do not exist).

- [ ] **Step 4: Implement the Core side**

- `GateLog.ModeFrom`, sharing the line reader with `LogPathFrom`; `Parse` collects `CHECK` lines (a line that starts ` CHECK ` after the timestamp; the three fields optional and all-or-none).
- `TelegramCheck.CheckGateLog`, after parsing: pass each check to `gateState?.Seen`; when `requireEnforcingGate` and `gate.Calls > 0`, add one `TelegramFinding(CheckUnavailable, ReasonGateNotEnforcing, …)` if there is no `CHECK` line, or for the first one whose mode is not `enforce`, whose rule is not the rule's `Version`, or whose list is not the first 12 digits of the rule's `Sha256`.
- `EdiabasService.RequestRefusal`, after the existing `requireGate` test: when `_requireGate` and `_gateIniMode?.Invoke() == "log"`, return `ApiErrors.EdiabasUnavailable` with: `EDIABAS is not used: requireGate is set in the agent config, but XGate.ini beside api32.dll says Mode=log, so the telegram gate would forward every telegram. Nothing was sent. The user sets Mode=enforce in XGate.ini; no restart is needed once EDIABAS has been released.`

- [ ] **Step 5: Wire it in `AgentContext` and `/health`**

One `GateIniText(config)` (today's read inside `GateLogPath`: only for a `GATE:` interface, only a file under 4,096 bytes, `null` on any I/O error) feeds `GateLog.LogPathFrom` and `gateIniMode: () => GateLog.ModeFrom(GateIniText(config))`. A `GateState` property goes to the `TelegramCheck`, with `requireEnforcingGate: config.RequireGate`. `Endpoints` fills `Gate` from the ini's mode now and `GateState.Last`, when `Config.UsesGate`.

- [ ] **Step 6: Run the tests**

Run: `cd gate && zig build test`; `dotnet test vm-agent/EdiabasAgent.Tests`
Expected: PASS.

- [ ] **Step 7: Document**

`docs/api.md`: the `gate` object under `/health` `ediabas`; `gate_not_enforcing` among the telegram check's reasons; the new `ediabas_unavailable` message. `docs/install.md`'s error table: a row for it beside the existing `requireGate` row (`:559`).

- [ ] **Step 8: Commit**

```bash
git add policy/xgate-ini-cases.json gate vm-agent docs
git commit -m "Agent: requireGate needs XGate.ini at enforce and a DLL that reports enforce with this agent's list"
```

---

### Task 6: A config key given twice is an error

**Files:**
- Modify: `vm-agent/EdiabasAgent.Core/AgentConfig.cs` (`Parse`)
- Test: `vm-agent/EdiabasAgent.Tests/AgentConfigGateTests.cs`

- [ ] **Step 1: Write the failing tests** — `DuplicateKeys_AreAnError` as a theory; each text gives a failed load whose error contains `more than once`:
  - `{"requireGate": true, "requiregate": false, "ediabasInterface": "GATE:OBD"}`
  - `{"telegramCheck": "enforce", "TelegramCheck": "off"}`
  - `{"ediabasInterface": "GATE:OBD", "EDIABASINTERFACE": null}`
  - `{"requireGate": true, "requireGate": false}`

  And `ASingleKeyInAnotherCase_StillLoads`: `{"REQUIREGATE": true, "ediabasInterface": "GATE:OBD"}` loads with `RequireGate == true`.
- [ ] **Step 2:** Run `dotnet test vm-agent/EdiabasAgent.Tests --filter "FullyQualifiedName~AgentConfigGate"` — Expected: FAIL (all four load).
- [ ] **Step 3:** Implement `private static List<string> DuplicateKeys(string json)` (top-level names compared with `OrdinalIgnoreCase`; message `config: key "<second spelling>" appears more than once (also as "<first spelling>"); the agent does not guess which one is meant`), called in `Parse` before `Validate`; any entry is a `ConfigLoadResult.Failure`.
- [ ] **Step 4:** Run `dotnet test vm-agent/EdiabasAgent.Tests` — Expected: PASS.
- [ ] **Step 5:** Commit: `git commit -am "Agent config: a key given twice, in any case, is an error"`

---

### Task 7: The agent reports a remote shell

**Files:**
- Create: `vm-agent/EdiabasAgent.Core/RemoteShells.cs`
- Modify: `vm-agent/EdiabasAgent.Core/ApiModels.cs` (`HealthResponse`), `vm-agent/EdiabasAgent/Endpoints.cs` (`Health`)
- Modify: `docs/api.md` (`/health`)
- Test: create `vm-agent/EdiabasAgent.Tests/RemoteShellsTests.cs`; `ApiModelsTests.cs`

**Interfaces:**
- Produces: `RemoteShells.ProcessNames` (`["sshd"]`); `RemoteShells.Among(IEnumerable<string> runningProcessNames) : IReadOnlyList<string>` (case-insensitive, a trailing `.exe` ignored, each name once, in `ProcessNames` order); `HealthResponse(…, IReadOnlyList<string>? RemoteShells = null)`, JSON key `remoteShells`.

- [ ] **Step 1: Write the failing tests** — `Among(["svchost", "SSHD.exe", "sshd"])` is `["sshd"]`; `Among(["explorer"])` is empty; the health JSON has `remoteShells` after `telegramCheck`.
- [ ] **Step 2:** Run `dotnet test vm-agent/EdiabasAgent.Tests --filter "FullyQualifiedName~RemoteShells|FullyQualifiedName~ApiModels"` — Expected: FAIL.
- [ ] **Step 3:** Implement; `Endpoints.Health` passes the names of the running processes (a failed enumeration gives an empty list and one `agent.log` warning).
- [ ] **Step 4:** Run `dotnet test vm-agent/EdiabasAgent.Tests` — Expected: PASS.
- [ ] **Step 5:** Commit: `git commit -am "Agent: /health lists a running remote shell (sshd)"`

---

### Task 8: `vm_health` warns about every state short of an enforcing gate

**Files:**
- Modify: `mac-mcp/src/agentClient.ts` (the health schema near `:50-90`), `mac-mcp/src/format.ts` (`telegramLines`, `formatHealth`)
- Modify: `docs/tools.md` (`vm_health`), `skills/bimmer-bridge/SKILL.md` (the health check: any WARNING line about the gate or a remote shell means no read from the car)
- Test: `mac-mcp/test/format.test.ts` (the `tg` helper at `:154`)

**Interfaces:**
- Consumes: `ediabas.gate` (task 5), `remoteShells` (task 7); both optional and nullable in the schema, so an older agent still parses.

- [ ] **Step 1: Write the failing tests** — each asserts the exact line (`^…$` with the `m` flag), given an agent that reports `ediabas.interface`:

| State | Line |
|---|---|
| `interface` null or not `GATE:` | `WARNING: EDIABAS is opened without the telegram gate (ediabasInterface is not a GATE: interface). Nothing stops a telegram before it is sent; do not read a car like this.` |
| `GATE:` and `requireGate` false | `WARNING: requireGate is off, so the agent does not insist on an enforcing telegram gate.` |
| check mode `report` | `WARNING: the telegram check is in report mode: what it finds is logged in the VM, and requests carry on.` |
| `gate` `{ iniMode: "enforce", loadedMode: "enforce", loadedRule: 2, loadedList: "703efcbd63c0" }` | `Telegram gate: XGate.ini Mode=enforce; last loaded: mode=enforce, rule v2, list 703efcbd63c0.` |
| the same with every `loaded…` null | `Telegram gate: XGate.ini Mode=enforce; not loaded since the agent started.` |
| `iniMode: "log"` | `WARNING: XGate.ini says Mode=log: the telegram gate forwards every telegram. The user sets Mode=enforce in XGate.ini beside api32.dll before any read from a car.` |
| `loadedMode` not `enforce`, or `loadedList` not the first 12 digits of `telegramsSha256` | `WARNING: the loaded XGate32.dll reports mode=<m>, list <l>; the agent's telegram rule is <12 digits>. The user installs the XGate32.dll built from this release.` |
| `remoteShells: ["sshd"]` | `WARNING: sshd is running in the VM: a shell into the VM goes around every check of the bridge. Before a session at the car the user stops it (Stop-Service sshd).` |

  And: with `GATE:OBD`, `requireGate` true, `enforce`, the good `gate` object and no remote shell, the output has no line starting `WARNING`; an agent that reports no `interface` (older) gets none of these lines.

- [ ] **Step 2:** Run `npm --prefix mac-mcp test -- format` — Expected: FAIL.
- [ ] **Step 3:** Implement the schema fields and the lines; every agent-supplied string goes through `clean`.
- [ ] **Step 4:** Run `npm --prefix mac-mcp run typecheck && npm --prefix mac-mcp test && npm --prefix mac-mcp run test:dev` — Expected: PASS.
- [ ] **Step 5:** Update `docs/tools.md` and the skill's health-check paragraph.
- [ ] **Step 6:** Commit: `git commit -am "vm_health: warns when EDIABAS is ungated, the gate is not enforcing or is another build, the check only reports, or sshd runs"`

---

### Task 9: Docs, skills and the version

**Files:**
- Modify: `docs/safety.md`, `docs/at-the-car.md`, `docs/install.md`, `gate/README.md`, `skills/bmw-standard-tools/references/trace-files.md`, `README.md` (Status), the five version places

- [ ] **Step 1: `docs/safety.md`** — Rule 1: add that a remote shell into the VM (the optional `sshd` of a development set-up) is outside the bridge and goes around every rule; `vm_health` warns while one runs, and it is stopped for a session at the car. Rule 3a: `requireGate` now means an enforcing gate with the agent's own list (`gate_not_enforcing`); rule version 2.
- [ ] **Step 2: `docs/at-the-car.md`**
  - "Before going to the car": `vm_health` must show `Telegram gate: XGate.ini Mode=enforce; last loaded: mode=enforce, rule v2, list …` matching the `Telegram rule` line's hash, and no WARNING; stop `sshd` in the VM (the two commands of task 0) and close other Claude Code sessions on the repo; no deploy between the rehearsal and the session.
  - Replace the "Look up names now" item (`:129-140`): describe with `ediabas_describe` from the file (0.8.0), which needs neither the cable nor the car; do not describe through EDIABAS at the desk or with the ignition off (a silent module's fallback latches the session).
  - "Ignition on": a `REFUSED function` line for 30, 31, 34, 43, 46, 47 or 51 ends the session like any refusal; note the number for a decision afterwards.
  - "Afterwards": start `sshd` again if wanted; the `XGate.log` grep becomes `REFUSED|WOULD_|LATCHED`.
- [ ] **Step 3: `docs/install.md`** — step 3a: a first install in `Mode=log` needs `requireGate` false and `telegramCheck` `report` for that trial, then all three back; a new agent needs the new `XGate32.dll` first (old DLL → `gate_not_enforcing`). `:503`: the first `ediabas_*` result after a change is flagged; `vm_health` always lists the approvals.
- [ ] **Step 4:** `trace-files.md:16`: `IfhTrace` is 3 while the telegram check is on (`docs/install.md` step 3a); if you link it, check that the relative link resolves from that file.
- [ ] **Step 5:** Set `0.10.0` in the five places; run `npm --prefix mac-mcp install --package-lock-only` if the lock file is edited by hand and differs.
- [ ] **Step 6:** Run `./release.sh` — Expected: every suite passes (`dev/test/doc-links.test.ts` and `mac-mcp/test/errorCodesDoc.test.ts` included) and it prints `Release 0.10.0`.
- [ ] **Step 7:** Commit: `git commit -am "0.10.0: docs for rule v2, the enforcing-gate check and the session checklist"`

---

### Task 10: Install and prove it at the desk (the owner's steps; cable in the VM, not in a car)

- [ ] **Step 1:** `cd gate && zig build`; note `shasum -a 256 zig-out/bin/XGate32.dll`.
- [ ] **Step 2:** With `vm_health` showing `EDIABAS: not loaded`, copy `XGate32.dll` into `C:\EDIABAS\BIN` (keep the old one as `XGate32.dll.v1`); confirm its SHA-256 in the VM. `XGate.ini` stays `Mode=enforce`.
- [ ] **Step 3:** If task 2 was done, remove `"NVE_65:STATUS_PAIRING@f62e5f225aaf"` from `reviewedJobs` in `C:\ProgramData\EdiabasBridge\config.json`.
- [ ] **Step 4:** Update the agent with the Update line (`docs/install.md` "Updating"), restart Claude Desktop, and call `vm_health`. Expected: both sides 0.10.0, `Telegram rule: agent version 2 (sha256 <h>)`, `Telegram gate: XGate.ini Mode=enforce; not loaded since the agent started.`, and one WARNING only: the `sshd` line.
- [ ] **Step 5:** `ediabas_vehicle_status`, then `vm_health` again. Expected: `last loaded: mode=enforce, rule v2, list <h>`, the same 12 digits as the rule line.
- [ ] **Step 6: The negative test.** Set `Mode=log` in `XGate.ini`, wait for `EDIABAS: not loaded`, call `ediabas_vehicle_status`. Expected: `[ediabas_unavailable]` naming `Mode=log`, `vm_health` shows the `XGate.ini says Mode=log` WARNING and no latch, and `XGate.log` has no new `LOAD` line. Set `Mode=enforce` again; the next call works.
- [ ] **Step 7:** Run the session's planned reads (the list in `gate/README.md`, "Desk dry run", without `STATUS_PAIRING`). Expected: every module read `IFH-0003`; `XGate.log` gains no `REFUSED` line except a `no_concept` `B8 …` fallback; no `fkt=27` line with a concept other than `010F`, `010D`, `0110`.
- [ ] **Step 8:** Add a "Desk run, 0.10.0" section to `gate/README.md` with what steps 4–7 showed, and commit it.
- [ ] **Step 9:** Before the car: `Stop-Service sshd; Set-Service sshd -StartupType Disabled`; `vm_health` then shows no WARNING at all.

---

### Task 11: The native engine under rule version 2 (on `design/native-engine`, after this branch is merged to `main`; not part of this branch's pull request)

The native engine has no `XGate32.dll`: `kline/src/gate.zig` calls the shared `rule.check` on every frame `Session.send` is given (`kline/src/session.zig:228-230`), so it takes rule version 2 from the merge with no change of its own. What the review could not say for it is what reaches the wire *without* `Session.send`, and what EdiabasLib's interface code sends that no job asked for.

**Files (all on `design/native-engine`):**
- Modify: `kline/src/gate.zig` (the header comment; tests), `kline/src/session.zig` (only if step 4 finds an ungated write), `kline/README.md`
- Create: `docs/native/what-the-engine-sends.md`
- Test: `kline/src/gate.zig` and `kline/src/session.zig` (inline), `engine/EdiabasLib.Native.Tests`

**Interfaces:**
- Consumes: `rule.check` with version 2 semantics and `policy.sha256_12` (tasks 1 and 4), through the `telegram_policy` import in `kline/build.zig`.

- [ ] **Step 1: Merge `main` and run the suites**

Run: `git merge main`, then `cd kline && zig build test`, `dotnet test engine/EdiabasLib.Native.Tests`, `dotnet test engine/ediabasd-net.Tests`, `npm --prefix mac-mcp test`
Expected: `kline`'s "every shared case…" test passes against the version 2 cases with no source change. Resolve any conflict in `mac-mcp/src/format.ts` by keeping both sides' lines; a health answer from the native backend (no `ediabas.interface`) must print none of task 8's VM-gate warnings — add that assertion to `mac-mcp/test/format.test.ts` if no test has it.

- [ ] **Step 2: Write the failing tests for what version 2 must refuse here**

In `kline/src/gate.zig`: `"KWP2000 BMW is refused, its own start-communication included"` — `check(0x010C, &.{ 0x81, 0x12, 0xF1, 0x81 })` and `check(0x010C, &.{ 0x82, 0x12, 0xF1, 0x1A, 0x80 })` are both `.unknown_concept`. In `kline/src/session.zig`, with the test port the file already uses: `"a refused frame writes nothing"` — after `set_concept` with `0x010C`, `send` of either frame returns the refused reason and the port's written-byte count is 0.

- [ ] **Step 3:** Run `cd kline && zig build test` — Expected: PASS if the merge alone delivers it (then these tests pin it); FAIL shows a path that does not go through the shared rule, which step 4 must find.

- [ ] **Step 4: Prove every byte goes through `Session.send`**

List every call that writes to the port or changes the line in `kline/src` (`port.write`, break, DTR, RTS, baud) and every `kline_*` export that reaches one (`kline_send`, `kline_set_break`, `kline_set_dtr`, `kline_set_rts`, `kline_set_line`). Required result: the only data write is inside `Session.send` after `gate.check`. For `kline_set_break` (a break is how a fast init and a 5-baud address are put on the K-line): count its calls in `engine/EdiabasLib.Native.Tests`' replay runs under `010F`, `010D` and `0110`. If there are none, make `Session` refuse `set_break(on)` unless the declared concept passes `rule.conceptRefusal`, with a test (`"a break is refused without an allowed concept"`); if an allowed concept does use it, write down where and why in step 6's document and stop for the owner's decision instead of changing it.

- [ ] **Step 5: Record what the engine sends by itself**

With the replay port, run one read job under each of `010F`, `010D`, `0110` and `010C` and log every `kline_send`. Expected from EdiabasLib's source (`EdInterfaceObd.cs`: no idle function for BMW-FAST, KWP2000\* and D-CAN; `ParStartCommTel` and `ParTesterPresentTel` for KWP2000 BMW): only the job's own telegrams (and their repeats) under the first three; under `010C` the first frame is refused and nothing is written. Add an engine test that asserts exactly that for `010C`.

- [ ] **Step 6: Write `docs/native/what-the-engine-sends.md`**

One table: per concept, what is sent that the SGBD's job did not ask for, and which test proves it; then the list from step 4 (each line-control call, whether it is gated, and why). Update `kline/src/gate.zig`'s header comment and `kline/README.md` from "version 1" to version 2.

- [ ] **Step 7:** Run every suite of step 1 again — Expected: PASS.

- [ ] **Step 8:** Commit on `design/native-engine`: `git commit -am "Native engine: rule v2 through the frame gate; what the engine sends by itself, and nothing reaches the wire around Session.send"`
