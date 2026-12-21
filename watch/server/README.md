# watch/server — the watch server

A second, small MCP server for Claude Code and the Claude desktop app, named `bimmer-vm-watch`.
It only watches the Windows VM: it offers the five `vm_*` tools and nothing else. It reads no
car, runs no EDIABAS job, has no job policy and never touches the cable. The bridge's own
server runs its engine on this computer and offers no `vm_*` tools; this server is how watching
mode (Claude reads a screenshot of INPA, the user presses the keys) and the VM's trace files are
available.

Everything it does is read-only; it has no way to click, type or change anything in the VM.

## When to add it

Add it when you want watching mode or the VM's trace files beside the bridge. The bridge has no
`vm_*` tools of its own.

It needs the watch agent installed and running in the VM
([watch/agent/README.md](../agent/README.md#install-in-the-vm)), and the agent's token in
the Keychain on the Mac.

## Tools

All read-only (`readOnlyHint: true`). `vm_health` shows only the agent.

| Tool | What it does |
|---|---|
| `vm_health` | the agent's version and uptime, Windows, the session it runs in, the Windows user, the address it listens on, and the BMW tools running (they hold the cable). Nothing about EDIABAS, the policy or the telegram check |
| `vm_list_windows` | windows open in the VM, front first |
| `vm_screenshot` | an image of the desktop or one window (`window`, `maxEdge`), then a one-line caption |
| `vm_logs_list` | log and trace files in the agent's allowed folders, newest first (`root`, `glob`, `since`, `limit`) |
| `vm_logs_read` | part of one of them (`tailBytes`, or `offset` and `length`; at most 65,536 bytes; `grep`). The file's text sits between an opening line and the line `[end of file text <tag>]`, with 32 random hex digits new for each call, so text in a file cannot end the block or pass for the server's own words |

The server asks the agent for six paths, all with GET and no body: `/hello`, `/health`,
`/windows`, `/screen/capture`, `/logs` and `/logs/read` ([watch/agent/api.md](../agent/api.md)), the
only paths the agent answers.

## What it shares with the bridge

- **Settings:** `config.local.json` at the repo root, the same file the bridge reads. This
  server reads three keys from it, `vmName`, `vmMac` and `agentPort`, and passes over every
  other key in silence (they are the bridge's). A key that differs from one of these three only
  by case is a warning on stderr. The environment variables win over the file:
  `EDIABAS_AGENT_URL` (the agent's full base URL; skips finding the VM, the `/hello` proof still
  applies), `EDIABAS_AGENT_PORT` (default 8765), `EDIABAS_VM_NAME` (default `Windows`, the VM's
  name in UTM), `EDIABAS_VM_MAC` (else `vmMac`, else UTM's config for the VM) and
  `EDIABAS_AGENT_TOKEN` (below). They are this server's only: set them in its registration, not
  the bridge's, where `EDIABAS_AGENT_URL` makes the bridge refuse with `config_error`.
- **The token:** the agent's token in the Keychain (service `ediabas-bridge`, account `agent`),
  read on first use, with `EDIABAS_AGENT_TOKEN` as the fallback. With `EDIABAS_AGENT_URL` set,
  only `EDIABAS_AGENT_TOKEN` is used and the Keychain is never read.
- **Nothing else.** It has its own copy of the VM client, cut down to the six paths, and its
  own copies of the VM finder, the token reader and the formatters. It imports no file from the
  bridge's server, and its boundary test fails if it does (below). It writes no audit file: the
  agent in the VM audits every request it answers. It logs to stderr only.

The VM is found this way: the VM's MAC from `EDIABAS_VM_MAC`, `vmMac` or UTM's
config for the VM, then the newest DHCP lease for that MAC on a `bridge1NN` interface, and the
token is sent only to an address that proves it holds the same token with `GET /hello`
([docs/architecture.md](../../docs/architecture.md#the-watch-server)).

## Install

Node 20 or later. From the repo root:

```sh
(cd watch/server && npm ci && npm run build)
claude mcp add --scope user bimmer-vm-watch -- /opt/homebrew/bin/node "$PWD/watch/server/dist/index.js"
```

The build writes `watch/server/dist/index.js` (executable; `bin` in `package.json` names it
`bimmer-vm-watch`). The server must stay at `watch/server/dist/index.js` inside the repo: it reads
`config.local.json` from two folders up.

**Claude desktop app:** quit the app, then add a `bimmer-vm-watch` entry under `mcpServers` in
`~/Library/Application Support/Claude/claude_desktop_config.json`, beside `bimmer-bridge`. Keep
every other key in the file as it is. `<repo>` is the absolute path of this repo:

```json
{
  "mcpServers": {
    "bimmer-vm-watch": {
      "command": "/opt/homebrew/bin/node",
      "args": ["<repo>/watch/server/dist/index.js"]
    }
  }
}
```

Start the app again. If the tools report `local_network_blocked`, allow `node` on the local
network ([watch/agent/README.md, Troubleshooting](../agent/README.md#troubleshooting)).

To update it, pull and run the build line again, then restart Claude (Cmd+Q in the desktop
app). To remove it: `claude mcp remove --scope user bimmer-vm-watch`, and delete the
`bimmer-vm-watch` entry from `mcpServers` for the desktop app.

The package is not part of a release (`scripts/release.sh` does not build or test it).

## Build and test

```sh
npm ci
npm run typecheck
npm test
npm run build        # -> dist/index.js (executable, #!/usr/bin/env node)
```

CI runs the typecheck and the tests in its "VM watch" job (`.github/workflows/ci.yml`). The
pre-push hook (`.githooks/pre-push`) runs them too, with the other quick suites.

What holds the package's boundary is the client's shape: one `fetch`, with the method GET
written once, no body, six fixed paths, and the token sent only to an address that passed the
`/hello` proof. The request checks in `test/client.test.ts` and `test/server.test.ts` see every
request the suite makes and fail on any that is not a GET to one of the six paths.

`test/boundary.test.ts` is a tripwire beside them, for the plain ways of adding another route in
sight of a reviewer. It reads every file of the package (not `node_modules`, `dist` or the
lockfile), itself and this README included, and fails if any names an EDIABAS path on the agent,
the job policy or telegram rule files, the bridge's server or the native engine, or sets a
request method other than GET, in any quoting, as a key or by assignment. In `src/` it also
checks that every import is one of the package's own files, zod, an allowed part of the MCP SDK
(the server, its stdio transport, the types) or a Node module on a stated list that has no
module able to open a connection (`http`, `https`, `http2`, `net`, `tls`, `dgram`); that `fetch`
appears only in `src/client.ts`, whose only method is GET; that nothing uses `eval`, `Function`,
`getBuiltinModule` or `globalThis` other than for its `fetch`; and that the only programs run
are `/usr/bin/security` (the token) and `/usr/bin/plutil` (the VM's MAC), through `index.ts`'s
`execFile`, with no shell. It does not catch code that builds a verb, a path, a module name or a
program name at run time, so a change under `src/` still needs a reviewer. Because this README is
scanned too, it names those things in words rather than by their paths.

## Coming from 0.15.0 or before

The five `vm_*` tools are the ones the bridge itself offered until 0.15.0, with the same names and
arguments; the bridge no longer has them, and `EDIABAS_BACKEND=vm` or `"backend": "vm"` now makes
the bridge answer `config_error` ([docs/install.md](../../docs/install.md#if-you-used-the-vm-backend)).
Register this server to keep watching mode and the VM's trace files.
