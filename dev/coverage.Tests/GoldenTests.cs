using System.Text;
using System.Text.Json;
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
