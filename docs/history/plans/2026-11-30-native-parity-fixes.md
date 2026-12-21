# Native Engine Safety Parity Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Bring the native engine (`kline/`, `engine/`, the Mac server's native backend) to the VM engine's safety level, so that trip BC can run.

**Architecture:** Merge `origin/main` first, which gives the gate telegram rule v2 and the current policy with no `kline` code change. Then close what the merge cannot: libkline judges the concept when it is set and latches line signals as well as sends; `ediabasd` keeps a latch in a file that outlives the process, checks which gate it loaded, refuses when another process holds the cable, and never runs a job screened against another variant; the Mac server shows all of it in `bridge_health` and refuses on a gate mismatch.

**Tech Stack:** Zig 0.16 (`kline/`, `gate/`), C# on .NET 10 (`engine/`, `vm-agent/EdiabasAgent.Core`), TypeScript on Node with vitest (`mac-mcp/`, `dev/`).

**Spec:** [docs/superpowers/specs/2026-11-30-native-parity-review.md](../specs/2026-11-30-native-parity-review.md) (findings P1 to P15 and the decisions). Background: [the native design](../specs/2026-11-22-native-engine-design.md) and, after task 1, `docs/safety.md` and `docs/history/specs/2026-11-29-safety-review.md` from main.

## Global Constraints

- Nothing in this plan talks to a car. No task runs `ediabasd job` or `jobs`, the `kline` CLI, or any `bimmer-bridge` MCP tool against a device. Tests use ptys, replay recordings, fakes, or a device path that does not exist. Phase 5's desk session is the owner's, with the cable on the Mac and **not** in the car.
- Never `ssh ediabas-vm` for EDIABAS or BMW tools.
- `third_party/ediabaslib` stays unmodified at its pinned commit.
- Tests use only upstream's test SGBDs (`cmd_test1`, `cmd_test2`, `base1`, `base2`, `cmd_ident`); no BMW file enters the repo (`dev/check-no-bmw-files.sh`).
- A change to `policy/*.json` without a change to its case file is a bug. This plan changes no policy file except by the merge.
- Zig is `/opt/homebrew/bin/zig` (0.16). .NET is `DOTNET_ROOT=/opt/homebrew/opt/dotnet@10/libexec` with `/opt/homebrew/opt/dotnet@10/bin/dotnet` (called `$D` below).
- Work on branches named `native/parity-<phase>` off `design/native-engine`; one pull request per phase into `design/native-engine`. Commit messages follow the repo's style: a component, a colon, a plain sentence (`kline: the concept is judged when it is set`).
- Every error code the Mac can show is listed in `skills/bimmer-bridge/references/errors.md` (`mac-mcp/test/errorCodesDoc.test.ts` checks it).
- Suite commands, used by every task's last step:

```sh
(cd kline && zig build test --summary all)
(cd gate && zig build test --summary all)
export DOTNET_ROOT=/opt/homebrew/opt/dotnet@10/libexec; D=/opt/homebrew/opt/dotnet@10/bin/dotnet
$D test engine/EdiabasLib.Native.Tests && $D test engine/ediabasd-net.Tests && $D test vm-agent/EdiabasAgent.Tests
(cd mac-mcp && npx vitest run && npm run test:dev)   # test:dev runs dev/test from the repo root
```

## Review Focus

Inputs and conditions the spec implies, each pinned by a test in the task named:

1. **`TMODE` and `UTILITY` jobs declare no concept** (their `INITIALISIERUNG` sets no parameters) and read ignition from DSR: with no concept and no latch, DTR, RTS, DSR and line settings must still work. Task 2.
2. **A latch file that is corrupt or unreadable** must count as latched, not as clear. Task 7.
3. **A module swap between sessions** (cached variant is stale): the first call fails `variant_changed`, the same call again runs. Task 9.
4. **The config saved half-written while a session runs**: the previous approvals stay and the request is not failed. Task 10.
5. **A libkline from before this plan beside a new `ediabasd`** (no `kline_rule_version`): the engine must refuse live requests with a reason, not crash. Task 8.

---

## File Structure

| File | Responsibility | Tasks |
|---|---|---|
| `kline/src/gate.zig` | Frame verdict; concept verdict; the built-in rule's version and list hash | 2, 3 |
| `kline/src/session.zig` | Latch over sends and line signals; the first refusal's detail; cancellable pacing | 2, 5 |
| `kline/src/holders.zig` (new) | Which other processes hold a device open | 4 |
| `kline/src/port.zig` | Lock file opened safely; break cleared at close | 5 |
| `kline/src/capi.zig`, `kline/include/kline.h` | The C ABI for all of the above | 2, 3, 4 |
| `kline/build.zig` | The rule module for the C ABI's tests; install depends on tests | 3 |
| `engine/EdiabasLib.Native/KlineNative.cs`, `KlineLibrary.cs` | P/Invoke; libkline loaded only from beside the assembly | 6 |
| `engine/EdiabasLib.Native/KlineTransport.cs`, `KlineInterface.cs` | Concept declared before EdiabasLib acts on it; the port path fixed at construction; refusal captured | 6 |
| `engine/ediabasd-net/RefusalLatch.cs` (new) | The latch file | 7 |
| `engine/ediabasd-net/NativeEdiabasApi.cs` | Sets the latch; refuses when latched, when the cable is held, when the variant changed | 7, 8, 9 |
| `engine/ediabasd-net/Front.cs`, `Cli.cs`, `EdiabasdHost.cs` | Refusals before a live request; `health` fields; `unlatch` | 7, 8, 10 |
| `engine/ediabasd-net/NativeConfig.cs`, `AuditLog.cs`, `VariantCache.cs` | Duplicate keys; approvals re-read; file modes | 10 |
| `vm-agent/EdiabasAgent.Core/ApiModels.cs`, `EdiabasErrorMap.cs`, `EdiabasService.cs` | `variant_changed`; `FrameRefusalDetails`; a screen-read refusal fails the request | 7, 9 |
| `mac-mcp/src/nativeClient.ts` | Health schema; queue wait limit; child environment | 11, 12 |
| `mac-mcp/src/server.ts`, `format.ts`, `errors.ts`, `approvalWatch.ts`, `formatEdiabas.ts` | Preflight checks; `bridge_health`; wording | 1, 11, 13 |
| `docs/`, `skills/`, `kline/README.md`, `dev/m2/` | What the code now does | 1, 14 |

---

# Phase 1: merge main (branch `native/parity-1-merge`)

### Task 1: Merge `origin/main` and make the native backend work on it

Closes P1 and P14.

**Files:**
- Merge: everything from `origin/main` (`d0fabf6` or later)
- Resolve: `mac-mcp/package.json`, `mac-mcp/package-lock.json`, `mac-mcp/src/server.ts`, `mac-mcp/src/format.ts`, `vm-agent/EdiabasAgent.Core/ApiModels.cs`, `docs/tools.md`
- Modify: `kline/src/gate.zig` (comment), `kline/README.md`, `dev/m2/session-c.json`
- Test: `mac-mcp/test/nativeTools.test.ts`, `dev/test/car-compare.test.ts`

**Interfaces:**
- Produces: `gate/src/policy.zig` exporting `version` (2) and `sha256_12`; `gate/src/rule.zig` exporting `conceptRefusal(concept: ?u16) ?Refusal`; `TelegramRule.Embedded` with `Version` and `Sha256` in Core; `ApprovalList.Counts` of type `ApprovalCounts(int Pinned, int Ignored, IReadOnlyList<string> Entries, string Hash)`. Later tasks use all four.

- [ ] **Step 1: Merge**

```sh
git switch -c native/parity-1-merge design/native-engine
git fetch origin && git merge origin/main
```

Expected: conflicts in the six files above and nowhere else.

- [ ] **Step 2: Resolve the conflicts as decided here**

| File | Resolution |
|---|---|
| `mac-mcp/package.json`, `package-lock.json` | `"version": "0.10.0"`, `"license": "GPL-3.0-only"` |
| `vm-agent/EdiabasAgent.Core/ApiModels.cs` `Status` | Both sides: `FrameRefused` stays in the 403 arm, `TableNotFound` joins the 404 arm, `SgbdUnreadable => 422` is kept |
| `mac-mcp/src/format.ts` imports | `RESTART_HINT`, `UPDATE_HINT` and the `NativeHealth` type |
| `mac-mcp/src/server.ts` imports | The union of both sides |
| `server.ts` `vm_*` tools | Main's text and handlers, kept inside this branch's `if (client) { … }` |
| `server.ts` `ediabas_read_faults` | `readFaults({ client: ediabas, policy, onOk, beforeSend }, a.ecus, includeInfo, a.details === true)` |
| `server.ts` `ediabas_describe` | Step 3 |
| `docs/tools.md` | Main's text, with this branch's native-backend paragraph kept |

- [ ] **Step 3: Write the failing tests for describe on native**

In `mac-mcp/test/nativeTools.test.ts`, with the file's `connect`, `nativeHealth` and `StubBackend` (give `StubBackend` a `describes: { ecu: string; job?: string }[]` list that `describeJobs` and `describeJob` append to):

```ts
it("ediabas_describe on native reads through the engine whatever fromFile says", async () => {
  for (const fromFile of [undefined, true, false]) {
    const backend = new StubBackend();
    const { call } = await connect({ ediabas: backend, nativeHealth: async () => nativeHealth() });
    const r = await call("ediabas_describe", { ecu: "NVE_65", ...(fromFile === undefined ? {} : { fromFile }) });
    expect(r.isError).toBeFalsy();
    expect(backend.describes).toEqual([{ ecu: "NVE_65" }]);
  }
});

it("ediabas_describe table on native is refused before anything is asked", async () => {
  const backend = new StubBackend();
  const { call } = await connect({ ediabas: backend, nativeHealth: async () => nativeHealth() });
  const r = await call("ediabas_describe", { ecu: "NVE_65", table: "FORTTEXTE" });
  expect(r.text).toMatch(/^\[invalid_arguments\]/);
  expect(r.text).toContain("VM backend");
  expect(backend.describes).toEqual([]);
});
```

- [ ] **Step 4: Implement the native branch of `ediabas_describe` in `server.ts`**

On the native backend: `table` given → `BridgeError("invalid_arguments", "`table` reads the SGBD file through the VM agent; it needs the VM backend. Nothing was asked of the engine.")`. Otherwise the handler calls `ediabas.describeJob` / `ediabas.describeJobs` as this branch did before the merge, ignoring `fromFile`, and the "what each job sends" lines are left out. The tool description on native ends with: `On the native backend it always reads the SGBD file offline (no cable, nothing sent); fromFile and table are for the VM backend.`

- [ ] **Step 5: Bring the M2 job lists in line with the merged policy**

Remove the `E60` `IDENT_FUNKTIONAL` and `FS_LESEN_FUNKTIONAL` entries from `dev/m2/session-c.json`. Add to `dev/test/car-compare.test.ts`:

```ts
it.each(files.map((f) => [f.pathname.split("/").pop()!, f] as const))("%s holds only jobs the policy allows", (_name, file) => {
  const policy = PolicyGuard.load(new URL("../../policy/policy.json", import.meta.url).pathname);
  for (const j of readJobList(readFileSync(file, "utf8"))) {
    expect(policy.evaluate({ ecu: j.ecu, job: j.job }).allowed, `${j.ecu} ${j.job}`).toBe(true);
  }
});
```

`PolicyGuard` comes from `mac-mcp/src/policy.ts` (import it as `dev/sgbd-sweep.ts` imports from `mac-mcp/src`). A verdict with `screen: true` counts as allowed here.

- [ ] **Step 6: Correct what `kline/` says about itself**

`kline/src/gate.zig` module comment: `DS2 (version 1 allows none)` → `DS2 or KWP2000 BMW (0x010C)`. `kline/README.md` "Frame gate": the same, and name the rule version as 2.

- [ ] **Step 7: Run every suite**

Run the suite commands from Global Constraints.
Expected: 0 failures. `kline` runs main's 91 telegram cases (its own case loop reads `policy/telegram-cases.json`).

- [ ] **Step 8: Commit and open the pull request**

```sh
git add -A && git commit   # the merge commit; message: "Merge main (0.10.0: telegram rule v2, policy, describe from file) into the native engine"
```

---

# Phase 2: the cable layer (branch `native/parity-2-kline`)

### Task 2: The concept is judged when it is set; line signals obey the latch

Closes P5 (kline half) and the kline half of P10.

**Files:**
- Modify: `kline/src/gate.zig`, `kline/src/session.zig`, `kline/src/capi.zig`, `kline/include/kline.h`, `kline/README.md`
- Test: `kline/src/session.zig`, `kline/src/gate.zig`, `kline/src/capi.zig`

**Interfaces:**
- Consumes: `telegram.rule.conceptRefusal(?u16) ?Refusal` (task 1).
- Produces, in Zig:
  - `gate.conceptRefusal(concept: ?u32) ?gate.Refusal` (a value above `0xFFFF` is `.unknown_concept`)
  - `session.RefusalInfo = struct { what: enum { send, concept, @"break" }, reason: gate.Refusal, concept: ?u32, frame_len: usize, frame: [64]u8 }`
  - `Session.refusal: ?RefusalInfo` (set once, at the first refusal)
- Produces, in C (`kline.h`):

```c
typedef struct {
    uint32_t concept;      /* the declared concept; valid when has_concept != 0 */
    int      has_concept;
    char     what[8];      /* "send", "concept" or "break", NUL-terminated */
    char     reason[24];   /* the rule's reason, as in policy/telegram-cases.json */
    size_t   frame_len;    /* the refused frame's whole length; 0 for concept and break */
    uint8_t  frame[64];    /* its first min(frame_len, 64) bytes */
} kline_refusal_t;
/* 1 and *out filled when this handle has latched, else 0. Never fails on a null handle (0). */
int kline_refusal(kline_t *k, kline_refusal_t *out);
```

Behaviour this task fixes:

| Call | Not latched | Latched |
|---|---|---|
| `setConcept(empty)` | clears the concept, ok | ok (stays latched) |
| `setConcept(c)` | `conceptRefusal(c)` null → stored, ok; else latch (`what = concept`), `gate_refused` | `gate_refused` |
| `setBreak(true)` | accepted concept declared → port; else latch (`what = break`, `reason = no_concept` or the concept's refusal), `gate_refused` | `gate_refused`, no ioctl |
| `setBreak(false)` | port | port (releasing a break is always allowed) |
| `setDtr`, `setRts`, `setLine` | port | `gate_refused`, no ioctl |
| `getDsr`, `purge`, `receive`, `cancel` | unchanged | unchanged |
| `send` | unchanged; a refusal now fills `refusal` | `gate_refused` |

- [ ] **Step 1: Write the failing tests** (in `session.zig`, with its `openPty` helper)

```zig
test "a DS2 concept latches when it is set, before any line signal" {
    // open pty session s
    try testing.expectEqual(Reason.gate_refused, s.setConcept(&.{ 0x0006, 9600, 0, 0, 0, 0, 0, 0 }));
    try testing.expectEqual(Reason.gate_refused, s.setLine(.{ .baud = 9600, .data_bits = 8, .parity = .even }));
    try testing.expectEqual(Reason.gate_refused, s.setDtr(true));
    try testing.expectEqual(Reason.gate_refused, s.setRts(true));
    try testing.expectEqual(Reason.gate_refused, s.setBreak(true));
    try testing.expectEqual(Reason.gate_refused, s.send(&ident));
    try testing.expectEqual(Reason.gate_refused, s.lastError());
    const r = s.refusal.?;
    try testing.expect(r.what == .concept and r.reason == .ds2 and r.concept.? == 0x0006 and r.frame_len == 0);
}

test "KWP2000 BMW (0x010C) latches when it is set" {
    try testing.expectEqual(Reason.gate_refused, s.setConcept(&.{0x010C}));
    try testing.expect(s.refusal.?.reason == .unknown_concept);
}

test "a break with no concept is refused and latches" {
    try testing.expectEqual(Reason.gate_refused, s.setBreak(true));
    try testing.expect(s.refusal.?.what == .@"break" and s.refusal.?.reason == .no_concept);
}

test "with no concept and no latch, line settings and modem lines still work (TMODE, UTILITY)" {
    try testing.expectEqual(Reason.ok, s.setLine(.{ .baud = 9600, .data_bits = 8, .parity = .none }));
    var dsr = false;
    // A pty has no modem lines: io, never gate_refused.
    try testing.expect(s.setDtr(false) != .gate_refused);
    try testing.expect(s.setRts(false) != .gate_refused);
    try testing.expect(s.getDsr(&dsr) != .gate_refused);
    try testing.expect(s.refusal == null);
}

test "a refused send records the frame, and line settings are refused after it" {
    _ = s.setConcept(&bmw_fast_params);
    try testing.expectEqual(Reason.gate_refused, s.send(&clear_faults));
    const r = s.refusal.?;
    try testing.expect(r.what == .send and r.reason == .service and r.frame_len == clear_faults.len);
    try testing.expectEqualSlices(u8, &clear_faults, r.frame[0..r.frame_len]);
    try testing.expectEqual(Reason.gate_refused, s.setLine(.{ .baud = 115200, .data_bits = 8, .parity = .none }));
}

test "clearing the concept after a latch does not clear the latch" {
    _ = s.setConcept(&.{0x0006});
    try testing.expectEqual(Reason.ok, s.setConcept(&.{}));
    try testing.expectEqual(Reason.gate_refused, s.lastError());
}
```

In `gate.zig`: `conceptRefusal(null) == .no_concept`, `conceptRefusal(0x1_010F) == .unknown_concept`, `conceptRefusal(0x010F) == null`, `0x010D` and `0x0110` null, `0x010C` `.unknown_concept`, `0x0006` `.ds2`.

In `capi.zig`: after the replay test's refused `clear`, `kline_refusal(k, &out) == 1`, `out.what` is `"send"`, `out.reason` is `"service"`, `out.frame_len == 6`; `kline_refusal(null, &out) == 0`; on a fresh replay handle, 0.

- [ ] **Step 2: Run them and see them fail**

Run: `(cd kline && zig build test --summary all)`
Expected: compile errors for `refusal`, `conceptRefusal`, `kline_refusal`.

- [ ] **Step 3: Implement**

`gate.conceptRefusal`, the `RefusalInfo` field, one private `Session.latch(what, reason, frame)` that sets `latched` and `refusal` (first call only) and writes the recorder's `refused` event, and the table above in `setConcept`, `setBreak`, `setDtr`, `setRts`, `setLine` and `send`. `kline_refusal` copies the fields into the C struct (`@tagName` for `what` and `reason`).

- [ ] **Step 4: Run the tests**

Run: `(cd kline && zig build test --summary all) && (cd kline && zig build check-linux)`
Expected: 0 failures; the three pre-existing skips remain.

- [ ] **Step 5: Document and commit**

`kline/README.md` "Frame gate": the concept is judged at `kline_set_concept`; what the latch covers; `kline_refusal`.

```sh
git commit -am "kline: the concept is judged when it is set; break, DTR, RTS and line settings obey the latch; kline_refusal says what was refused"
```

### Task 3: libkline says which rule and list it enforces; nothing installs with failing tests

Closes the kline half of P3.

**Files:**
- Modify: `kline/src/gate.zig`, `kline/src/capi.zig`, `kline/include/kline.h`, `kline/build.zig`, `kline/README.md`
- Test: `kline/src/capi.zig`

**Interfaces:**
- Consumes: `telegram.version`, `telegram.sha256_12` (task 1).
- Produces, in C: `uint32_t kline_rule_version(void);` (2) and `const char *kline_list_sha256_12(void);` (12 lower-case hex digits, NUL-terminated: the start of the SHA-256 of the `policy/telegrams.json` built in).

- [ ] **Step 1: Write the failing test** (in `capi.zig`)

```zig
test "the C ABI reports the built-in rule version and the allow-list's hash" {
    try std.testing.expectEqual(@as(u32, 2), kline_rule_version());
    var digest: [32]u8 = undefined;
    std.crypto.hash.sha2.Sha256.hash(@embedFile("telegrams_json"), &digest, .{});
    const want = std.fmt.bytesToHex(digest, .lower);
    try std.testing.expectEqualStrings(want[0..12], std.mem.span(kline_list_sha256_12()));
}
```

- [ ] **Step 2: Run it and see it fail**

Run: `(cd kline && zig build test --summary all)`
Expected: compile error, `kline_rule_version` not found.

- [ ] **Step 3: Implement**

`gate.zig`: `pub const rule_version: u32 = telegram.version;` and `pub const list_sha256_12 = telegram.sha256_12;`. `capi.zig`: the two exports (the hash as a comptime NUL-terminated copy). `build.zig`: give the C-ABI test module the anonymous import `telegrams_json` (`../policy/telegrams.json`), and add `b.getInstallStep().dependOn(test_step);` with the comment `No libkline is installed whose tests (and so its telegram cases) fail.`

- [ ] **Step 4: Run the tests and a plain build**

Run: `(cd kline && zig build test --summary all && zig build)`
Expected: 0 failures; `zig build` now runs the tests before it installs.

- [ ] **Step 5: Commit**

```sh
git commit -am "kline: kline_rule_version and kline_list_sha256_12; zig build installs only when the tests pass"
```

### Task 4: Who else holds the cable

Closes the kline half of P8.

**Files:**
- Create: `kline/src/holders.zig`
- Modify: `kline/src/root.zig`, `kline/src/capi.zig`, `kline/include/kline.h`, `kline/src/sys/darwin.zig`, `kline/README.md`
- Test: `kline/src/holders.zig`

**Interfaces:**
- Produces, in Zig: `holders.list(path: []const u8, out: []i32) error{Io}!usize`, the pids, other than the caller's, that have the device at `path` (resolved with `realpath`) open. A missing path is 0.
- Produces, in C: `int kline_cable_holders(const char *path, int32_t *pids, size_t cap);` returning the count (the first `cap` pids are written), or -1 on an error. Opens nothing.

- [ ] **Step 1: Write the failing tests**

```zig
test "a device nobody else has open has no holders, and the caller is not counted" {
    var pty = try Pty.open();
    defer pty.close();
    const fd = std.c.open(pty.slave_path, .{ .ACCMODE = .RDWR, .NOCTTY = true });
    defer _ = std.c.close(fd);
    var pids: [8]i32 = undefined;
    try testing.expectEqual(@as(usize, 0), try list(pty.slave_path, &pids));
}

test "a child that has the device open is listed" {
    var pty = try Pty.open();
    defer pty.close();
    const child = std.c.fork();
    if (child == 0) {
        _ = std.c.open(pty.slave_path, .{ .ACCMODE = .RDWR, .NOCTTY = true });
        libc.sleepNs(5 * std.time.ns_per_s);
        std.c._exit(0);
    }
    defer { _ = std.c.kill(child, std.c.SIG.KILL); _ = std.c.waitpid(child, null, 0); }
    var pids: [8]i32 = undefined;
    var n: usize = 0;
    var tries: usize = 0;
    while (n == 0 and tries < 50) : (tries += 1) { libc.sleepNs(20 * std.time.ns_per_ms); n = try list(pty.slave_path, &pids); }
    try testing.expectEqual(@as(usize, 1), n);
    try testing.expectEqual(@as(i32, child), pids[0]);
}

test "a missing path has no holders" {
    var pids: [1]i32 = undefined;
    try testing.expectEqual(@as(usize, 0), try list("/dev/does-not-exist", &pids));
}
```

- [ ] **Step 2: Run them and see them fail**

Run: `(cd kline && zig build test --summary all)`
Expected: compile error, `holders.zig` missing.

- [ ] **Step 3: Implement `holders.list`**

macOS: `proc_listpidspath(PROC_ALL_PIDS, 0, path_z, 0, buf, size)` from libproc (declare it in `sys/darwin.zig`, checked against the system header as the other declarations there are). Linux: for each numeric directory in `/proc`, `readlink` every entry of `/proc/<pid>/fd` and compare with the resolved path; an unreadable `fd` directory (another user's process) is skipped. Drop the caller's own pid in both.

If the second test fails on macOS because `proc_listpidspath` does not report device nodes, use libproc's per-process route instead: `proc_listpids(PROC_ALL_PIDS, …)`, then `proc_pidinfo(pid, PROC_PIDLISTFDS, …)` and `proc_pidfdinfo(pid, fd, PROC_PIDFDVNODEPATHINFO, …)` for each vnode descriptor, comparing `vip_path`. The tests decide; keep whichever passes.

- [ ] **Step 4: Run the tests, Linux type-check included**

Run: `(cd kline && zig build test --summary all && zig build check-linux)`
Expected: 0 failures.

- [ ] **Step 5: Export, document, commit**

`kline_cable_holders` in `capi.zig` and `kline.h`; a "Cable holders" bullet in the README's C-ABI list.

```sh
git commit -am "kline: kline_cable_holders lists the other processes that have the cable open"
```

### Task 5: The port's own hygiene

Closes the kline parts of P8 (lock file) and P13.

**Files:**
- Modify: `kline/src/port.zig`, `kline/src/session.zig`, `kline/README.md`
- Test: `kline/src/port.zig`, `kline/src/session.zig`

**Interfaces:** none new.

- [ ] **Step 1: Write the failing tests**

In `port.zig`:

```zig
test "a lock path that is a hard link to another file is refused, and that file is left alone" {
    var dir = try TmpDir.create();
    defer dir.cleanup();
    var pty = try Pty.open();
    defer pty.close();
    // victim: mode 0600 in dir; hard-link it to where the lock file for pty.slave_path goes
    // (lockPath(&buf, dir.path, pty.slave_path)).
    try testing.expectError(error.Io, Port.open(pty.slave_path, .{ .require_ftdi = false, .lock_dir = dir.path }));
    // fstat(victim).mode & 0o777 is still 0o600
}

test "an existing lock file keeps its mode" {
    // create the lock file 0600 by hand, open the port, close it: mode is still 0600
}
```

In `session.zig`:

```zig
test "cancel interrupts a paced send during a long inter-byte time" {
    _ = s.setConcept(&bmw_fast_params);
    _ = s.setInterByte(5000);
    // another thread: sleep 50 ms, then s.cancel(true)
    const t0 = libc.monotonicNs();
    try testing.expectEqual(Reason.cancelled, s.send(&ident));
    try testing.expect(libc.monotonicNs() - t0 < 500 * std.time.ns_per_ms);
}
```

- [ ] **Step 2: Run them and see them fail**

Run: `(cd kline && zig build test --summary all)`
Expected: the hard-link test opens the port instead of failing; the paced send takes 5 s.

- [ ] **Step 3: Implement**

Lock file: try `O_CREAT | O_EXCL | O_NOFOLLOW` with mode 0666 and `fchmod` 0666 only on that path; when it exists, open it without `O_CREAT` and without `fchmod`. In both cases `fstat` the descriptor and return `error.Io` unless it is a regular file with exactly one link. `cable_state.zig` keeps its read-only open. `Port.close`: `TIOCCBRK` before `TIOCNXCL`. `writePaced`: wait in slices of at most 10 ms, checking `cancelled` between them.

- [ ] **Step 4: Run the tests**

Run: `(cd kline && zig build test --summary all && zig build check-linux)`
Expected: 0 failures.

- [ ] **Step 5: Commit**

```sh
git commit -am "kline: the lock file is created exclusively and never a hard link; close clears a held break; a paced send can be cancelled"
```

---

# Phase 3: the engine (branch `native/parity-3-engine`)

### Task 6: The binding declares the concept first, owns its port path, and keeps the refusal

Closes P5 (binding half), P12, and the `KLINE_LIB` part of P3.

**Files:**
- Modify: `engine/EdiabasLib.Native/KlineNative.cs`, `KlineLibrary.cs`, `KlineTransport.cs`, `KlineInterface.cs`; `engine/ediabasd-net/LiveCable.cs`
- Test: `engine/EdiabasLib.Native.Tests/KlineInterfaceTests.cs`

**Interfaces:**
- Consumes: `kline_refusal`, `kline_rule_version`, `kline_list_sha256_12`, `kline_cable_holders` (tasks 2 to 4).
- Produces:
  - `public sealed record KlineRefusal(string What, string Reason, uint? Concept, string FrameHex, int FrameLength)` (`FrameHex` is upper-case hex pairs separated by spaces, at most 64 bytes)
  - `KlineTransport.Device(string path, string recordDir, int latencyMs = 1)`; `KlineTransport.Refusal` (`KlineRefusal`, null until latched)
  - `KlineLibrary.RuleVersion() : uint`, `KlineLibrary.ListSha256_12() : string`, `KlineLibrary.CableHolders(string path) : int[]`
  - `ILiveCable.Refusal : KlineRefusal?`

- [ ] **Step 1: Write the failing tests** (replay transports, as the file's other tests use)

```csharp
[Fact] public void Ds2Concept_IsRefusedWhenSet_AndNothingIsSent()
// KlineInterface on a replay; connect; CommParameter = { 0x0006, 9600, 0, 0, 0, 0, 0, 0 }
// → Transport.LastReason == KlineReason.GateRefused
// → Transport.Refusal is { What: "concept", Reason: "ds2", Concept: 0x0006, FrameLength: 0 }

[Fact] public void ConceptDeclaredBeforeConnect_IsJudgedAtConnect_AndARefusalFailsTheConnect()
// transport.SetConcept(new uint[] { 0x010C }) before the port is open (nothing is judged yet);
// iface.InterfaceConnect() is false; LastReason == GateRefused; Refusal.Reason == "unknown_concept"

[Fact] public void RefusedSend_KeepsTheFrame_AfterDisconnect()
// BMW-FAST concept, send 83 12 F1 14 FF FF → refused; InterfaceDisconnect();
// Transport.Refusal is { What: "send", Reason: "service", FrameHex: "83 12 F1 14 FF FF", FrameLength: 6 }

[Fact] public void TheTransportOpensItsOwnPath_NotTheInterfacesComPort()
// KlineTransport.Device("/dev/does-not-exist-a", null); iface.ComPort = "/dev/does-not-exist-b";
// connect fails with NoDevice; the recorded open path (a test hook: KlineTransport.LastOpenPath) is "…-a"

[Fact] public void TheLibraryPath_IsBesideTheAssembly_WhateverKlineLibSays()
// Environment KLINE_LIB = "/nonexistent/libkline.dylib";
// KlineNative.LibraryPath() == Path.Combine(AppContext.BaseDirectory, "libkline.dylib" or "libkline.so")
```

`KlineNative.LibraryPath()` is a new `internal static string` that `Resolve` loads; the tests' assembly already sees internals (`AssemblyInfo.cs`).

- [ ] **Step 2: Run them and see them fail**

Run: `$D test engine/EdiabasLib.Native.Tests`
Expected: compile errors (`Refusal`, the new `Device` signature).

- [ ] **Step 3: Implement**

- `KlineNative.Resolve` loads only `LibraryPath()`; the `KLINE_LIB` lookup and its comment go. Add the four P/Invokes and the `kline_refusal_t` struct.
- `KlineInterface.CommParameter` setter: `Transport.SetConcept(value);` then `base.CommParameter = value;`.
- `KlineTransport`: the path is a constructor argument; `Connect` ignores its `port` parameter; `Connect` returns false when the concept declared at connect is refused; `Check` reads `kline_refusal` into `Refusal` the first time it sees `GateRefused` (the handle is still open then); the comment at the unset delegates becomes: `Left unset on purpose: no ignition query (it would send an F1 F1 FA frame). With send-pulse unset EdiabasLib times wake-ups with break itself; libkline refuses a break without an accepted concept, and EdiabasLib refuses concepts 0 to 3 while AdapterEcho is true.`
- `LiveCable.Device(port, recordDir, latencyMs)` passes `port` to `KlineTransport.Device`; `LiveCable.Refusal` forwards.

- [ ] **Step 4: Run both .NET suites**

Run: `$D test engine/EdiabasLib.Native.Tests && $D test engine/ediabasd-net.Tests`
Expected: 0 failures (the fakes in `ediabasd-net.Tests/Fakes.cs` gain a `Refusal` property).

- [ ] **Step 5: Commit**

```sh
git commit -am "Binding: the concept reaches libkline before EdiabasLib acts on it; the transport opens its own path; the refusal is kept; KLINE_LIB is gone"
```

### Task 7: A refusal latches until the owner clears it

Closes P2, P9 and P10.

**Files:**
- Create: `engine/ediabasd-net/RefusalLatch.cs`
- Modify: `engine/ediabasd-net/NativeEdiabasApi.cs`, `Front.cs`, `Cli.cs`, `StdioServer.cs`, `EdiabasdHost.cs`, `NativeConfig.cs`; `vm-agent/EdiabasAgent.Core/ApiModels.cs`, `EdiabasService.cs`
- Test: `engine/ediabasd-net.Tests/RefusalLatchTests.cs` (new), `NativeEdiabasApiTests.cs`, `FrontTests.cs`, `CliTests.cs`, `StdioServerTests.cs`; `vm-agent/EdiabasAgent.Tests/EdiabasServiceTests.cs`

**Interfaces:**
- Consumes: `ILiveCable.Refusal` (task 6).
- Produces:

```csharp
public sealed record LatchInfo(string At, string? Ecu, string? Job, string What, string Reason, string? Concept, string Frame, int FrameLength);
public interface IRefusalLatch { LatchInfo? Current { get; } void Set(LatchInfo info); bool Clear(); }
public sealed class RefusalLatch(string path) : IRefusalLatch   // the file; NoLatch for tests that want none
public sealed record FrameRefusalDetails(string What, string Reason, string? Concept, string Frame, bool Latched);   // in Core's ApiModels.cs
```

  - `NativeConfig.LatchPath` → `<StateDir>/latch.json`
  - `NativeEdiabasApi(string ecuPath, Func<ILiveCable> liveCable, IVariantCache variants, string? traceDir, IRefusalLatch latch)`
  - `EdiabasdHost.Latch : IRefusalLatch`
  - `NativeHealth` gains `LatchInfo? Latch`
  - CLI: `ediabasd unlatch`
- Rules:
  - `At` is UTC, ISO 8601 with seconds. `Concept` is four hex digits or null. `Ecu`/`Job` are the request's; `Job` is `ENDE` for a refusal found at `End`.
  - `Set` keeps the first refusal: a second `Set` while latched changes nothing.
  - The file is written atomically (temp file, rename), mode 0600. A file that exists but cannot be read or parsed is a latch: `Current` returns `new LatchInfo("", null, null, "latch", "latch_file_unreadable", null, "", 0)`.
  - Latched `job` and `jobs` answer `frame_refused` (403) with this message and `FrameRefusalDetails(…, Latched: true)`:
    `The bridge stopped using the cable at {At}: the frame gate refused a {What} ({Reason}) during {Ecu} {Job}. Every job is refused until the owner runs "ediabasd unlatch" in a terminal.`
  - `ecus`, `describe` and `health` are not affected.
  - A refusal in a job that then times out is still answered `job_timeout`; the latch is set when the worker ends. If the worker never ends, `StdioServer` sets the latch from the live cable's reason (`NativeEdiabasApi.LatchIfRefused()`) before it exits with the stuck code, so the fresh process starts latched.

- [ ] **Step 1: Write the failing tests**

`StdioServerTests.cs`:

```csharp
[Fact] public void AStuckJobWhoseFrameWasRefused_LeavesTheLatchSet_BeforeTheProcessExits()
// host marked stuck, fake live cable with Reason == GateRefused → Run returns StuckExitCode and latch.Current != null
```

`RefusalLatchTests.cs`:

```csharp
[Fact] public void NoFile_IsNotLatched()                    // Current == null
[Fact] public void Set_WritesTheFile_AndANewInstanceReadsIt() // second RefusalLatch(path).Current == info
[Fact] public void Set_Twice_KeepsTheFirst()
[Fact] public void Clear_RemovesTheFile_AndSaysWhetherThereWasOne() // true, then false
[Fact] public void AnUnreadableFile_IsALatch()              // file content "{" → Current.Reason == "latch_file_unreadable"
[Fact] public void TheFile_IsMode0600()                     // File.GetUnixFileMode == UserRead | UserWrite
```

`NativeEdiabasApiTests.cs` (replay cable whose job sends a refused frame, as the file's existing refusal test does):

```csharp
[Fact] public void ARefusedFrame_SetsTheLatch_WithEcuJobAndFrame()
// after the job: latch.Current is { Ecu: "CMD_TEST1", What: "send", Reason: "service" } and Frame is the hex sent

[Fact] public void WhenLatched_ALiveJob_FailsWithoutCreatingACable()
// latch preset; Job(…) → State() == Error, ErrorCode() == NativeErrorCodes.GateRefused; the cable factory was not called

[Fact] public void WhenLatched_AnOfflineJob_StillRuns()      // _JOBS on a .prg answers

[Fact] public void ARefusalDuringEnde_SetsTheLatch()
// fake ILiveCable whose Reason becomes GateRefused when its interface is disposed; End() → latch.Current.Job == "ENDE"
```

`FrontTests.cs`:

```csharp
[Fact] public void Job_WhenLatched_IsFrameRefused_WithLatchedDetails_AndCreatesNoCable()
[Fact] public void Jobs_WhenLatched_IsFrameRefused()
[Fact] public void Describe_AndEcus_WhenLatched_StillAnswer()
[Fact] public void Health_ShowsTheLatch()                   // result.Latch.Reason == "service"
[Fact] public void Unlatch_IsNotAStdioMethod()              // Handle("unlatch", null) → bad_request
```

`CliTests.cs`:

```csharp
[Fact] public void Unlatch_PrintsWhatWasRefused_ClearsIt_AndExits0()
[Fact] public void Unlatch_WhenNotLatched_SaysSo_AndExits0()  // output contains "not latched"
```

`EdiabasServiceTests.cs` (Core):

```csharp
[Fact] public void AFrameRefusal_FromTheScreensOwnRead_FailsTheWholeRequest()
// fake API: _JOBCOMMENTS fails with NativeErrorCodes.GateRefused; a two-item batch → the response is a failure
// with frame_refused, and the second item's job was never started
```

- [ ] **Step 2: Run them and see them fail**

Run: `$D test engine/ediabasd-net.Tests; $D test vm-agent/EdiabasAgent.Tests`
Expected: compile errors for the new types.

- [ ] **Step 3: Implement**

- `RefusalLatch` as specified.
- `NativeEdiabasApi`: `Job` checks `_latch.Current` before it would call `Live()` and fails with `NativeErrorCodes.GateRefused`; `Run` sets the latch when the cable's reason is `GateRefused`, from `cable.Refusal` (a missing refusal detail gives `What: "send"`, `Reason: "unknown"`); `End` disposes the live instance (which runs `ENDE`), then reads the cable's reason and sets the latch with `Job: "ENDE"` before it disposes the cable.
- `NativeEdiabasApi.LatchIfRefused()`: sets the latch from the current live cable when its reason is `GateRefused`; `StdioServer.Run` calls it before returning `StuckExitCode`.
- `Front`: `job` and `jobs` return the latched failure before parsing the body; `Health` fills `Latch`.
- `Cli`: `unlatch` prints `LatchInfo` as indented JSON and clears, or prints `not latched`; it is not offered by `serve`.
- Core `EdiabasService.RunItem`: a screen failure whose code is `ApiErrors.FrameRefused` returns an `ItemRun` with `WholeRequest` set, as the `Execute` path does.

- [ ] **Step 4: Run the suites**

Run: `$D test engine/ediabasd-net.Tests && $D test vm-agent/EdiabasAgent.Tests`
Expected: 0 failures.

- [ ] **Step 5: Commit**

```sh
git commit -am "ediabasd: a gate refusal latches in the state directory until the owner runs ediabasd unlatch; ENDE and the screen's read are covered"
```

### Task 8: `ediabasd` checks its gate and who holds the cable

Closes P3 (engine half) and P8 (engine half).

**Files:**
- Modify: `engine/ediabasd-net/EdiabasdHost.cs`, `NativeEdiabasApi.cs`, `Front.cs`
- Test: `engine/ediabasd-net.Tests/HostTests.cs`, `FrontTests.cs`, `NativeEdiabasApiTests.cs`

**Interfaces:**
- Consumes: `KlineLibrary.RuleVersion`, `ListSha256_12`, `CableHolders` (task 6); `TelegramRule.Embedded` (task 1).
- Produces:

```csharp
public sealed record GateHealth(int? RuleVersion, string? List, bool Matches);
public sealed record CableHolder(int Pid, string Name);
public sealed record CableHealth(string State, string? Port, string? Latency, IReadOnlyList<CableHolder> Holders);
// NativeHealth gains GateHealth Gate
// EdiabasdHost(NativeConfig config, Func<ILiveCable>? liveCable = null,
//              Func<(uint Version, string List)>? gateIdentity = null,
//              Func<string, IReadOnlyList<CableHolder>>? cableHolders = null)
// EdiabasdHost.GateProblem : string?     null when libkline's rule version and list are the engine's own
// NativeEdiabasApi gains a constructor argument Func<string?> cableBusy  (a sentence naming the holder, or null)
```

- Rules:
  - `GateProblem` is non-null when libkline cannot be asked (`EntryPointNotFoundException`, `DllNotFoundException`), when its rule version is not `TelegramRule.Embedded.Version`, or when its list is not the first 12 hex digits of `TelegramRule.Embedded.Sha256`.
  - With a `GateProblem`, `job` and `jobs` answer `telegram_check_unavailable` with `ReasonDetails("gate_mismatch")` and the message `The engine's frame gate is not this engine's own ({GateProblem}), so nothing is sent. Rebuild ediabasd from one checkout.` No cable is created.
  - Before the first live job of a request creates the cable, `cableBusy()` is asked; a non-null answer fails the job with `NativeErrorCodes.Locked` and that text: `{Name} (pid {Pid}) has the cable open; close it first.` The holder's name is the process name, `?` when it cannot be read.
  - `health` lists `Holders` for the resolved port (empty when none or when there is no single port) and never opens the cable.

- [ ] **Step 1: Write the failing tests**

```csharp
// HostTests.cs
[Fact] public void GateProblem_IsNull_WhenVersionAndListMatch()
[Fact] public void GateProblem_NamesAnOlderRule()            // gateIdentity → (1, own list) → contains "rule v1"
[Fact] public void GateProblem_NamesAnotherList()            // (2, "000000000000") → contains "list 000000000000"
[Fact] public void GateProblem_WhenTheLibraryHasNoSuchExport() // gateIdentity throws EntryPointNotFoundException → non-null, no throw

// FrontTests.cs
[Fact] public void Job_WithAGateProblem_IsTelegramCheckUnavailable_AndCreatesNoCable()
[Fact] public void Health_ReportsTheGate()                   // Gate.RuleVersion == 2, Gate.Matches
[Fact] public void Health_ListsCableHolders()                // cableHolders fake → Cable.Holders[0] == new CableHolder(4242, "screen")

// NativeEdiabasApiTests.cs
[Fact] public void AHeldCable_FailsTheLiveJob_AsCableInUse_WithoutOpeningIt()
// cableBusy → "screen (pid 4242) has the cable open; close it first." → ErrorCode() == NativeErrorCodes.Locked,
// ErrorText() contains "screen (pid 4242)"; the cable factory was not called
[Fact] public void AHeldCable_DoesNotStopAnOfflineJob()
```

- [ ] **Step 2: Run them and see them fail**

Run: `$D test engine/ediabasd-net.Tests`
Expected: compile errors.

- [ ] **Step 3: Implement** as the rules say. The host's default `cableHolders` maps `KlineLibrary.CableHolders(path)` through `Process.GetProcessById(pid).ProcessName`.

- [ ] **Step 4: Run the suite**

Run: `$D test engine/ediabasd-net.Tests`
Expected: 0 failures.

- [ ] **Step 5: Commit**

```sh
git commit -am "ediabasd: refuses live requests when libkline's rule or list is not its own, and when another process holds the cable; health reports both"
```

### Task 9: A job never runs on a variant other than the one that was screened

Closes P4.

**Files:**
- Modify: `engine/ediabasd-net/NativeEdiabasApi.cs`; `vm-agent/EdiabasAgent.Core/ApiModels.cs`, `EdiabasErrorMap.cs`
- Test: `engine/ediabasd-net.Tests/VariantCacheTests.cs`; `vm-agent/EdiabasAgent.Tests/NativeErrorMapTests.cs`

**Interfaces:**
- Produces: `NativeErrorCodes.VariantChanged = 9008`; `ApiErrors.VariantChanged = "variant_changed"` (status 409); the error text
  `{GROUP} is {NEW} on this car, but its job was checked against {OLD} (remembered from an earlier session). The job was not run. {NEW} is remembered now: run the same call once more.`
- Rules:
  - Within one request, `NativeEdiabasApi` remembers, per group name, the cached variant an offline (`_`) job used. `Init` clears it.
  - A live job on that group resolves the group at the car as today. If the variant it gets differs (ignoring case) from the remembered one, the new variant is stored, the job is **not** executed, and the state is `Error` with `VariantChanged`. Nothing is sent after the resolution.
  - A live job on a group with nothing remembered in this request runs as today.

- [ ] **Step 1: Write the failing tests** (in `VariantCacheTests.cs`, with its `cmd_ident.grp` fixture and replay)

```csharp
[Fact] public void LiveJob_AfterAScreenOnAStaleVariant_IsVariantChanged_AndDoesNotRun()
// cache: CMD_IDENT → "CMD_TEST2" (stale); Mode = Live; Job("CMD_IDENT", "_JOBCOMMENTS", "<job>", "") runs offline on CMD_TEST2;
// then Job("CMD_IDENT", "<job>", "", "") → State() == Error, ErrorCode() == NativeErrorCodes.VariantChanged,
// ErrorText() names both variants; the replay saw the identification telegrams and no job telegram;
// the cache now holds the resolved variant

[Fact] public void TheSameCallAgain_Runs()
// a second request (Init again): _JOBCOMMENTS now reads the resolved variant; the job runs; State() == Ready

[Fact] public void LiveJob_WithNoScreenInThisRequest_RunsAsBefore()
```

`NativeErrorMapTests.cs`: `9008` maps to `variant_changed`.

- [ ] **Step 2: Run them and see them fail**

Run: `$D test engine/ediabasd-net.Tests`
Expected: the first test runs the job (`State() == Ready`).

- [ ] **Step 3: Implement** as the rules say. The check sits in `Run`, between `ed.ResolveSgbdFile(sgbd)` and `ed.ExecuteJob(job)`.

- [ ] **Step 4: Run the suites**

Run: `$D test engine/ediabasd-net.Tests && $D test vm-agent/EdiabasAgent.Tests`
Expected: 0 failures.

- [ ] **Step 5: Commit**

```sh
git commit -am "ediabasd: a job screened against one variant does not run on another (variant_changed); the cache is corrected"
```

### Task 10: Config and approvals as the VM agent has them

Closes P6 (engine half), P11 and the file modes of P13.

**Files:**
- Modify: `engine/ediabasd-net/NativeConfig.cs`, `EdiabasdHost.cs`, `Front.cs`, `AuditLog.cs`, `VariantCache.cs`
- Test: `engine/ediabasd-net.Tests/NativeConfigTests.cs`, `HostTests.cs`, `FrontTests.cs`

**Interfaces:**
- Consumes: `ApprovalList.Counts`, `ApprovalList.SameAs` (Core).
- Produces: `EdiabasdHost.RefreshApprovals()`; `NativeHealth` gains `ApprovalCounts Approvals`.
- Rules:
  - A key given twice in the config is an error: `config: key "{name}" is given twice`.
  - `Front.Handle` calls `host.RefreshApprovals()` before every request, `health` included. It re-reads the file at `Config.ConfigPath` with `NativeConfig.Load` (a config built in code, with no `ConfigPath`, is never re-read). A good read with another list replaces `Approvals.Current` and logs `reviewedJobs re-read: {pinned} pinned, {ignored} ignored`. A file that is missing or invalid keeps the previous list and warns once per distinct problem. Only `reviewedJobs` is taken from the re-read; every other key keeps its start-up value.
  - `audit.log`, `variants.json` and their temp files are created mode 0600; the state directory 0700.

- [ ] **Step 1: Write the failing tests**

```csharp
// NativeConfigTests.cs
[Fact] public void AKeyGivenTwice_IsAnError()
// {"ecuPath": "<dir>", "reviewedJobs": ["X:Y@111111111111"], "reviewedJobs": []} → errors contain: key "reviewedJobs" is given twice

// HostTests.cs
[Fact] public void RefreshApprovals_PicksUpARemovedPin()
[Fact] public void RefreshApprovals_KeepsTheListWhenTheFileIsHalfWritten()   // file content "{" → Current unchanged, no throw
[Fact] public void RefreshApprovals_DoesNotChangeEcuPathOrPort()

// FrontTests.cs
[Fact] public void Health_ReportsApprovals()   // Approvals.Pinned == 1, Entries == ["X:Y@111111111111"], Hash non-empty
[Fact] public void TheAuditLog_IsMode0600()
```

- [ ] **Step 2: Run them and see them fail**

Run: `$D test engine/ediabasd-net.Tests`
Expected: compile errors and failing assertions.

- [ ] **Step 3: Implement** as the rules say.

- [ ] **Step 4: Run the suite**

Run: `$D test engine/ediabasd-net.Tests`
Expected: 0 failures.

- [ ] **Step 5: Commit**

```sh
git commit -am "ediabasd: a config key given twice is an error; reviewedJobs is re-read at every request and shown in health; state files are owner-only"
```

---

# Phase 4: the Mac server, tools and docs (branch `native/parity-4-mac`)

### Task 11: `bridge_health` and the preflight show and enforce the engine's state

Closes the Mac halves of P2, P3, P6 and P8.

**Files:**
- Modify: `mac-mcp/src/nativeClient.ts`, `format.ts`, `server.ts`, `errors.ts`, `approvalWatch.ts`; `mac-mcp/test/fakeEdiabasd.ts`
- Test: `mac-mcp/test/format.test.ts`, `nativeTools.test.ts`, `approvalWatch.test.ts`

**Interfaces:**
- Consumes: the engine's `health` fields from tasks 7, 8 and 10.
- Produces:
  - `NativeHealthSchema` gains, all optional: `gate: { ruleVersion: number | null, list: string | null, matches: boolean }`, `latch: { at, ecu, job, what, reason, concept, frame, frameLength } | null`, `approvals: { pinned, ignored, entries: string[], hash }`, and `cable.holders: { pid: number, name: string }[]`
  - `formatBridgeHealth(h, macPolicyVersion, mac, macPolicySha256, macTelegramsSha256: string | null)`
  - `gateMismatch(engineList: string | null, macList: string | null): BridgeError` with code `gate_mismatch`
  - `new ApprovalWatch(where?: string)`; `where` defaults to `"in the VM"`, and native passes `"in ediabasd's config on this Mac"`
- Rules for `bridge_health`, one line each, after the cable line:
  - `Frame gate: rule v{n}, list {12 hex}; Mac list {12 hex}.`
  - `WARNING: the engine's frame gate is not built from this Mac's policy/telegrams.json, so every ediabas_* tool refuses with [gate_mismatch]. Rebuild ediabasd from this checkout.` when the lists differ, the engine reports none, or `matches` is false.
  - `WARNING: LATCHED at {at}: the frame gate refused a {what} ({reason}) during {ecu} {job}{, frame …}. Every job is refused until the owner runs "ediabasd unlatch" in a terminal.` when `latch` is set.
  - `WARNING: {name} (pid {pid}) has the cable open. Close it before a session.` per holder.
  - `Approved jobs: {pinned} pinned, {ignored} ignored` and the entries, as `formatHealth` prints them for the VM.
  - Every engine string goes through `clean`.
- Rules for the preflight on native: the policy hash is compared as today; then the engine's `gate.list` must equal the first 12 hex digits of the Mac's `telegramsSha256` and `gate.matches` must be true, else `gateMismatch` is thrown and nothing is sent (a Mac that cannot read its own `policy/telegrams.json` is a mismatch too); then `notice = watch.observe(h.approvals)`.
- The tests' `nativeHealth()` helper gains a matching default: `gate: { ruleVersion: 2, list: TELEGRAMS_SHA.slice(0, 12), matches: true }`, `latch: null`, `approvals: { pinned: 0, ignored: 0, entries: [], hash: "h0" }`, `cable.holders: []`, and `connect` passes `telegramsSha256: TELEGRAMS_SHA`.

- [ ] **Step 1: Write the failing tests**

```ts
// format.test.ts
it("bridge_health shows the gate, and warns when its list is not the Mac's", () => { … });
it("bridge_health warns about a latch, with what was refused", () => {
  const text = formatBridgeHealth({ ...base, latch: { at: "2026-12-01T10:00:00Z", ecu: "NVE_65", job: "STATUS_X", what: "send", reason: "service", concept: "010F", frame: "83 57 F1 2E 01 02", frameLength: 6 } }, 5, mac, sha, tsha);
  expect(text).toContain('WARNING: LATCHED at');
  expect(text).toContain('ediabasd unlatch');
});
it("bridge_health warns about another program holding the cable", () => { … expect(text).toContain("WARNING: screen (pid 4242) has the cable open"); });
it("bridge_health lists the approved jobs", () => { … });
it("bridge_health cleans control characters out of a holder's name", () => { … });

// nativeTools.test.ts, with connect, nativeHealth and StubBackend
it("a gate list that is not the Mac's refuses every ediabas_* tool with gate_mismatch and sends nothing", async () => {
  const backend = new StubBackend();
  const { call } = await connect({ ediabas: backend, nativeHealth: async () => nativeHealth({ gate: { ruleVersion: 2, list: "000000000000", matches: true } }) });
  const r = await call("ediabas_job", { ecu: "NVE_65", job: "IDENT" });
  expect(r.text).toMatch(/^\[gate_mismatch\]/);
  // and the backend recorded no runJob or runJobs call
});
it("an engine that reports no gate is a gate_mismatch", async () => { … });
it("a change to reviewedJobs between two calls is announced once", async () => {
  // nativeHealth answers approvals.hash "h0", then "h1" → the second result contains
  // "[approvals changed] reviewedJobs in ediabasd's config on this Mac changed"; the third does not
});

// approvalWatch.test.ts
it("names where the list lives", () => { expect(new ApprovalWatch("in ediabasd's config on this Mac").observe(…)).toContain("in ediabasd's config on this Mac"); });
```

- [ ] **Step 2: Run them and see them fail**

Run: `(cd mac-mcp && npx vitest run)`
Expected: failures in the new tests only.

- [ ] **Step 3: Implement** as the rules say; add `gate_mismatch` to the error-code list in `errors.ts` and to `skills/bimmer-bridge/references/errors.md`.

- [ ] **Step 4: Run the suite**

Run: `(cd mac-mcp && npx vitest run && npx tsc --noEmit)`
Expected: 0 failures.

- [ ] **Step 5: Commit**

```sh
git commit -am "Mac: bridge_health shows the gate, a latch, cable holders and approvals; a gate that is not this checkout's refuses every ediabas_* tool"
```

### Task 12: The native client waits no longer than the VM client and gives the child only what it needs

Closes P7, the environment part of P3 and the orphan part of P13.

**Files:**
- Modify: `mac-mcp/src/nativeClient.ts`, `server.ts`
- Test: `mac-mcp/test/nativeClient.test.ts`, `nativeTools.test.ts`

**Interfaces:**
- Produces: `NativeClientOptions.queueWaitMs?: number` (default `120_000`); `export const CHILD_ENV_KEYS = ["PATH", "HOME", "USER", "LOGNAME", "SHELL", "LANG", "LC_ALL", "LC_CTYPE", "TMPDIR", "XDG_CONFIG_HOME", "XDG_STATE_HOME", "DOTNET_ROOT"] as const`.
- Rules:
  - A request that has waited `queueWaitMs` for the requests before it is answered `ediabasBusy()` and is never written to the child. The request timeout still starts when the request is written.
  - The child's environment is the listed keys from `process.env` that are set, then `opts.env`.
  - `createAppServer` on native sets `mcp.server.onclose` to call `engine.close()`.

- [ ] **Step 1: Write the failing tests** (fake timers, the file's fake child)

```ts
it("a request that waits 120 s behind another is ediabas_busy and is never written", async () => {
  const first = client.runJob({ ecu: "A", job: "IDENT" });          // never answered
  const second = client.runJob({ ecu: "B", job: "IDENT" });
  await vi.advanceTimersByTimeAsync(120_000);
  await expect(second).rejects.toMatchObject({ code: "ediabas_busy" });
  expect(child.written().filter((l) => l.includes('"B"'))).toHaveLength(0);
  void first.catch(() => {});
});
it("a request that gave up waiting does not hold up the one after it", async () => { … });
it("the child gets only the listed environment", async () => {
  // process.env: KLINE_LIB, EDIABAS_AGENT_TOKEN, HOME, PATH → spawn env has HOME and PATH, not the other two
});
it("opts.env is added to the child's environment", async () => { … });   // the existing test, kept

// nativeTools.test.ts: createAppServer with a fake spawnEdiabasd, an in-memory transport connected
it("closing the server stops the engine", async () => {
  await call("bridge_health");            // starts the child
  await client.close();
  expect(spawned[0]!.killed).toBe(true);
});
```

- [ ] **Step 2: Run them and see them fail**

Run: `(cd mac-mcp && npx vitest run test/nativeClient.test.ts test/nativeTools.test.ts)`
Expected: the new tests fail.

- [ ] **Step 3: Implement.** The queue follows `AgentClient.queued` in `agentClient.ts`: the turn is raced against the timer, and a request that gave up still releases its place when its predecessors finish.

- [ ] **Step 4: Run the suite**

Run: `(cd mac-mcp && npx vitest run && npx tsc --noEmit)`
Expected: 0 failures.

- [ ] **Step 5: Commit**

```sh
git commit -am "Mac: the native queue answers ediabas_busy after 120 s; the child inherits a short list of variables; closing the server stops the engine"
```

### Task 13: What the model is told on native

Closes the wording parts of P2, P6, P10 and P15.

**Files:**
- Modify: `mac-mcp/src/errors.ts`, `formatEdiabas.ts`, `faults.ts`, `server.ts` (`NATIVE_INSTRUCTIONS`, tool descriptions); `skills/bimmer-bridge/SKILL.md`, `skills/bimmer-bridge/references/errors.md`
- Test: `mac-mcp/test/nativeTools.test.ts`, `formatEdiabas.test.ts`, `errorCodesDoc.test.ts`

**Interfaces:**
- Consumes: `FrameRefusalDetails`, `variant_changed`, `gate_mismatch`, `telegram_check_unavailable` with reason `gate_mismatch`.
- Exact texts:
  - `frame_refused` (not latched before this call): `The cable layer's frame gate refused a telegram that could write to the car or reconfigure the cable. Nothing more was sent, and the bridge has stopped: every job is now refused until the owner runs "ediabasd unlatch" in a terminal. Earlier jobs in this request may already have run. Do not look for another job, ECU or tool; tell the user it was refused and what bridge_health shows.`
  - `frame_refused` with `details.latched === true`: the engine's message, then `Do not retry. Tell the user; only they can clear it.`
  - `variant_changed`: the engine's message, then `This is not a refusal: run the same call once more.`
  - `telegram_check_unavailable` on native: the engine's message, then `Tell the user to rebuild ediabasd; nothing can be read until then.`
  - The approval line on native: `To approve this job as it is described now, the user adds "ECU:JOB@<hash>" to reviewedJobs in ediabasd's config on this Mac (bridge_health shows the Ecu folder; the config is ~/.config/bimmer-bridge/config.json unless ediabasdConfig says otherwise). No restart needed.`
  - `faults.ts` `checkAll`: `Nothing was sent to the VM` → `Nothing was sent`.
  - `NATIVE_INSTRUCTIONS` gains: `Call bridge_health first and read it before any other tool. Any WARNING line in it means no read until the user has dealt with it. [frame_refused] ends the session: the bridge is latched until the user clears it.`
  - `dev/car-compare.ts` needs no change: it talks to `ediabasd` directly, where a latch is `frame_refused` and a gate mismatch is `telegram_check_unavailable`, both already in `STOP_CODES`.

- [ ] **Step 1: Write the failing tests**

```ts
it("frame_refused says the bridge has stopped and that earlier jobs may have run", …);
it("a latched frame_refused says not to retry", …);
it("variant_changed says to run the same call once more", …);
it("the approval line on native names ediabasd's config, not the VM's", …);
it("the native instructions say a WARNING in bridge_health means no read", …);
// errorCodesDoc.test.ts already fails until errors.md lists variant_changed and gate_mismatch
```

- [ ] **Step 2: Run them and see them fail**

Run: `(cd mac-mcp && npx vitest run)`

- [ ] **Step 3: Implement** the texts above. `SKILL.md`'s native paragraph says the same three things as `NATIVE_INSTRUCTIONS`; `errors.md` gets rows for `variant_changed`, `gate_mismatch` and the latched `frame_refused`.

- [ ] **Step 4: Run the suites**

Run: `(cd mac-mcp && npx vitest run && npm run test:dev)`
Expected: 0 failures.

- [ ] **Step 5: Commit**

```sh
git commit -am "Mac and skill: what a refusal, a latch, a changed variant and a gate mismatch mean on the native backend"
```

### Task 14: The docs say what the code does

Closes P15.

**Files:**
- Modify: `docs/safety.md`, `docs/api.md`, `docs/superpowers/specs/2026-11-22-native-engine-design.md`, `docs/native/m2-results.md`, `engine/README.md`, `kline/README.md`, `docs/development.md`
- Test: `dev/test/doc-links.test.ts` (existing)

- [ ] **Step 1: `docs/safety.md`: a "Native engine" section** after the rules table, with one row per rule 1 to 10 and 3a, each naming the enforcing file as the VM table does:

| Rule | Native enforcement to cite |
|---|---|
| 1 | No route into anything; `bridge_health` warns when another process holds the cable (`kline/src/holders.zig`, `Front.cs` `Health`) |
| 2, 3 | Same policy file and Core classes (`EdiabasdHost.cs`); the Mac's check before the child is asked (`server.ts`) |
| 3a | `kline/src/gate.zig` and `session.zig`: rule v2, judged before a byte is written, the concept judged when set, line signals latched; the latch file (`RefusalLatch.cs`), cleared only by `ediabasd unlatch`; gate identity (`EdiabasdHost.GateProblem`, the Mac's `gate_mismatch`). State what is absent: no second, independent check of what was sent (the VM has the trace check) |
| 4 | `flock` and `TIOCEXCL` (`port.zig`), and the holder check before each live request (`NativeEdiabasApi.cs`) |
| 5 | Port opened on `xconnect`, closed at `End`; a stuck job ends by the process exiting (the accepted difference) |
| 6 | No listener |
| 7 | Reads `ecuPath`; writes only the state directory, `traceDir`, `recordDir`, owner-only |
| 8 | No setter in the protocol or CLI; the port path is fixed at construction |
| 9 | `AuditLog.cs` and the Mac's audit; the latch file holds the refused frame |
| 10 | Unchanged working rule |

- [ ] **Step 2: `docs/api.md`, "`ediabasd` stdio"**: the `health` additions (`gate`, `latch`, `approvals`, `cable.holders`), the latched `frame_refused` with `FrameRefusalDetails`, `variant_changed`, `telegram_check_unavailable` / `gate_mismatch`, `ediabasd unlatch` (CLI only), approvals re-read at every request, and the break grace corrected to 10 s.

- [ ] **Step 3: The design spec** gets a section "Amendments after the parity review (2026-11-30)" listing: the Mac's policy check stays on native; the latch; gate identity and no `KLINE_LIB`; the concept judged when set, and that "send-pulse unsupported" does not by itself prevent wake-ups; `variant_changed` in place of "resolve first"; `ecus`/`describe`/`job`/`jobs`/`health` plus the CLI's `unlatch`. Its "Safety, re-mapped" table gets one line pointing to `docs/safety.md`.

- [ ] **Step 4: `docs/native/m2-results.md`**: a checklist before trip BC: `bridge_health` shows no `WARNING` line and `Frame gate: rule v2`; nothing else has the cable open; `recordDir` is set under `~/m2/`; after any `[frame_refused]` the session ends and the latch is cleared only after the recording has been read. Correct the line that calls `STATUS_BORDNETZSPANNUNG` gate-refused (it is an exact allowed telegram).

- [ ] **Step 5: READMEs and development notes**: `engine/README.md` (no `KLINE_LIB`; `ediabasd unlatch`; state files), `kline/README.md` (already updated per task; check it reads as one piece), `docs/development.md` (the suite commands; `zig build` in `kline/` now runs the tests).

- [ ] **Step 6: Run the doc tests and commit**

Run: `(cd mac-mcp && npm run test:dev && npx vitest run test/errorCodesDoc.test.ts)`
Expected: 0 failures.

```sh
git commit -am "Docs: the native engine's safety rules by file, the ediabasd health and error additions, and the checklist before trip BC"
```

---

# Phase 5: verification and next steps (no code)

### Task 15: Whole-branch check

- [ ] **Step 1: Every suite, from a clean build**

```sh
git clean -xfd kline/zig-out kline/.zig-cache engine/*/bin engine/*/obj
```

then the suite commands from Global Constraints, then `./release.sh --no-build`.
Expected: 0 failures; versions agree.

- [ ] **Step 2: One rule in the tree.** After the merge `kline/` and `gate/` compile the same `gate/src/rule.zig` and `policy/telegrams.json`, so there is nothing left to compare by fuzzing. Confirm it: `grep -n '"\.\./gate/src\|"\.\./policy' kline/build.zig` shows only those shared paths, and the kline test run reports the case test over `policy/telegram-cases.json` as passed.

- [ ] **Step 3: An independent re-review.** Fresh reviewers, given the spec's findings table and the merged branch, one question each: (a) is each of P1 to P13 closed, with the test that proves it; (b) what did the fixes add that the VM engine does not have (the latch file, `unlatch`, the holder check, `variant_changed`) and can any of it be used to weaken a rule. The coordinator checks every claim against the code, as in the first review. Findings rated high or above are fixed before task 16.

### Task 16: Desk session (the owner; the cable on the Mac, not in the car)

Each line is a check with its expected result; results go in `docs/native/m2-results.md`.

- [ ] `bridge_health`: `Frame gate: rule v2, list …; Mac list …` with the same 12 digits, no `WARNING` line, `Approved jobs: 0 pinned, 0 ignored`.
- [ ] `ediabasd job UTILITY STATUS_UBATT` and `ediabasd job TMODE LESE_SPANNUNG_KL30`: both answer (no concept is declared; nothing latches).
- [ ] With `screen /dev/cu.usbserial-…` open in another terminal: `bridge_health` warns `screen (pid …) has the cable open`; `ediabasd job UTILITY STATUS_UBATT` answers `cable_in_use` naming it. Close `screen`; both recover.
- [ ] Latch drill: `ediabasd job <a DS2 SGBD from the Ecu folder> IDENT`. Expected `frame_refused`; the recording under `recordDir` shows a `refused` event with `what` `concept` and **no** `send`, `break`, `dtr`, `rts` or `line` event after the `open`. `bridge_health` shows `WARNING: LATCHED`. `ediabasd job UTILITY STATUS_UBATT` is refused. A new Claude session still sees the latch. `ediabasd unlatch` prints the refusal; `bridge_health` is clean again.
- [ ] Edit `reviewedJobs` in the native config while a session is open: the next tool result starts with `[approvals changed]`.
- [ ] Give a key twice in the config: `ediabasd health` exits 78 naming the key.

### Task 17: After the desk session

- [ ] **Trip BC**, by the procedure in `docs/native/m2-results.md` with the checklist from task 14, only when tasks 15 and 16 have passed. Its job lists were screened against rule v1; re-run `dev/gate-screen` against the merged gate first and regenerate `dev/m2/gate-refused.json`.
- [ ] **Decide the default backend** only after trip BC matches the VM (the design's M2 acceptance).
- [ ] **Open, not planned here** (from the spec): pinning the line rate and framing to the concept; read services accepted by service ID alone; the 16-bit length form; a second, independent check of what was sent natively (judging the libkline recording after each request, as the VM's trace check judges `IFH.trc`); `Last cable use` in `bridge_health`.
