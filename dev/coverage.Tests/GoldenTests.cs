using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;
using Coverage;

namespace Coverage.Tests;

/// The golden files under dev/golden: what the .NET engine gives, the reference the Zig engine is
/// judged against. Each test builds the text; with BIMMER_WRITE_FIXTURES=1 it writes the file
/// instead of comparing it. A golden file is never edited by hand.
public static class Golden
{
    /// dev/golden/&lt;name&gt;, found by walking up from the test binary.
    public static string Path(string name)
    {
        for (var dir = new DirectoryInfo(AppContext.BaseDirectory); dir != null; dir = dir.Parent)
        {
            var golden = System.IO.Path.Combine(dir.FullName, "dev", "golden");
            if (Directory.Exists(golden)) return System.IO.Path.Combine(golden, name);
        }

        throw new DirectoryNotFoundException("dev/golden not found above " + AppContext.BaseDirectory);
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
}

public sealed class GoldenTests : IDisposable
{
    readonly string _dir = Directory.CreateTempSubdirectory("coverage-golden-").FullName;

    public void Dispose()
    {
        try { Directory.Delete(_dir, recursive: true); } catch (IOException) { }
    }

    /// The text `coverage` writes to --out with these arguments; it must exit 0.
    string Cli(string name, params string[] args)
    {
        var output = System.IO.Path.Combine(_dir, name);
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

    static string UpstreamTestEcu()
    {
        for (var dir = new DirectoryInfo(AppContext.BaseDirectory); dir != null; dir = dir.Parent)
        {
            var p = System.IO.Path.Combine(dir.FullName, "third_party", "ediabaslib", "EdiabasLib", "Test", "Ecu");
            if (Directory.Exists(p)) return p;
        }

        throw new DirectoryNotFoundException("third_party/ediabaslib/EdiabasLib/Test/Ecu not found");
    }

    static readonly string[] CorpusFiles =
        ["cmd_test1.prg", "cmd_test2.prg", "base1.prg", "base2.prg", "cmd_ident.grp", "test_file1.txt", "test_file2.txt"];

    [Fact]
    public void Coverage_offline_is_what_the_engine_gives()
    {
        var fromSubmodule = Cli("offline.jsonl", "run", "--interface", "offline");

        var lines = fromSubmodule.Split('\n', StringSplitOptions.RemoveEmptyEntries);
        Assert.Equal(217, lines.Length);
        Assert.Equal(125, lines.Select(l => Jsonl.Read(l).Run).Distinct().Count());

        // The same text from another folder: nothing in it depends on where the Ecu folder is.
        var copy = Directory.CreateDirectory(System.IO.Path.Combine(_dir, "elsewhere", "Ecu")).FullName;
        foreach (var f in CorpusFiles)
        {
            File.Copy(System.IO.Path.Combine(UpstreamTestEcu(), f), System.IO.Path.Combine(copy, f));
        }

        var fromCopy = Cli("offline-copy.jsonl", "run", "--interface", "offline", "--ecu", copy);
        Assert.Equal(fromSubmodule, fromCopy);

        Golden.Check("coverage-offline.jsonl", fromSubmodule);
    }

    /// ediabasd/zig-out/fixtures/Ecu, written by `zig build fixtures` (this project's build runs it).
    static string FixtureEcu()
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

    static string FixtureJobs() => System.IO.Path.Combine(System.IO.Path.GetDirectoryName(JobList.DefaultPath())!, "fixture-jobs.json");

    /// The mnemonics the trace shows run for one job, in order, without those of the jobs it
    /// runs inside it (INITIALISIERUNG). Instruction lines are "&gt;XXXXXXXX: mnemonic args".
    static List<string> TracedMnemonics(string trace, string job)
    {
        var stack = new Stack<string>();
        var ran = new List<string>();
        foreach (var line in File.ReadLines(trace))
        {
            var start = Regex.Match(line, @"^executeJob\('[^']*'\): '([^']*)'");
            if (start.Success) stack.Push(start.Groups[1].Value);
            else if (line.StartsWith("executeJob successfull", StringComparison.Ordinal)) stack.Pop();
            else if (stack.Count > 0 && stack.Peek() == job)
            {
                var op = Regex.Match(line, "^>[0-9A-F]{8}: (\\S+)");
                if (op.Success) ran.Add(op.Groups[1].Value);
            }
        }

        return ran;
    }

    [Fact]
    public void Fixtures_offline_is_what_the_engine_gives()
    {
        var trace = System.IO.Path.Combine(_dir, "trace");
        var fromBuild = Cli("fixtures.jsonl", "run", "--interface", "offline", "--ecu", FixtureEcu(), "--jobs", FixtureJobs(), "--trace", trace);
        Assert.Equal(3, fromBuild.Split('\n', StringSplitOptions.RemoveEmptyEntries).Length);

        // The assembler's proof: upstream's own decoder read back the listing in fixtures.zig.
        Assert.Equal(
            ["cfgsg", "scat", "fopen", "freadln", "ergs", "freadln", "ergs", "ftell", "ergl", "ftellln", "ergl",
             "fseek", "fread", "ergb", "fseekln", "freadln", "ergs", "ergi", "fclose", "eoj"],
            TracedMnemonics(System.IO.Path.Combine(trace, "fix_files.trc"), "FILE_READ"));

        // The same text from another folder: nothing in it depends on where the Ecu folder is.
        var copy = Directory.CreateDirectory(System.IO.Path.Combine(_dir, "elsewhere", "Ecu")).FullName;
        foreach (var f in new[] { "fix_files.prg", "fixture.txt" })
        {
            File.Copy(System.IO.Path.Combine(FixtureEcu(), f), System.IO.Path.Combine(copy, f));
        }

        var fromCopy = Cli("fixtures-copy.jsonl", "run", "--interface", "offline", "--ecu", copy, "--jobs", FixtureJobs());
        Assert.Equal(fromBuild, fromCopy);

        Golden.Check("fixtures-offline.jsonl", fromBuild);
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
