using System.Runtime.InteropServices;
using Coverage;
using EdiabasLib.Native;

namespace Census.Tests;

public class ConceptCensusTests
{
    [Fact]
    public void Census_RowsForEveryPrgOnce_NoGrp()
    {
        var rows = ConceptCensus.Run(TestFiles.TempCopy("cmd_test1.prg", "cmd_test2.prg", "base1.prg", "base2.prg", "cmd_ident.grp"));
        Assert.Equal(4, rows.Count);
        Assert.DoesNotContain(rows, r => r.File.EndsWith(".grp", StringComparison.OrdinalIgnoreCase));
        Assert.Equal("no_xsetpar", rows.Single(r => r.File.Equals("cmd_test1.prg", StringComparison.OrdinalIgnoreCase)).Status);
    }

    [Fact] // Review Focus 1
    public void Census_FindsUpperCaseExtension()
    {
        var dir = TestFiles.TempCopyAs("cmd_test1.prg", "CMD_TEST1.PRG");
        Assert.Single(ConceptCensus.Run(dir));
    }

    [Fact] // Review Focus 2
    public void Census_CorruptFile_IsErrorRow_AndOthersStillRun()
    {
        var dir = TestFiles.TempCopy("cmd_test1.prg");
        File.WriteAllBytes(Path.Combine(dir, "junk.prg"), new byte[] { 1, 2, 3 });
        var rows = ConceptCensus.Run(dir);
        Assert.Equal("error", rows.Single(r => r.File == "junk.prg").Status);
        Assert.Equal("no_xsetpar", rows.Single(r => r.File.Equals("cmd_test1.prg", StringComparison.OrdinalIgnoreCase)).Status);
    }

    [Fact] // Review Focus 2: truncated, not just junk
    public async Task Census_TruncatedFile_IsErrorRow_NotHung()
    {
        var dir = TestFiles.TempCopy("cmd_test2.prg");
        var path = Path.Combine(dir, "cmd_test2.prg");
        var bytes = File.ReadAllBytes(path);
        File.WriteAllBytes(path, bytes.Take(bytes.Length / 2).ToArray());
        var run = Task.Run(() => ConceptCensus.Run(dir));
        var result = await run.WaitAsync(TimeSpan.FromSeconds(30)); // TimeoutException if it hangs
        Assert.Equal("error", result.Single().Status);
    }

    [Fact] // review finding 2: an EDIABAS error must not look like "INIT set nothing"
    public void Census_EdiabasErrorWithoutParameters_IsJobError_NotNoXsetpar()
    {
        var rows = ConceptCensus.Run(TestFiles.TempCopy("cmd_test1.prg"), jobName: "NO_SUCH_JOB");
        var row = rows.Single();
        Assert.Equal("job_error", row.Status);
        Assert.Contains("SYS-0008", row.Error);
    }

    [Fact]
    public void Census_CaptureStopWithParameters_IsOk()
    {
        var row = ConceptCensus.Run(TestFiles.TempCopy("cmd_test2.prg", "base1.prg", "base2.prg"), jobName: "TEST_IFACE_FLAGS")
            .Single(r => r.File == "cmd_test2.prg");
        Assert.Equal("ok", row.Status);
        Assert.Equal(0x010Fu, row.Concept);
        Assert.Equal(115200u, row.Baud);
    }

    [Fact]
    public void Census_RowsAreInNameOrder()
    {
        var rows = ConceptCensus.Run(TestFiles.TempCopy("cmd_test2.prg", "base1.prg", "cmd_test1.prg"));
        Assert.Equal(new[] { "base1.prg", "cmd_test1.prg", "cmd_test2.prg" }, rows.Select(r => r.File).ToArray());
    }
}

/// `census concepts --rows`: the row format both engines write (plan 3, task 13).
public class InitRowsTests
{
    const string NotAFileRow = "{{\"file\":\"{0}\",\"status\":\"error\",\"concept\":null,\"params\":[],\"calls\":[],\"error\":\"failed\",\"sets\":[]}}";

    static string GoldenPath(string name)
    {
        for (var dir = new DirectoryInfo(AppContext.BaseDirectory); dir != null; dir = dir.Parent)
        {
            var golden = Path.Combine(dir.FullName, "policy", "cases", "golden");
            if (Directory.Exists(golden)) return Path.Combine(golden, name);
        }
        throw new DirectoryNotFoundException("policy/cases/golden not found above " + AppContext.BaseDirectory);
    }

    /// Writes text to the golden file under BIMMER_WRITE_FIXTURES=1, otherwise asserts it equals it.
    static void CheckGolden(string name, string text)
    {
        var path = GoldenPath(name);
        if (Environment.GetEnvironmentVariable("BIMMER_WRITE_FIXTURES") == "1")
        {
            File.WriteAllText(path, text, new System.Text.UTF8Encoding(false));
            return;
        }
        Assert.True(File.Exists(path), path + " does not exist; BIMMER_WRITE_FIXTURES=1 writes it");
        Assert.Equal(File.ReadAllText(path), text);
    }

    static readonly string[] UpstreamFive = { "cmd_test1.prg", "cmd_test2.prg", "base1.prg", "base2.prg", "cmd_ident.grp" };

    [Fact] // policy/cases/golden/init-rows.jsonl: what `ediabasd-run init-census` is held to
    public void Rows_of_upstreams_folder_have_a_line_per_prg_with_sets()
    {
        // Upstream's folder holds BMW-derived SGBDs beside its five own: only those five are
        // copied, so the golden file holds nothing of a BMW file.
        var text = ConceptCensus.RowsText(ConceptCensus.Rows(TestFiles.TempCopy(UpstreamFive)));
        var lines = text.Split('\n', StringSplitOptions.RemoveEmptyEntries);
        Assert.Equal(new[] { "base1.prg", "base2.prg", "cmd_test1.prg", "cmd_test2.prg" },
            lines.Select(l => System.Text.Json.JsonDocument.Parse(l).RootElement.GetProperty("file").GetString()).ToArray());
        // Each row ran INITIALISIERUNG and kept its sets, or says why it has none.
        foreach (var l in lines)
        {
            var row = System.Text.Json.JsonDocument.Parse(l).RootElement;
            Assert.True(row.GetProperty("sets").GetArrayLength() > 0 || row.GetProperty("error").ValueKind == System.Text.Json.JsonValueKind.String, l);
        }
        // No path: the same text from a copy in another folder.
        Assert.Equal(text, ConceptCensus.RowsText(ConceptCensus.Rows(TestFiles.TempCopy(UpstreamFive))));
        Assert.DoesNotContain(Path.GetTempPath().TrimEnd('/'), text);
        CheckGolden("init-rows.jsonl", text);
    }

    [Fact]
    public void A_capture_stop_is_stopped_with_the_member_not_the_exception_text()
    {
        var row = ConceptCensus.Rows(TestFiles.TempCopy("cmd_test2.prg", "base1.prg", "base2.prg"), jobName: "TEST_IFACE_FLAGS")
            .Single(r => r.File == "cmd_test2.prg");
        Assert.Equal("ok", row.Status);
        Assert.Equal("stopped: TransmitData", row.Error);
        Assert.Equal("TransmitData", row.Calls[^1]);
        Assert.Equal(0x010Fu, row.Concept);
        Assert.Empty(row.Sets);
    }

    [Fact]
    public void An_EDIABAS_error_is_its_name()
    {
        var row = ConceptCensus.Rows(TestFiles.TempCopy("cmd_test1.prg"), jobName: "NO_SUCH_JOB").Single();
        Assert.Equal("job_error", row.Status);
        Assert.Equal("EDIABAS_SYS_0008", row.Error);
    }

    [DllImport("libc", EntryPoint = "mkfifo", SetLastError = true)]
    static extern int MkFifo([MarshalAs(UnmanagedType.LPUTF8Str)] string path, uint mode);

    [Fact] // the brief's third test, extended to every entry that is not an SGBD file
    public async Task Entries_that_are_not_SGBD_files_are_error_rows_and_the_run_goes_on()
    {
        var dir = TestFiles.TempCopy("cmd_test1.prg");
        File.WriteAllBytes(Path.Combine(dir, "junk.prg"), new byte[] { 1, 2, 3 });
        File.WriteAllBytes(Path.Combine(dir, "empty.prg"), Array.Empty<byte>());
        Directory.CreateDirectory(Path.Combine(dir, "dir.prg"));
        File.CreateSymbolicLink(Path.Combine(dir, "linkdir.prg"), "dir.prg");
        File.CreateSymbolicLink(Path.Combine(dir, "null.prg"), "/dev/null");
        File.CreateSymbolicLink(Path.Combine(dir, "dangling.prg"), "nowhere");
        // Links to an SGBD in the folder and outside it: never opened (README D31).
        File.CreateSymbolicLink(Path.Combine(dir, "linkin.prg"), "cmd_test1.prg");
        var outside = TestFiles.TempCopy("cmd_test2.prg");
        File.CreateSymbolicLink(Path.Combine(dir, "linkout.prg"), Path.Combine(outside, "cmd_test2.prg"));
        Assert.Equal(0, MkFifo(Path.Combine(dir, "fifo.prg"), Convert.ToUInt32("644", 8)));
        // Past the Zig engine's 32 MiB cap (README D22, D30), sparse: zeros, file type 0 (a group).
        using (var f = new FileStream(Path.Combine(dir, "big.prg"), FileMode.CreateNew)) f.SetLength((32 << 20) + 1);
        // TimeoutException if the census hangs (a FIFO or a device opened).
        var text = await Task.Run(() => ConceptCensus.RowsText(ConceptCensus.Rows(dir))).WaitAsync(TimeSpan.FromSeconds(60));
        var lines = text.Split('\n', StringSplitOptions.RemoveEmptyEntries);
        var names = new[] { "big.prg", "cmd_test1.prg", "dangling.prg", "dir.prg", "empty.prg", "fifo.prg", "junk.prg", "linkdir.prg", "linkin.prg", "linkout.prg", "null.prg" };
        Assert.Equal(names, lines.Select(l => System.Text.Json.JsonDocument.Parse(l).RootElement.GetProperty("file").GetString()).ToArray());
        foreach (var (name, line) in names.Zip(lines))
        {
            if (name == "cmd_test1.prg") Assert.Contains("\"status\":\"no_xsetpar\"", line);
            else Assert.Equal(string.Format(System.Globalization.CultureInfo.InvariantCulture, NotAFileRow, name), line);
        }
    }

    [Fact] // README D31: the census's row for a link is the reference's own failure
    public void The_reference_engine_cannot_load_an_SGBD_through_a_link_either()
    {
        // MemoryStreamReader takes FileInfo.Length of the link itself, so GetFileType cannot read
        // the file type: an ArgumentOutOfRangeException, no EDIABAS error, nothing sent. Its
        // census row would be status error, error "failed": NotAFile's, which the census writes
        // without opening the link.
        var dir = TestFiles.TempCopy("cmd_test1.prg");
        File.CreateSymbolicLink(Path.Combine(dir, "linkin.prg"), "cmd_test1.prg");
        var cap = new CaptureInterface();
        using var ed = EdiabasFactory.Create(dir, cap, noInitForVJobs: true);
        Assert.Throws<ArgumentOutOfRangeException>(() => ed.ResolveSgbdFile("linkin"));
        Assert.Empty(cap.Calls);
        Assert.Equal(string.Format(System.Globalization.CultureInfo.InvariantCulture, NotAFileRow, "linkin.prg"),
            ConceptCensus.RowsText(ConceptCensus.Rows(dir).Where(r => r.File == "linkin.prg")).TrimEnd('\n'));
    }

    [Fact]
    public void IsInside_folds_ASCII_case_only_as_the_Zig_tool_does()
    {
        Assert.True(RealPaths.IsInside("/a/Ecu", "/A/ecu/x.jsonl"));
        Assert.False(RealPaths.IsInside("/a/Ecu", "/a/Ecu2/x.jsonl"));
        Assert.True(RealPaths.IsInside("/", "/x"));
        // U+00C4 and U+00E4 differ beyond ASCII: not one folder to this test.
        Assert.False(RealPaths.IsInside("/a/\u00C4", "/a/\u00E4/x"));
    }

    [Fact]
    public void Rows_inside_the_folder_are_refused_through_any_spelling_and_nothing_is_written()
    {
        var dir = TestFiles.TempCopy("cmd_test1.prg");
        var outside = TestFiles.TempCopy();
        Directory.CreateDirectory(Path.Combine(dir, "sub"));
        File.CreateSymbolicLink(Path.Combine(outside, "into"), dir);
        File.CreateSymbolicLink(Path.Combine(outside, "rows.jsonl"), Path.Combine(dir, "cmd_test1.prg"));
        // A link in the folder to nothing: itself, inside. One to a file outside: allowed below.
        File.CreateSymbolicLink(Path.Combine(dir, "dang.jsonl"), "nowhere.jsonl");
        File.WriteAllText(Path.Combine(outside, "target.jsonl"), "old\n");
        File.CreateSymbolicLink(Path.Combine(dir, "l.jsonl"), Path.Combine(outside, "target.jsonl"));
        var before = File.ReadAllBytes(Path.Combine(dir, "cmd_test1.prg"));
        foreach (var rows in new[]
                 {
                     Path.Combine(dir, "rows.jsonl"),
                     Path.Combine(dir, "sub", "..", "rows.jsonl"),
                     Path.Combine(dir, "new", "rows.jsonl"),
                     Path.Combine(outside, "into", "rows.jsonl"),
                     Path.Combine(outside, "rows.jsonl"),
                     Path.Combine(dir, "dang.jsonl"),
                     dir,
                 })
        {
            Assert.Equal(2, Program.Run(new[] { "concepts", dir, "--rows", rows }, () => Stream.Null));
        }
        string[] Entries() => Directory.EnumerateFileSystemEntries(dir).Select(Path.GetFileName).Order(StringComparer.Ordinal).ToArray();
        var listing = new[] { "cmd_test1.prg", "dang.jsonl", "l.jsonl", "sub" };
        Assert.Equal(listing, Entries());
        Assert.Equal(before, File.ReadAllBytes(Path.Combine(dir, "cmd_test1.prg")));

        // A link in the folder to a file outside (R-outreal): the target is replaced, the link
        // stays a link, nothing is made in the folder.
        Assert.Equal(0, Program.Run(new[] { "concepts", dir, "--rows", Path.Combine(dir, "l.jsonl") }, () => Stream.Null));
        Assert.StartsWith("{\"file\":\"cmd_test1.prg\"", File.ReadAllText(Path.Combine(outside, "target.jsonl")));
        Assert.NotNull(new FileInfo(Path.Combine(dir, "l.jsonl")).LinkTarget);
        Assert.Equal(listing, Entries());
        // No folder for --rows: exit 1 before anything runs.
        Assert.Equal(1, Program.Run(new[] { "concepts", dir, "--rows", Path.Combine(outside, "nowhere", "rows.jsonl") }, () => Stream.Null));
        Assert.False(Directory.Exists(Path.Combine(outside, "nowhere")));

        // Outside: written, and an existing file replaced, not written through (a hard link to
        // a file of the folder keeps the folder's file as it was).
        var good = Path.Combine(outside, "good.jsonl");
        Assert.Equal(0, Link(Path.Combine(dir, "cmd_test1.prg"), good));
        Assert.Equal(0, Program.Run(new[] { "concepts", dir, "--rows", good }, () => Stream.Null));
        Assert.StartsWith("{\"file\":\"cmd_test1.prg\",\"status\":\"no_xsetpar\"", File.ReadAllText(good));
        Assert.Equal(before, File.ReadAllBytes(Path.Combine(dir, "cmd_test1.prg")));
        Assert.Equal(new[] { "good.jsonl", "into", "rows.jsonl", "target.jsonl" }, Directory.EnumerateFileSystemEntries(outside).Select(Path.GetFileName).Order(StringComparer.Ordinal).ToArray());
    }

    [DllImport("libc", EntryPoint = "link", SetLastError = true)]
    static extern int Link([MarshalAs(UnmanagedType.LPUTF8Str)] string existing, [MarshalAs(UnmanagedType.LPUTF8Str)] string created);
}
