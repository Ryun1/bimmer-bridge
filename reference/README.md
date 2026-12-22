# reference: the .NET reference engine and the parity harness

Nothing here ships: the installed bridge holds none of it, and the source archive of a release
leaves out its C# sources and project files (`.gitattributes`). The bridge runs the Zig engine in
`ediabasd/`; this folder is what that engine was ported from and is held to. No build or test of
`ediabasd/`, `kline/` or `gate/` reads a file here (`tools/test/no-reference-paths.test.ts`): what
both engines read, the golden files and the job lists, is in `policy/cases/`.

| Path | What |
|---|---|
| `engine/` | the .NET reference engine (`ediabasd-net`, EdiabasLib on libkline) and its tests ([engine/README.md](engine/README.md)) |
| `harness/` | the parity harness and the gate screen, the .NET tools that compare the Zig engine with this one, and their tests ([harness/README.md](harness/README.md)) |
| `reference-engine.sh` | a value for `ediabasdPath` that starts the .NET reference engine's Release build with `DOTNET_ROOT` set, the way back from the Zig engine ([docs/development.md](../docs/development.md#running-the-bridge-from-a-checkout)) |
| `reference-replay.sh` | the same for the .NET replay build (`reference-engine.sh --replay`), for a desk run through the MCP server |

Their suites, from the repo root (`D=/opt/homebrew/opt/dotnet@10/bin/dotnet` with
`DOTNET_ROOT=/opt/homebrew/opt/dotnet@10/libexec`, as
[docs/development.md](../docs/development.md#prerequisites) gives them), run by
`scripts/release.sh` unless `--no-reference`. Every other suite:
[docs/development.md](../docs/development.md#test-suites).

```sh
$D test reference/engine/Core.Tests && $D test reference/engine/EdiabasLib.Native.Tests && $D test reference/engine/ediabasd-net.Tests
$D test reference/harness/coverage.Tests && $D test reference/harness/census.Tests
```
