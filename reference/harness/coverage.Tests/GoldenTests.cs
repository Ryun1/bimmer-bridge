using System.IO.Compression;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;
using Coverage;

namespace Coverage.Tests;

/// The golden files under policy/cases/golden: what the .NET engine gives, the reference the Zig engine is
/// judged against. Each test builds the text; with BIMMER_WRITE_FIXTURES=1 it writes the file
/// instead of comparing it. A golden file is never edited by hand.
public static class Golden
{
    /// policy/cases/golden/&lt;name&gt;, found by walking up from the test binary.
    public static string Path(string name)
    {
        for (var dir = new DirectoryInfo(AppContext.BaseDirectory); dir != null; dir = dir.Parent)
        {
            var golden = System.IO.Path.Combine(dir.FullName, "policy", "cases", "golden");
            if (Directory.Exists(golden)) return System.IO.Path.Combine(golden, name);
        }

        throw new DirectoryNotFoundException("policy/cases/golden not found above " + AppContext.BaseDirectory);
    }

    /// Writes text to the golden file under BIMMER_WRITE_FIXTURES=1, otherwise asserts it equals it.
    public static void Check(string name, string text)
    {
        var path = Path(name);
        if (Environment.GetEnvironmentVariable("BIMMER_WRITE_FIXTURES") == "1")
        {
            File.WriteAllText(path, text, new UTF8Encoding(false));
            return;
        }

        Assert.True(File.Exists(path), path + " does not exist; BIMMER_WRITE_FIXTURES=1 writes it");
        Assert.Equal(File.ReadAllText(path), text);
    }

    /// As Check, for a gzipped golden file: under BIMMER_WRITE_FIXTURES=1 writes text (UTF-8)
    /// gzipped, otherwise unzips the file and asserts its text equals text. The gzip bytes are
    /// never compared, only the text in them.
    public static void CheckGz(string name, string text)
    {
        var path = Path(name);
        if (Environment.GetEnvironmentVariable("BIMMER_WRITE_FIXTURES") == "1")
        {
            using var file = File.Create(path);
            using var gz = new GZipStream(file, CompressionLevel.SmallestSize);
            gz.Write(new UTF8Encoding(false).GetBytes(text));
            return;
        }

        Assert.True(File.Exists(path), path + " does not exist; BIMMER_WRITE_FIXTURES=1 writes it");
        Assert.Equal(ReadGz(name), text);
    }

    /// The text of a gzipped golden file.
    public static string ReadGz(string name)
    {
        using var gz = new GZipStream(File.OpenRead(Path(name)), CompressionMode.Decompress);
        using var reader = new StreamReader(gz, new UTF8Encoding(false));
        return reader.ReadToEnd();
    }

    /// The text `coverage` writes to dir/name (its --out) with these arguments; it must exit 0.
    public static string Cli(string dir, string name, params string[] args)
    {
        var output = System.IO.Path.Combine(dir, name);
        var err = new StringWriter();
        var old = Console.Error;
        Console.SetError(err);
        int code;
        try
        {
            code = Program.Main([.. args, "--out", output]);
        }
        finally
        {
            Console.SetError(old);
        }

        Assert.True(code == 0, $"exit {code}: {err}");
        return File.ReadAllText(output);
    }

    /// third_party/ediabaslib/EdiabasLib/Test/Ecu: upstream's test SGBDs, corpus a.
    public static string UpstreamTestEcu()
    {
        for (var dir = new DirectoryInfo(AppContext.BaseDirectory); dir != null; dir = dir.Parent)
        {
            var p = System.IO.Path.Combine(dir.FullName, "third_party", "ediabaslib", "EdiabasLib", "Test", "Ecu");
            if (Directory.Exists(p)) return p;
        }

        throw new DirectoryNotFoundException("third_party/ediabaslib/EdiabasLib/Test/Ecu not found");
    }

    /// The files of the upstream Ecu folder corpus a reads.
    public static readonly string[] CorpusFiles =
        ["cmd_test1.prg", "cmd_test2.prg", "base1.prg", "base2.prg", "cmd_ident.grp", "test_file1.txt", "test_file2.txt"];

    /// ediabasd/zig-out/fixtures/Ecu, written by `zig build fixtures` (this project's build runs it).
    public static string FixtureEcu()
    {
        for (var dir = new DirectoryInfo(AppContext.BaseDirectory); dir != null; dir = dir.Parent)
        {
            if (!Directory.Exists(System.IO.Path.Combine(dir.FullName, "ediabasd", "src"))) continue;
            var p = System.IO.Path.Combine(dir.FullName, "ediabasd", "zig-out", "fixtures", "Ecu");
            Assert.True(Directory.Exists(p), p + " does not exist; (cd ediabasd && zig build fixtures) writes it");
            return p;
        }

        throw new DirectoryNotFoundException("ediabasd not found above " + AppContext.BaseDirectory);
    }

    /// The files of the fixture Ecu folder the fixture jobs read.
    public static readonly string[] FixtureFiles = ["fix_core.prg", "fix_files.prg", "fix_host.prg", "fix_iface.prg", "fix_clock.prg", "fixture.txt"];

    /// reference/harness/coverage/fixture-jobs.json.
    public static string FixtureJobs() => System.IO.Path.Combine(System.IO.Path.GetDirectoryName(JobList.DefaultPath())!, "fixture-jobs.json");

    /// reference/harness/coverage/fixture-jobs-replay.json: the fixture job list as run on the replay interface,
    /// fix_iface's jobs ordered so the ones that latch the transport come last.
    public static string FixtureJobsReplay() => System.IO.Path.Combine(System.IO.Path.GetDirectoryName(JobList.DefaultPath())!, "fixture-jobs-replay.json");

    /// reference/harness/coverage/tail-jobs.json: results11's jobs after TEST_CFG_FLAGS, and a group resolved twice.
    public static string TailJobs() => System.IO.Path.Combine(System.IO.Path.GetDirectoryName(JobList.DefaultPath())!, "tail-jobs.json");

    /// A new folder dir/elsewhere/Ecu holding a copy of these files of the folder from.
    public static string CopyEcu(string dir, string from, IEnumerable<string> files)
    {
        var copy = Directory.CreateDirectory(System.IO.Path.Combine(dir, "elsewhere", "Ecu")).FullName;
        foreach (var f in files)
        {
            File.Copy(System.IO.Path.Combine(from, f), System.IO.Path.Combine(copy, f));
        }

        return copy;
    }
}

public sealed class GoldenTests : IDisposable
{
    readonly string _dir = Directory.CreateTempSubdirectory("coverage-golden-").FullName;

    public void Dispose()
    {
        try { Directory.Delete(_dir, recursive: true); } catch (IOException) { }
    }

    /// The text `coverage` writes to --out with these arguments; it must exit 0.
    string Cli(string name, params string[] args) => Golden.Cli(_dir, name, args);

    [Fact]
    public void Coverage_offline_is_what_the_engine_gives()
    {
        var fromSubmodule = Cli("offline.jsonl", "run", "--interface", "offline");

        var lines = fromSubmodule.Split('\n', StringSplitOptions.RemoveEmptyEntries);
        Assert.Equal(217, lines.Length);
        Assert.Equal(125, lines.Select(l => Jsonl.Read(l).Run).Distinct().Count());

        // The same text from another folder: nothing in it depends on where the Ecu folder is.
        var copy = Golden.CopyEcu(_dir, Golden.UpstreamTestEcu(), Golden.CorpusFiles);

        var fromCopy = Cli("offline-copy.jsonl", "run", "--interface", "offline", "--ecu", copy);
        Assert.Equal(fromSubmodule, fromCopy);

        Golden.Check("coverage-offline.jsonl", fromSubmodule);
    }

    /// The mnemonics the trace shows run for one job, in order, without those of the jobs it
    /// runs inside it (INITIALISIERUNG). Instruction lines are "&gt;XXXXXXXX: mnemonic args". A job
    /// ends with "executeJob successfull", or with "executeJob Exception: …" when it throws
    /// (EdiabasNet.cs:5713 and :5864).
    static List<string> TracedMnemonics(string trace, string job)
    {
        var stack = new Stack<string>();
        var ran = new List<string>();
        foreach (var line in File.ReadLines(trace))
        {
            var start = Regex.Match(line, @"^executeJob\('[^']*'\): '([^']*)'");
            if (start.Success) stack.Push(start.Groups[1].Value);
            else if (line.StartsWith("executeJob successfull", StringComparison.Ordinal) ||
                     line.StartsWith("executeJob Exception:", StringComparison.Ordinal))
            {
                if (stack.Count > 0) stack.Pop();
            }
            else if (stack.Count > 0 && stack.Peek() == job)
            {
                var op = Regex.Match(line, "^>[0-9A-F]{8}: (\\S+)");
                if (op.Success) ran.Add(op.Groups[1].Value);
            }
        }

        return ran;
    }

    [Fact]
    public void TracedMnemonics_ends_a_job_that_threw()
    {
        var file = System.IO.Path.Combine(_dir, "threw.trc");
        File.WriteAllLines(file,
        [
            "executeJob('a.prg'): 'FAILS'",
            ">00000000: nop",
            "executeJob Exception: boom",
            "executeJob('a.prg'): 'OTHER'",
            ">00000000: move S1, #\"A\"",
            "executeJob successfull",
            // An instruction after OTHER has ended belongs to no job on the stack, not to FAILS.
            ">00000000: eoj",
        ]);
        Assert.Equal(["nop"], TracedMnemonics(file, "FAILS"));
        Assert.Equal(["move"], TracedMnemonics(file, "OTHER"));
    }

    /// The fixture run's records (text) and the folder of its traces.
    (string Text, string Trace) RunFixtures()
    {
        var trace = System.IO.Path.Combine(_dir, "trace");
        var text = Cli("fixtures.jsonl", "run", "--interface", "offline", "--ecu", Golden.FixtureEcu(), "--jobs", Golden.FixtureJobs(), "--trace", trace);
        return (text, trace);
    }

    [Fact]
    public void Fixtures_offline_is_what_the_engine_gives()
    {
        var (fromBuild, trace) = RunFixtures();
        // fix_core's 12 jobs (CORE_MISC_ERR, CORE_DIVS_ERR and CORE_FLOATS_ERR split from their
        // jobs where upstream ends a job early), fix_files' 4, fix_host's 7 (HOST_ETAG twice),
        // fix_iface's 27 (IFACE_SETPAR 8 times, IFACE_AWLEN 3) and fix_clock's 1.
        Assert.Equal(51, fromBuild.Split('\n', StringSplitOptions.RemoveEmptyEntries).Length);

        // The assembler's proof: upstream's own decoder read back the listing in fixtures.zig.
        Assert.Equal(
            ["cfgsg", "scat", "fopen", "freadln", "ergs", "freadln", "ergs", "ftell", "ergl", "ftellln", "ergl",
             "fseek", "fread", "ergb", "fseekln", "freadln", "ergs", "ergi", "fclose", "eoj"],
            TracedMnemonics(System.IO.Path.Combine(trace, "fix_files.trc"), "FILE_READ"));

        // The same text from another folder: nothing in it depends on where the Ecu folder is.
        var copy = Golden.CopyEcu(_dir, Golden.FixtureEcu(), Golden.FixtureFiles);

        var fromCopy = Cli("fixtures-copy.jsonl", "run", "--interface", "offline", "--ecu", copy, "--jobs", Golden.FixtureJobs());
        Assert.Equal(fromBuild, fromCopy);

        Golden.Check("fixtures-offline.jsonl", fromBuild);
    }

    /// The 97 opcodes the Zig interpreter core ports (plan 2: core, arguments and shared memory,
    /// strings, arithmetic, conversions and floats) and the 16 its follower lets pass as traced
    /// no-ops (the result-storing, progress and wait opcodes).
    static readonly string[] Plan2Ported =
    [
        "move", "clear", "swap", "nop", "eoj",
        "jump", "jc", "jae", "jz", "jnz", "jv", "jnv", "jmi", "jpl", "jt", "jnt", "jg", "jge", "jl", "jle", "ja", "jbe",
        "clrc", "setc", "clrv", "push", "pop", "pushf", "popf", "atsp", "gettmr", "settmr", "sett", "clrt", "eerr", "generr", "break",
        "parb", "parw", "parl", "pars", "parr", "pary", "parn", "shmset", "shmget",
        "scmp", "scat", "scut", "slen", "spaste", "serase", "srevrs", "stoken", "strcat", "strcmp", "strlen", "setspc", "ssize",
        "comp", "subb", "adds", "mult", "divs", "addc", "subc", "test", "and", "or", "xor", "not", "asr", "lsl", "lsr", "asl",
        "a2flt", "a2fix", "fix2flt", "fix2hex", "fix2dez", "ufix2dez", "flt2a", "setflt", "a2y", "hex2y", "y2bcd", "y2hex",
        "flt2fix", "flt2y4", "flt2y8", "y42flt", "y82flt", "fadd", "fsub", "fmul", "fdiv", "fcomp",
    ];

    static readonly string[] Plan2Quiet =
        ["ergb", "ergw", "ergd", "ergi", "ergr", "ergs", "ergy", "ergc", "ergl", "enewset", "ergsysi", "iupdate", "irange", "iincpos", "wait", "waitex"];

    /// The ported opcodes corpus a's followed part never runs: fix_core.prg's reason to exist.
    static readonly string[] CorpusACannotReach =
    [
        "a2y", "flt2a", "flt2fix", "flt2y4", "flt2y8", "gettmr", "hex2y", "nop", "scat", "scmp", "scut",
        "serase", "setflt", "setspc", "slen", "spaste", "srevrs", "stoken", "strlen", "swap", "y42flt", "y82flt",
    ];

    /// Each fix_core job and the opcodes its trace must show (the plan's table).
    static readonly (string Job, string[] Ops)[] CoreRows =
    [
        ("CORE_MISC", ["nop", "swap", "gettmr", "settmr", "sett", "clrt", "jt", "jnt", "break"]),
        ("CORE_MISC_ERR", ["settmr", "break"]),
        ("CORE_STRINGS", ["scmp", "slen", "strlen", "scat", "scut", "serase", "spaste", "srevrs", "stoken", "setspc", "strcat", "strcmp"]),
        ("CORE_INDEXED", ["move", "ssize"]),
        ("CORE_SHIFTS", ["lsl", "lsr", "asl", "asr"]),
        ("CORE_DIVS", ["divs", "mult"]),
        ("CORE_DIVS_ERR", ["divs"]),
        ("CORE_DIV0", ["divs"]),
        ("CORE_FLOATS", ["a2flt", "setflt", "flt2a", "flt2fix", "fix2flt", "flt2y4", "flt2y8", "y42flt", "y82flt", "fadd", "fmul", "fdiv", "fcomp"]),
        ("CORE_FLOATS_ERR", ["setflt", "flt2a"]),
        ("CORE_A2FIX", ["a2fix"]),
        ("CORE_BYTES", ["a2y", "hex2y", "y2bcd", "y2hex"]),
    ];

    [Fact]
    public void Fixture_core_runs_every_opcode_corpus_a_cannot_reach()
    {
        var (_, trace) = RunFixtures();
        var file = System.IO.Path.Combine(trace, "fix_core.trc");
        var byJob = CoreRows.ToDictionary(r => r.Job, r => TracedMnemonics(file, r.Job));

        Assert.Equal([], CorpusACannotReach.Except(byJob.Values.SelectMany(m => m)).Order(StringComparer.Ordinal));
        foreach (var (job, ops) in CoreRows)
        {
            Assert.True(ops.All(byJob[job].Contains), $"{job} ran {string.Join(' ', byJob[job].Distinct())}, not all of {string.Join(' ', ops)}");
        }

        // CORE_INDEXED's move runs each of the seven indexed modes, as a source or a target.
        var indexed = File.ReadLines(file).Where(l => Regex.IsMatch(l, "^>[0-9A-F]{8}: move ")).ToList();
        foreach (var mode in new[] { @"\[#\$[0-9A-F]+\]: ", @"\[[A-Z0-9]+: \$[0-9A-F]+\]: ", @"\[[A-Z0-9]+: \$[0-9A-F]+,#\$[0-9A-F]+\]: ",
                     @"\[#[0-9A-F]+\],#\$", @"\[#[0-9A-F]+\],[A-Z0-9]+: #\$", @"\[[A-Z0-9]+: \$[0-9A-F]+\],#\$", @"\[[A-Z0-9]+: \$[0-9A-F]+\],[A-Z0-9]+: #\$" })
        {
            Assert.Contains(indexed, l => Regex.IsMatch(l, mode));
        }
    }

    /// The groups of plan 2's opcodes a fix_core job may run beside the Core group and the
    /// quiet ones: its row's group, so the follower, which gives up a run at its first opcode
    /// outside the ported set, reaches each group's jobs once that group is ported.
    static readonly string[] Arguments = ["parb", "parw", "parl", "pars", "parr", "pary", "parn", "shmset", "shmget"];
    static readonly string[] Strings = ["scmp", "scat", "scut", "slen", "spaste", "serase", "srevrs", "stoken", "strcat", "strcmp", "strlen", "setspc", "ssize"];
    static readonly string[] Arithmetic = ["comp", "subb", "adds", "mult", "divs", "addc", "subc", "test", "and", "or", "xor", "not", "asr", "lsl", "lsr", "asl"];
    static readonly string[] Conversions =
    [
        "a2flt", "a2fix", "fix2flt", "fix2hex", "fix2dez", "ufix2dez", "flt2a", "setflt", "a2y", "hex2y", "y2bcd", "y2hex",
        "flt2fix", "flt2y4", "flt2y8", "y42flt", "y82flt", "fadd", "fsub", "fmul", "fdiv", "fcomp",
    ];

    [Fact]
    public void Fixture_core_jobs_keep_to_their_groups()
    {
        var (_, trace) = RunFixtures();
        var file = System.IO.Path.Combine(trace, "fix_core.trc");
        var core = Plan2Ported.Except(Arguments).Except(Strings).Except(Arithmetic).Except(Conversions).Concat(Plan2Quiet).ToList();
        Assert.Equal(37 + 16, core.Count);
        foreach (var (job, _) in CoreRows)
        {
            string[] group = job switch
            {
                "CORE_MISC" or "CORE_MISC_ERR" => [],
                "CORE_STRINGS" or "CORE_INDEXED" => Strings,
                "CORE_SHIFTS" or "CORE_DIVS" or "CORE_DIVS_ERR" or "CORE_DIV0" => Arithmetic,
                _ => Conversions,
            };
            Assert.Equal([], TracedMnemonics(file, job).Distinct().Where(m => !core.Contains(m) && !group.Contains(m)).Order(StringComparer.Ordinal));
        }
    }

    [Fact]
    public void Fixture_core_uses_no_opcode_outside_plan_2()
    {
        var (_, trace) = RunFixtures();
        var allowed = Plan2Ported.Concat(Plan2Quiet).ToHashSet(StringComparer.Ordinal);
        Assert.Equal(97, Plan2Ported.Distinct().Count());
        Assert.Equal(16, Plan2Quiet.Distinct().Count());

        var ran = File.ReadLines(System.IO.Path.Combine(trace, "fix_core.trc"))
            .Select(l => Regex.Match(l, "^>[0-9A-F]{8}: (\\S+)")).Where(m => m.Success).Select(m => m.Groups[1].Value).ToHashSet(StringComparer.Ordinal);
        Assert.NotEmpty(ran);
        Assert.Equal([], ran.Where(m => !allowed.Contains(m)).Order(StringComparer.Ordinal));
    }

    [Fact]
    public void Fixture_fopen_traps_only_when_it_fails()
    {
        var (text, _) = RunFixtures();
        var records = text.Split('\n', StringSplitOptions.RemoveEmptyEntries).Select(Jsonl.Read).ToList();
        int Trapped(string job) => records.Single(r => r.Run == "fix_files" && r.Job == job).Sets[1].Single(v => v.Name == "TRAPPED").Value.GetInt32();
        Assert.Equal(0, Trapped("FILE_PRESENT"));
        Assert.Equal(1, Trapped("FILE_MISSING"));
    }

    [Fact]
    public void Fixtures_capture_and_its_calls_are_what_the_engine_gives()
    {
        var calls = System.IO.Path.Combine(_dir, "fixtures-capture-calls.jsonl");
        var fromBuild = Cli("fixtures-capture.jsonl", "run", "--interface", "capture", "--ecu", Golden.FixtureEcu(), "--jobs", Golden.FixtureJobs(), "--calls", calls);
        var callsText = File.ReadAllText(calls);
        var jobs = JobList.Load(Golden.FixtureJobs(), checkSgbds: false).Sum(r => r.Jobs.Count);
        Assert.Equal(jobs, fromBuild.Split('\n', StringSplitOptions.RemoveEmptyEntries).Length);
        Assert.Equal(jobs, callsText.Split('\n', StringSplitOptions.RemoveEmptyEntries).Length);

        var copy = Golden.CopyEcu(_dir, Golden.FixtureEcu(), Golden.FixtureFiles);
        var callsCopy = System.IO.Path.Combine(_dir, "fixtures-capture-calls-copy.jsonl");
        Assert.Equal(fromBuild, Cli("fixtures-capture-copy.jsonl", "run", "--interface", "capture", "--ecu", copy, "--jobs", Golden.FixtureJobs(), "--calls", callsCopy));
        Assert.Equal(callsText, File.ReadAllText(callsCopy));

        // xawlen's answer lengths, read as signed words (EdOperations.cs:2800): FFFF is -1. An
        // empty block sets an empty array; the odd one throws before it sets anything.
        string AnswerLen(string job) =>
            JsonDocument.Parse(callsText.Split('\n', StringSplitOptions.RemoveEmptyEntries).Single(l => l.Contains("\"job\":\"" + job + "\"")))
                .RootElement.GetProperty("lastCommAnswerLen").GetRawText();
        Assert.Equal("[1,-1]", AnswerLen("IFACE_AWLEN#|0100FFFF"));
        Assert.Equal("[]", AnswerLen("IFACE_AWLEN#|"));
        Assert.Equal("[]", AnswerLen("IFACE_AWLEN#|010203"));
        Assert.Equal("null", AnswerLen("IFACE_SETPAR#|05FF0A"));

        Golden.Check("fixtures-capture.jsonl", fromBuild);
        Golden.Check("fixtures-capture-calls.jsonl", callsText);
    }

    /// fix_clock's date, time and ticks are written "&lt;volatile&gt;"; their lengths are not.
    [Fact]
    public void Fixture_clock_values_are_volatile()
    {
        var (text, trace) = RunFixtures();
        var record = text.Split('\n', StringSplitOptions.RemoveEmptyEntries).Select(Jsonl.Read).Single(r => r.Run == "fix_clock");
        Assert.True(record.Ok, record.Error?.Text);
        var set = record.Sets[1].ToDictionary(v => v.Name, v => v.Value);
        Assert.All(new[] { "DATE", "TIME", "TICKS" }, n => Assert.Equal(Stable.VolatileMark, set[n].GetString()));
        Assert.Equal(5, set["DATE_LEN"].GetInt32());
        Assert.Equal(3, set["TIME_LEN"].GetInt32());
        Assert.False(File.Exists(System.IO.Path.Combine(trace, "fix_clock.trc")));
    }

    [Fact]
    public void Tail_offline_is_what_the_engine_gives()
    {
        var fromSubmodule = Cli("tail-offline.jsonl", "run", "--interface", "offline", "--jobs", Golden.TailJobs());
        // results11's 21 jobs after TEST_CFG_FLAGS, then group_twice's 3.
        Assert.Equal(24, fromSubmodule.Split('\n', StringSplitOptions.RemoveEmptyEntries).Length);

        var copy = Golden.CopyEcu(_dir, Golden.UpstreamTestEcu(), Golden.CorpusFiles);
        Assert.Equal(fromSubmodule, Cli("tail-offline-copy.jsonl", "run", "--interface", "offline", "--jobs", Golden.TailJobs(), "--ecu", copy));

        Golden.Check("tail-offline.jsonl", fromSubmodule);
    }

    [Fact]
    public void Tail_capture_and_its_calls_are_what_the_engine_gives()
    {
        var calls = System.IO.Path.Combine(_dir, "tail-capture-calls.jsonl");
        var fromSubmodule = Cli("tail-capture.jsonl", "run", "--interface", "capture", "--jobs", Golden.TailJobs(), "--calls", calls);
        var callsText = File.ReadAllText(calls);
        Assert.Equal(24, fromSubmodule.Split('\n', StringSplitOptions.RemoveEmptyEntries).Length);
        Assert.Equal(24, callsText.Split('\n', StringSplitOptions.RemoveEmptyEntries).Length);

        var copy = Golden.CopyEcu(_dir, Golden.UpstreamTestEcu(), Golden.CorpusFiles);
        var callsCopy = System.IO.Path.Combine(_dir, "tail-capture-calls-copy.jsonl");
        Assert.Equal(fromSubmodule, Cli("tail-capture-copy.jsonl", "run", "--interface", "capture", "--jobs", Golden.TailJobs(), "--calls", callsCopy, "--ecu", copy));
        Assert.Equal(callsText, File.ReadAllText(callsCopy));

        Golden.Check("tail-capture.jsonl", fromSubmodule);
        Golden.Check("tail-capture-calls.jsonl", callsText);
    }

    /// The tail jobs on an empty libkline replay: an xconnect opens the recording, which holds no
    /// event, so the interface opcodes reach EdiabasLib's own EdInterfaceObd over libkline (the
    /// live interface the Zig link layer ports) and every send fails.
    [Fact]
    public void Tail_replay_is_what_the_engine_gives()
    {
        var fromSubmodule = Cli("tail-replay.jsonl", "run", "--interface", "replay", "--jobs", Golden.TailJobs());
        Assert.Equal(24, fromSubmodule.Split('\n', StringSplitOptions.RemoveEmptyEntries).Length);

        var copy = Golden.CopyEcu(_dir, Golden.UpstreamTestEcu(), Golden.CorpusFiles);
        Assert.Equal(fromSubmodule, Cli("tail-replay-copy.jsonl", "run", "--interface", "replay", "--jobs", Golden.TailJobs(), "--ecu", copy));

        Golden.Check("tail-replay.jsonl", fromSubmodule);
    }

    /// The fixture jobs on an empty libkline replay, from the replay job list
    /// (fixture-jobs-replay.json). A concept the gate refuses latches the transport for the rest of
    /// the run, so that list runs fix_iface's connected jobs first: each of the 23 interface
    /// opcodes on a connected EdInterfaceObd with no concept but the empty one (the transmits stop
    /// at IFH-0006 before any cable call), then a 7-value KWP2000* block upstream reads past its
    /// end, then the refused DS1 block, after which two more connects get IFH-0018.
    [Fact]
    public void Fixtures_replay_is_what_the_engine_gives()
    {
        var fromBuild = Cli("fixtures-replay.jsonl", "run", "--interface", "replay", "--ecu", Golden.FixtureEcu(), "--jobs", Golden.FixtureJobsReplay());
        var jobs = JobList.Load(Golden.FixtureJobsReplay(), checkSgbds: false).Sum(r => r.Jobs.Count);
        Assert.Equal(53, jobs);
        Assert.Equal(jobs, fromBuild.Split('\n', StringSplitOptions.RemoveEmptyEntries).Length);

        var copy = Golden.CopyEcu(_dir, Golden.FixtureEcu(), Golden.FixtureFiles);
        Assert.Equal(fromBuild, Cli("fixtures-replay-copy.jsonl", "run", "--interface", "replay", "--ecu", copy, "--jobs", Golden.FixtureJobsReplay()));

        Golden.Check("fixtures-replay.jsonl", fromBuild);
    }

    /// The group map stores the name the group was asked for by where the family belongs
    /// (EdiabasNet.cs:5368, new VariantInfo(variantName, fileName)): the first resolve of
    /// cmd_ident takes the family IDENTIFIKATION gives, the second, from the map, its file name.
    [Fact]
    public void Group_twice_shows_the_file_name_as_the_family()
    {
        Assert.True(File.Exists(Golden.Path("tail-offline.jsonl")), "tail-offline.jsonl does not exist; BIMMER_WRITE_FIXTURES=1 writes it");
        var records = Jsonl.ReadFile(Golden.Path("tail-offline.jsonl")).Where(r => r.Run == "group_twice").ToList();
        Assert.Equal(3, records.Count);
        string System(JobRecord r, string name) => r.Sets[0].Single(v => v.Name == name).Value.GetString()!;

        Assert.Equal("cmd_ident", System(records[0], "GRUPPE"));
        Assert.Equal("CMD_TEST1", System(records[0], "VARIANTE"));
        Assert.Equal("family_cmd_test1", System(records[0], "FAMILIE"));

        Assert.Equal("", System(records[1], "GRUPPE"));
        Assert.Equal("CMD_TEST2", System(records[1], "VARIANTE"));

        Assert.Equal("cmd_ident", System(records[2], "GRUPPE"));
        Assert.Equal("CMD_TEST1", System(records[2], "VARIANTE"));
        Assert.Equal("cmd_ident", System(records[2], "FAMILIE"));
    }

    [Fact]
    public void Coverage_on_an_empty_replay_is_what_the_engine_gives()
    {
        var text = Cli("replay.jsonl", "run", "--interface", "replay");
        Assert.Equal(217, text.Split('\n', StringSplitOptions.RemoveEmptyEntries).Length);
        Golden.Check("coverage-replay.jsonl", text);
    }

    [Fact]
    public void Opcode_table_is_upstreams()
    {
        var text = Cli("opcodes.json", "opcodes");
        using var doc = JsonDocument.Parse(text);
        var entries = doc.RootElement.EnumerateArray().ToList();

        Assert.Equal(184, entries.Count);
        Assert.Equal(Enumerable.Range(0, 0xB8).Select(c => c.ToString("X2")), entries.Select(e => e.GetProperty("code").GetString()));
        Assert.All(entries, e => Assert.False(string.IsNullOrEmpty(e.GetProperty("mnemonic").GetString())));
        Assert.Equal(
            ["jtsr", "ret", "tosp", "xdownl", "xstoptr", "xsendr", "xrecv", "xinfo", "xparraw", "pcall", "xopen", "xclose", "xcloseex", "xswitch", "xsendex", "xrecvex"],
            entries.Where(e => !e.GetProperty("implemented").GetBoolean()).Select(e => e.GetProperty("mnemonic").GetString()));

        Golden.Check("opcodes.json", text);
    }
}
