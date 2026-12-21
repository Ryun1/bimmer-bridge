# The watch agent's HTTP API — contract

The contract between the watch agent in the Windows VM (`watch/agent/`, server) and the watch server
`bimmer-vm-watch` (`watch/server/`, client). Both sides are built against this file. Change it here
first. The agent has no EDIABAS path since its version 0.16.0 (the agent's own version number, not a release of the bridge; that agent has not yet been run in a VM): it serves the six paths below,
all `GET`, and nothing that reaches the cable or the car. The bridge's own engine has its own
contract, [docs/api.md](../../docs/api.md). How files and the token reach the VM:
[deploy.md](deploy.md).

## Transport
- Plain HTTP, port **8765**, on the VM's shared-network IPv4 address only.
- Every request, including `/health`, needs `Authorization: Bearer <token>`, except
  [`GET /hello`](#get-hello), the one unauthenticated route.
- The token is 32 random bytes, base64url without padding (43 characters).
- Responses are `application/json; charset=utf-8`. Property names are camelCase.
  Absent values are `null`, never omitted.

## Errors
Any non-2xx response has this body:

```json
{ "error": { "code": "unauthorized", "message": "Missing or invalid bearer token." } }
```

| Status | `code` | When |
|---|---|---|
| 403 | `forbidden` | the request did not come from the VM's network gateway (the Mac). Checked first, before the token is looked at |
| 401 | `unauthorized` | header missing, malformed, or token wrong. Sent before any routing, so an unauthenticated caller cannot tell which paths exist (apart from `GET /hello`) |
| 404 | `not_found` | unknown path (authenticated callers only) |
| 405 | `method_not_allowed` | known path, wrong method |
| 500 | `internal_error` | unhandled failure; the message is generic, details go to the agent log |

A 401 also carries `WWW-Authenticate: Bearer`.

Order of checks: source address (403), token (401), path (404), method (405). `GET /hello`
skips the token step only, and only for that exact path and method: `/hello/`, `/hellox` and
`POST /hello` still need the token. Requests that
Kestrel rejects itself (malformed HTTP, oversized headers, HTTP/2) never reach these checks
and get Kestrel's own response.


Other error codes, with their `details` (`null` when there are none):

| Status | `code` | When | `details` |
|---|---|---|---|
| 400 | `bad_request` | missing or malformed parameter | `{ "parameter": "…" }` or `null` |
| 403 | `path_not_allowed` | log path outside the configured roots, or an escape attempt | `{ reason }` |
| 404 | `window_not_found` | no visible window matches | `null` |
| 404 | `file_not_found` | log file does not exist | `null` |
| 409 | `window_minimized` | the window is minimised; the agent never restores it | `{ handle, title }` |
| 500 | `capture_failed` | the desktop was available but the copy failed or the screen size could not be read | `null` |
| 503 | `desktop_unavailable` | only a locked screen, the secure desktop, or session 0 | `null` |
| 503 | `capture_busy` | another capture is still running; nothing was captured. Try again | `null` |

## `GET /hello`
`GET /hello?nonce=<32 lowercase hex>` proves the agent holds the token without the caller
sending it (decision D5). It needs no token; an `Authorization` header sent with it is ignored.
The source-address check (403) still comes first, and the request is audited like any other.

```json
{ "agent": "ediabas-bridge-agent", "proof": "496e963110d8963be46b16878c70fbd5003960c525362880c4f7514a06a608bd" }
```

- `proof` is lowercase hex
  `HMAC-SHA256(key = SHA-256(UTF-8 token), message = UTF-8 "ediabas-bridge-hello-v1:" + nonce)`.
  The example is for token `test-token` and nonce `00112233445566778899aabbccddeeff`.
- `nonce` is required, given once, exactly 32 characters of `[0-9a-f]`; anything else
  (missing, 31 or 33 characters, upper case, another parameter) is 400 `bad_request` with
  `details.parameter`.
- A client checks the proof (in constant time, with a fresh nonce) before it sends the token to
  an address, so the token never goes to something that is not this agent.
- Why it is safe without a token: only the VM's gateway (the Mac) reaches it (firewall and
  source check), it touches neither the cable nor EDIABAS, and the proof reveals nothing usable
  about the token. It is an HMAC keyed with the token's SHA-256, bound to a fixed context string
  and to the caller's nonce; it cannot be turned back into the token or its hash, cannot be
  presented as a Bearer token, and a proof for one nonce says nothing about another. The token
  is 32 random bytes, so it cannot be guessed offline from a proof either.


## `GET /health`
Never touches the cable and never loads the EDIABAS DLL. Fourteen fields:

```json
{
  "agent": "ediabas-bridge-agent",
  "version": "0.16.0",
  "startedAt": "2026-11-21T15:04:05Z",
  "uptimeSeconds": 512,
  "os": {
    "description": "Microsoft Windows 10.0.26100",
    "osArchitecture": "Arm64",
    "processArchitecture": "X86"
  },
  "user": "owner",
  "elevated": false,
  "sessionId": 1,
  "bindAddress": "192.168.64.3",
  "port": 8765,
  "gateway": "192.168.64.1",
  "conflictingProcesses": [ { "name": "INPALOAD", "pid": 4312 } ],
  "capabilities": ["capture", "logs"],
  "remoteShells": []
}
```

- `agent` is always the literal `ediabas-bridge-agent`. Clients use it to confirm they
  reached the right service.
- `conflictingProcesses` lists running processes whose name matches the configured conflict
  list (case-insensitive, without `.exe`), and any process that has `ediabasDll` loaded: the BMW
  tools that are running, which hold the cable. Empty array when none.
- `sessionId` is the Windows session the agent runs in. `0` means it is not in an
  interactive session and screenshots will not work.
- `capabilities`: the endpoint groups this build has, `"capture"` and `"logs"`.
- `remoteShells`: the remote shells running in the VM now, from `["sshd", "sshd-session"]`
  (process names, without `.exe`); `[]` when none runs; `null` when the agent could not list the
  processes. The agent only reports it: it never stops, starts or changes a service.
- An agent of 0.15.0 or before also sends its EDIABAS fields (`ediabas`, `lastCableUseAt`, the
  policy and telegram hashes, `approvals`, `telegramCheck`); a client reads none of them.

## `GET /windows`
Visible top-level windows with a non-empty title, in z-order (front first).

```json
{
  "windows": [
    {
      "handle": "0x000A0B2C",
      "title": "INPA - BMW Group",
      "processName": "INPALOAD",
      "pid": 4312,
      "bounds": { "x": 0, "y": 0, "width": 1280, "height": 800 },
      "minimized": false
    }
  ]
}
```

- `handle` is the HWND as `0x` plus 8 upper-case hex digits.
- `processName` has no `.exe`; `null` if the process cannot be queried.
- `bounds` are screen pixels. For a minimised window they are whatever Windows reports.
- Cloaked windows (hidden UWP shells) are left out.

---

## `GET /screen/capture?window=<handle|title-substring|desktop>&maxEdge=1600&format=jpeg|png`
- `window` defaults to `desktop` (the primary screen). A value of the form `0x` + hex digits
  is a window handle. Anything else is a case-insensitive title substring; the front-most
  visible match wins.
- `maxEdge` 200..4000, default 1600: the image is scaled down so its longer edge is at most
  this. Never scaled up. `format` defaults to `jpeg` (quality 85).
- 200: the image bytes, `Content-Type: image/jpeg` or `image/png`, with headers
  `X-Window-Title` (UTF-8, percent-encoded; `desktop` for the screen), `X-Window-Handle`
  (`desktop` for the screen),
  `X-Capture-Method` (`printwindow`, `bitblt` or `screen`), `X-Image-Width`, `X-Image-Height`.
- Errors: `bad_request`, `window_not_found`, `window_minimized`, `desktop_unavailable` (only a
  locked screen, the secure desktop or session 0), `capture_busy` (another capture is still
  running; nothing was captured), `capture_failed` (the copy failed or the screen size could not
  be read).
- The agent never restores, focuses, moves or resizes a window.

## Logs
Read-only, under the config's `logRoots` only. `/logs` and `/logs/read` use the same roots: a
root whose resolved path is a share, a bare drive or not a plain path, or that is not on a local
fixed disk, shows `exists: false` in `/logs` and is never walked or read. A `logRoots` entry the
path rules refuse is logged in `agent.log` at start-up as not used, with the reason.

### `GET /logs?root=<index>&glob=<pattern>&since=<iso8601>&limit=50`
All parameters optional. Without `root`, every root is listed. `glob` matches the file name
with `*` and `?` only, case-insensitively. `limit` 1..200. Subfolders are searched to a depth
of 3; reparse points are not followed.

```json
{ "roots": [ { "index": 0, "path": "C:\\EDIABAS\\TRACE", "exists": true } ],
  "files": [ { "path": "C:\\EDIABAS\\TRACE\\api.trc", "root": 0, "sizeBytes": 20480, "modifiedAt": "2026-11-21T16:40:02Z" } ],
  "truncated": false }
```
Newest first.

### `GET /logs/read?path=<absolute>[&tailBytes=65536][&offset=<n>&length=<n>][&grep=<regex>]`
- Either `tailBytes` (default 65536) or `offset` + `length`. At most 262144 bytes per call.
- Decoded as UTF-8 if valid, else Windows-1252. Opened so that a tool still writing the file
  is not disturbed (`FileShare.ReadWrite | Delete`).
- `grep`: at most 200 characters, compiled with `RegexOptions.NonBacktracking`; only matching
  lines of the selected range are returned. A bad pattern is `bad_request`. One 5 s limit covers
  the whole request's grep; past it the answer is `bad_request` "grep took too long; use a
  simpler pattern or a smaller range."
- A path outside the roots is always `path_not_allowed`, whether or not the file exists. A
  file under a root that exists but cannot be opened is 500 `internal_error`. Files with more
  than one hard link and paths with forward slashes are refused.
- Two checks, both required. First, before anything is opened, the path as written must lie
  under a log root, as configured or where that root resolves: a path on another drive (a
  mapped network drive too), a link elsewhere that points into a root, or a short-name
  spelling of the root itself (`C:\EDIABA~1\TRACE\…`) is refused as `outside_roots` without
  being touched. Then, on the opened handle, the file must resolve, after following links, to a
  file under a log root. A root configured on, or leading to, a drive that is not a local fixed
  disk (network, removable, optical) grants nothing and is never opened (`/logs` shows it with
  `exists: false`). Refused with `path_not_allowed`: `..` segments, relative paths, UNC and
  device paths (`\\?\`, `\\.\`), alternate data streams, DOS device names (`CON`, `NUL`,
  `COM1`, …), junction escapes, and 8.3 short names that resolve outside the roots. A log file
  that is itself a symbolic link is opened as the link and refused (`file_not_found`), whatever
  it points at; before, it was followed and checked by final path. A link is never followed, so
  one planted in a root that points at a device is never opened.

```json
{ "path": "C:\\EDIABAS\\TRACE\\api.trc", "sizeBytes": 20480, "modifiedAt": "2026-11-21T16:40:02Z",
  "offset": 0, "length": 20480, "encoding": "utf-8", "truncated": false,
  "grep": null, "text": "…" }
```
`truncated` is true when the range was cut to the cap or when more of the file lies before
(`tailBytes`) or after (`offset`) the returned range. With `grep`, `grep` is
`{ "pattern": "…", "matchedLines": 12 }`.


## Audit
One tab-separated line per request in `logs\audit.log`: time, remote address, method, path,
status, error code, duration, then `ecu`, `job`, `rule` (for refusals only), `target` (the log
path or window asked for) and `telegrams`; the agent writes `-` for an empty field, and since it
has no EDIABAS path `ecu`, `job` and `telegrams` are always `-` (the line keeps its columns, so a
reader of older lines still reads it). Query strings are reduced to their keys. Control characters
and Unicode format characters (U+202E, U+200B, U+2066 …) in a field are replaced with `_`.
