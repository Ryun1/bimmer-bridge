# Golden files

What the .NET engine (EdiabasLib on libkline, the reference) gives. The Zig engine is judged
against these files.

- `coverage-offline.jsonl`: `dev/coverage/jobs.json` (upstream's coverage jobs) run by
  `coverage run --interface offline`, one JSON record per job (217 jobs in 125 runs).
- `coverage-replay.jsonl`: the same jobs on an empty libkline replay (`coverage run --interface
  replay`, no recording named): the M1 configuration, where an xconnect opens no device and every
  send fails.
- `opcodes.json`: upstream's opcode table (`coverage opcodes`, EdiabasNet's private `OcList` read by
  reflection), in table order: code, mnemonic, and whether EdiabasLib implements it.
- `numeric-cases.json`: fixed inputs and what .NET gives for them: EdiabasNet's `StringToValue`,
  `StringToFloat`, `FormatResult` (every result type, value and format) and `GetErrorDescription`
  (every `ErrorCodes` member), System.Text.Json's text for a real, and the engine's double to `long`
  to narrower integer casts. Integers are decimal strings, doubles their 16 hex digits. Written by
  `dev/coverage.Tests/NumericCasesTests.cs`, which also builds it under other cultures and gets the
  same text. Error codes that share a number (the `*_LAST` aliases) appear in `Enum.GetNames` order:
  a reader keys on `name`, not on position.
- `link-cases.json`: 20 hand-written BMW-FAST link scenarios. Each case's `given` (the
  parameters, a libkline recording, the calls) is written by hand; `expect` is what the engine
  gives on a lenient replay of the recording: the results, the transport's last reason, and
  `strict`, every cable call it made (the replay's own recording, `open` and `close` dropped,
  `t_us` and `start_us` removed), which replays strictly with the same results. Written by
  `engine/EdiabasLib.Native.Tests/LinkCasesTests.cs` (`BIMMER_WRITE_FIXTURES=1 dotnet test
  engine/EdiabasLib.Native.Tests --filter "FullyQualifiedName~LinkCasesTests"`), which keeps
  each `given` byte for byte, replaces only `expect`, and builds the text twice in separate temp
  folders to prove it the same.

The files are written by the .NET tests in `dev/coverage.Tests/GoldenTests.cs` and
`NumericCasesTests.cs` (`BIMMER_WRITE_FIXTURES=1 dotnet test dev/coverage.Tests --filter
"FullyQualifiedName~GoldenTests|FullyQualifiedName~NumericCasesTests"`), which otherwise check that
the engine still gives exactly these files. Never edit them by hand.

They hold no path, clock value or process id: the Ecu folder is written `<ECU>`, and a result that
depends on where the checkout is (`results10`'s `CFGSG_ECUPATH_Y`) `<volatile>`. The test proves it by
running the jobs again on a copy of the SGBDs in another folder and getting the same text.

The corpus is upstream's own test SGBDs only (`cmd_test1.prg`, `cmd_test2.prg`, `base1.prg`,
`base2.prg`, `cmd_ident.grp` and the two test text files, in place from
`third_party/ediabaslib/EdiabasLib/Test/Ecu/`). No BMW SGBD is run, and no BMW file is kept here.
