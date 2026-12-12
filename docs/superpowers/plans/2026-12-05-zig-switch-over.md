# Switch-over to the Zig Engine (P7) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** On the native backend the MCP server starts one engine, the Zig `ediabasd`, by default; the .NET engine is a reference the owner can point back at with one config key, and nothing in the server knows about a .NET runtime or a second engine.

**Architecture:** The Mac server keeps one `NativeClient` child. The describe-engine route (`SplitBackend`, `describeEnginePath`, its health lines and warnings) and `dotnetRoot` are removed; `ediabasdPath` defaults to `ediabasd/zig-out/bin/ediabasd`. `ediabas_describe` on native reads through the engine's `describeFile` as the VM backend does through the agent, so it shows what each job sends and reads tables. `dev/update-mac.sh` builds `kline/` and `ediabasd/` before the Mac server, and `dev/reference-engine.sh` is the rollback: a wrapper that starts the .NET engine with its runtime, usable as `ediabasdPath`.

**Tech Stack:** TypeScript on Node 24 with vitest and zod (`mac-mcp/`, `dev/`), bash (`dev/update-mac.sh`, `dev/reference-engine.sh`), Python 3 (`dev/serve.py`), Zig 0.16.0 only as a build the script runs. No Zig or C# source changes.

**Spec:** [docs/superpowers/specs/2026-12-04-native-engine-remaining-roadmap.md](../specs/2026-12-04-native-engine-remaining-roadmap.md), phase P7 and goal 2 ("The MCP server starts only that binary. The .NET engine is a test reference, built by dev tooling only"). The stdio contract the server speaks is [docs/api.md, "`ediabasd` stdio"](../../api.md#ediabasd-stdio-native-engine).

## Depends on

This plan was written on 2026-12-05, before plans 3 to 6 were built. It assumes exactly this; if any line is not true when the plan starts, amend the plan first.

- **Trip E passed** (roadmap P6): the Zig engine's telegrams and results at the car matched the .NET engine's, written up in `docs/native/m3-results.md`, and Ryan has read it.
- **The Zig `ediabasd` answers `job`, `jobs`, `describe`, `describeFile`, `ecus` and `health`** as `docs/api.md` says, with `"engine": "ediabasd-zig"` and `"version"` equal to the repo's `VERSION` file (`ediabasd/src/health.zig:16-19` today). `ediabasd unlatch` and `--config` work as today (`ediabasd/src/main.zig`).
- **`zig build` in `ediabasd/` installs `zig-out/bin/ediabasd` only when its tests pass** and still links `kline/` as a Zig module, so the binary needs no dylib and no runtime (`ediabasd/build.zig`).
- **The Zig engine's config keys are the .NET engine's** (`ecuPath`, `port`, `jobTimeoutSeconds`, `maxJobTimeoutSeconds`, `reviewedJobs`, `traceDir`, `recordDir`, `latencyMs`; `ediabasd/src/config.zig:48`), read as strict JSON (decision D6).
- **PR #49 is merged**: `backend` defaults to `native`, and to `vm` when `EDIABAS_AGENT_URL` is set (`mac-mcp/src/config.ts`, `backendText`). Line numbers below are `origin/main`'s at `1af14ae`, before PR #49; its one-line change moves nothing this plan names.
- **The .NET engine still builds** with `dotnet build -c Release engine/ediabasd-net` and reports `"engine": "ediabasd-net"`, version `0.1.0` (`engine/ediabasd-net/Ediabasd.csproj:14`).

## What this plan changes in the roadmap's P7

Found while reading the code. Task 7 records these in the roadmap's amendments.

- **`dev/update-mac.sh` builds no .NET today**, so nothing is taken out of it: the .NET build is a hand step in `docs/development.md`, which this plan removes from the install path. The script gains the two Zig builds.
- **"`table` and Sends lines are enabled on native" is done by sharing the VM's path.** `EdiabasBackend` already has `describeFileJobs`, `describeFileJob` and `describeFileTable` on both backends; the tool handler held native back with `!native` (`mac-mcp/src/server.ts:646`). After this plan both backends take the file path by default. `fromFile: false` on native is no longer ignored: it asks the engine's `describe`, which is how a group file (`.grp`) is described. A group file asked for by the default path falls back to it automatically, since on native neither path sends anything.
- **A rollback needs somewhere for the .NET runtime's path to live once `dotnetRoot` goes.** New: `dev/reference-engine.sh`, a wrapper that sets `DOTNET_ROOT` and execs the Release build. The rollback is one key, `ediabasdPath`, naming it. The Mac server stops passing `DOTNET_ROOT` to its child at all.
- **`EDIABASD_DESCRIBE_PATH` goes with `describeEnginePath`.** The roadmap names only the key.
- **The retired keys get their own warning**, not the generic `unknown key` one, so an old `config.local.json` says what happened.
- **`bridge_health` says when the engine is not the default one**, and warns when the Zig engine's version is not the Mac server's (a build that failed or was skipped). Neither is in the roadmap.
- **`dev/preflight-check.ts` learns the native backend.** The pre-flight cache is stamped with the engine's name and version (`mac-mcp/src/server.ts:349`), so the switch empties it; the regression run is the desk proof that no pre-flight verdict changed with the engine, and today the tool can only ask the VM agent.
- **`engineError` keeps the engine's `details`**, as `agentError` does (`mac-mcp/src/errors.ts:321`). Without it the group-file fallback cannot see the reason, and `mac-mcp/src/faultText.ts:61` never sees `group_file` on native today.

## Global Constraints

- Nothing in tasks 1 to 7 talks to a car, opens a device or uses a `bimmer-bridge` MCP tool. Never `ssh ediabas-vm`. `~/m2` is not read or changed. Task 8 is the owner's, at the desk, with no cable.
- No file under `ediabasd/`, `kline/`, `gate/`, `engine/` or `vm-agent/` is modified, except `engine/README.md` and `ediabasd/README.md` in task 7. `third_party/ediabaslib` is not touched.
- The VM backend stays: `agentClient.ts`, the `vm_*` tools, `vm-setup/`, `release.sh` and the `backend` key are not changed. Removing them is plan 11.
- Plan 8's subjects are left as they are: `fa.trc`, `ediabas_module_check`'s wording, `describeFile`'s `detail` (`mac-mcp/src/nativeClient.ts`, the `bad_request` in `describeFileJobs`) and the `vm_*` tools' future.
- No tool is added or removed, and no tool's name changes. Every tool keeps `readOnlyHint: true`.
- A `WARNING` line in `bridge_health` means "no read until the user has dealt with it" (`NATIVE_INSTRUCTIONS`, `mac-mcp/src/server.ts:74`). A line that is only information must not start with `WARNING`.
- Text shown to Claude on the native backend never says "the VM" except to name the VM backend (the existing test "no tool description on native says the VM, but for naming the VM backend").
- Every error code the server can produce stays listed in `docs/tools.md`'s "Errors" section (`mac-mcp/test/errorCodesDoc.test.ts`); this plan adds no code.
- No BMW file enters the repo (`dev/check-no-bmw-files.sh` before every commit).
- Node is 24; Zig is `/opt/homebrew/bin/zig` (0.16.0); .NET is `DOTNET_ROOT=/opt/homebrew/opt/dotnet@10/libexec` with `/opt/homebrew/opt/dotnet@10/bin/dotnet`.
- Work in a worktree, on branch `native/zig-7-switch-over` off `main`; one pull request. Commit messages follow the repo's style: a component, a colon, a plain sentence. Commit after each task; never `git add -A` (name the files).
- Suite commands, used by every task's last step (tasks 1 to 4 and 6 need only the first two lines; task 5 adds the third):

```sh
(cd mac-mcp && npm run typecheck && npx vitest run)
(cd mac-mcp && npm run typecheck:dev && npm run test:dev)
python3 -m unittest dev/test_serve.py && bash -n dev/update-mac.sh && bash -n dev/reference-engine.sh
dev/check-no-bmw-files.sh
```

## Review Focus

What the roadmap implies but does not spell out, most likely first. Each has its test in the task named.

1. **An old `config.local.json`**: `dotnetRoot` or `describeEnginePath` still in it, or `ediabasdPath` still naming the .NET binary. The retired keys are a warning each and the server starts; a relative value in a retired key is not a config error; an `ediabasdPath` naming a .NET build that cannot find its runtime fails with a message that names the rollback wrapper. Tasks 2 and 3.
2. **A Zig binary that is missing, stale or too old**: never built (`ENOENT`), built before it could run jobs (`no_interpreter`), or built from another release (version differs). Each message tells the user to run `dev/update-mac.sh`; none tells them to name a .NET engine. Task 3.
3. **The owner's `~/.config/bimmer-bridge/config.json` is not strict JSON**: the only engine now exits 78 at start. The tool error carries the engine's last line on stderr, which says what was wrong. Task 1 (the describe engine's test for this, kept for the one engine).
4. **A group file on the default describe path**: `ediabas_describe` of a `.grp` name answers as it does today (through the cached variant, `needs_car` when there is none), and `table` on a group file says why it cannot be read without sending the reader to the VM. Task 4.
5. **`dev/update-mac.sh` without Zig, with another Zig, or with a failing engine build**: it stops before it builds the Mac server, so a new server never runs beside an old engine. Task 5.

---

## File structure

```
mac-mcp/src/splitBackend.ts, mac-mcp/test/splitBackend.test.ts     deleted                                   (task 1)
mac-mcp/src/server.ts          one child; preflight without the describe engine; ediabas_describe          (tasks 1, 2, 4)
mac-mcp/src/format.ts          formatBridgeHealth without the describe engine; the engine's lines          (tasks 1, 3)
mac-mcp/src/errors.ts          the engine's hints and mismatch texts; engineError keeps details            (tasks 1, 3, 4)
mac-mcp/src/config.ts          the default path, the retired keys                                          (task 2)
mac-mcp/src/nativeClient.ts    no DOTNET_ROOT, no unavailableHint                                           (tasks 1, 2)
mac-mcp/src/formatEdiabas.ts   the file formatters say where the file was read                             (task 4)
mac-mcp/src/preflight.ts       nativeHealthStamp                                                            (task 6)
dev/serve.py, dev/test_serve.py                 the keys config.local.json may hold                        (task 2)
dev/update-mac.sh              builds kline/ and ediabasd/                                                 (task 5)
dev/reference-engine.sh        new: the .NET engine as ediabasdPath                                        (task 5)
dev/test/update-mac.test.ts    new: both scripts, run in a copied tree with a stub zig                     (task 5)
dev/preflight-check.ts, dev/test/preflightCheck.test.ts     the native backend                             (task 6)
config.local.example.json, README.md, docs/tools.md, docs/install.md, docs/development.md,
docs/architecture.md, docs/safety.md, docs/api.md, docs/at-the-car.md, mac-mcp/README.md,
engine/README.md, ediabasd/README.md, dev/README.md, skills/bimmer-bridge/SKILL.md,
skills/bimmer-bridge/references/errors.md, references/changelog.md, the roadmap                            (task 7)
docs/native/m3-results.md      the desk check's results                                                    (task 8)
```

Tasks 1 to 4 run in order (each leaves `npm run typecheck` clean). Task 5 touches no TypeScript source and can be built at the same time as tasks 1 to 4. Task 6 needs task 2. Task 7 needs all of them; task 8 needs the pull request merged.

---

### Task 1: one engine in the server

Remove the describe-engine route. `describeEnginePath` is still parsed by `config.ts` after this task and simply has no reader; task 2 retires it.

**Files:**
- Delete: `mac-mcp/src/splitBackend.ts`, `mac-mcp/test/splitBackend.test.ts`
- Modify: `mac-mcp/src/server.ts` (`ServerParts.describeHealth` at :135-138, `describeFailure` :284, `preflight` :338-379, the callers at :579-581 and :643-677, `bridge_health` :555-556, `withWarning` :1385, `describeEngineStatus` and `DESCRIBE_ENGINE_TIMEOUT_MS` :1393-1405, `AppDeps.describeEngineTimeoutMs` :1422, `createAppServer` :1485-1525)
- Modify: `mac-mcp/src/format.ts:359-415` (`DescribeEngineStatus`, `describeEngineLine`, `approvalsDiffer`, `describeApprovalsLines`, `describeApprovalsWarning`), `:423-473` (`formatBridgeHealth`)
- Modify: `mac-mcp/src/errors.ts:112-123` (`describePolicyMismatch`), `:160-162` (`DESCRIBE_ENGINE_UNAVAILABLE_HINT`)
- Modify: `mac-mcp/src/nativeClient.ts:99-100` (`unavailableHint`)
- Test: `mac-mcp/test/nativeTools.test.ts`, `mac-mcp/test/format.test.ts`, `mac-mcp/test/nativeClient.test.ts`

**Interfaces:**
- Produces: `ServerParts` without `describeHealth`. `preflight(): Promise<{ notice: string | null }>` (no parameter). `formatBridgeHealth(h, macPolicyVersion, mac, macPolicySha256, macTelegramsSha256, unlatchCommand = "ediabasd unlatch", macPolicyRevision: string | null = null, pinNotes: Record<string, string> = {})`: `pinNotes` moves up one place. `NativeClientOptions` without `unavailableHint`; `engineUnavailable(binary, detail?, stderrLine?)` without the hint parameter (it always uses `ENGINE_UNAVAILABLE_HINT`).

- [ ] **Step 1: Write the failing tests**

In `mac-mcp/test/nativeTools.test.ts`, inside `describe("createAppServer", …)`, replace the whole `describe("describeEnginePath", …)` block (:1008-1191) with:

```ts
describe("one engine", () => {
  it("one child answers ediabas_describe, ediabas_list_ecus and ediabas_job", async () => {
    const a = await app({ EDIABAS_BACKEND: "native" }, {}, [
      { answer: { ok: true, result: nativeHealth() } },
      { answer: { ok: true, result: { ecuPath: "/ecu", count: 0, truncated: false, files: [] } } },
    ]);
    try {
      expect((await a.call("ediabas_list_ecus")).isError).toBeFalsy();
      expect(a.spawned).toHaveLength(1);
      expect(a.methods(a.log())).toEqual(["health", "ecus"]);
    } finally {
      a.close();
    }
  });

  it("an engine that exits 78 on a config error says what was wrong", async () => {
    const a = await app({ EDIABAS_BACKEND: "native" }, {}, [
      { stderr: "ediabasd: /h/.config/bimmer-bridge/config.json: line 3: a trailing comma is not strict JSON\n", exit: 78 },
    ]);
    try {
      const r = await a.call("bridge_health");
      expect(r.text).toMatch(/^\[engine_unavailable\]/);
      expect(r.text).toContain("ediabasd exited with code 78");
      expect(r.text).toContain("(its last line on stderr: ediabasd: /h/.config/bimmer-bridge/config.json: line 3: a trailing comma is not strict JSON)");
    } finally {
      a.close();
    }
  });
});
```

(`app`, `nativeHealth`, `a.spawned`, `a.methods` and the script steps are the file's own. `app` loses what served the second child: the `ZIG` constant, `describeScript`, `describeEngineTimeoutMs`, `describeLogPath` and `describeLog`.)

In `describe("native preflight", …)` delete the six describe-engine cases: "a describe engine whose policy differs, or did not load, …", "the job engine's own policy and gate are checked before the describe engine's", "a describe engine that cannot be asked is logged once …", "a describe engine with the Mac's policy lets every tool through", and the whole `describe("a describe engine whose approvals are not the job engine's", …)`.

In `mac-mcp/test/format.test.ts`: delete the `describeApprovalsWarning` import and every case that passes a `describeEngine` argument or expects `Describe engine`; change each remaining `formatBridgeHealth(…, undefined, null, undefined, notes)` call to `formatBridgeHealth(…, undefined, null, notes)`. Add:

```ts
it("bridge_health has no describe-engine line", () => {
  expect(formatBridgeHealth(base, 5, mac, sha, tsha)).not.toMatch(/[Dd]escribe engine/);
});
```

In `mac-mcp/test/nativeClient.test.ts` delete the cases that pass `unavailableHint`.

- [ ] **Step 2: Run them and see them fail**

Run: `(cd mac-mcp && npx vitest run test/nativeTools.test.ts test/format.test.ts)`
Expected: FAIL, the typecheck of the changed `formatBridgeHealth` calls among them.

- [ ] **Step 3: Remove the describe engine**

In `server.ts`: `createAppServer` builds one `NativeClient` and passes `ediabas: engine`; `onclose` closes it. `preflight` loses its parameter, the `parts.describeHealth` block and `describeWarning`; `ediabas_list_ecus` and `ediabas_describe` return their text without `withWarning`, which is deleted with `describeEngineStatus`, `DESCRIBE_ENGINE_TIMEOUT_MS`, `describeFailure` and `AppDeps.describeEngineTimeoutMs`. In `format.ts`, `errors.ts` and `nativeClient.ts`, delete the symbols listed under Files and give `formatBridgeHealth` and `engineUnavailable` the signatures under Interfaces.

- [ ] **Step 4: Run the suites**

Run: `(cd mac-mcp && npm run typecheck && npx vitest run)` and `grep -rn "describeHealth\|SplitBackend\|DescribeEngineStatus\|DESCRIBE_ENGINE" mac-mcp/src mac-mcp/test`
Expected: PASS, and the grep prints nothing.

- [ ] **Step 5: Commit**

```bash
git rm mac-mcp/src/splitBackend.ts mac-mcp/test/splitBackend.test.ts
git add mac-mcp/src/server.ts mac-mcp/src/format.ts mac-mcp/src/errors.ts mac-mcp/src/nativeClient.ts mac-mcp/test/nativeTools.test.ts mac-mcp/test/format.test.ts mac-mcp/test/nativeClient.test.ts
git commit -m "MCP server on native: one engine; the describe-engine route, its health lines and its warnings are gone"
```

---

### Task 2: the Zig binary is the default; `dotnetRoot` and `describeEnginePath` are retired

**Files:**
- Modify: `mac-mcp/src/config.ts` (`LOCAL_KEYS` :13-34, `DEFAULT_EDIABASD_PATH` :36-37, `Config` :157-176, `LocalConfig` :224-228, `readLocalConfig` :533-605, `loadConfig` :680-702 and the returned object)
- Modify: `mac-mcp/src/server.ts:1476-1483` (the `env` passed to `NativeClient`)
- Modify: `mac-mcp/src/nativeClient.ts:86` (`CHILD_ENV_KEYS`), `:95-96` (the `env` option), `:283` and `:345-352` (`childEnv`)
- Modify: `dev/serve.py:63-69` (`NATIVE_KEYS`), `dev/test_serve.py` (the case near :543)
- Test: `mac-mcp/test/config.test.ts`, `mac-mcp/test/nativeClient.test.ts`, `mac-mcp/test/nativeTools.test.ts`

**Interfaces:**
- Produces: `DEFAULT_EDIABASD_PATH` ends in `/ediabasd/zig-out/bin/ediabasd`. `Config` has no `dotnetRoot` and no `describeEnginePath`. `export const RETIRED_KEYS: Readonly<Record<string, string>>` in `config.ts`, the key and why it is retired. `CHILD_ENV_KEYS` without `"DOTNET_ROOT"`. `NativeClientOptions` without `env`: `DOTNET_ROOT` was its only use (the tests' fake engine gets its script through the `spawn` function, not through it), and `childEnv()` takes no argument. `serve.RETIRED_KEYS` in `dev/serve.py`, the same two names.

- [ ] **Step 1: Write the failing tests**

In `mac-mcp/test/config.test.ts`, delete "EDIABASD_DESCRIBE_PATH sets the describe engine's path on native, …", "EDIABASD_DESCRIBE_PATH is ignored on the VM backend", "config.local.json describeEnginePath is read on native, …" and "config.local.json describeEnginePath is ignored with backend vm"; take `dotnetRoot` out of "config.local.json backend is read, and the env wins" and out of the default object in "uses the documented defaults when nothing is set" (with `describeEnginePath`); cut the `it.each` of relative engine paths to `["ediabasdPath", "ediabasdConfig"]`. Add, importing `DEFAULT_EDIABASD_PATH` and `RETIRED_KEYS`:

```ts
it("the default engine is this checkout's Zig build", () => {
  expect(DEFAULT_EDIABASD_PATH).toBe(join(import.meta.dirname, "..", "..", "ediabasd", "zig-out", "bin", "ediabasd"));
  expect(loadConfig({}, "/h").config.ediabasdPath).toBe(DEFAULT_EDIABASD_PATH);
});

it("EDIABASD_DESCRIBE_PATH is retired: a warning, and nothing reads it", () => {
  const { config, warnings } = loadConfig({ EDIABAS_BACKEND: "native", EDIABASD_DESCRIBE_PATH: "/zig/ediabasd" }, "/h");
  expect(warnings).toEqual(["EDIABASD_DESCRIBE_PATH is no longer used: the one engine (EDIABASD_PATH, else ediabasdPath) answers every request. Unset it."]);
  expect(config).not.toHaveProperty("describeEnginePath");
  expect(config.backendError).toBeUndefined();
});
```

and inside `describe("config.local.json", …)`:

```ts
it("dotnetRoot and describeEnginePath are retired: a warning each, the other keys still load", () => {
  write({ backend: "native", ediabasdConfig: "~/m2/e.json", dotnetRoot: "/opt/dotnet", describeEnginePath: "/zig/ediabasd" });
  const { config, warnings } = loadConfig({}, "/h", path);
  expect(warnings).toEqual([
    `${path}: dotnetRoot is no longer used: the engine is the Zig ediabasd, which needs no .NET runtime. Remove the key.`,
    `${path}: describeEnginePath is no longer used: the one engine (ediabasdPath) answers every request. Remove the key.`,
  ]);
  expect(config.ediabasdConfig).toBe("/h/m2/e.json");
  expect(config).not.toHaveProperty("dotnetRoot");
  expect(config.backendError).toBeUndefined();
});

it("a retired key with a relative or non-string value is still only retired, never a config error", () => {
  write({ backend: "native", dotnetRoot: "dotnet", describeEnginePath: 5 });
  const { config, warnings } = loadConfig({}, "/h", path);
  expect(warnings).toHaveLength(2);
  expect(warnings.every((w) => w.includes("is no longer used"))).toBe(true);
  expect(config.backendError).toBeUndefined();
});

it("the unknown-key warning does not list the retired keys as known", () => {
  write({ vmname: "x" });
  expect(loadConfig({}, "/h", path).warnings[0]).not.toMatch(/dotnetRoot|describeEnginePath/);
});
```

In `mac-mcp/test/nativeClient.test.ts`, replace the two `DOTNET_ROOT` cases (the one at :263-265 and the one that stubs it at :458-460) with:

```ts
it("DOTNET_ROOT in the server's environment does not reach the child", async () => {
  vi.stubEnv("DOTNET_ROOT", "/from/process");
  expect(CHILD_ENV_KEYS).not.toContain("DOTNET_ROOT");
  await client([{ answer: { ok: true, result: ecus } }]).listEcus();
  expect(readLog()[0]!.dotnetRoot).toBeNull();
});
```

In `mac-mcp/test/nativeTools.test.ts`, rename "EDIABAS_BACKEND=native starts ediabasd with its config and DOTNET_ROOT, and bridge_health answers" to "… with its config, and bridge_health answers", drop `dotnetRoot` from its local config and change its last assertion to:

```ts
expect(a.log()[0]).toMatchObject({ argv: ["serve", "--config", "/m2/e.json"], dotnetRoot: null });
```

In `dev/test_serve.py`: `test_native_backend_keys_are_known_and_left_to_the_mcp_server` (:539-545) keeps its assertion as it is, `({"vmName": "Win11"}, [])` for a file holding `"dotnetRoot": 5`, and gains `"describeEnginePath": "/zig/ediabasd"` in that file: a retired key is skipped without a warning (the MCP server gives it). `test_local_config_keys_match_the_mcp_server` (:532-537) already holds `serve.LOCAL_KEYS` to `config.ts`'s; add beside it:

```python
def test_retired_keys_match_the_mcp_server(self):
    config_ts = (Path(__file__).resolve().parent.parent / "mac-mcp" / "src" / "config.ts").read_text(encoding="utf-8")
    block = re.search(r"export const RETIRED_KEYS[^=]*= \{(.*?)\};", config_ts, re.S).group(1)
    self.assertEqual(tuple(re.findall(r"^\s*(\w+):", block, re.M)), serve.RETIRED_KEYS)
```

- [ ] **Step 2: Run them and see them fail**

Run: `(cd mac-mcp && npx vitest run test/config.test.ts test/nativeClient.test.ts test/nativeTools.test.ts)`
Expected: FAIL (`RETIRED_KEYS` is not exported; the default path is the .NET build's).

- [ ] **Step 3: Change `config.ts`**

`DEFAULT_EDIABASD_PATH = fileURLToPath(new URL("../../ediabasd/zig-out/bin/ediabasd", import.meta.url))`. Remove `dotnetRoot` and `describeEnginePath` from `LOCAL_KEYS`, `Config`, `LocalConfig`, the string-key chain at :601-605 and `loadConfig`. Add:

```ts
/** Keys an older config.local.json may still hold: each is a warning that says why, and is ignored. */
export const RETIRED_KEYS: Readonly<Record<string, string>> = {
  dotnetRoot: "the engine is the Zig ediabasd, which needs no .NET runtime",
  describeEnginePath: "the one engine (ediabasdPath) answers every request",
};
```

`readLocalConfig` checks `RETIRED_KEYS` after the `_` test and before the unknown-key test, pushes `` `${path}: ${key} is no longer used: ${why}. Remove the key.` `` and continues, whatever the value's type. `loadConfig` pushes the `EDIABASD_DESCRIBE_PATH` warning (the text in the test) when that variable is set and not blank, on either backend.

- [ ] **Step 4: Change the callers**

`server.ts`: the `NativeClient` gets no `env`. `nativeClient.ts`: `"DOTNET_ROOT"` leaves `CHILD_ENV_KEYS`, the `env` option goes, and `childEnv()` returns only the listed variables that are set. `dev/serve.py`: `NATIVE_KEYS = ("backend", "ediabasdPath", "ediabasdConfig")`, and `RETIRED_KEYS = ("dotnetRoot", "describeEnginePath")`, which `read_local_config` skips before its unknown-key test (:234), without a warning.

- [ ] **Step 5: Run the suites**

Run: `(cd mac-mcp && npm run typecheck && npx vitest run && npm run typecheck:dev && npm run test:dev) && python3 -m unittest dev/test_serve.py`
Expected: PASS. `grep -rn "dotnetRoot\|DOTNET_ROOT" mac-mcp/src` prints only the `RETIRED_KEYS` entry.

- [ ] **Step 6: Commit**

```bash
git add mac-mcp/src/config.ts mac-mcp/src/server.ts mac-mcp/src/nativeClient.ts mac-mcp/test/config.test.ts mac-mcp/test/nativeClient.test.ts mac-mcp/test/nativeTools.test.ts dev/serve.py dev/test_serve.py
git commit -m "MCP server on native: ediabasdPath defaults to the Zig ediabasd; dotnetRoot, describeEnginePath and EDIABASD_DESCRIBE_PATH are retired with a warning each"
```

---

### Task 3: what `bridge_health` and the errors say about the one engine

**Files:**
- Modify: `mac-mcp/src/format.ts` (`formatBridgeHealth`), `mac-mcp/src/errors.ts` (`enginePolicyMismatch` near :100, `gateMismatch` :129-135, `ENGINE_UNAVAILABLE_HINT` :158, the `no_interpreter` text :631-636), the gate warning text in `format.ts` (`frameGateLines`)
- Test: `mac-mcp/test/format.test.ts`, `mac-mcp/test/nativeTools.test.ts`, `mac-mcp/test/nativeClient.test.ts`

**Interfaces:**
- Consumes: `formatBridgeHealth`'s signature from task 1.
- Produces: `export const DEFAULT_ENGINE = "ediabasd-zig"` in `mac-mcp/src/format.ts`. These exact texts, which task 7's docs quote:
  - Not the default engine, the line after `Engine: …`: `Note: the engine is {engine}, not the default ediabasd-zig: ediabasdPath in config.local.json (or EDIABASD_PATH) names it.`
  - Version, immediately before the `Job policy:` line, only when the engine is `ediabasd-zig` and its version is not the Mac server's: `WARNING: the engine is {engine version} but this Mac server is {mac version}: run dev/update-mac.sh, then quit Claude completely (Cmd+Q) and open it again.`
  - `ENGINE_UNAVAILABLE_HINT`: `Run dev/update-mac.sh (it builds ediabasd), or check ediabasdPath in config.local.json (or EDIABASD_PATH); to go back to the .NET reference engine, ediabasdPath names dev/reference-engine.sh;`
  - `no_interpreter`: `The engine that answered runs no jobs (no_interpreter): it is a Zig ediabasd built before it could run them. Nothing was sent. The user runs dev/update-mac.sh and restarts Claude (Cmd+Q). Tell the user; do not retry.`
  - In `enginePolicyMismatch`, `gateMismatch`, `formatBridgeHealth`'s policy warning and the frame-gate warning, the words `Rebuild ediabasd from this checkout` (any case) become `Run dev/update-mac.sh (it rebuilds ediabasd)`; the rest of each sentence stays.

- [ ] **Step 1: Write the failing tests**

In `mac-mcp/test/format.test.ts`, make `base` the default engine (`engine: "ediabasd-zig", version: "0.7.1"`, the `mac` fixture's version) and add:

```ts
it("the default engine at the Mac server's version adds no line", () => {
  const text = formatBridgeHealth(base, 5, mac, sha, tsha);
  expect(text).not.toMatch(/^Note:/m);
  expect(text).not.toContain("WARNING: the engine is");
});

it("another engine is a Note under the Engine line, not a WARNING", () => {
  const lines = formatBridgeHealth({ ...base, engine: "ediabasd-net", version: "0.1.0" }, 5, mac, sha, tsha).split("\n");
  const i = lines.findIndex((l) => l.startsWith("Engine: ediabasd-net 0.1.0"));
  expect(lines[i + 1]).toBe("Note: the engine is ediabasd-net, not the default ediabasd-zig: ediabasdPath in config.local.json (or EDIABASD_PATH) names it.");
  expect(lines.join("\n")).not.toContain("WARNING: the engine is");
});

it("a Zig engine of another version is a WARNING before the policy line", () => {
  const lines = formatBridgeHealth({ ...base, version: "0.7.0" }, 5, mac, sha, tsha).split("\n");
  const i = lines.findIndex((l) => l.startsWith("Job policy:"));
  expect(lines[i - 1]).toBe("WARNING: the engine is 0.7.0 but this Mac server is 0.7.1: run dev/update-mac.sh, then quit Claude completely (Cmd+Q) and open it again.");
});

it("an engine name with control characters or great length cannot forge or push out a line", () => {
  const text = formatBridgeHealth({ ...base, engine: "x\nWARNING: LATCHED" + "y".repeat(500) }, 5, mac, sha, tsha);
  expect(text.split("\n").filter((l) => l.startsWith("WARNING: LATCHED"))).toEqual([]);
  expect(text.split("\n")[2]).toMatch(/^Note: the engine is x WARNING: LATCHEDy+…, not the default ediabasd-zig/);
  expect(text.split("\n")[2]!.length).toBeLessThan(350);
});
```

Change `GATE_WARNING` in that file to end `Run dev/update-mac.sh (it rebuilds ediabasd).`

In `mac-mcp/test/nativeTools.test.ts`: make `nativeHealth()`'s default `engine: "ediabasd-zig"` with `version: SERVER_VERSION` (imported from `../src/server.js`), add `netHealth = (o = {}) => nativeHealth({ engine: "ediabasd-net", version: "0.1.0", ...o })` for the rollback case, and delete `zigHealth` (what still calls it calls `nativeHealth`). Replace "ediabas_unavailable for no_interpreter says ediabasdPath names the Zig engine, which runs no jobs" with:

```ts
it("ediabas_unavailable for no_interpreter says to run dev/update-mac.sh, and names no other engine", () => {
  const text = engineError("ediabas_unavailable", "x", { reason: "no_interpreter" }, true).message;
  expect(text).toBe("The engine that answered runs no jobs (no_interpreter): it is a Zig ediabasd built before it could run them. Nothing was sent. The user runs dev/update-mac.sh and restarts Claude (Cmd+Q). Tell the user; do not retry.");
});

it("bridge_health on the .NET reference engine answers, with the Note and no WARNING of its own", async () => {
  const { call } = await connect({ ediabas: new StubBackend(), nativeHealth: async () => netHealth() });
  const r = await call("bridge_health");
  expect(r.isError).toBeFalsy();
  expect(r.text).toContain("Note: the engine is ediabasd-net, not the default ediabasd-zig");
  expect(r.text).not.toMatch(/^WARNING/m);
});
```

In `mac-mcp/test/nativeClient.test.ts`, the two expectations of the unavailable text (:211, :222) become the new hint followed by ` run bridge_health. Do not retry in a loop.`; add:

```ts
it("a binary that does not exist says to run dev/update-mac.sh and how to go back", async () => {
  const c = new NativeClient({ binary: "/nonexistent/ediabasd", log: () => {} });
  await expect(c.health()).rejects.toThrow(/Run dev\/update-mac\.sh \(it builds ediabasd\).*dev\/reference-engine\.sh/);
});
```

In the cases "a different policy SHA refuses with policy_mismatch …" and "a gate list that is not the Mac's refuses …", expect `Run dev/update-mac.sh (it rebuilds ediabasd)` where they expect the rebuild sentence.

- [ ] **Step 2: Run them and see them fail**

Run: `(cd mac-mcp && npx vitest run test/format.test.ts test/nativeTools.test.ts test/nativeClient.test.ts)`
Expected: FAIL on the new texts.

- [ ] **Step 3: Implement the lines and texts under Interfaces**

The `Note` and the version `WARNING` print the engine's name and version through the same `truncate(clean(…), ENGINE_FIELD_MAX)` the `Engine:` line uses. The version is compared as given by the engine (trimmed), against `mac.version`.

- [ ] **Step 4: Run the suites**

Run: `(cd mac-mcp && npm run typecheck && npx vitest run)`
Expected: PASS. `grep -rn "\.NET ediabasd\|the Zig one belongs" mac-mcp/src` prints nothing.

- [ ] **Step 5: Commit**

```bash
git add mac-mcp/src/format.ts mac-mcp/src/errors.ts mac-mcp/test/format.test.ts mac-mcp/test/nativeTools.test.ts mac-mcp/test/nativeClient.test.ts
git commit -m "bridge_health: a Note when the engine is not the default, a WARNING when the Zig engine is another version; engine errors name dev/update-mac.sh"
```

---

### Task 4: `ediabas_describe` on native shows what a job sends and reads tables

**Files:**
- Modify: `mac-mcp/src/server.ts:584-681` (the `ediabas_describe` tool: description, parameter hints, handler)
- Modify: `mac-mcp/src/formatEdiabas.ts:662-712` (`fileSourceLine`, `formatDescribeFileList`, `formatDescribeFileJob`, `formatFileTable`)
- Modify: `mac-mcp/src/errors.ts:189-199` (`engineError`), `:577-587` (the `group_file` text)
- Test: `mac-mcp/test/nativeTools.test.ts`, `mac-mcp/test/formatEdiabas.test.ts`

**Interfaces:**
- Produces:
  - `formatDescribeFileList(d, filter, mac, opts: { native?: boolean } = {})`, `formatDescribeFileJob(d, mac, opts: { native?: boolean } = {})`, `formatFileTable(t, filter, opts: { native?: boolean } = {})`.
  - With `native`, the source line is `(read from the SGBD file {file} by the engine on this Mac; nothing was sent to the car)`; without it the line is unchanged.
  - `engineError` sets `details` on every `BridgeError` it returns.
  - On native, `ediabas_describe`: `fromFile` absent or true reads through `ediabas.describeFileJobs({ ecu, filter, code: true })`, `describeFileJob` or `describeFileTable`; `fromFile: false` asks `ediabas.describeJobs` / `describeJob` as today. A default-path read (no `table`) that fails with code `sgbd_unreadable` and `details.reason` `group_file` is answered through `describeJobs` / `describeJob` instead, and that answer's second line is `(a group file: described through the variant the car last resolved it to; no sends lines)`.
  - The native `group_file` text (only `table` on a group file reaches it): `{ecu} is a group file: the car decides which SGBD it stands for, so it has no tables of its own. Read the table from the SGBD itself (ediabas_describe on the group names the variant, once a job has run on it at the car). Nothing was sent.`

- [ ] **Step 1: Write the failing tests**

In `mac-mcp/test/nativeTools.test.ts`, replace "ediabas_describe's parameter hints on native say what the engine does with them" with:

```ts
it("ediabas_describe's parameter hints on native describe the file read and what fromFile: false is for", async () => {
  const { client } = await connect({ ediabas: new StubBackend(), nativeHealth: async () => nativeHealth() });
  const tool = (await client.listTools()).tools.find((t) => t.name === "ediabas_describe")!;
  const props = tool.inputSchema.properties as Record<string, { description?: string }>;
  expect(props.namesOnly!.description).toBe("Only with fromFile: false; job list only: names without descriptions (faster; not screened). Ignored otherwise.");
  expect(props.fromFile!.description).toBe(
    "Default true: read the SGBD file, with what each job sends and the file's tables. false asks the engine's own describe: nothing is sent either way; it is how a group file (.grp) is described, through the variant the car last resolved it to.",
  );
  expect(props.table!.description).toBe("One table of the file (needs fromFile, the default; rows filtered by `filter`, any cell).");
  expect(tool.description).toContain("what each job's code sends");
  expect(tool.description).not.toMatch(/needs the cable|start-up telegrams/);
});
```

Replace the two cases of `describe("ediabas_describe on native", …)` with these (give `StubBackend` a `fileError: BridgeError | null = null` that its three `describeFile*` methods throw when set, and let `describeFileJobs` return `{ ecu, variant: ecu, file: \`${ecu}.prg\`, source: "file", info: {}, jobCount: 1, jobs: [{ name: "FS_LESEN", comment: "x", verdict: { allowed: true, rule: "allow.global", review: "not_required" }, code: null }], tables: ["FORTTEXTE"], commentsCutOff: null }`):

```ts
it("by default reads the file through the engine: sends lines, the tables, and no word of the VM", async () => {
  for (const fromFile of [undefined, true]) {
    const backend = new StubBackend();
    const { call } = await connect({ ediabas: backend, nativeHealth: async () => nativeHealth() });
    const r = await call("ediabas_describe", { ecu: "NVE_65", ...(fromFile === undefined ? {} : { fromFile }) });
    expect(r.isError).toBeFalsy();
    expect(backend.fileReads).toEqual(["NVE_65"]);
    expect(backend.describes).toEqual([]);
    expect(r.text).toContain("(read from the SGBD file NVE_65.prg by the engine on this Mac; nothing was sent to the car)");
    expect(r.text).toContain("Tables (read one with table): FORTTEXTE");
    expect(r.text).not.toMatch(/\bVM\b/);
  }
});

it("table reads one table of the file", async () => {
  const backend = new StubBackend();
  const { call } = await connect({ ediabas: backend, nativeHealth: async () => nativeHealth() });
  const r = await call("ediabas_describe", { ecu: "NVE_65", table: "FORTTEXTE" });
  expect(r.isError).toBeFalsy();
  expect(backend.fileReads).toEqual(["NVE_65 (table FORTTEXTE)"]);
});

it("fromFile: false asks the engine's describe, and namesOnly applies there", async () => {
  const backend = new StubBackend();
  const { call } = await connect({ ediabas: backend, nativeHealth: async () => nativeHealth() });
  const r = await call("ediabas_describe", { ecu: "NVE_65", fromFile: false, namesOnly: true });
  expect(backend.describes).toEqual([{ ecu: "NVE_65" }]);
  expect(backend.fileReads).toEqual([]);
  expect(r.text).toContain("(names only: not screened, verdicts by name)");
});

it("a group file on the default path is described through the engine's describe, and says so", async () => {
  const backend = new StubBackend();
  backend.fileError = engineError("sgbd_unreadable", "group", { ecu: "D_MOTOR", reason: "group_file" });
  const { call } = await connect({ ediabas: backend, nativeHealth: async () => nativeHealth() });
  const r = await call("ediabas_describe", { ecu: "D_MOTOR" });
  expect(r.isError).toBeFalsy();
  expect(backend.describes).toEqual([{ ecu: "D_MOTOR" }]);
  expect(r.text.split("\n")[1]).toBe("(a group file: described through the variant the car last resolved it to; no sends lines)");
});

it("a group file with no cached variant is needs_car, as before", async () => {
  const backend = new StubBackend();
  backend.fileError = engineError("sgbd_unreadable", "group", { ecu: "D_MOTOR", reason: "group_file" });
  backend.describeJobs = async () => { throw engineError("needs_car", "no variant", {}); };
  const { call } = await connect({ ediabas: backend, nativeHealth: async () => nativeHealth() });
  expect((await call("ediabas_describe", { ecu: "D_MOTOR" })).text).toMatch(/^\[needs_car\]/);
});

it("a file that cannot be read for another reason is its own error, asked once", async () => {
  const backend = new StubBackend();
  backend.fileError = engineError("sgbd_unreadable", "bad", { ecu: "X", reason: "not an SGBD file" });
  const { call } = await connect({ ediabas: backend, nativeHealth: async () => nativeHealth() });
  expect((await call("ediabas_describe", { ecu: "X" })).text).toMatch(/^\[sgbd_unreadable\]/);
  expect(backend.describes).toEqual([]);
});

it("table on a group file says why, without sending the reader to the VM or to fromFile: false", async () => {
  const backend = new StubBackend();
  backend.fileError = engineError("sgbd_unreadable", "group", { ecu: "D_MOTOR", reason: "group_file" });
  const { call } = await connect({ ediabas: backend, nativeHealth: async () => nativeHealth() });
  const r = await call("ediabas_describe", { ecu: "D_MOTOR", table: "FORTTEXTE" });
  expect(r.text).toContain("D_MOTOR is a group file: the car decides which SGBD it stands for, so it has no tables of its own.");
  expect(r.text).not.toMatch(/fromFile: false|EDIABAS, at the car|\bVM\b/);
});

it("a job that needs review, read from the file, names ediabasd's config for the approval, not the VM's", async () => {
  const backend = new StubBackend();
  backend.describeFileJob = async (q) => ({ ecu: q.ecu, variant: q.ecu, file: `${q.ecu}.prg`, source: "file", job: q.job, comment: "c", descriptionHash: "3f1c0a9b2d4e", verdict: { allowed: true, rule: "allow.global", review: "needs_review" }, arguments: [], results: [], code: null }) as never;
  const { call } = await connect({ ediabas: backend, nativeHealth: async () => nativeHealth() });
  const r = await call("ediabas_describe", { ecu: "NVE_65", job: "STATUS_X" });
  expect(r.text).toContain('adds "NVE_65:STATUS_X@3f1c0a9b2d4e" to reviewedJobs in ediabasd\'s config on this Mac');
  expect(r.text).not.toContain("ProgramData");
});
```

Add to `mac-mcp/test/nativeTools.test.ts`'s error-text block:

```ts
it("engineError keeps the engine's details", () => {
  expect(engineError("sgbd_unreadable", "x", { ecu: "A", reason: "group_file" }).details).toEqual({ ecu: "A", reason: "group_file" });
});
```

In `mac-mcp/test/formatEdiabas.test.ts` add one case per formatter: with `{ native: true }` the second line is the native source line above, and without options it is the VM's line as today (`… in the VM; EDIABAS was not used and nothing was sent to the car)`).

- [ ] **Step 2: Run them and see them fail**

Run: `(cd mac-mcp && npx vitest run test/nativeTools.test.ts test/formatEdiabas.test.ts)`
Expected: FAIL (`table` is refused on native; no file read is made).

- [ ] **Step 3: Implement**

The handler's file branch uses `ediabas` on both backends (the VM's `AgentClient` is its `EdiabasBackend`), so the `!native` condition, the `if (!client)` check and the native refusal of `table` go; the formatters get `{ native }`. The group-file fallback applies only on native and only when `table` is undefined. The tool description on native is the VM's first five sentences with "the agent reads it" replaced by "the engine on this Mac reads it" and "while a BMW tool is open" dropped, then the `fromFile: false` sentence from the hint above; the VM's description is unchanged.

- [ ] **Step 4: Run the suites**

Run: `(cd mac-mcp && npm run typecheck && npx vitest run)`
Expected: PASS, the existing "no tool description on native says the VM, but for naming the VM backend" and "ediabas_describe's parameter hints on the VM backend are as before" among them.

- [ ] **Step 5: Commit**

```bash
git add mac-mcp/src/server.ts mac-mcp/src/formatEdiabas.ts mac-mcp/src/errors.ts mac-mcp/test/nativeTools.test.ts mac-mcp/test/formatEdiabas.test.ts
git commit -m "ediabas_describe on native: reads the file through the engine, with what each job sends and the tables; a group file goes through the engine's describe"
```

---

### Task 5: `dev/update-mac.sh` builds the engine; `dev/reference-engine.sh` is the way back

**Files:**
- Modify: `dev/update-mac.sh`
- Create: `dev/reference-engine.sh` (mode 0755)
- Create: `dev/test/update-mac.test.ts`

**Interfaces:**
- Produces:
  - `dev/update-mac.sh [--no-pull] [--no-engine | --engine-only]`. Order: pull; the engine (`kline/`, then `ediabasd/`); the Mac server. `--no-engine` skips the engine (a VM-only setup needs no Zig); `--engine-only` stops after it. Both together, or an unknown argument, is usage (exit 2).
  - The engine step uses `zig` from `PATH`. Not found: exit 1 with `update-mac.sh: zig not found. The native engine needs Zig 0.16.0 (brew install zig), or pass --no-engine for a VM-only setup.` Another version: exit 1 with `update-mac.sh: zig is {version}; the engine needs 0.16.0.` Then `(cd "$repo/kline" && zig build -Doptimize=ReleaseSafe)` and `(cd "$repo/ediabasd" && zig build -Doptimize=ReleaseSafe)`: each runs its tests first and installs nothing if one fails. Then `Built: {repo}/ediabasd/zig-out/bin/ediabasd`.
  - `dev/reference-engine.sh ARGS…`: execs `{repo}/engine/ediabasd-net/bin/Release/net10.0/ediabasd ARGS…` with `DOTNET_ROOT` set to its own value if it has one, else `/opt/homebrew/opt/dotnet@10/libexec`. When that file is not executable: one line on stderr, `reference-engine.sh: {path} is not built. Build it: DOTNET_ROOT={root} /opt/homebrew/opt/dotnet@10/bin/dotnet build -c Release {repo}/engine/ediabasd-net`, and exit 78.

- [ ] **Step 1: Write the failing tests**

`dev/test/update-mac.test.ts` copies each script into a temp tree (`{tmp}/dev/…`, with empty `{tmp}/kline`, `{tmp}/ediabasd` and `{tmp}/mac-mcp`), so `repo` resolves to the temp tree, and puts a stub `zig` first on `PATH`: a shell script that appends `$(basename "$PWD"): $*` to `$ZIG_LOG`, prints `$ZIG_VERSION` for `version`, and exits `$ZIG_EXIT` (default 0) for `build`.

```ts
describe("dev/update-mac.sh --engine-only", () => {
  it("builds kline, then ediabasd, ReleaseSafe, and says what it built", () => {
    const r = run(["--no-pull", "--engine-only"], { ZIG_VERSION: "0.16.0" });
    expect(r.status).toBe(0);
    expect(zigLog()).toEqual(["kline: build -Doptimize=ReleaseSafe", "ediabasd: build -Doptimize=ReleaseSafe"]);
    expect(r.stdout).toContain(`Built: ${tmp}/ediabasd/zig-out/bin/ediabasd`);
  });
  it("another zig stops it before anything is built", () => {
    const r = run(["--no-pull", "--engine-only"], { ZIG_VERSION: "0.15.2" });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("update-mac.sh: zig is 0.15.2; the engine needs 0.16.0.");
    expect(zigLog()).toEqual([]);
  });
  it("no zig on PATH says how to get it, and names --no-engine", () => {
    const r = run(["--no-pull", "--engine-only"], {}, { path: "/usr/bin:/bin" });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("zig not found. The native engine needs Zig 0.16.0 (brew install zig), or pass --no-engine for a VM-only setup.");
  });
  it("a failing kline build stops before ediabasd, and before the Mac server", () => {
    const r = run(["--no-pull"], { ZIG_VERSION: "0.16.0", ZIG_EXIT: "1" });
    expect(r.status).not.toBe(0);
    expect(zigLog()).toEqual(["kline: build -Doptimize=ReleaseSafe"]);
    expect(r.stdout).not.toContain("mac-mcp/dist/index.js");
  });
  it("--no-engine with --engine-only, or an unknown argument, is usage", () => {
    expect(run(["--no-engine", "--engine-only"], {}).status).toBe(2);
    expect(run(["--fast"], {}).status).toBe(2);
  });
});

describe("dev/reference-engine.sh", () => {
  it("execs the Release build with its arguments and a DOTNET_ROOT", () => {
    stubEngine('echo "$DOTNET_ROOT|$*"');
    expect(runRef(["serve", "--config", "/a b/c.json"], {}).stdout.trim()).toBe("/opt/homebrew/opt/dotnet@10/libexec|serve --config /a b/c.json");
    expect(runRef(["health"], { DOTNET_ROOT: "/x/dotnet" }).stdout.trim()).toBe("/x/dotnet|health");
  });
  it("not built: one line saying how to build it, exit 78", () => {
    const r = runRef(["serve"], {});
    expect(r.status).toBe(78);
    expect(r.stderr.trim().split("\n")).toHaveLength(1);
    expect(r.stderr).toMatch(/reference-engine\.sh: .*net10\.0\/ediabasd is not built\. Build it: DOTNET_ROOT=\S+ \/opt\/homebrew\/opt\/dotnet@10\/bin\/dotnet build -c Release .*engine\/ediabasd-net/);
  });
});
```

(`run`, `runRef`, `zigLog` and `stubEngine` are the test file's helpers over `spawnSync("bash", [script, …])`.)

- [ ] **Step 2: Run them and see them fail**

Run: `(cd mac-mcp && npm run test:dev -- update-mac)`
Expected: FAIL (`--engine-only` is usage today; `dev/reference-engine.sh` does not exist).

- [ ] **Step 3: Write the two scripts**

`update-mac.sh` parses its arguments in a loop; its header comment says what it builds and in which order, and why (a failed engine build must leave the old Mac server in place: the build of `mac-mcp/dist` is the last step). `reference-engine.sh`'s header says it is the .NET reference engine for `ediabasdPath`, for going back after the switch-over and for nothing else, and that it uses `exec` so that the server's kill reaches the engine.

- [ ] **Step 4: Run the suites, then the real script once**

Run: `(cd mac-mcp && npm run test:dev) && bash -n dev/update-mac.sh && bash -n dev/reference-engine.sh`
Expected: PASS.
Run: `dev/update-mac.sh --no-pull` (a few minutes: the Zig tests in ReleaseSafe, then the Mac server's).
Expected: it ends with the two `Built:` lines, and `ediabasd/zig-out/bin/ediabasd health` prints `"engine": "ediabasd-zig"` (or exits 78 naming the config, on a machine with none).

- [ ] **Step 5: Commit**

```bash
git add dev/update-mac.sh dev/reference-engine.sh dev/test/update-mac.test.ts
git commit -m "dev: update-mac.sh builds kline and the Zig ediabasd before the Mac server; reference-engine.sh starts the .NET engine as ediabasdPath"
```

---

### Task 6: `dev/preflight-check.ts` on the native backend

**Files:**
- Modify: `mac-mcp/src/preflight.ts` (beside `preflightStamp`, :467), `mac-mcp/src/server.ts:349`
- Modify: `dev/preflight-check.ts` (`main`, :107-128, and the header comment)
- Test: `mac-mcp/test/preflight.test.ts`, `dev/test/preflightCheck.test.ts`

**Interfaces:**
- Consumes: `Config` from task 2.
- Produces:
  - `export function nativeHealthStamp(h: { engine: string; version: string }, telegramsSha256: string | null): { version: string; telegramsSha256: string | null }` in `preflight.ts`, returning `` { version: `${h.engine} ${h.version}`, telegramsSha256 } ``; `server.ts:349` calls it.
  - `export async function openBackend(config: Config, deps: { log: (m: string) => void; spawn?: SpawnFn }): Promise<{ client: EdiabasBackend; health: { version?: string | undefined; telegramsSha256?: string | null | undefined }; close: () => void }>` in `dev/preflight-check.ts`. `backend: "native"`: a `NativeClient` on `config.ediabasdPath` and `config.ediabasdConfig` (with `configError: config.backendError`), its `health()` asked once, the stamp from `nativeHealthStamp(h, fileSha256())`, `close` stopping the child. `backend: "vm"`: the `AgentClient` and its `/health`, as `main` does today; `close` does nothing.

- [ ] **Step 1: Write the failing tests**

`mac-mcp/test/preflight.test.ts`:

```ts
it("the native stamp is the engine's name and version, so another engine starts another cache", () => {
  const zig = preflightStamp(nativeHealthStamp({ engine: "ediabasd-zig", version: "0.15.0" }, "ab".repeat(32)));
  const net = preflightStamp(nativeHealthStamp({ engine: "ediabasd-net", version: "0.1.0" }, "ab".repeat(32)));
  expect(zig).toBe(`agent ediabasd-zig 0.15.0; telegrams ${"ab".repeat(32)}`);
  expect(net).not.toBe(zig);
});
```

`dev/test/preflightCheck.test.ts` (the fake engine is `mac-mcp/test/fakeEdiabasd.ts`, started as `fakeSpawn(script)` in `mac-mcp/test/nativeClient.test.ts:44-51` starts it: a `SpawnFn` that runs `process.execPath` on that file with `FAKE_EDIABASD_SCRIPT` and `FAKE_EDIABASD_LOG` added to the child's environment; this test file gets its own copy of that helper and of `readLog`, over a temp log file. `nativeConfig` is `loadConfig({ EDIABAS_BACKEND: "native", EDIABASD_PATH: "/fake/ediabasd" }, "/h").config`, and `health` a whole `NativeHealth` as `nativeTools.test.ts`'s `nativeHealth()` builds one):

```ts
it("openBackend on native asks the engine's health once and stamps the cache as the server does", async () => {
  const b = await openBackend(nativeConfig, { log: () => {}, spawn: fakeSpawn([{ answer: { ok: true, result: { ...health, engine: "ediabasd-zig", version: "0.15.0" } } }]) });
  try {
    expect(b.client.kind).toBe("native");
    expect(b.health.version).toBe("ediabasd-zig 0.15.0");
    expect(b.health.telegramsSha256).toBe(fileSha256());
    expect(readLog().filter((l) => l.kind === "req").map((l) => JSON.parse(l.line!).method)).toEqual(["health"]);
  } finally {
    b.close();
  }
});

it("openBackend on native with a config error starts nothing and says why", async () => {
  await expect(openBackend({ ...nativeConfig, backendError: "ediabasdPath is relative" }, { log: () => {}, spawn: fakeSpawn([]) })).rejects.toThrow(/ediabasdPath is relative/);
  expect(readLog()).toEqual([]);
});
```

- [ ] **Step 2: Run them and see them fail**

Run: `(cd mac-mcp && npx vitest run test/preflight.test.ts && npm run test:dev -- preflightCheck)`
Expected: FAIL (`nativeHealthStamp` and `openBackend` are not exported).

- [ ] **Step 3: Implement**

`main` calls `openBackend(config, { log })` in place of building the `AgentClient` itself, passes its `client` and `health` to `createPreflight`, and calls `close()` in a `finally`. The header comment says both backends are served and that on native the engine only reads SGBD files (`health`, `describeFile`): no cable is opened.

- [ ] **Step 4: Run the suites**

Run: `(cd mac-mcp && npm run typecheck && npx vitest run && npm run typecheck:dev && npm run test:dev)`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add mac-mcp/src/preflight.ts mac-mcp/src/server.ts mac-mcp/test/preflight.test.ts dev/preflight-check.ts dev/test/preflightCheck.test.ts
git commit -m "dev/preflight-check: regression and warm on the native backend, with the server's own cache stamp"
```

---

### Task 7: docs, the example config, the skill

**Files:**
- Modify: `config.local.example.json`, `README.md`, `docs/tools.md`, `docs/install.md`, `docs/development.md`, `docs/architecture.md`, `docs/safety.md`, `docs/api.md`, `docs/at-the-car.md`, `mac-mcp/README.md`, `engine/README.md`, `ediabasd/README.md`, `dev/README.md`
- Modify: `skills/bimmer-bridge/SKILL.md`, `skills/bimmer-bridge/references/errors.md`, `skills/bimmer-bridge/references/changelog.md`
- Modify: `docs/superpowers/specs/2026-12-04-native-engine-remaining-roadmap.md`
- Test: `mac-mcp/test/errorCodesDoc.test.ts` and `dev/test/doc-links.test.ts` (existing, unchanged)

**Interfaces:**
- Consumes: the exact texts of tasks 2 to 5.

- [ ] **Step 1: `config.local.example.json`**

In `_comment`: `ediabasdPath`'s default becomes "this repo's ediabasd/zig-out/bin/ediabasd, which dev/update-mac.sh builds; dev/reference-engine.sh in its place starts the .NET reference engine"; the `dotnetRoot` and `describeEnginePath` sentences are removed; the sentence listing the keys that must be absolute names `ediabasdPath` and `ediabasdConfig` only. Check: `python3 -c 'import json;json.load(open("config.local.example.json"))'` and `grep -c "dotnetRoot\|describeEnginePath" config.local.example.json` prints `0`.

- [ ] **Step 2: `docs/tools.md`**

The "Backends" paragraph (:6-33): the engine's paths are `ediabasdPath` / `EDIABASD_PATH` and `ediabasdConfig`; replace "except that `ediabas_describe` always reads the SGBD file offline through the engine (`fromFile` is ignored, `namesOnly` applies to any job list, `table` is `invalid_arguments`, and no "sends" lines are shown)" with what task 4 built (the file read by default with sends lines and tables; `fromFile: false` asks the engine's `describe`; a group file goes there by itself). Leave the `detail` and `fa.trc` sentences as they are (plan 8). Delete the whole paragraph "A second engine for describes (native, opt-in)" (:35-67) and put in its place one paragraph, "Retired settings": `dotnetRoot`, `describeEnginePath` and `EDIABASD_DESCRIBE_PATH`, the warning each gives, and that the server still starts. The `bridge_health` row (:72): add the `Note` line and the version `WARNING` with task 3's texts, remove the describe-engine lines, and change the rebuild sentences. The `ediabas_describe` row: its native behaviour. The `engine_unavailable`, `policy_mismatch`, `gate_mismatch` and `ediabas_unavailable` rows of "Errors": the new hint and the `no_interpreter` text.

- [ ] **Step 3: `docs/development.md`, `docs/install.md`, `docs/at-the-car.md`**

`docs/development.md`, the native section (:112-138; "The native backend" after PR #49): step 1 is `dev/update-mac.sh`; step 3 loses `dotnetRoot`; the paragraph that starts "To have the Zig engine answer …" is replaced by "Going back to the .NET engine": build it (the command `dev/reference-engine.sh` prints), set `"ediabasdPath": "<repo>/dev/reference-engine.sh"`, restart Claude; `bridge_health` then shows `Engine: ediabasd-net 0.1.0` and the `Note`; both engines read the same `ediabasdConfig`, state directory and latch, so a latch set under one holds under the other; removing the key and restarting goes forward again. Say that the Zig engine reads `ediabasdConfig` as strict JSON (D6) and that the pre-flight cache refills after a change of engine (`dev/preflight-check.ts warm`). The test-suite table gains `dev/test/update-mac.test.ts` under the dev tools.
`docs/install.md`, "Updating the Mac side" (:321-327): what the script now builds, its three flags, that Zig 0.16.0 is needed unless `--no-engine`, and that on the native backend `bridge_health` (not `vm_health`) shows the versions. The native install from scratch for macOS and Linux is plan 11's; add nothing else here.
`docs/at-the-car.md`, "Before going to the car": where it says to warm the pre-flight cache, say the command serves both backends.

- [ ] **Step 4: `docs/architecture.md`, `docs/safety.md`, `docs/api.md`, the READMEs**

`docs/architecture.md` (:318-356): the diagram has one engine node, `ediabasd (Zig)<br/>ediabasd/: interpreter, BMW-FAST`, linking `kline/` as a module, reading the Ecu folder and writing the state directory; the .NET engine is named below the diagram as the reference `dev/reference-engine.sh` starts; the bullet "Two engines, one route each" goes.
`docs/safety.md`, "Native engine" (:68-122): the opening names the Zig `ediabasd` as what the Mac server starts; delete the paragraph "The describe engine (opt-in)"; add one sentence under rule 6 that the child's environment no longer includes `DOTNET_ROOT`; add a short paragraph "The reference engine": it is reachable only through the owner's own `ediabasdPath`, enforces the same policy and the same gate, and `bridge_health` names it. Do not rewrite the table's per-rule file references: they describe the .NET engine, and the Zig engine's are plan 5's to have written; if plan 5 left them undone, list that in the pull request.
`docs/api.md`, "`ediabasd` stdio" (:780 onwards): the first paragraph says which engine the Mac server starts by default and that `engine/ediabasd-net` is the reference; the bullet "`describe` runs no live job. On the native backend the Mac's `ediabas_describe` always reads the SGBD this way; `fromFile` is ignored and `table` is refused" becomes what task 4 built. Nothing else in the section changes here.
`mac-mcp/README.md` (:86-110): remove the `EDIABASD_DESCRIBE_PATH` row and the `describeEnginePath` and `dotnetRoot` mentions; add `EDIABASD_PATH`'s default. `engine/README.md`: a first paragraph saying this is the reference engine, not what the Mac server starts, and how `dev/reference-engine.sh` uses it. `ediabasd/README.md`: "Build and test" names `dev/update-mac.sh` as the install route. `dev/README.md`: a line each for `dev/reference-engine.sh` and for `dev/preflight-check.ts` on native.

- [ ] **Step 5: `README.md`**

Under `## Status`, above the newest "What changed" heading, add a paragraph headed `### Engine switch-over`: the native backend now starts the Zig `ediabasd`; run `dev/update-mac.sh` (needs Zig 0.16.0), remove `dotnetRoot` and `describeEnginePath` from `config.local.json`, quit Claude Desktop and reopen; `bridge_health` shows `Engine: ediabasd-zig`; `ediabas_describe` on native shows what each job sends and reads tables; the way back is in `docs/development.md`. In the docs table, the architecture row no longer says "the planned native engine". Whether this goes out under a new version number is Ryan's call (see the report); do not change `VERSION`.

- [ ] **Step 6: the skill**

`skills/bimmer-bridge/SKILL.md`: in the `ediabas_describe` row (:37) and the "Native backend" paragraph (:52-66), replace "`ediabas_describe` on native always reads the file offline: `table` and `fromFile: false` are for the VM backend only, and `namesOnly` works on any job list" with: on native it reads the file through the engine, shows what each job sends and reads tables as on the VM; `fromFile: false` there sends nothing and is only for a group file, which the tool uses by itself. Delete the last sentence of that paragraph (the second engine and its `Describe engine:` line). Add: a `Note:` line in `bridge_health` naming another engine is information, not a warning. Leave the `ediabas_find_jobs` and `ediabas_module_check` sentences (plan 8).
`references/errors.md` (:30-44): `[engine_unavailable]`: the user runs `dev/update-mac.sh`; `[config_error]`: the keys are `ediabasdPath` and `ediabasdConfig`; `no_interpreter`: the engine was built before it could run jobs, the user runs `dev/update-mac.sh`; the policy and gate mismatch entries: the same command. `references/changelog.md`: one entry for the switch-over.
Then `skills/install.sh --no-link` (it writes `skills/dist/bimmer-bridge.skill`, which is git-ignored) and check `unzip -l skills/dist/bimmer-bridge.skill | grep SKILL.md`. The owner uploads it (task 8).

- [ ] **Step 7: the roadmap**

In the status table: "Native as default backend" and the rows P7 touches say what is done. Add a section `## Amendments from plan 7 (2026-12-05)` with the eight points of "What this plan changes in the roadmap's P7" above, each as built, and under it "Follow-ups for plans 8 and 11" with the borders this plan left: `describeFile`'s `detail` and the `fa.trc` wording (plan 8); `dev/serve.py`'s `NATIVE_KEYS` and `RETIRED_KEYS`, the `backend` key, `release.sh`, and whether `dev/update-mac.sh` survives the Homebrew tap (plan 11); `~/Library` paths and the script's name on Linux (plan 9).

- [ ] **Step 8: Check the docs against the code, and run the suites**

Run:

```sh
grep -rn "describeEnginePath\|EDIABASD_DESCRIBE_PATH\|dotnetRoot\|Describe engine" README.md docs/*.md docs/local mac-mcp/README.md engine/README.md ediabasd/README.md dev/README.md skills/bimmer-bridge config.local.example.json
(cd mac-mcp && npx vitest run test/errorCodesDoc.test.ts && npm run test:dev -- doc-links)
```

Expected: the grep prints only the "Retired settings" paragraph of `docs/tools.md`, the skill's `errors.md` if it names the retired keys there, and nothing else (`docs/native/`, `docs/history/` and `docs/superpowers/` are records and are not searched). Both tests pass. Then the full suite commands.

- [ ] **Step 9: Commit**

```bash
git add config.local.example.json README.md docs/tools.md docs/install.md docs/development.md docs/architecture.md docs/safety.md docs/api.md docs/at-the-car.md mac-mcp/README.md engine/README.md ediabasd/README.md dev/README.md skills/bimmer-bridge/SKILL.md skills/bimmer-bridge/references/errors.md skills/bimmer-bridge/references/changelog.md docs/superpowers/specs/2026-12-04-native-engine-remaining-roadmap.md
git commit -m "Docs, example config and skill: the native backend starts the Zig ediabasd; the retired keys, the way back to the .NET engine, describe's sends lines and tables on native"
```

---

### Task 8: the owner's desk check (Ryan, not an agent; no cable, no car)

Run once the pull request is merged. Every step reads files only. The session that helps may call `bridge_health`, `ediabas_list_ecus`, `ediabas_describe` and `ediabas_find_jobs`; it calls no tool that sends (`ediabas_job`, `ediabas_jobs`, `ediabas_read_faults`, `ediabas_vehicle_status`, `ediabas_sweep`, `ediabas_census`, `ediabas_watch`).

**Files:**
- Modify: `docs/native/m3-results.md` (a new last section, "The switch-over at the desk")

- [x] **Step 1: Build.** In Terminal: `dev/update-mac.sh`. Expected: both `Built:` lines.
- [x] **Step 2: The engine reads the owner's config.** `ediabasd/zig-out/bin/ediabasd health` (add `--config PATH` if `config.local.json` has `ediabasdConfig`). Expected: `"engine": "ediabasd-zig"`, `"version"` equal to `VERSION`, `gate.matches` true, `latch` null. Exit 78 means the config is not strict JSON or names a key the engine refuses: fix the file as the message says (D6), and record what was wrong.
- [x] **Step 3: The owner's `config.local.json`.** Ryan removes `dotnetRoot` and `describeEnginePath` if present (the repo's file, and the copy in `.worktrees/native-engine/` that the `~/m2` scripts use; an agent does not edit either). `backend` stays as it is.
- [x] **Step 4: Restart.** Quit Claude Desktop (Cmd+Q) and reopen. The Desktop's MCP config is separate from `claude mcp`'s; both must start `node <repo>/mac-mcp/dist/index.js`.
- [x] **Step 5: `bridge_health`.** Expected: `Engine: ediabasd-zig {VERSION}, libkline …`, no `Note:` line, no `WARNING` line (the cable may be `absent`: that line says so and is expected at the desk without it).
- [x] **Step 6: Describe.** `ediabas_describe` `NVE_65`: the source line names the engine on this Mac, each job has a sends line, and the tables are listed. `ediabas_describe` `NVE_65` `table: FORTTEXTE`: rows. `ediabas_describe` of one group name from `ediabas_list_ecus`: the group line, or `[needs_car]`.
- [x] **Step 7: The pre-flight, under the new engine.** `node --import ./dev/ts-resolve.mjs dev/preflight-check.ts regression`, then `… warm`. Expected: regression exits 0 with no `would_latch` (the same verdicts the .NET engine's file reads gave); warm fills the cache. A `would_latch` on a job that has run is a stop: report it, do not add an exception.
- [x] **Step 8: The way back, tried once.** Build the reference engine with the command `dev/reference-engine.sh health` prints (or confirm it is built), set `"ediabasdPath": "<repo>/dev/reference-engine.sh"`, Cmd+Q, `bridge_health`: `Engine: ediabasd-net 0.1.0` and the `Note:` line, nothing else new. Remove the key, Cmd+Q, `bridge_health` again: back to step 5's answer.
- [x] **Step 9: The skill.** Ryan uploads `skills/dist/bimmer-bridge.skill` to Claude Desktop.
- [x] **Step 10: Write it up and commit.** In `docs/native/m3-results.md`, the section's table: date; `VERSION`; `ediabasd health` (engine, version, gate); config changes made; `bridge_health` lines; describe checks; regression counts and any `would_latch`; the rollback round trip; surprises.

```bash
git add docs/native/m3-results.md
git commit -m "M3 results: the switch-over at the desk"
```

**Run 2026-12-12** on `c857bcf`; no stop. The record is [section 65 of `m3-results.md`](../../native/m3-results.md#65-the-switch-over-at-the-desk-plan-7-task-8). Step 8's `bridge_health` on the reference engine also shows `Engine pin: not pinned (…)`, the engine pin of PR #94, which this plan predates. Step 9 needs `skills/install.sh` first: `dev/update-mac.sh` does not build `skills/dist/`.

---

## Left to the builder

How `StubBackend` in `nativeTools.test.ts` grows its file answers; the helpers of `dev/test/update-mac.test.ts`; whether the group-file fallback is a helper or inline; the wording of comments; the order of sentences in the docs, as long as the exact texts tasks 2 to 5 fix are quoted as they are.
