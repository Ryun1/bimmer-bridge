using System.IO.Compression;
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
    public static readonly string[] FixtureFiles = ["fix_files.prg", "fixture.txt"];

    /// dev/coverage/fixture-jobs.json.
    public static string FixtureJobs() => System.IO.Path.Combine(System.IO.Path.GetDirectoryName(JobList.DefaultPath())!, "fixture-jobs.json");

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
        var fromBuild = Cli("fixtures.jsonl", "run", "--interface", "offline", "--ecu", Golden.FixtureEcu(), "--jobs", Golden.FixtureJobs(), "--trace", trace);
        Assert.Equal(3, fromBuild.Split('\n', StringSplitOptions.RemoveEmptyEntries).Length);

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
