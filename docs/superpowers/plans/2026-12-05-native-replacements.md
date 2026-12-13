# Native Replacements (roadmap plan 8, phase P8) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The four things only the VM backend can do today have a native replacement: the vehicle order for option-based expected modules, reading the engine's logs, watching mode, and `ediabas_find_jobs` searching arguments and results. Each ships on its own.

**Architecture:** Five parts, each one pull request. **A**: the vehicle order from a copied `fa.trc` on the Mac, with the order's source named in every answer. **B**: the engines report their state, trace and record folders in `health`, and the Mac server reads those files itself behind two native-only tools. **C**: `describeFile` gains `detail` in both engines' fronts and the Mac passes it through. **D**: a new package `vm-watch/` is a second, small MCP server with the five `vm_*` tools and its own cut-down copy of the VM client. **E** (starts only on Ryan's yes to job policy version 8): the vehicle order read from the car with `C_FA_LESEN` and decoded by BMW's own offline job `FA` `FA_STREAM2STRUCT`, kept in the Mac's store.

**Tech Stack:** TypeScript on Node 24 (`mac-mcp/`, `vm-watch/`, `dev/`), C# on .NET 10 (`engine/ediabasd-net`, `vm-agent/EdiabasAgent.Core`), Zig 0.16 (`ediabasd/`).

**Spec:** [docs/superpowers/specs/2026-12-05-native-replacements-design.md](../specs/2026-12-05-native-replacements-design.md) (status: proposed), for phase P8 and decisions E and F of [the roadmap](../specs/2026-12-04-native-engine-remaining-roadmap.md).

## What this plan changes in the roadmap's P8

Found while reading the code on `origin/main` at `1af14ae`. Task 19 records these in the roadmap.

1. **`CAS` `C_FA_LESEN` is allowed today, but its answer is not the `fa.trc` text.** It is a packed stream. BMW's decoder is the offline job `FA` `FA_STREAM2STRUCT`, which the job policy refuses today (`default_deny`, and `shape.args` for its argument). Reading the order from the car therefore needs job policy version 8. The telegram rule is not involved. Part E is that work and waits for Ryan's decision; part A needs no decision.
2. **The copied `fa.trc` is the first step, not only the fallback.** It gives the native backend option modules now.
3. **`bridge_logs` is two tools**, `bridge_logs_list` and `bridge_logs_read`, and the engines' `health` gains three fields.
4. **`detail` is missing in the .NET engine's front as well** (`engine/ediabasd-net/Front.cs:51`), not only in the Zig engine. The shared service already has it.
5. **The watch server is its own package with its own copies**, `vm-watch/`. The agent in the VM is not touched in P8.

## Global Constraints

- **Read-only, and the telegram rule does not change.** No task edits `policy/telegrams.json`, `gate/`, `kline/` or `engine/EdiabasLib.Native/`. No new tool sends anything; the one new job sent to the car is `C_FA_LESEN`, which is allowed today.
- **`policy/policy.json` changes only in task 14, and only on Ryan's yes** (design, decision 1). Until then tasks 14 to 18 are not started. A refusal is not worked around: no hand decoder, no engine method that skips the policy.
- **No car and no VM** for tasks 1 to 16. Task 17 is a desk check with the cable unplugged; task 18 is one read at the car in a normal session of the owner's.
- **No BMW file, no VIN and no value from the owner's car in the repository.** Tests use made-up orders (`E99_#0101*ZZ11%0B00&AAAA$1AA$2BB`) and made-up streams. `dev/check-no-bmw-files.sh` passes at every commit.
- **Order.** Parts A to D are independent and may be built in any order. Part E needs part A. Nothing in this plan waits for plans 3 to 7, except the Zig repeat in task 17.
- **Plan 7 and plan 11 touch the same files.** Do not read `describeEnginePath` or use `SplitBackend` in new code (plan 7 deletes both). Do not import from `mac-mcp/src/agentClient.ts` in new code outside `vehicleOrder.ts`'s one VM source (plan 11 deletes the file).
- **Work in a worktree**, not the main checkout (other sessions switch branches there). One branch per part.
- **Suites** (run the one a task names; all of them before each pull request):

```sh
(cd ediabasd && zig build test -Drequire_test_ecu=true --summary all)
export DOTNET_ROOT=/opt/homebrew/opt/dotnet@10/libexec; D=/opt/homebrew/opt/dotnet@10/bin/dotnet
$D test engine/ediabasd-net.Tests && $D test vm-agent/EdiabasAgent.Tests
(cd mac-mcp && npm run typecheck && npx vitest run && npm run test:dev)
(cd vm-watch && npm run typecheck && npx vitest run)        # from task 10
dev/check-no-bmw-files.sh
```

- **Commits:** `component: plain sentence`. Add files by name, never `git add -A`. Versions are raised at release (`release.sh`), not in these commits, except the policy's `version` in task 14.
- **Tool counts in prose** ("twenty-one tools", "seventeen on native") change in tasks 5 and 13: `grep -rn -i 'twenty-one\|seventeen' README.md docs skills mac-mcp/README.md` finds them.

## Review Focus

1. **A wrong or partial vehicle order.** It silently drops option modules from the sweep and answers "not in the vehicle order" wrongly. Nothing is stored unless the read says `BELEGT`, the decoder says `OKAY` and `parseFaTrc` places every character. Pinned by task 15's "stores nothing and keeps the earlier order" cases and task 17's code-for-code comparison.
2. **The stream outside the engine.** It is the car's own record. `vehicle-order.json` holds the decoded order only, and no log line carries the stream. Pinned by task 15's "decodes with one offline job and stores only the decoded order".
3. **`bridge_logs_read` reading something else.** A link, a `..`, a subfolder, another file name, a folder that is itself a link. Pinned by task 4's refusal tests.
4. **The watch server reaching EDIABAS.** Pinned by task 12's "no source file names an EDIABAS path, a policy file or the bridge's sources" and "every request is a GET to one of six paths".
5. **Policy version 8 loosening anything else.** The byte-argument allowance applies to one ECU and job; every other job keeps printable ASCII and 200. Pinned by task 14's shared cases, which all three implementations run.

## File structure

```
mac-mcp/src/vehicleOrder.ts            new   sources, wording (task 2); store, decode (task 15)
mac-mcp/src/faTrc.ts                   edit  keeps the parser and expectedList; loses the VM read (task 2)
mac-mcp/src/moduleCheck.ts             edit  source-aware wording (task 2)
mac-mcp/src/config.ts                  edit  vehicleOrder.file (task 1), vehicleOrder.ecu (task 15)
mac-mcp/src/bridgeLogs.ts              new   list and read under three folders (task 4)
mac-mcp/src/nativeClient.ts            edit  health folders (task 3), detail (task 8)
mac-mcp/src/findJobs.ts                edit  backend-aware wording (task 8)
mac-mcp/src/policy.ts                  edit  policy version 8 (task 14)
mac-mcp/src/server.ts                  edit  tasks 2, 5, 15, 16
engine/ediabasd-net/Front.cs           edit  health folders (task 3), detail (task 6)
ediabasd/src/health.zig                edit  health folders (task 3)
ediabasd/src/front.zig, describe.zig   edit  detail (task 7)
ediabasd/src/policy.zig                edit  policy version 8 (task 14)
vm-agent/EdiabasAgent.Core/JobPolicy.cs edit policy version 8 (task 14)
policy/policy.json, policy-cases.json  edit  version 8 (task 14)
dev/engine-diff.ts, engine-diff-lib.ts edit  the detail comparison (task 9)
vm-watch/                              new   package: src/{index,server,client,locate,token,config,errors,format}.ts, test/ (tasks 10-12)
docs/, skills/, README.md, config.local.example.json   tasks 2, 5, 8, 13, 14, 16, 19
```

---

## Part A: the vehicle order from a copied file

Works on both backends today. No decision needed.

### Task 1: the `vehicleOrder.file` key

**Files:**
- Modify: `mac-mcp/src/config.ts` (`LOCAL_KEYS` :13, `Config` :110, `readLocalConfig` :510, `loadConfig`'s return :625), `mac-mcp/test/config.test.ts`, `config.local.example.json`

**Interfaces:**
- Produces: `Config.vehicleOrder: { file?: string } | undefined`. `file` is an absolute path after `~/` expansion. Task 15 adds `ecu` to the same object.

- [ ] **Step 1: Write the failing tests** in `config.test.ts`, in the `describe` block that has `write` and `path` (:146-153):

```ts
it("vehicleOrder.file: a ~/ path is kept, expanded", () => {
  write({ vehicleOrder: { file: "~/car/fa.trc" } });
  const { config, warnings } = loadConfig({}, "/h", path);
  expect(config.vehicleOrder).toEqual({ file: "/h/car/fa.trc" });
  expect(warnings).toEqual([]);
});
it("vehicleOrder.file: a relative path is ignored with a warning", () => {
  write({ vehicleOrder: { file: "fa.trc" } });
  const { config, warnings } = loadConfig({}, "/h", path);
  expect(config.vehicleOrder).toBeUndefined();
  expect(warnings).toEqual([`${path}: vehicleOrder.file must be an absolute path or start with ~/; it is ignored.`]);
});
it("vehicleOrder: not an object, or an unknown key in it, is a warning", () => {
  write({ vehicleOrder: { file: "/car/fa.trc", vin: "x" } });
  const { config, warnings } = loadConfig({}, "/h", path);
  expect(config.vehicleOrder).toEqual({ file: "/car/fa.trc" });
  expect(warnings).toEqual([`${path}: vehicleOrder.vin is not a known key; it is ignored (known: file).`]);
});
```

- [ ] **Step 2: Run, see them fail.** `(cd mac-mcp && npx vitest run test/config.test.ts)`. Expected: FAIL, and the first also shows today's `unknown key "vehicleOrder"` warning.
- [ ] **Step 3: Implement.** Add `"vehicleOrder"` to `LOCAL_KEYS`; a reader beside the other per-key readers, using the file's `isAbsoluteOrHome` and `expandHome`; `vehicleOrder: local.vehicleOrder` in the returned config. In `config.local.example.json` add `_vehicleOrder` in the style of `_optionChecks`: what the file is (a copy of NCS Expert's `C:\NCSEXPER\WORK\fa.trc`), that it is a copy and goes stale when the car is recoded.
- [ ] **Step 4: Run, see them pass.** Then `npm run typecheck`.
- [ ] **Step 5: Commit.** `git add mac-mcp/src/config.ts mac-mcp/test/config.test.ts config.local.example.json && git commit -m "MCP server config: vehicleOrder.file names a copied fa.trc on the Mac"`

### Task 2: the order's sources, and answers that name the source

**Files:**
- Create: `mac-mcp/src/vehicleOrder.ts`, `mac-mcp/test/vehicleOrder.test.ts`
- Modify: `mac-mcp/src/faTrc.ts` (remove `FA_TRC_PATH` :7, `FaRead` :75, `readVehicleOrder` :78, `orderLine` :93 and the `AgentClient` import :1; they move), `mac-mcp/src/moduleCheck.ts` (`optionLines`, the `orderLine` call :95), `mac-mcp/src/server.ts` (the import :19, `ServerParts` :127, `startRun` :1081, `ediabas_module_check` :1334-1335 and :1374, `createAppServer`'s `common`), `mac-mcp/test/faTrc.test.ts` (:58-91 move), `mac-mcp/test/moduleCheck.test.ts`, `docs/tools.md` (:91), `docs/install.md` (:340, :346, and a `vehicleOrder` row)

**Interfaces:**
- Consumes: `Config.vehicleOrder` (task 1); `parseFaTrc`, `VehicleOrder` (`faTrc.ts`); `storedTime` (`formatCommon.ts:17`).
- Produces, in `vehicleOrder.ts`:

```ts
export const FA_TRC_PATH = "C:\\NCSEXPER\\WORK\\fa.trc";
export type OrderSource = "vm" | "car" | "file";
/** `from`: the file's path (file) or the module (car); absent for vm. */
export type FaRead = { order: VehicleOrder; source: OrderSource; at: string | null; from?: string } | { missing: string };
export interface OrderSources {
  /** The VM backend's agent. Plan 11 removes this member and the code that reads it. */
  vm?: Pick<AgentClient, "readLog"> | undefined;
  /** Config.vehicleOrder.file */
  file?: string | undefined;
  /** For tests; the default reads at most 4096 bytes and the file's mtime. */
  readFile?: ((path: string) => Promise<{ text: string; modifiedAt: string }>) | undefined;
}
/** The first source that gives an order: vm, then (task 15) the store, then file. Never throws. */
export async function readVehicleOrder(s: OrderSources): Promise<FaRead>;
/** One line saying where the expectation comes from. */
export function orderLine(r: FaRead, mapped: number): string;
/** For an option line: "fa.trc, written …" | "read from CAS …" | "copied fa.trc, written …". */
export function orderWhere(r: Extract<FaRead, { order: VehicleOrder }>): string;
```

  `ServerParts` gains `vehicleOrderFile?: string`. `faTrc.ts` no longer names `AgentClient` (plan 11 checks `grep -c AgentClient mac-mcp/src/faTrc.ts` is 0).

- [ ] **Step 1: Write the failing tests** in `vehicleOrder.test.ts`:

```ts
const TEXT = "E99_#0101&AAAA%0B00*ZZ11$1AA$2BB";
const file = (text: string) => async () => ({ text, modifiedAt: "2026-12-01T10:00:00Z" });
const vm = (answer: () => Promise<unknown>) => ({ readLog: answer }) as unknown as Pick<AgentClient, "readLog">;

describe("readVehicleOrder", () => {
  it("with no VM, reads the copied file", async () => {
    expect(await readVehicleOrder({ file: "/car/fa.trc", readFile: file(TEXT) })).toEqual({
      order: parseFaTrc(TEXT), source: "file", at: "2026-12-01T10:00:00Z", from: "/car/fa.trc" });
  });
  it("prefers the VM's fa.trc", async () => {
    const r = await readVehicleOrder({ vm: vm(async () => ({ text: "E99_$9ZZ", modifiedAt: "2026-12-02T10:00:00Z" })), file: "/car/fa.trc", readFile: file(TEXT) });
    expect(r).toEqual({ order: parseFaTrc("E99_$9ZZ"), source: "vm", at: "2026-12-02T10:00:00Z" });
  });
  it("falls back to the copied file when the VM gives none", async () => {
    const r = await readVehicleOrder({ vm: vm(async () => { throw new BridgeError("file_not_found", "no such file"); }), file: "/car/fa.trc", readFile: file(TEXT) });
    expect(r).toMatchObject({ source: "file" });
  });
  it("with nothing, names each source it tried", async () => {
    expect(await readVehicleOrder({})).toEqual({ missing: "there is no VM to read fa.trc from; vehicleOrder.file is not set" });
    const r = await readVehicleOrder({ file: "/car/fa.trc", readFile: async () => { throw new Error("ENOENT"); } });
    expect(r).toEqual({ missing: "there is no VM to read fa.trc from; /car/fa.trc could not be read (ENOENT)" });
  });
  it("an empty copied file is missing, not an order with no options", async () => {
    expect(await readVehicleOrder({ file: "/car/fa.trc", readFile: file("  \n") })).toEqual({
      missing: "there is no VM to read fa.trc from; /car/fa.trc is empty" });
  });
});

describe("orderLine", () => {
  it("keeps the VM wording", () => {
    expect(orderLine({ order: parseFaTrc(TEXT), source: "vm", at: null }, 1)).toBe(
      "fa.trc from NCS Expert, written at an unknown time: E99, type ZZ11, 2 option codes (1 mapped).");
  });
  it("says a copied file is a copy", () => {
    const line = orderLine({ order: parseFaTrc(TEXT), source: "file", at: null, from: "/car/fa.trc" }, 1);
    expect(line).toBe("Vehicle order from the copied fa.trc (/car/fa.trc), written at an unknown time: E99, type ZZ11, 2 option codes (1 mapped). It is a copy: it does not change when the car is recoded.");
  });
  it("with none, says what to do and names no VM step on native", () => {
    const line = orderLine({ missing: "there is no VM to read fa.trc from; vehicleOrder.file is not set" }, 0);
    expect(line).toBe('No vehicle order (there is no VM to read fa.trc from; vehicleOrder.file is not set): only "always" modules are expected. Set vehicleOrder.file in config.local.json to a copy of fa.trc.');
  });
});
```

  In `faTrc.test.ts` delete the `readVehicleOrder` and `orderLine` blocks (their cases are above; move the two VM cases "returns the order and when it was written" and "reports why there is no order" across, adapted to `{ vm }`). In `moduleCheck.test.ts` change the fixtures from `{ order, writtenAt }` to `{ order, source: "vm", at }` and add:

```ts
it("an option line names the copied file as its source", () => {
  const text = moduleCheck(input({ fa: { order: parseFaTrc("E99_$1AA"), source: "file", at: null, from: "/car/fa.trc" }, optionChecks: [{ code: "1AA", label: "Made up" }, { code: "2BB", label: "Other" }] }));
  expect(text).toContain("$1AA Made up: in the vehicle order (copied fa.trc, written at an unknown time)");
  expect(text).toContain("$2BB Other: not in the vehicle order (copied fa.trc, written at an unknown time)");
});
it("with no order, option lines say not checked and name no file", () => {
  expect(moduleCheck(input({ fa: { missing: "x" }, optionChecks: [{ code: "1AA", label: "Made up" }] }))).toContain("$1AA Made up: not checked (no vehicle order)");
});
```

  (`input` is the file's own fixture builder; use whatever it is called there.) In `nativeTools.test.ts`, with `connect` (:98) and a `vehicleOrderFile` pointing at a temp file holding `TEXT`: `ediabas_module_check` on native contains `Vehicle order from the copied fa.trc` and `StubBackend`'s `jobs` and `batches` stay empty.

- [ ] **Step 2: Run, see them fail.** `(cd mac-mcp && npx vitest run test/vehicleOrder.test.ts test/moduleCheck.test.ts test/faTrc.test.ts)`. Expected: FAIL (no module).
- [ ] **Step 3: Implement.** Move the four symbols. `readVehicleOrder` tries each source in order and collects one reason per source that gave nothing; the VM read is today's code unchanged (`readLog({ path: FA_TRC_PATH, offset: 0, length: 4096 })`). The default `readFile` uses `node:fs/promises` `open`, reads 4096 bytes, and gives the `mtime` as ISO text. `moduleCheck.ts` prints `orderWhere(i.fa)` where it printed `fa.trc, written …`, and `not checked (no vehicle order)`. In `server.ts` both call sites become `readVehicleOrder({ vm: client, file: parts.vehicleOrderFile })`; the native half of `ediabas_module_check`'s description (:1334-1335) says the order comes from `vehicleOrder.file` and that without it only "always" modules are expected. `createAppServer` passes `vehicleOrderFile: config.vehicleOrder?.file`.
- [ ] **Step 4: Run, see them pass**, then the whole `mac-mcp` suite: the test "no tool description on native says the VM, but for naming the VM backend" (`nativeTools.test.ts:182`) must still pass.
- [ ] **Step 5: Docs.** `docs/tools.md:91` and `docs/install.md:340,346`: "the vehicle order (`fa.trc` in the VM, or the copy `vehicleOrder.file` names)"; a `vehicleOrder` row in the config table.
- [ ] **Step 6: Commit.** `git commit -m "MCP server: the vehicle order can come from a copied fa.trc on the Mac, and every answer names its source"` with the files of this task by name.

---

## Part B: `bridge_logs_list` and `bridge_logs_read`

Works on the .NET engine today; the Zig engine is kept in step.

### Task 3: the engines report their folders

**Files:**
- Modify: `engine/ediabasd-net/Front.cs` (`NativeHealth` :34, `Health()` :179), `engine/ediabasd-net.Tests/FrontTests.cs`, `ediabasd/src/health.zig` (the object built at :33-48; tests :282-293), `mac-mcp/src/nativeClient.ts` (`NativeHealthSchema` :33), `docs/api.md` ("`ediabasd` stdio": the `health` shape)

**Interfaces:**
- Produces: `health` ends with `"latchPath", "stateDir", "traceDir", "recordDir"`. `stateDir` is the directory `latchPath` is in. `traceDir` and `recordDir` are the config's values or `null`. In `NativeHealthSchema` all three are `z.string().nullable().optional()`.

- [ ] **Step 1: Write the failing tests.**

```csharp
// FrontTests.cs
[Fact]
public void Health_ReportsItsFolders()
{
    var health = Assert.IsType<NativeHealth>(Call("health").Result);
    Assert.Equal(Path.GetDirectoryName(health.LatchPath), health.StateDir);
    // The class's config: read its constructor and assert what it sets (null where it sets none).
    Assert.Equal(_config.TraceDir, health.TraceDir);
    Assert.Equal(_config.RecordDir, health.RecordDir);
}
```

```zig
// health.zig: extend the key list of "health has docs/api.md's shape and names this engine" (:286) with
// "stateDir", "traceDir", "recordDir", and add:
test "health: the state folder, and the trace and record folders or null" {
    // the file's fixture (:224-249) with .trace_dir = null, .record_dir = "/tmp/rec"
    try testing.expectEqualStrings(f.state_dir, (try get(h, "stateDir")).string);
    try testing.expect((try get(h, "traceDir")) == .null);
    try testing.expectEqualStrings("/tmp/rec", (try get(h, "recordDir")).string);
}
```

  (`_config` stands for however `FrontTests` holds its `NativeConfig`; use the real field.)

- [ ] **Step 2: Run, see them fail.** `$D test engine/ediabasd-net.Tests --filter "FullyQualifiedName~FrontTests"` and `(cd ediabasd && zig build test -Drequire_test_ecu=true --summary all)`.
- [ ] **Step 3: Implement** in both engines and the schema; add the three fields to the `health` example in `docs/api.md`.
- [ ] **Step 4: Run, see them pass.** Also `(cd mac-mcp && npx vitest run test/nativeClient.test.ts)`.
- [ ] **Step 5: Commit.** `git commit -m "ediabasd (both engines): health reports the state, trace and record folders"`

### Task 4: reading the three folders on the Mac

**Files:**
- Create: `mac-mcp/src/bridgeLogs.ts`, `mac-mcp/test/bridgeLogs.test.ts`
- Modify: `mac-mcp/src/format.ts` (`formatLogList` :532 and `formatLogRead` :555 take their types from `bridgeLogs.ts`)

**Interfaces:**
- Produces:

```ts
export interface LogRoots { stateDir: string | null; traceDir: string | null; recordDir: string | null }
/** Index 0 state, 1 trace, 2 record: the only file names each folder gives. */
export const ROOT_FILES: readonly RegExp[] = [/^(audit\.log|variants\.json|latch\.json)$/, /^[A-Za-z0-9_-]+\.trc$/i, /^kline-[0-9A-Za-z-]+\.jsonl$/];
/** The agent's /logs shapes (docs/api.md "Logs"), as plain types: they outlive agentClient.ts. */
export interface LogList { roots: { index: number; path: string; exists: boolean }[]; files: { path: string; root?: number | null; sizeBytes: number; modifiedAt: string | null }[]; truncated: boolean }
export interface LogRead { path: string; sizeBytes: number; modifiedAt: string | null; offset: number; length: number; encoding: string | null; truncated: boolean; grep?: { pattern: string; matchedLines: number } | null; text: string }
export const BRIDGE_LOG_MAX = 65_536;
export const BRIDGE_LOG_TAIL = 16_384;
export const VIN_NOTE = "NOTE: this file holds what the car answered, byte for byte, the VIN among it. Keep it in this conversation.";
export function listBridgeLogs(roots: LogRoots, q?: { root?: number; glob?: string; since?: string; limit?: number }): LogList;
export function readBridgeLog(roots: LogRoots, q: { path: string; tailBytes?: number; offset?: number; length?: number; grep?: string }): LogRead;
/** True for a file of the trace or record folder. */
export function holdsCarBytes(roots: LogRoots, path: string): boolean;
```

  Refusals throw `invalidArguments(...)` (`errors.ts`): no new error code. `glob` is `*` and `?` on the file name, case-insensitive; `limit` 1 to 200, default 50; newest first; `grep` is a substring, case-insensitive, at most 200 characters, applied per line of the selected range.

- [ ] **Step 1: Write the failing tests** (a temp directory with `state/`, `trace/`, `record/`; every file's content is made up):

```ts
it("lists only the engine's files, directly in the three folders, newest first", () => {
  touch(state, "audit.log", 1); touch(state, "config.json", 2); touch(trace, "ifh.trc", 3);
  touch(record, "kline-20261201T100000Z-42.jsonl", 4); mkdirSync(join(record, "old")); touch(join(record, "old"), "kline-1-1.jsonl", 5);
  const l = listBridgeLogs(roots);
  expect(l.roots).toEqual([{ index: 0, path: state, exists: true }, { index: 1, path: trace, exists: true }, { index: 2, path: record, exists: true }]);
  expect(l.files.map((f) => basename(f.path))).toEqual(["kline-20261201T100000Z-42.jsonl", "ifh.trc", "audit.log"]);
});
it("a folder the engine does not have is listed as absent", () => {
  expect(listBridgeLogs({ stateDir: state, traceDir: null, recordDir: "/nonexistent" }).roots.map((r) => r.exists)).toEqual([true, false, false]);
});
it.each([
  ["a path outside the folders", () => "/etc/hosts"],
  ["a subfolder's file", () => join(record, "old", "kline-1-1.jsonl")],
  ["a .. segment", () => `${state}/../state/audit.log`],   // not join(): it would fold the .. away
  ["another file name", () => join(state, "config.json")],
  ["a relative path", () => "audit.log"],
])("refuses %s", (_n, p) => {
  expect(() => readBridgeLog(roots, { path: p() })).toThrow(/is not one of the engine's log files/);
});
it("refuses a link, whatever it points at, and does not list it", () => {
  symlinkSync(join(state, "audit.log"), join(trace, "x.trc"));
  expect(() => readBridgeLog(roots, { path: join(trace, "x.trc") })).toThrow(/is a link/);
  expect(listBridgeLogs(roots).files.map((f) => f.path)).not.toContain(join(trace, "x.trc"));
});
it("a folder that is itself a link grants nothing", () => {
  symlinkSync(state, join(dir, "state2"));
  const r = { ...roots, stateDir: join(dir, "state2") };
  expect(listBridgeLogs(r).roots[0]).toEqual({ index: 0, path: join(dir, "state2"), exists: false });
  expect(() => readBridgeLog(r, { path: join(dir, "state2", "audit.log") })).toThrow(/is not one of the engine's log files/);
});
it("reads the last 16384 bytes by default and never more than 65536", () => {
  writeFileSync(join(trace, "ifh.trc"), "a".repeat(100_000));
  expect(readBridgeLog(roots, { path: join(trace, "ifh.trc") })).toMatchObject({ offset: 100_000 - 16_384, length: 16_384, truncated: true });
  expect(readBridgeLog(roots, { path: join(trace, "ifh.trc"), offset: 0, length: 90_000 })).toMatchObject({ offset: 0, length: 65_536, truncated: true });
});
it("grep is a plain substring per line", () => {
  writeFileSync(join(state, "audit.log"), "one a.c\ntwo abc\nthree A.C\n");
  const r = readBridgeLog(roots, { path: join(state, "audit.log"), grep: "a.c" });
  expect(r.text).toBe("one a.c\nthree A.C");
  expect(r.grep).toEqual({ pattern: "a.c", matchedLines: 2 });
});
it("holdsCarBytes: the trace and record folders, not the state folder", () => {
  expect([join(state, "audit.log"), join(trace, "ifh.trc"), join(record, "kline-1-1.jsonl")].map((p) => holdsCarBytes(roots, p))).toEqual([false, true, true]);
});
```

- [ ] **Step 2: Run, see them fail.** `(cd mac-mcp && npx vitest run test/bridgeLogs.test.ts)`.
- [ ] **Step 3: Implement.** A path is accepted only when `dirname(path)` is, character for character, one of the roots, `lstat` of the root is a directory (not a link), the base name matches that root's pattern, and `lstat` of the file is a regular file. Open with `O_NOFOLLOW`, then `fstat` the handle and require a regular file again. Decode as UTF-8, replacing what is not. `format.ts` imports `LogList` and `LogRead` from `bridgeLogs.ts`; the VM tools still compile, because the agent's zod types have the same shape.
- [ ] **Step 4: Run, see them pass**, then `npm run typecheck`.
- [ ] **Step 5: Commit.** `git commit -m "MCP server: read the engine's own log files under its state, trace and record folders"`

### Task 5: the two tools

**Files:**
- Modify: `mac-mcp/src/server.ts` (beside `bridge_health`, in the `if (nativeHealth)` block :537; `NATIVE_INSTRUCTIONS` :74; `NARROW_HINT` :207), `mac-mcp/test/nativeTools.test.ts` (:131, :140), `docs/tools.md`, `docs/safety.md` (the native table, row 7), `README.md` (:7, :81, :186), `skills/bimmer-bridge/SKILL.md` (:52-69), `mac-mcp/README.md`

**Interfaces:**
- Consumes: task 3's health fields, task 4's functions, `formatLogList` and `formatLogRead`.
- Produces: `bridge_logs_list` (`root`, `glob`, `since`, `limit`) and `bridge_logs_read` (`path`, `tailBytes`, `offset`, `length`, `grep`), with `vm_logs_list`'s and `vm_logs_read`'s input schemas (`server.ts:487-531`) except the caps of task 4. Read-only annotations. Neither is in `CAR_TOOLS`; neither calls `preflight()`.

- [ ] **Step 1: Write the failing tests** in `nativeTools.test.ts`:

```ts
it("native registers bridge_health, the two log tools and the ediabas tools, no vm tools", async () => {
  const { client } = await connect({ ediabas: new StubBackend(), nativeHealth: async () => nativeHealth() });
  expect((await client.listTools()).tools.map((t) => t.name).sort()).toEqual(["bridge_health", "bridge_logs_list", "bridge_logs_read", ...EDIABAS_TOOLS].sort());
});
it("bridge_logs_read puts the VIN note first for a recording, and not for audit.log", async () => {
  // temp folders as in bridgeLogs.test.ts; nativeHealth({ stateDir, traceDir: null, recordDir })
  expect((await call("bridge_logs_read", { path: join(recordDir, "kline-1-1.jsonl") })).text.startsWith(VIN_NOTE)).toBe(true);
  expect((await call("bridge_logs_read", { path: join(stateDir, "audit.log") })).text).not.toContain("VIN");
});
it("an engine that reports no folders: the tools say so and read nothing", async () => {
  const { call } = await connect({ ediabas: new StubBackend(), nativeHealth: async () => nativeHealth() });
  const r = await call("bridge_logs_list");
  expect(r.isError).toBe(true);
  expect(r.text).toContain("this ediabasd does not report its folders");
});
it("bridge_logs_read sends nothing to the engine but health", async () => { /* StubBackend: jobs, batches, describes, fileReads all empty */ });
```

  Change the existing test at :131 to the first one above; the VM test at :140 gains `expect(names).not.toContain("bridge_logs_list")`.

- [ ] **Step 2: Run, see them fail.**
- [ ] **Step 3: Implement.** Each handler asks `nativeHealth()` for the roots (a health without `stateDir` is the "does not report its folders" configuration error), calls task 4's function inside `run(...)`, and formats with the VM tools' formatters. `bridge_logs_read` prefixes `VIN_NOTE` and a blank line when `holdsCarBytes`. The descriptions say what is returned and what is not, in the design's words. `NATIVE_INSTRUCTIONS` gains one sentence: the two tools read the engine's audit log, traces and recordings; recordings hold the VIN.
- [ ] **Step 4: Run, see them pass**; the whole `mac-mcp` suite (`errorCodesDoc.test.ts` and `versions.test.ts` read the docs).
- [ ] **Step 5: Docs.** Two rows in `docs/tools.md`. `docs/safety.md` row 7: the Mac server reads, and never writes, the three folders through these tools, by file name, following no link. Tool counts: native has nineteen.
- [ ] **Step 6: Commit.** `git commit -m "MCP server on native: bridge_logs_list and bridge_logs_read over the engine's state, trace and record folders"`

---

## Part C: `describeFile` `detail`

### Task 6: the .NET engine's front accepts `detail`

**Files:**
- Modify: `engine/ediabasd-net/Front.cs` (`DescribeFileKeys` :51, `case "describeFile"` :116-142), `engine/ediabasd-net.Tests/FrontTests.cs` (beside `DescribeFile_List_ReadsTheFile` :57)

**Interfaces:**
- Consumes: `EdiabasService.DescribeListFromFile(ecu, filter, audit, code, detail)` (`vm-agent/EdiabasAgent.Core/EdiabasService.cs:550`), which already fills `Arguments` and `Results`.
- Produces: `describeFile` takes `"detail": true|false` on the job list. With a `job` or a `table` it is `bad_request` "detail applies to the job list, not one job or a table."; a value that is not a boolean is `bad_request` "detail must be true or false." (the agent's two messages, `RequestParsing.cs:120-135`).

- [ ] **Step 1: Write the failing tests:**

```csharp
[Fact]
public void DescribeFile_Detail_ListsEachJobsArgumentsAndResults()
{
    var r = Call("describeFile", "{\"ecu\":\"cmd_test1\",\"detail\":true}");
    Assert.True(r.Ok);
    var json = JsonSerializer.Serialize(r.Result, ApiJson.Options);
    Assert.Contains("\"arguments\":[", json);
    Assert.Contains("\"results\":[", json);
}
[Fact]
public void DescribeFile_WithoutDetail_HasNeitherKey()
{
    var json = JsonSerializer.Serialize(Call("describeFile", "{\"ecu\":\"cmd_test1\"}").Result, ApiJson.Options);
    Assert.DoesNotContain("\"arguments\"", json);
    Assert.DoesNotContain("\"results\"", json);
}
[Theory]
[InlineData("{\"ecu\":\"cmd_test1\",\"job\":\"TEST_MATH\",\"detail\":true}", "detail applies to the job list, not one job or a table.")]
[InlineData("{\"ecu\":\"cmd_test1\",\"detail\":\"yes\"}", "detail must be true or false.")]
public void DescribeFile_Detail_Misused_IsBadRequest(string body, string message)
{
    var r = Call("describeFile", body);
    Assert.Equal(ApiErrors.BadRequest, r.Error!.Code);
    Assert.Equal(message, r.Error.Message);
}
```

- [ ] **Step 2: Run, see them fail.** `$D test engine/ediabasd-net.Tests --filter "FullyQualifiedName~DescribeFile"`. Expected: the first fails with `bad_request` (unknown key).
- [ ] **Step 3: Implement**: the key, read as `code` is read, and passed on.
- [ ] **Step 4: Run, see them pass.**
- [ ] **Step 5: Commit.** `git commit -m "ediabasd-net: describeFile takes detail, as the agent's does"`

### Task 7: the Zig engine answers `detail`

**Files:**
- Modify: `ediabasd/src/front.zig` (`describe_file_keys` :28, the dispatch :161-183), `ediabasd/src/describe.zig` (`describeFile` :175, `describeListFromFile` :182, tests near :1017)

**Interfaces:**
- Consumes: `fn parameters(arena, list: []const sgbd.Parameter)` (`describe.zig:488`), already used for one job.
- Produces: `pub fn describeFile(self: *const Service, arena, ecu, job, table, filter, code: bool, detail: bool, audit) !Outcome(Value)`. With `detail`, each job of the list is `name, comment, verdict, code, arguments, results` in that order; without, the four keys as today. The two `bad_request` messages of task 6, word for word.

- [ ] **Step 1: Write the failing tests** in `describe.zig`, beside the list test:

```zig
test "describeFile detail: every job of the list has its arguments and results" {
    // the list test's fixture and call, with detail = true
    for (jobs.items) |j| try expectKeys(&.{ "name", "comment", "verdict", "code", "arguments", "results" }, j);
    // one job known to take an argument in the test SGBD: its "arguments" equals what describeFile of that one job gives
    try expectEqualValues(one_job.object.get("arguments").?, listed.object.get("arguments").?);
    try expectEqualValues(one_job.object.get("results").?, listed.object.get("results").?);
}
test "describeFile detail with a job or a table is bad_request" {
    // .failure, code "bad_request", message "detail applies to the job list, not one job or a table."
}
```

  and in `front.zig`'s tests: a `describeFile` request with `"detail":"yes"` answers `bad_request` "detail must be true or false."; the existing list test (four keys) stays as it is.

- [ ] **Step 2: Run, see them fail.** `(cd ediabasd && zig build test -Drequire_test_ecu=true --summary all)`.
- [ ] **Step 3: Implement.** No `unreachable` on input; the value check goes through the same path as `code`'s.
- [ ] **Step 4: Run, see them pass.**
- [ ] **Step 5: Commit.** `git commit -m "ediabasd (Zig): describeFile takes detail: arguments and results in the job list"`

### Task 8: the Mac passes `detail`, and says the right thing on native

**Files:**
- Modify: `mac-mcp/src/nativeClient.ts` (:165-169), `mac-mcp/src/findJobs.ts` (`FindJobsDeps`, `NOT_SEARCHED`, the per-ECU line), `mac-mcp/test/nativeClient.test.ts`, `mac-mcp/test/nativeTools.test.ts` (:117 area), `mac-mcp/test/findJobs.test.ts` (:93-97), `mac-mcp/test/tools.test.ts` (:447-457), `docs/api.md` (the stdio methods table's `describeFile` row), `docs/tools.md` (`ediabas_find_jobs`)

**Interfaces:**
- Produces: `NativeClient.describeFileJobs(q)` sends `{ ecu, filter?, detail: true?, code: true? }`. `FindJobsDeps.client` is `Pick<EdiabasBackend, "describeFileJobs" | "kind">`. On `kind: "native"` the fallback line is `results not searched: this ediabasd's describeFile has no detail (update the engine: dev/update-mac.sh)` and the per-ECU line ends `(read from the SGBD file; nothing sent to the car)`; on `"vm"` both stay as today.

- [ ] **Step 1: Write the failing tests:**

```ts
// nativeClient.test.ts, with the file's fake engine script
it("describeFileJobs sends detail when asked, and not otherwise", async () => {
  // two requests; read FAKE_EDIABASD_LOG
  expect(requests.map((r) => r.params)).toEqual([{ ecu: "CAS", detail: true }, { ecu: "CAS" }]);
});
// findJobs.test.ts
it("on native, an engine without detail falls back and names the engine, not the VM", async () => {
  const s = stub((q) => (q.detail ? agentError(400, "bad_request", "unknown key", { parameter: "detail" }) : list("CAS_4", [job("STATUS_FBD", { comment: "x" })])), undefined, "native");
  const text = await findJobs(s.deps, ["CAS_4"], ["FBD"], false);
  expect(text).toContain("results not searched: this ediabasd's describeFile has no detail (update the engine: dev/update-mac.sh)");
  expect(text).not.toContain("VM");
});
it("on native, a result name is found", async () => {
  const s = stub(() => list("CAS_4", [job("STATUS_X", { results: [{ name: "STAT_FBD_WERT", type: "int", comment: "" }] })]), undefined, "native");
  expect(await findJobs(s.deps, ["CAS_4"], ["FBD"], false)).toContain("STATUS_X");
});
```

  (`stub` gains a third parameter for `kind`, default `"vm"`; the existing VM test at :93 is unchanged. Shape the `results` entry as `DescribeFileListSchema` has it, `agentClient.ts:214-230`.)

- [ ] **Step 2: Run, see them fail.**
- [ ] **Step 3: Implement.** Remove the rejection at `nativeClient.ts:166` (plan 11 checks it is gone). `server.ts` already hands `ediabas` to `findJobs` on both backends; confirm at `ediabas_find_jobs` (:715-738) and change nothing else there.
- [ ] **Step 4: Run, see them pass**; whole `mac-mcp` suite.
- [ ] **Step 5: Docs.** `docs/api.md`: `detail` in the `describeFile` row, pointing at the agent's section for its meaning.
- [ ] **Step 6: Commit.** `git commit -m "MCP server on native: ediabas_find_jobs searches arguments and results (describeFile detail)"`

### Task 9: the two engines' `detail` answers are compared

**Files:**
- Modify: `dev/engine-diff.ts` (the `ask` calls, :132-150), `dev/test/engine-diff.test.ts`, `dev/test/fakeEngine.ts`, `dev/README.md` (the `engine-diff` section)

**Interfaces:**
- Produces: for every ECU, `engine-diff` also asks both engines `describeFile` with `{ ecu, detail: true }` and compares the answers whole; the result counts under `compared.describeFile`, labelled `describeFile detail` in a difference.

- [ ] **Step 1: Write the failing test** in `engine-diff.test.ts`: with two fake engines that agree on the plain list and differ in one job's `arguments` under `detail`, the ECU's line has `differenceCount: 1` and the difference's label is `describeFile detail`; with engines that agree, `compared.describeFile.same` is one higher than before this task.
- [ ] **Step 2: Run, see it fail.** `(cd mac-mcp && npm run test:dev)`.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run, see it pass.**
- [ ] **Step 5: Run it for real** (files only, no cable, no VM), both engines built: `node dev/engine-diff.ts` with the flags of `dev/README.md:113` over `~/ediabas-ecu/Ecu`. Expected: no `different` under `describeFile`. Put the three counts in the pull request. A difference is a bug in task 7, fixed there with a test, not recorded as accepted.
- [ ] **Step 6: Commit.** `git commit -m "dev/engine-diff: compare describeFile with detail on both engines"`

---

## Part D: the VM-watch server

A new package. It imports nothing from `mac-mcp/` and nothing in `mac-mcp/` imports it. The agent in the VM is not rebuilt, and its source stays in `vm-agent/`: the bridge's VM backend still runs on it until plan 11, so it cannot be split before then without a second agent in the VM. Plan 11's own fallback covers this ("if plan 8 left the watch agent inside `vm-agent/`": it removes only the EDIABAS path there).

### Task 10: the package, its config, the VM finder and the token

**Files:**
- Create: `vm-watch/package.json`, `vm-watch/tsconfig.json`, `vm-watch/tsconfig.build.json`, `vm-watch/vitest.config.ts` (if `mac-mcp` has one), `vm-watch/src/config.ts`, `vm-watch/src/locate.ts`, `vm-watch/src/token.ts`, `vm-watch/src/errors.ts`, `vm-watch/test/config.test.ts`, `vm-watch/test/locate.test.ts`, `vm-watch/test/token.test.ts`
- Modify: `.github/workflows/ci.yml` (a step beside `mac-mcp`'s :38-42: `npm ci`, typecheck and test in `vm-watch`)

**Interfaces:**
- Produces:

```ts
// config.ts
export interface WatchConfig { agentUrl: string | undefined; agentPort: number; vmMac: string | undefined; vmName: string; utmConfigPath: string; envToken: string | undefined; keychainService: string; keychainAccount: string }
/** EDIABAS_AGENT_URL, EDIABAS_AGENT_PORT, EDIABAS_VM_NAME, EDIABAS_VM_MAC, EDIABAS_AGENT_TOKEN, and vmName, vmMac, agentPort of config.local.json. Every other key of that file is the bridge's and is passed over in silence. */
export function loadWatchConfig(env?: NodeJS.ProcessEnv, home?: string, localConfigPath?: string): { config: WatchConfig; warnings: string[] };
// locate.ts: mac-mcp/src/vmAddress.ts with `Config` replaced by `WatchConfig`
// token.ts:  mac-mcp/src/token.ts unchanged but for its imports
// errors.ts: BridgeError and only the constructors locate.ts, token.ts and task 11's client call
```

  `package.json`: name `bimmer-vm-watch`, `"private": true`, version `0.1.0`, `bin` `dist/index.js`, the scripts `build`, `typecheck`, `test` as `mac-mcp/package.json:15-18` has them, the same two dependencies at the same versions.

- [ ] **Step 1: Write the failing tests.** Copy `mac-mcp/test/vmAddress.parse.test.ts` to `locate.test.ts` and `mac-mcp/test/token.test.ts` to `token.test.ts`, changing only imports. New, in `config.test.ts`:

```ts
it("reads the VM's keys and passes over the bridge's", () => {
  write({ vmName: "Win11", agentPort: 8765, expectedModules: { always: ["X"] }, backend: "native" });
  const { config, warnings } = loadWatchConfig({}, "/h", path);
  expect(config).toMatchObject({ vmName: "Win11", agentPort: 8765, agentUrl: undefined });
  expect(warnings).toEqual([]);
});
it("the environment wins, as in the bridge", () => {
  write({ vmName: "Win11" });
  expect(loadWatchConfig({ EDIABAS_VM_NAME: "Other", EDIABAS_AGENT_URL: "http://127.0.0.1:9/" }, "/h", path).config).toMatchObject({ vmName: "Other", agentUrl: "http://127.0.0.1:9" });
});
it("a bad agentPort is a warning and the default", () => { /* as mac-mcp's test of the same key */ });
```

- [ ] **Step 2: Run, see them fail.** `(cd vm-watch && npm install && npx vitest run)`.
- [ ] **Step 3: Implement** by copying, then cutting: in `errors.ts` keep a constructor only if something in `vm-watch/src` calls it.
- [ ] **Step 4: Run, see them pass**; `npm run typecheck`.
- [ ] **Step 5: Commit.** `git commit -m "vm-watch: a package of its own, with the VM finder, the token reader and its config"` (include `vm-watch/package-lock.json`).

### Task 11: the client: six paths, all `GET`

**Files:**
- Create: `vm-watch/src/client.ts`, `vm-watch/test/client.test.ts`, `vm-watch/test/stubAgent.ts`

**Interfaces:**
- Consumes: `VmLocator`, the token source, `WatchConfig`.
- Produces:

```ts
export const WATCH_PATHS = ["/hello", "/health", "/windows", "/screen/capture", "/logs", "/logs/read"] as const;
export class WatchClient {
  constructor(opts: { config: WatchConfig; tokens: TokenSource; sources: DiscoverySources; fetch?: typeof fetch; requestTimeoutMs?: number; probeTimeoutMs?: number; log?: (m: string) => void });
  health(): Promise<WatchHealth>;        // version, uptimeSeconds, startedAt, os, sessionId, user, elevated, bindAddress, port, gateway, conflictingProcesses
  listWindows(): Promise<WindowList>;
  capture(o?: { window?: string; maxEdge?: number }): Promise<Capture>;
  listLogs(q?: { root?: number; glob?: string; since?: string; limit?: number }): Promise<LogList>;
  readLog(q: { path: string; tailBytes?: number; offset?: number; length?: number; grep?: string }): Promise<LogRead>;
}
```

  It is `mac-mcp/src/agentClient.ts` without `EdiabasBackend`, the `/ediabas/*` methods (:499-522), the EDIABAS queue, `ediabasTimeoutMs`, `ediabasQueueWaitMs` and `runsJob`. `WatchHealth` is `HealthSchema` (:31) cut to the fields above: the agent still sends the rest and zod drops it.

- [ ] **Step 1: Write the failing tests.** `stubAgent.ts`: copy `mac-mcp/test/stubAgent.ts`, keeping the hello proof and the five routes. From `mac-mcp/test/agentClient.test.ts` copy the cases for the hello proof, a wrong token, a wrong service, discovery, the time-out and each of the five methods. New:

```ts
it("every request is a GET to one of the six paths", async () => {
  await client.health(); await client.listWindows(); await client.capture(); await client.listLogs(); await client.readLog({ path: "C:\\x\\a.trc" });
  for (const r of agent.requests) {
    expect(r.method).toBe("GET");
    expect(WATCH_PATHS).toContain(new URL(r.path, "http://stub").pathname);
  }
});
it("the client has no method that names EDIABAS", () => {
  expect(Object.getOwnPropertyNames(WatchClient.prototype).filter((n) => /ediabas|job|describe|ecus/i.test(n))).toEqual([]);
});
```

- [ ] **Step 2: Run, see them fail.**
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run, see them pass.**
- [ ] **Step 5: Commit.** `git commit -m "vm-watch: the client for the agent's hello, health, windows, screen and log paths"`

### Task 12: the server and its boundary

**Files:**
- Create: `vm-watch/src/server.ts`, `vm-watch/src/format.ts`, `vm-watch/src/index.ts`, `vm-watch/test/server.test.ts`, `vm-watch/test/boundary.test.ts`

**Interfaces:**
- Produces:

```ts
export const WATCH_TOOLS = ["vm_health", "vm_list_windows", "vm_logs_list", "vm_logs_read", "vm_screenshot"] as const;
export const WATCH_INSTRUCTIONS: string;   // what the five tools do; that this server reads no car and runs no job; call vm_health first
export function buildWatchServer(parts: { client: WatchClient; redact: (t: string) => string; log: (m: string) => void }): McpServer;
// format.ts: formatWatchHealth(h: WatchHealth), and formatWindows, formatCaptureCaption, formatLogList, formatLogRead copied from mac-mcp/src/format.ts (:489, :517, :532, :555)
```

  The five tools keep the names, input schemas and output of `mac-mcp/src/server.ts:431-531`, except `vm_health`, which prints the agent, Windows, the session, the user, the listening address and the BMW tools running (`formatHealth` :211 down to the "BMW tools running" lines) and nothing about EDIABAS, the policy, approvals or the telegram rule. `index.ts` is `mac-mcp/src/index.ts` with `loadWatchConfig` and `buildWatchServer`; it writes no audit file (the agent audits every request).

- [ ] **Step 1: Write the failing tests:**

```ts
// server.test.ts
it("offers exactly the five vm_* tools, all read-only", async () => {
  const tools = (await client.listTools()).tools;
  expect(tools.map((t) => t.name).sort()).toEqual([...WATCH_TOOLS]);
  for (const t of tools) expect(t.annotations?.readOnlyHint).toBe(true);
});
it("vm_health says the agent, the session and the BMW tools, and nothing of EDIABAS", async () => {
  const text = (await call("vm_health")).text;
  expect(text).toContain("Agent: ediabas-bridge-agent");
  expect(text).toContain("BMW tools running:");
  expect(text).not.toMatch(/EDIABAS DLL|EDIABAS:|[Pp]olicy|[Aa]pprov|[Tt]elegram/);
});
it("vm_screenshot returns the image and its caption", async () => { /* as mac-mcp's test of the tool */ });
it("vm_logs_read reads the last 16384 bytes by default", async () => { /* the stub's request has tailBytes=16384 */ });

// boundary.test.ts
const SRC = fileURLToPath(new URL("../src", import.meta.url));
it("no source file names an EDIABAS path, a policy file or the bridge's sources", () => {
  for (const f of readdirSync(SRC)) {
    const text = readFileSync(join(SRC, f), "utf8");
    expect(text, f).not.toMatch(/\/ediabas\//i);
    expect(text, f).not.toMatch(/mac-mcp|policy\.json|telegrams\.json|ediabasd/);
    expect(text, f).not.toMatch(/method:\s*"(POST|PUT|PATCH|DELETE)"/);
  }
});
it("every import is the package's own, Node's or one of its two dependencies", () => {
  for (const f of readdirSync(SRC)) for (const m of readFileSync(join(SRC, f), "utf8").matchAll(/from "([^"]+)"/g))
    expect(m[1], f).toMatch(/^(\.\/|node:|zod$|@modelcontextprotocol\/sdk\/)/);
});
```

- [ ] **Step 2: Run, see them fail.**
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run, see them pass**; `npm run build` gives an executable `dist/index.js`.
- [ ] **Step 5: Try it** against `dev/replay-agent.ts` or `dev/record-server.ts` if either serves `/health` (read its header; no VM): `EDIABAS_AGENT_URL=… EDIABAS_AGENT_TOKEN=… node vm-watch/dist/index.js` and one `tools/list`. If neither does, the stub test is the proof and the pull request says so.
- [ ] **Step 6: Commit.** `git commit -m "vm-watch: an MCP server with the five vm_* tools and no EDIABAS path"`

### Task 13: installing it, and the skills

**Files:**
- Create: `vm-watch/README.md`
- Modify: `docs/install.md` (after the bridge's registration, :219-235), `skills/bmw-standard-tools/SKILL.md` (near :17 and :108), `skills/bimmer-bridge/SKILL.md` (:52-69), `README.md` (the layout table), `docs/safety.md` (one paragraph after "The describe engine")

- [ ] **Step 1: `vm-watch/README.md`:** what it is, the six paths, what it shares with the bridge (config keys, token, nothing else), and the two registrations:

```sh
(cd vm-watch && npm ci && npm run build)
claude mcp add --scope user bimmer-vm-watch -- /opt/homebrew/bin/node "$PWD/vm-watch/dist/index.js"
```

  and the `bimmer-vm-watch` entry under `mcpServers` in `~/Library/Application Support/Claude/claude_desktop_config.json`, in the form `docs/install.md:229` uses. Say when to add it: when the bridge runs native. On the VM backend the bridge already has the five tools.
- [ ] **Step 2: The skills.** One paragraph in each: the `vm_*` tools come from the bridge on the VM backend and from `bimmer-vm-watch` on native; same names, same arguments; if neither offers them, watching mode is not available and the skill says to install `vm-watch/`. No other wording changes: both skills use base names already. The owner's `tool32-battery-registration` skill is not in this repo; the pull request tells Ryan to check that it names tools by base name.
- [ ] **Step 3: `docs/safety.md`:** the watch server is a second MCP server with no job, no policy and no cable; rules 1 and 2 hold for it by the agent's own endpoints; what holds its boundary is `vm-watch/test/boundary.test.ts`.
- [ ] **Step 4: Check.** `(cd mac-mcp && npm run test:dev)` (`dev/test/doc-links.test.ts` reads the docs' links). `git grep -n 'vm-watch' release.sh` prints nothing: the package is outside the release.
- [ ] **Step 5: Commit.** `git commit -m "vm-watch: how to install it, and where the skills find the vm_* tools"`

---

## Part E: the vehicle order from the car

**Gate: Ryan has said yes to job policy version 8 (design, decision 1) and to the cap (decision 2).** Without it, stop after part D. Needs part A. *Gate met 2026-12-07: yes to both, the cap 400 characters. Part E is built after plan 7 lands.*

**Amended as built (2026-12-12).** Tasks 14 to 16 are built on branch `native/p8e-order-from-car`; tasks 17 and 18 are open. What differs from the text below, or was decided while building (rulings PE-R1 to PE-R34):
- Task 14:
  - the key is `allow.byteArgs` under `allow` (PE-R1), and a file with a `byteArgs` entry of the wrong shape is invalid (PE-R4, PE-R6);
  - the policy's revision text carries no release number (PE-R5);
  - `FA` becoming a restricted ECU removes the global jobs that used to run on `FA`;
  - step 7 on the native backend means `dev/update-mac.sh` and a Claude restart; the VM agent's release and update are for the VM backend only.
- Task 15:
  - `vehicleOrder.ecu` is checked against the name pattern and kept upper-case;
  - `FA` is not a car module (PE-R16): the decoder opens no car session and leaves no snapshot, and `ediabas_watch` refuses it;
  - a read with a results filter is captured only when the filter keeps `FAHRZEUGAUFTRAG` and `SPEICHER_STATUS` (PE-R18), and a read with an argument is not captured;
  - the capture line follows the raw JSON (PE-R25);
  - the stored order is a source only while `ecu` is set (PE-R24);
  - more "not stored" reasons than the plan lists (no `SPEICHER_STATUS`, a read status other than `OKAY` (PE-R15), a decoder answer with no `JOB_STATUS`, a store that cannot be written, an internal error).
- Task 16:
  - the start order is: the config checks (prepareRun), the health check, the order read, then startRun; the order read comes before the battery-voltage gate;
  - a final-class failure (FINAL_CODES) of the order read stops the run for good (PE-R28), and so does one of its decoder's run (PE-R32): an error, never a note; in `ediabas_job` and `ediabas_jobs` such a decoder failure is the call's error;
  - the read is held to the loop's session-limit and budget check, and a call that skips it saves no run (PE-R29, PE-R30);
  - one read per car session (PE-R31): this narrows the spec's "first job of a fresh run" to once per car session; a later fresh run in the same session uses the stored order;
  - the run's state keeps `orderSource`, and a source change resumes with the run's own list (PE-R23);
  - the wording is "Vehicle order not refreshed / not read from the car / already read".
- PE-R10 (no engine routing change) holds, but on the Zig engine `FA_STREAM2STRUCT` runs on the live path, not the offline one (only `_` jobs are offline there): the latch and cable-holder checks apply to it.
- Not built, for later: one "guarded car send" shared by the module loop and the order read, and a cross-check of the stored order against the copied `fa.trc` (PE-R34).

### Task 14: job policy version 8

`policy/README.md`'s procedure for a shape change applies: `docs/api.md` "Job policy" first, then the file, the cases and all three parsers in one commit, then a release and an agent update.

**Files:**
- Modify: `docs/api.md` ("Job policy"), `policy/policy.json`, `policy/policy-cases.json`, `policy/README.md`, `mac-mcp/src/policy.ts` (schema :91, `Policy` :184, the build :230, `evaluate`'s shape step), `vm-agent/EdiabasAgent.Core/JobPolicy.cs` (`TopKeys` area :27, `Evaluate` :265-290, `PrintableAscii` :372), `ediabasd/src/policy.zig` (:33, `evaluate` :48-58, `printableAscii` :117, the build :316), `docs/safety.md` ("The job policy in plain words"), `README.md` (:81), `mac-mcp/test/policy.test.ts`

**Interfaces:**
- Produces, in `policy.json`: `"version": 8`; `allow.restrictedEcus.FA` = the eight list jobs every restricted ECU has (`INFO`, `_JOBS`, `_JOBCOMMENTS`, `_ARGUMENTS`, `_RESULTS`, `_VERSIONINFO`, `_TABLES`, `_TABLE`) plus `FA_STREAM2STRUCT`; and a new key:

```json
"byteArgs": { "FA": { "FA_STREAM2STRUCT": 400 } }
```

- The rule, as `docs/api.md` will state it: for an ECU and job named in `allow.byteArgs`, `args` may be up to that many characters, each of which is one Windows-1252 byte from `0x01` to `0xFF` (U+0001 to U+007F, U+00A0 to U+00FF, the 27 characters Windows-1252 puts at `0x80` to `0x9F`, and U+0081, U+008D, U+008F, U+0090, U+009D for its five unassigned bytes). For every other job `args` is printable ASCII of at most `maxArgLength`, as before. `results` is unchanged for every job. A `byteArgs` entry whose job is not in that ECU's `restrictedEcus` list, or whose length is not 1 to 1024, makes the file invalid. The key is optional; a file without it means no such job.
- The Mac's table for the 27 characters is `CP1252_HIGH` (`mac-mcp/src/formatCommon.ts:37-66`).

- [ ] **Step 1: Write the cases** in `policy-cases.json` (the three implementations' tests read this file). JSON `\u` escapes carry the characters:

```json
{ "ecu": "FA", "job": "FA_STREAM2STRUCT", "args": "1;A\u0081\u00ff\u20ac", "allowed": true, "rule": "allow.ecu", "screen": false, "note": "the vehicle-order decoder: an offline job, byte argument" },
{ "ecu": "fa", "job": "fa_stream2struct", "args": "1;A", "allowed": true, "rule": "allow.ecu", "screen": false },
{ "ecu": "FA", "job": "FA_STREAM2STRUCT", "args": "1;\u0000", "allowed": false, "rule": "shape.args", "screen": false, "note": "no zero byte" },
{ "ecu": "FA", "job": "FA_STREAM2STRUCT", "args": "1;\u0100", "allowed": false, "rule": "shape.args", "screen": false, "note": "not a Windows-1252 character" },
{ "ecu": "FA", "job": "FA_STREAM2STRUCT", "args": "1;\u0080", "allowed": false, "rule": "shape.args", "screen": false, "note": "U+0080 is not what byte 0x80 decodes to" },
{ "ecu": "FA", "job": "FA_STREAM_FOR_ECU", "allowed": false, "rule": "ecu_restricted", "screen": false },
{ "ecu": "FA", "job": "INFO", "args": "\u00ff", "allowed": false, "rule": "shape.args", "screen": false, "note": "byte arguments are for the one job" },
{ "ecu": "CAS", "job": "C_FA_LESEN", "args": "\u00ff", "allowed": false, "rule": "shape.args", "screen": false, "note": "unchanged for every other ECU" },
{ "ecu": "E60", "job": "FA_STREAM2STRUCT", "allowed": false, "rule": "ecu_restricted", "screen": false }
```

  and two length cases built in each test, not in the file: 400 characters of `A` after nothing is allowed, 401 is `shape.args`. In `policy.test.ts` add: a policy whose `byteArgs` names a job outside its ECU's restricted list does not load (the error names the job); a version 7 file (no `byteArgs`) still loads.

- [ ] **Step 2: Run, see them fail** in all three: `(cd mac-mcp && npx vitest run test/policy.test.ts)`, `$D test vm-agent/EdiabasAgent.Tests --filter "FullyQualifiedName~Policy"`, `(cd ediabasd && zig build test -Drequire_test_ecu=true --summary all)`.
- [ ] **Step 3: Write `docs/api.md` "Job policy"** with the rule above, then implement the three parsers and the three shape checks. In Zig the argument is UTF-8: walk it by code point (`std.unicode.Utf8View`), count code points, and refuse invalid UTF-8 as `shape.args`. Then look for a second argument check behind the policy (`OptionalString` at `vm-agent/EdiabasAgent.Core/RequestParsing.cs:228`, and both engines' fronts): if one refuses these characters or this length, it follows the policy's verdict for this job and stays as it is for every other.
- [ ] **Step 4: Run, see them pass.** All suites: the policy hash is in several fixtures.
- [ ] **Step 5: Docs.** `policy/README.md`: the new key. `docs/safety.md`: one plain sentence (one offline decoder job may take a byte argument; it sends nothing; the gate judges it like any job if it ever did). `README.md:81`: policy version 8.
- [ ] **Step 6: Commit**, one commit: `git commit -m "Job policy 8: FA is a restricted ECU that allows the vehicle-order decoder FA_STREAM2STRUCT, with a byte argument of up to 400 characters"`
- [ ] **Step 7: Release and deploy both sides** as `policy/README.md` says, before task 18. Until the agent in the VM has version 8, the VM backend answers `[policy_mismatch]`. *(As built: on the native backend this means `dev/update-mac.sh` and a Claude restart; the VM agent's update is for the VM backend only.)*

### Task 15: decode and store

**Files:**
- Modify: `mac-mcp/src/vehicleOrder.ts`, `mac-mcp/test/vehicleOrder.test.ts`, `mac-mcp/src/config.ts` and `mac-mcp/test/config.test.ts` (`vehicleOrder.ecu`), `mac-mcp/src/server.ts` (`ServerParts`; the `ediabas_job` handler after `onResult` :908; the `ediabas_jobs` handler where it calls `onResult` per item, `grep -n 'onResult(' mac-mcp/src/server.ts`), `mac-mcp/test/nativeTools.test.ts`, `config.local.example.json`

**Interfaces:**
- Consumes: policy version 8 (task 14); `JobResult` (`agentClient.ts:149-158`); `SweepStore.save`'s write-then-rename (`sweepState.ts`).
- Produces:

```ts
export const ORDER_JOB = "C_FA_LESEN";
export const DECODER = { ecu: "FA", job: "FA_STREAM2STRUCT", results: "JOB_STATUS;STANDARD_FA" } as const;
export interface StoredOrder { version: 1; ecu: string; readAt: string; order: VehicleOrder }
/** <dataDir>/vehicle-order.json, mode 0600, written whole. load() gives null for no file, a file it cannot read, or another version. */
export class VehicleOrderStore { constructor(path: string, log: (m: string) => void); load(): StoredOrder | null; save(o: StoredOrder): boolean }
/** The stream of a C_FA_LESEN answer, or why there is none. */
export function streamOf(r: JobResult): { stream: string } | { problem: string };
/**
 * Decodes `read` with one offline job and stores the order. `run` is the server's guarded job call
 * (policy, health check, pre-flight, engine). Never throws. Returns the line to add to the answer.
 */
export async function captureOrder(d: { run: (req: { ecu: string; job: string; args: string; results: string }) => Promise<JobResult>; store: VehicleOrderStore; now: () => number }, ecu: string, read: JobResult): Promise<string>;
```

  `OrderSources` gains `store?: VehicleOrderStore`; `readVehicleOrder`'s order is vm, store, file; a stored order is `{ order, source: "car", at: readAt, from: ecu }`; `orderLine` for it: `Vehicle order read from the car (CAS C_FA_LESEN) <time>: E99, type ZZ11, 2 option codes (1 mapped).` `Config.vehicleOrder` gains `ecu?: string` (the policy's name pattern, stored upper-case, no default). `ServerParts` gains `vehicleOrderEcu?: string`.

- [ ] **Step 1: Write the failing tests** in `vehicleOrder.test.ts` (`job(sets)` builds a `JobResult` with `jobStatus: "OKAY"`):

```ts
const STREAM = "A\u0081b\u00ff";                       // made up; any text with bytes above 0x7F
const DECODED = "E99_#0101*ZZ11%0B00&AAAA$1AA$2BB";   // the decoder's field order
const READ = job([{ FAHRZEUGAUFTRAG: STREAM, SPEICHER_STATUS: "BELEGT", JOB_STATUS: "OKAY" }]);
const DECODED_OK = async () => job([{ JOB_STATUS: "OKAY", STANDARD_FA: DECODED }]);
// store: a VehicleOrderStore on `path` in a temp folder, with a log that pushes to `logged`; EARLIER: a StoredOrder with other options

it("parseFaTrc reads the decoder's field order", () => {
  expect(parseFaTrc(DECODED)).toMatchObject({ chassis: "E99", typeKey: "ZZ11", options: ["1AA", "2BB"], unparsed: [] });
});
it("decodes with one offline job and stores only the decoded order", async () => {
  const calls: unknown[] = [];
  const run = async (req: unknown) => { calls.push(req); return job([{ JOB_STATUS: "OKAY", STANDARD_FA: DECODED }]); };
  const line = await captureOrder({ run, store, now: () => T }, "CAS", READ);
  expect(calls).toEqual([{ ecu: "FA", job: "FA_STREAM2STRUCT", args: `1;${STREAM}`, results: "JOB_STATUS;STANDARD_FA" }]);
  expect(store.load()).toEqual({ version: 1, ecu: "CAS", readAt: new Date(T).toISOString(), order: parseFaTrc(DECODED) });
  expect(readFileSync(path, "utf8")).not.toContain(STREAM);
  expect(statSync(path).mode & 0o777).toBe(0o600);
  expect(line).toBe("Vehicle order stored: E99, type ZZ11, 2 option codes.");
  expect(logged.join("\n")).not.toContain(STREAM);
});
it.each([
  ["the module says it holds none", job([{ FAHRZEUGAUFTRAG: STREAM, SPEICHER_STATUS: "UNBELEGT", JOB_STATUS: "OKAY" }]), DECODED_OK, "CAS holds no vehicle order (SPEICHER_STATUS UNBELEGT)"],
  ["the answer has no stream", job([{ SPEICHER_STATUS: "BELEGT", JOB_STATUS: "OKAY" }]), DECODED_OK, "the answer has no FAHRZEUGAUFTRAG"],
  ["the decoder is not OKAY", READ, async () => job([{ JOB_STATUS: "ERROR_NO_FA" }]), "the decoder FA FA_STREAM2STRUCT answered ERROR_NO_FA"],
  ["the decoder cannot run", READ, async () => { throw new BridgeError("job_not_allowed", "refused"); }, "the decoder FA FA_STREAM2STRUCT did not run ([job_not_allowed] refused)"],
  ["the decoded text has a part that fits no field", READ, async () => job([{ JOB_STATUS: "OKAY", STANDARD_FA: "E99_#0101$1AA ??" }]), "the decoder's answer was not understood"],
  ["the decoded text has no option", READ, async () => job([{ JOB_STATUS: "OKAY", STANDARD_FA: "E99_#0101" }]), "the decoder's answer was not understood"],
])("stores nothing and keeps the earlier order when %s", async (_n, read, run, why) => {
  store.save(EARLIER);
  const line = await captureOrder({ run, store, now: () => T }, "CAS", read);
  expect(store.load()).toEqual(EARLIER);
  expect(line).toBe(`Vehicle order not stored: ${why}. The earlier one is kept.`);
});
it("readVehicleOrder: the store comes after the VM's fa.trc and before the copied file", async () => { /* three sources set; then without vm: source "car", from "CAS" */ });
```

  In `nativeTools.test.ts`, with `vehicleOrderEcu: "CAS"`, a temp `dataDir` and a `StubBackend` whose `runJob` answers `READ` for `CAS C_FA_LESEN` and the decoded text for `FA`:

```ts
it("ediabas_job CAS C_FA_LESEN is decoded and stored, and the answer says so", async () => {
  const r = await call("ediabas_job", { ecu: "CAS", job: "C_FA_LESEN" });
  expect(r.text).toContain("Vehicle order stored: E99, type ZZ11, 2 option codes.");
  expect(backend.jobs).toEqual(["CAS C_FA_LESEN", "FA FA_STREAM2STRUCT"]);
});
it("the same job on another module is not captured", async () => { /* LM_60: jobs is ["LM_60 C_FA_LESEN"] */ });
it("ediabas_module_check then names the car as the source and sends nothing more", async () => { /* contains "read from the car (CAS C_FA_LESEN)"; backend.jobs unchanged */ });
it("without vehicleOrder.ecu nothing is captured", async () => { /* jobs is ["CAS C_FA_LESEN"] */ });
```

- [ ] **Step 2: Run, see them fail.**
- [ ] **Step 3: Implement.** In `server.ts` one helper beside `onResult`: when the request is `C_FA_LESEN` on `vehicleOrderEcu` (compared upper-case) and a data folder exists, it calls `captureOrder` with a `run` that does what `ediabas_job` does before its engine call (`policy.check`, `checkJobs`) and then `ediabas.runJob`, without `onOk` and `onResult` (`FA` is not a module in the car: it must not open or extend a car session, nor enter a snapshot). The returned line is appended to the tool's text. `streamOf` reads the first set that has `FAHRZEUGAUFTRAG`. The order is stored only when `chassis` is not empty, `options` is not empty and `unparsed` is empty.
- [ ] **Step 4: Run, see them pass**; whole `mac-mcp` suite.
- [ ] **Step 5: Commit.** `git commit -m "MCP server: a C_FA_LESEN read on vehicleOrder.ecu is decoded by BMW's offline FA job and kept in the Mac's store"`

### Task 16: a fresh sweep or census reads the order first

**Files:**
- Modify: `mac-mcp/src/server.ts` (`startRun` :1066-1090 and its comment :1061-1065), `mac-mcp/test/nativeTools.test.ts` (or the server-level sweep tests, wherever `ediabas_sweep` is driven through `connect`), `docs/tools.md` (`ediabas_sweep`, `ediabas_census`, `ediabas_module_check`), `docs/install.md` (the `vehicleOrder` row), `skills/bimmer-bridge/SKILL.md` and `skills/bimmer-bridge/references/job-cookbook.md` (:431)

**Interfaces:**
- Consumes: task 15's helper; `isResumable(stored, now, restart)` (already used in `startRun`).
- Produces: in `startRun`, after the configuration checks and `store.load()`, and only when `vehicleOrderEcu` is set and the run is not resumable: one `C_FA_LESEN` on that module through the same guards as `ediabas_job`, then `captureOrder`. Any failure is one line in `notes`; the run goes on with the order `readVehicleOrder` then gives.

- [ ] **Step 1: Write the failing tests:**

```ts
it("a fresh sweep reads the vehicle order first and expects its option modules", async () => {
  // expectedModules { always: ["M1"], byOption: { "1AA": ["M2"] } }, vehicleOrderEcu "CAS", empty store
  await call("ediabas_sweep", {});
  expect(backend.jobs.slice(0, 2)).toEqual(["CAS C_FA_LESEN", "FA FA_STREAM2STRUCT"]);
  expect(JSON.parse(readFileSync(join(dataDir, "sweep.json"), "utf8")).list.map((m: { ecu: string }) => m.ecu)).toEqual(["M1", "M2"]);
});
it("a resumed sweep does not read it again", async () => { /* second call: no further "CAS C_FA_LESEN" in backend.jobs */ });
it("a failed order read is a note, and the sweep goes on with the stored order", async () => {
  // runJob throws ediabas_error for CAS C_FA_LESEN; the store holds EARLIER
  const r = await call("ediabas_sweep", {});
  expect(r.isError).toBeFalsy();
  expect(r.text).toContain("Vehicle order not refreshed");
});
it("without vehicleOrder.ecu a sweep sends no C_FA_LESEN", async () => {});
```

- [ ] **Step 2: Run, see them fail.**
- [ ] **Step 3: Implement.** Update `startRun`'s comment: it no longer "throws, nothing sent" after the order read; every configuration refusal still comes before it.
- [ ] **Step 4: Run, see them pass**; whole suite.
- [ ] **Step 5: Docs and skill.** The sweep and census rows say the first job of a fresh run is the order read when `vehicleOrder.ecu` is set. The skill: on native, with no order yet, read it once with the ignition on (`ediabas_job` on the configured module) or start a sweep; a "not stored" line is told to the user as it is, with no retry.
- [ ] **Step 6: Commit.** `git commit -m "MCP server: a fresh sweep or census reads the vehicle order from the car first when vehicleOrder.ecu is set"`

### Task 17: the desk check (cable unplugged, no VM)

The owner's files are used and stay outside the repository. This repeats, through `ediabasd` itself, what the design records from `dev/coverage`.

- [x] **Step 1: The pre-flight's verdicts.** With `dev/preflight-check.ts` (usage in `dev/README.md`), for `CAS C_FA_LESEN` and `FA FA_STREAM2STRUCT` on `~/ediabas-ecu/Ecu`. Expected: the first sends only service `22`; the second sends nothing; no warning for either. Any other verdict stops part E: report it, do not add a `preflightExceptions` entry.
- [x] **Step 2: The decoder on the .NET engine, cable unplugged.** A scratch script outside the repo takes `FAHRZEUGAUFTRAG` from the trip C answer in `~/m2/c-native.jsonl` and runs `ediabasd job FA FA_STREAM2STRUCT` with `1;<stream>` (`engine/ediabasd-net/Cli.cs:103`), or sends the one `job` request to `ediabasd serve` on stdin. Expected: `JOB_STATUS` `OKAY` with no cable present, which shows the job opens none; `ediabasd health` afterwards shows no latch.
- [x] **Step 3: Code for code.** The `$` options of `STANDARD_FA` equal the options of the owner's copied `fa.trc` (part A's `vehicleOrder.file`), as sets, with none missing and none extra. Put only the two counts and "equal" in the pull request.
- [x] **Step 4 (waits for plan 5):** ~~the same two steps on the Zig `ediabasd` once it runs jobs. Until this passes, plan 7 must not make the Zig engine the default with `vehicleOrder.ecu` set.~~ Tell plan 5's builder: `job`'s `args` are encoded Windows-1252, one byte a character, as `engine/ediabasd-net/NativeEdiabasApi.cs:347` does.
  *Amended 2026-12-12:* plan 7 landed first, so the Zig engine (the default) is the primary desk check: steps 1 to 3 run on it first, and `vehicleOrder.ecu` is not set until they pass. On the Zig engine the decoder runs on the live path (latch and cable-holder checks apply), so step 2's answer must be `JOB_STATUS` `OKAY`, not `no_device`, an `ediabas_error` for a missing opcode, or `locked`, and `bridge_health` afterwards shows no latch.
- [x] **Step 5 (added 2026-12-12):** `FAHRZEUGAUFTRAG` in the trip C answer is at most 398 characters (`1;` and the stream within the policy's 400), or the policy refuses the decoder's argument.

**Run 2026-12-12** on commit 6d07eb9 (pull request #107), cable unplugged (`cable.state` `absent` before and after every job), no VM, the engines' state and data folders their own: the Zig `ediabasd` (ReleaseSafe, policy 8) first, `ediabasd-net` as the reference. The counts are in the pull request, not here.

- Step 1: `FA FA_STREAM2STRUCT` is `clear`: no send. `CAS C_FA_LESEN` sends only service `22` (two sends, both read whole) with no warning; its verdict is `not_checked`, not `clear`, because the last byte of its second send (the block number) is set only when the job runs. `not_checked` neither refuses nor warns ([safety.md](../../safety.md)), and the gate judged the real frames at the car on trips C and E. Held as met: the step expects the service and no warning, and names no verdict word. No `preflightExceptions` entry was added.
- Step 2 and step 4: on the Zig engine the decoder answers `JOB_STATUS` `OKAY` with no cable, its `sent` record is not live and holds no frame, no recording is written, and the latch is null afterwards. The .NET reference answers the same, with a `STANDARD_FA` equal character for character.
- Step 3: the options of `STANDARD_FA` equal the copied `fa.trc`'s as sets, none missing and none extra; chassis and type key equal; both pass the acceptance rule.
- Step 5: within 398 characters, every character in the policy's byte set, `SPEICHER_STATUS` `BELEGT`.
- Also run: the built Mac server on the Zig replay build with a recording of `CAS C_FA_LESEN` and `vehicleOrder.ecu` set. The answer ends with `Vehicle order stored: …`; `vehicle-order.json` is mode 0600, holds no part of the stream, and its options equal step 3's.
- Seen on the way: both engines return every result of the decoder, whatever `results` names (the Mac reads `STANDARD_FA` by name). With `traceDir` set in the engine's config, one decode writes an interpreter trace of 64 MiB (Zig) or 120 MiB (.NET).

### Task 18: one read at the car (the owner, in a normal session)

- [x] **Step 1:** `vehicleOrder.ecu` set to the module that holds the order; ignition on; `ediabas_vehicle_status` first, as always.
- [x] **Step 2:** `ediabas_job` on that module, `C_FA_LESEN`. Expected: the answer ends with `Vehicle order stored: …`.
- [x] **Step 3:** `ediabas_module_check`. Expected: the vehicle order line (the second line, after `Checked: …`; it is printed only when the config has `expectedModules` or `optionChecks`) names the car as the source, `read from the car (CAS C_FA_LESEN)`; the expected list has the same modules as with the copied file; `bridge_health` shows no latch.
- [x] **Step 4:** Write the result in `docs/native/m3-results.md` under a heading "Vehicle order from the car": the date, the backend, stored or not, the two counts. No option code, no VIN.

**Run on 2026-12-13** in Claude Desktop on the native backend (m3-results, [section 73](../../native/m3-results.md#73-vehicle-order-from-the-car-plan-8-task-18)): stored; the module check names the car as the source. Step 3's "same modules as with the copied file" was not set beside a copied-file run again.

### Task 19: the roadmap

- [ ] **Step 1:** In `docs/superpowers/specs/2026-12-04-native-engine-remaining-roadmap.md` add `## Amendments from plan 8 (2026-12-05)` with the five points of "What this plan changes in the roadmap's P8", and set P8's rows in the status table to what is built. In the design, change the status line to "approved" with the date once Ryan has answered its four decisions.
- [ ] **Step 2: Commit.** `git commit -m "Roadmap: plan 8's amendments"`

## Self-review

- **Spec coverage.** Item 1: tasks 1, 2 (copied file, both backends, today) and 14 to 18 (car read). Item 2: tasks 3 to 5. Item 3: tasks 10 to 13. Item 4: tasks 6 to 9. "None yet" wording: task 2. When read and refreshed: tasks 15 and 16. What is and is not returned by the log tools: tasks 4 and 5.
- **On today's .NET native engine:** tasks 1, 2, 3 to 5, 6, 8, and 14 to 18 work on it now. Task 7 is the Zig half of `detail`, used after plan 7. Tasks 10 to 13 need no engine.
- **Waits for another plan:** only task 17 step 4 (plan 5). Nothing waits for plan 7.
- **Types.** `FaRead` (task 2) is the one type `moduleCheck.ts`, `server.ts` and the tests use; task 15 adds the `car` source to it without changing the others. `LogList` and `LogRead` are defined once, in `bridgeLogs.ts`.
- **Review Focus.** Each of the five names the task and the test that holds it.
- **Proportion.** Part D is the largest by lines and the smallest by risk: it is copying and cutting, with the boundary tests as the new work. Part E is the smallest by lines and carries the one decision.

## Left to the builder

- The exact names of fixtures and helpers in the test files this plan extends (`input` in `moduleCheck.test.ts`, the config holder in `FrontTests`, the fixture in `health.zig`): the plan gives the assertions; use the names that are there.
- Whether `vm-watch` needs its own `vitest.config.ts`.
- The wording of tool descriptions, within the design's "returned" and "not returned" lists.
- How `captureOrder`'s line is joined to a `raw: true` answer of `ediabas_job` (after the JSON, on its own line, is the proposal).
