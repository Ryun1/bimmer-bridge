# mac-mcp — bimmer-bridge MCP server

Local stdio MCP server for Claude Code and the Claude desktop app. It finds the Windows VM
in UTM, calls the VM agent over authenticated HTTP (`docs/api.md`) and exposes read-only
tools. Everything it does is read-only; it has no way to click, type, clear faults, code or
flash anything.

## Tools

All read-only (`readOnlyHint: true`); the tools that send jobs to the car are not marked idempotent. The contract is `docs/tools.md`.

| Tool | What it does |
|---|---|
| `vm_health` | this server's version and start time, agent status (warns when the agent's version differs from this server's), BMW tools holding the cable, EDIABAS DLL and whether EDIABAS is loaded now (when the agent reports it), last cable use, agent features, job policy version (warns when the agent's differs from the Mac's), approved jobs (pinned; unpinned entries are ignored), listed |
| `vm_list_windows` | windows open in the VM |
| `vm_screenshot` | an image of the desktop or one window (`window`, `maxEdge`), then a one-line caption |
| `vm_logs_list` / `vm_logs_read` | log files under the agent's allowed folders; read a tail or a range, optionally grep |
| `bridge_logs_list` / `bridge_logs_read` | native backend only: the engine's own files on the Mac (audit log, variants, latch; EDIABAS traces; cable recordings) in the folders its `health` reports; read a tail or a range, optionally grep (a plain substring). Traces and recordings start with a note that they hold the VIN |
| `ediabas_list_ecus` | SGBD (`prg`) and group (`grp`) names |
| `ediabas_describe` | an SGBD's jobs with whether each is runnable (`namesOnly` skips the descriptions), or one job's description, its hash, arguments and results |
| `ediabas_vehicle_status` | ignition, battery and cable voltage readings, and voltages from `voltageSources` in `config.local.json` when configured; one `/ediabas/jobs` batch, fields as returned |
| `ediabas_job` | one allowed job, result sets as text (or the agent's JSON with `raw: true`); `timeoutSeconds` 1–60 |
| `ediabas_jobs` | 1–20 allowed jobs in one request, one block per job in request order |
| `ediabas_read_faults` | `FS_LESEN` (and `IS_LESEN`) for 1–20 ECUs, one fault table per ECU, distances in miles first |

**Job policy.** `src/policy.ts` loads `policy/policy.json` from the repo root (two levels above
`src/` and `dist/`) once at start-up and evaluates it as `docs/api.md` "Job policy" says.
`ediabas_job`, `ediabas_jobs`, `ediabas_read_faults`, `ediabas_vehicle_status` (every reading, including `voltageSources`) and `ediabas_describe` (names only) are checked before
any request leaves the Mac, so a refused job never reaches the VM. If the file is missing or
invalid, every `ediabas_*` tool refuses with `policy_unavailable` (fail closed); restore the
file and restart Claude. `test/policy.test.ts` runs every case in `policy/policy-cases.json`
and `policy/policy-parse-cases.json`, as the agent's tests do.

**Older agent.** A tool whose endpoint the agent does not have (404 `not_found`) reports
`agent_outdated`: install the current agent with the Update line (see [docs/install.md, Updating](../docs/install.md#updating)).

**Errors and length.** Every error result starts with its code in brackets, e.g.
`[cable_in_use] …`. No result is longer than 60 000 characters; a longer one is cut at a line
end with a line saying how to narrow the call. [docs/tools.md](../docs/tools.md#errors) lists the codes.

**Timeouts.** 15 s per request, 75 s for `/ediabas/*` (90 s for a request to the native engine, `ediabasd`). EDIABAS calls are sent one at a time,
in the order they were made, because the agent runs them one at a time; the timeout starts when a
call is sent. A call that waits more than 120 s behind another one is not sent
(`ediabas_busy`). A connect timeout counts as never sent: the VM's address is looked up again
and the call is sent once more. Any other failure after a call that runs a job (every
`ediabas_*` tool but `ediabas_list_ecus`) may have reached the agent is `ediabas_request_lost`,
and the call is never sent a second time; nor is an `ediabas_list_ecus` call that timed out. The agent unloads EDIABAS after a short idle spell, so the first
`ediabas_*` call after a pause takes about 10 s longer; that is expected.

**No cable.** EDIABAS error 28 (`IFH-0018`) comes back as `cable_not_found`: the cable is not
connected to the VM. Even `ediabas_describe` of a real SGBD needs it (seen at the desk on
2026-11-21); the message asks the user to connect it and not to retry until they have.

## Build and test

Node 20+ (developed on Node 24).

```sh
npm ci
npm run typecheck
npm test
npm run build        # -> dist/index.js (executable, #!/usr/bin/env node)
```

stdout is the MCP channel. All logging goes to stderr.

## Token

The agent token is read from the Keychain (service `ediabas-bridge`, account `agent`) on first
use. It gets there from the VM: start `python3 dev/serve.py --accept-token` and paste the
Install line it prints (`docs/deploy.md`, "Token hand-off").

If the Keychain has none, `EDIABAS_AGENT_TOKEN` is used (with one warning on stderr). With
neither, the server still starts and each tool says how to store the token.

**With `EDIABAS_AGENT_URL` set, only `EDIABAS_AGENT_TOKEN` is used and the Keychain is never
read**, so the VM agent's token is never sent to an address set by hand (the replay agent in
`dev/`, or a mistyped URL). Without `EDIABAS_AGENT_TOKEN` every tool then fails with
`no_token`, saying why, and a 401 says the `EDIABAS_AGENT_TOKEN` value is wrong (not the
Keychain's). When the `/hello` proof does not match, the token is re-read once and the proof
checked again; after a 401 it is re-read for the next call, which proves the address with it
before sending it. Either way a newly stored token is picked up without a restart, and a token
is only ever sent to an address that proved it holds that same token.

## Environment (all optional)

| Variable | Default | Meaning |
|---|---|---|
| `EDIABAS_AGENT_URL` | — | full base URL; skips discovery (the `/hello` proof still applies). Requires `EDIABAS_AGENT_TOKEN`; the Keychain token is never sent to it |
| `EDIABAS_AGENT_PORT` | `8765` | port used with a discovered address |
| `EDIABAS_VM_MAC` | read from UTM | the VM's MAC address; when unset, read from UTM's config for the VM (see Finding the VM) |
| `EDIABAS_VM_NAME` | `Windows` | UTM VM name, for messages and finding the VM's MAC in UTM's config |
| `EDIABAS_AGENT_TOKEN` | — | token fallback when the Keychain has none; the only token used with `EDIABAS_AGENT_URL` |
| `EDIABAS_AUDIT_LOG` | `~/Library/Logs/ediabas-bridge/audit.log` | audit log path |
| `EDIABAS_BACKEND` | `native`, or `vm` when `EDIABAS_AGENT_URL` is set | where the `ediabas_*` tools go: `native` (the engine on this Mac) or `vm` (the VM agent); wins over `backend` in `config.local.json` |
| `EDIABASD_PATH` | this repo's `ediabasd/zig-out/bin/ediabasd` (the Zig engine, built by `dev/update-mac.sh`) | native backend only: the `ediabasd` to start, over `ediabasdPath` in `config.local.json`. `dev/reference-engine.sh` in its place starts the .NET reference engine. Must be absolute or start with `~/` |
| `EDIABAS_HISTORY_FILE` | `~/Library/Application Support/ediabas-bridge/last-reads.json` | the last car read of each history job, for "new since the last car session" ([tools.md](../docs/tools.md#output)). With `EDIABAS_AGENT_URL` set (a dev or replay agent) nothing is stored or compared unless this is set, so such a server never writes the real store; the native backend does not use that URL and always stores |

**`config.local.json`.** Settings for one machine can also go in `config.local.json` at the repo
root (git-ignored; copy `config.local.example.json`). It is read once at start-up (restart Claude
after changing it) and may set `vmName`, `vmMac`, `agentPort` and `voltageSources` (extra
voltage readings for `ediabas_vehicle_status`, see [docs/tools.md](../docs/tools.md#ediabas_vehicle_status));
keys starting with `_` are
comments. An environment variable wins over the file, and the file wins over the defaults. A file
that is not valid JSON, an unknown key or a bad value is a warning on stderr and is ignored; the
server still starts. `dev/serve.py` reads the same file for `vmName` and `vmMac`. On the native
backend it may also set `ediabasdPath` and `ediabasdConfig`; `config.local.example.json` lists the
native keys. Keys an older file may still hold, retired with the .NET engine, are a warning each
and are ignored ([tools.md](../docs/tools.md), "Retired settings"). The engine's paths (`ediabasdPath` /
`EDIABASD_PATH`, `ediabasdConfig`)
must be absolute or start with `~/`: on the native backend a relative one starts no engine, and
`bridge_health` and every `ediabas_*` tool answer `config_error` until it is fixed (on the VM
backend it is a warning and ignored). On the native backend the engine is always started with
`--config`: `ediabasdConfig`, else the engines' default (`$XDG_CONFIG_HOME/bimmer-bridge/config.json`
when that variable is absolute, else `~/.config/bimmer-bridge/config.json`). That config must set
`stateDir` (an absolute folder for the latch): a tool that sends jobs refuses with `config_error`
while the engine's state folder comes from its environment.

**The engine pin.** `dev/update-mac.sh` pins the Zig engine it builds,
`ediabasd/zig-out/bin/ediabasd`, in `engine-pin.json` at the repo root (git-ignored: its real path,
SHA-256 and commit). Before each start of an engine, restarts included, the server resolves the
binary's real path and checks it (`src/enginePin.ts`): a pinned binary that hashes differently, or
the checkout's build with no pin for it, starts nothing, and `bridge_health` and every `ediabas_*`
tool answer `engine_unavailable` saying to run `dev/update-mac.sh` and restart Claude. So any other
`zig build` in `ediabasd/` makes the bridge refuse until `dev/update-mac.sh` runs again. Any other
engine path (the .NET reference, a replay or rehearsal build) is not pinned and runs;
`bridge_health` says which (`Engine pin: matches (…)` or `Engine pin: not pinned (…)`). There is no
config key for it.

## Finding the VM

The VM's MAC is `EDIABAS_VM_MAC`, else `vmMac` in `config.local.json`, else the first network
card's `MacAddress` in UTM's config for the VM,
`~/Library/Containers/com.utmapp.UTM/Data/Documents/<EDIABAS_VM_NAME>.utm/config.plist` (read
with `plutil` at each discovery). When none of these gives a MAC, `vm_not_running` says to set
`EDIABAS_VM_MAC`, or `EDIABAS_VM_NAME` if the VM in UTM has another name.

The VM's address is the newest DHCP lease for its MAC, on a `bridge1NN` interface, and is
accepted only if it proves it is the agent with `GET /hello` before the token is sent; the
full description is in [docs/architecture.md](../docs/architecture.md#the-request-path).

## Troubleshooting: macOS Local Network permission

On recent macOS, connecting to an address on the local network (such as the VM's) needs
Local Network permission. When the Claude desktop app launches the server, macOS treats the
`node` binary as its own app and asks "node would like to find devices on your local
network". Until that is allowed, connects fail at once and the tools report
`local_network_blocked` ("This Mac could not reach the VM's address even though UTM's
network is up..."). Fix: System Settings > Privacy & Security > Local Network, allow `node`,
then ask again.

The permission is tied to the path of the node binary. Upgrading or reinstalling node (for
example a Homebrew upgrade that changes the path) can make macOS ask again.

Every failed probe or request, and every accepted address with its source
(leases / env), is logged to stderr, e.g.
`probe 192.168.64.3:8765 failed: unreachable (EHOSTUNREACH)`. The token is never logged.

## Audit log

One tab-separated line per tool call: UTC time, tool, outcome (`ok` or the error code),
duration in ms. `ediabas_*` calls add `ecu=…` and `job=…` (refused ones too) and, for a policy
refusal, `rule=…`. A write failure is reported on stderr and does not fail the call.

## Recording

This server never records. For fixtures, the dev entry point `dev/record-server.ts` runs this
same server with a recording `fetch` (how: development.md's "Recording and scrubbing" (removed after release 0.15.0)):
with `EDIABAS_RECORD_DIR` set, every agent exchange except the `/hello` probe is written to
that folder as one JSON file named
`<UTC time>-<sequence>-<METHOD>-<path>[-<ECU>-<JOB>].json`, e.g.
`20261121T150405123Z-0003-POST-ediabas_job-NVE_65-IDENT.json`:

```json
{ "recordedAt": "…",
  "request": { "method": "POST", "path": "/ediabas/job", "query": {}, "body": { "ecu": "NVE_65", "job": "IDENT" } },
  "response": { "status": 200, "headers": { "content-type": "…" }, "body": { … } } }
```

The response has `body` (JSON), `bodyText` (anything else) or, for a screenshot, `imageFile`,
the name of the `.jpg`/`.png` written next to it. Response headers kept are `content-type` and
the agent's `x-*` headers. Request headers are not recorded, so the token and the
Authorization header never are; any token value in a body is replaced with `[redacted]`.
Recordings contain real vehicle data: scrub them before committing (`dev/`). A recording
failure is logged on stderr and never fails the tool call.

## Registering with Claude

Use absolute paths, and a stable Node path (not an nvm version directory) so a Node upgrade
does not break it. The full steps are in [docs/install.md](../docs/install.md#4-register-the-mcp-server).

- Claude Code: `claude mcp add --scope user bimmer-bridge -- <node> <repo>/mac-mcp/dist/index.js`
- Claude desktop app: add to `mcpServers` in
  `~/Library/Application Support/Claude/claude_desktop_config.json`:

  ```json
  "bimmer-bridge": { "command": "<node>", "args": ["<repo>/mac-mcp/dist/index.js"] }
  ```
