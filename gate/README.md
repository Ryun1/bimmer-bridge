# gate: the telegram rule

The telegram rule decides which bytes the bridge may send to a car: read services by service
ID, anything else only as an exact reviewed telegram to its address. It is written down in
[docs/api.md "Telegram rule"](../docs/api.md#telegram-rule); this folder is its source. Nothing
here is installed: libkline builds it in.

## What the rule reads

`src/rule.zig` implements it as a pure function, `check(concept, frame, list) ?Refusal`: no
allocation, no I/O, total over every input. It reads the declared protocol concept, the whole
frame and the allow-list, and returns null (send it) or one of the reasons `no_concept`,
`unknown_concept`, `ds2`, `malformed`, `adapter`, `service`, `ambiguous`. It fails closed: no
concept, an unknown concept, DS2 or KWP2000 BMW (`0x010C`), or a malformed frame refuses, and a
frame that the other framing (BMW-FAST or KWP2000\*) would read as something refused is
refused (`ambiguous`).

The allow-list is [`policy/telegrams.json`](../policy/telegrams.json), compiled in:
`tools/gen_allowlist.zig` validates it at build time (`src/allowlist_json.zig`: unknown,
missing or duplicate keys, a version other than 2, anything but two-digit hex bytes, an empty
`note`, or `10`/`30`/`31` in `readServices` fail the build) and emits Zig source, which
`src/policy.zig` turns into the list. Nothing is read at run time, so changing the allow-list
means rebuilding the engine.

## The version

Rule version 2. `src/policy.zig` exports `version` (2; any other version in the file fails the
build), `sha256_12` (the first 12 lower-case hex digits of the SHA-256 of
`policy/telegrams.json` as built in, as `shasum -a 256` prints it), `list` and `rule`. Together
they are libkline's gate identity: `kline_rule_version()` and `kline_list_sha256_12()` in its C
ABI, and the `gate` object `ediabasd health` prints (`ruleVersion`, `list`, `matches`).

## Where it is enforced

- **libkline's frame gate** (`kline/src/gate.zig`): `kline/build.zig` builds it from
  `src/policy.zig`, `src/allowlist_json.zig` and `tools/gen_allowlist.zig`, and judges every
  frame the engine sends to the cable with it before the frame leaves. A refusal latches.
- **The Mac's own port** of the rule (`server/src/telegramRule.ts`, TypeScript, sharing no code
  with this folder) is used twice by the MCP server:
  - the pre-flight (`server/src/preflight.ts`) judges a job's code before it is sent
    ([docs/safety.md](../docs/safety.md#the-pre-flight-telegram-check));
  - the second check (`server/src/sentCheck.ts`) judges the frames the engine says it sent, after
    the request ([docs/safety.md](../docs/safety.md#the-second-check)).

Two shared case files keep the implementations from drifting apart:

- [`policy/cases/telegram-cases.json`](../policy/cases/telegram-cases.json) (concept and frame, with the
  expected verdict) is run by this folder (`src/cases_test.zig`), by libkline's frame gate
  (`kline/src/gate.zig`), by the Mac's port (`server/test/telegramRule.test.ts` and
  `sentCheck.test.ts`) and by the .NET reference (`reference/engine/Core.Tests/TelegramRuleTests.cs`).
- [`policy/cases/telegrams-parse-cases.json`](../policy/cases/telegrams-parse-cases.json) (list texts each
  parser must accept or refuse) is run by this folder's parser (`src/parse_cases_test.zig`) and
  by the .NET reference (`reference/engine/Core.Tests/TelegramRuleTests.cs`). The Mac's port does not run
  it.

## Build

Zig 0.16.0.

    cd gate
    zig build test        # the tests, natively
    zig build             # nothing to install; it says so

| File | What |
|---|---|
| `src/rule.zig` | the telegram rule (pure), with its own tests |
| `src/allowlist_json.zig`, `tools/gen_allowlist.zig`, `src/policy.zig` | `policy/telegrams.json` → compiled-in allow-list |
| `src/cases_test.zig` | every case in `policy/cases/telegram-cases.json` against the rule and the built-in list |
| `src/parse_cases_test.zig` | every text in `policy/cases/telegrams-parse-cases.json` through the list parser |
| `src/tests.zig` | the root of `zig build test` |

## Licence

[GPL-3.0](../LICENSE) (GPL-3.0-only), like the rest of the repository. No EdiabasLib code is
used here: the rule, the list parser and the generator are written from
[docs/api.md "Telegram rule"](../docs/api.md#telegram-rule) and `policy/telegrams.json`.
