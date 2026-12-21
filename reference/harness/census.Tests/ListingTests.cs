using System.Security.Cryptography;
using System.Text;
using EdiabasLib.Native.Tests;

namespace Census.Tests;

/// BESTDIS's listing of an SGBD and its hash per file (`census listing`, `census listing-hashes`):
/// the reference the Zig disassembler is held to. policy/cases/golden/bestdis-listings.json holds the
/// listings' lengths and hashes for upstream's five test SGBDs. BESTDIS cannot list the fixture
/// SGBDs (see Fixture_SGBDs_cannot_be_listed_by_BESTDIS).
public class ListingTests
{
    static readonly string[] UpstreamFive = { "base1.prg", "base2.prg", "cmd_ident.grp", "cmd_test1.prg", "cmd_test2.prg" };
    static readonly string[] FixtureSgbds = { "fix_core.prg", "fix_files.prg" };

    /// ediabasd/zig-out/fixtures/Ecu, written by `zig build fixtures` (Census.Tests.csproj runs it).
    static string FixtureEcu()
    {
        for (var dir = new DirectoryInfo(AppContext.BaseDirectory); dir != null; dir = dir.Parent)
        {
            var ecu = Path.Combine(dir.FullName, "ediabasd", "zig-out", "fixtures", "Ecu");
            if (Directory.Exists(ecu)) return ecu;
        }
        throw new DirectoryNotFoundException("ediabasd/zig-out/fixtures/Ecu not found above " + AppContext.BaseDirectory + "; run zig build fixtures in ediabasd/");
    }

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
            File.WriteAllText(path, text, new UTF8Encoding(false));
            return;
        }
        Assert.True(File.Exists(path), path + " does not exist; BIMMER_WRITE_FIXTURES=1 writes it");
        Assert.Equal(File.ReadAllText(path), text);
    }

    static string Sha256(byte[] b) => Convert.ToHexStringLower(SHA256.HashData(b));

    static string[] Files(string dir) =>
        Directory.GetFiles(dir).Select(Path.GetFileName).Order(StringComparer.Ordinal).ToArray();

    [Fact]
    public void Listing_hashes_of_the_test_SGBDs_are_the_golden_file()
    {
        var dir = TestFiles.TempCopy(UpstreamFive);
        var names = UpstreamFive.Order(StringComparer.Ordinal).ToArray();

        var json = new StringBuilder("[\n");
        var expectedLines = new List<string>();
        for (int i = 0; i < names.Length; i++)
        {
            var listing = Listing.Text(Path.Combine(dir, names[i]));
            Assert.NotEmpty(listing);
            var sha = Sha256(listing);
            json.Append($"  {{\"file\":\"{names[i]}\",\"bytes\":{listing.Length},\"sha256\":\"{sha}\"}}");
            json.Append(i + 1 < names.Length ? ",\n" : "\n");
            expectedLines.Add(sha + "  " + names[i] + "\n");
        }
        json.Append("]\n");

        // listing-hashes over the folder gives the same hashes, one line per file.
        Assert.Equal(expectedLines, Listing.HashLines(dir).ToList());

        CheckGolden("bestdis-listings.json", json.ToString());
    }

    [Fact]
    public void A_listing_is_the_same_from_another_folder()
    {
        var a = TestFiles.TempCopy(UpstreamFive);
        var b = Path.Combine(TestFiles.TempCopy(), "another folder", "deeper");
        Directory.CreateDirectory(b);
        foreach (var f in UpstreamFive) File.Copy(Path.Combine(a, f), Path.Combine(b, f));

        Assert.Equal(Listing.HashLines(a).ToList(), Listing.HashLines(b).ToList());

        // Each listing is made in a fresh temporary folder: neither it nor the input's folder appears.
        foreach (var f in UpstreamFive)
        {
            var text = Encoding.Latin1.GetString(Listing.Text(Path.Combine(b, f)));
            Assert.DoesNotContain("census-", text);
            Assert.DoesNotContain("another folder", text);
            Assert.DoesNotContain(Path.GetTempPath().TrimEnd('/'), text);
        }
    }

    [Fact]
    public void A_truncated_file_is_an_error_line_not_a_hash()
    {
        var dir = TestFiles.TempCopy("base1.prg");
        File.WriteAllBytes(Path.Combine(dir, "x.prg"), new byte[] { 1, 2 });

        var errors = new StringWriter();
        var lines = Listing.HashLines(dir, errors).ToList();

        Assert.Equal(2, lines.Count);
        Assert.Matches("^[0-9a-f]{64}  base1\\.prg\n$", lines[0]);
        Assert.Equal("error  x.prg\n", lines[1]);
        Assert.StartsWith("x.prg: InvalidDataException: truncated: 2 bytes", errors.ToString());
        Assert.Throws<InvalidDataException>(() => Listing.Text(Path.Combine(dir, "x.prg")));
    }

    [Fact]
    public void Hash_lines_are_sorted_by_file_name()
    {
        // Ordinal on the name as on disk: "B..." < "_..." < "a..." (0x42 < 0x5F < 0x61); a
        // case-insensitive order would put "_" last.
        var dir = TestFiles.TempCopy("base1.prg", "cmd_ident.grp", "cmd_test1.prg");
        File.Move(Path.Combine(dir, "base1.prg"), Path.Combine(dir, "a.prg"));
        File.Move(Path.Combine(dir, "cmd_ident.grp"), Path.Combine(dir, "B.GRP"));
        File.Move(Path.Combine(dir, "cmd_test1.prg"), Path.Combine(dir, "_c.prg"));
        File.WriteAllText(Path.Combine(dir, "notes.txt"), "not an SGBD");

        var names = Listing.HashLines(dir).Select(l => l.Split("  ")[1].TrimEnd('\n')).ToArray();

        Assert.Equal(new[] { "B.GRP", "_c.prg", "a.prg" }, names);
    }

    [Fact]
    public void A_file_BESTDIS_throws_on_leaves_nothing_behind_for_the_next_file()
    {
        // The good file's listing alone.
        var alone = TestFiles.TempCopy("cmd_test1.prg");
        var expected = Listing.HashLines(alone).Single();

        // a.prg: cmd_test1.prg with its last job's first opcode made 0xFF, which BESTDIS's opcode
        // table lacks, so BESTDIS throws after writing every earlier job (and after reading the
        // description's comments into its static dictionary). The layout check passes it.
        var dir = TestFiles.TempCopy("cmd_test1.prg");
        var bad = File.ReadAllBytes(Path.Combine(dir, "cmd_test1.prg"));
        int jobList = BitConverter.ToInt32(bad, 0x88);
        int numJobs = BitConverter.ToInt32(bad, jobList);
        int entry = jobList + 4 + (numJobs - 1) * 0x44;
        var addr = new byte[4];
        for (int i = 0; i < 4; i++) addr[i] = (byte)(bad[entry + 0x40 + i] ^ 0xF7);
        bad[BitConverter.ToInt32(addr, 0)] = 0xFF ^ 0xF7;
        File.WriteAllBytes(Path.Combine(dir, "a.prg"), bad);

        var errors = new StringWriter();
        var lines = Listing.HashLines(dir, errors).ToList();

        Assert.Equal(2, lines.Count);
        Assert.Equal("error  a.prg\n", lines[0]);
        Assert.StartsWith("a.prg: InvalidOperationException: ", errors.ToString());
        Assert.Equal(expected, lines[1]);
        Assert.Equal(new[] { "a.prg", "cmd_test1.prg" }, Files(dir));
    }

    [Fact]
    public void Listing_hashes_never_writes_into_the_folder_it_reads()
    {
        var dir = TestFiles.TempCopy(UpstreamFive);
        File.WriteAllBytes(Path.Combine(dir, "x.prg"), new byte[] { 1, 2 });
        var before = Files(dir);

        _ = Listing.HashLines(dir).ToList();

        Assert.Equal(before, Files(dir));
    }

    [Fact]
    public void Cli_listing_writes_the_listing_bytes_to_stdout()
    {
        var dir = TestFiles.TempCopy("cmd_ident.grp");
        var file = Path.Combine(dir, "cmd_ident.grp");
        var stdout = new MemoryStream();

        Assert.Equal(0, Program.Run(new[] { "listing", file }, () => stdout));
        Assert.Equal(Listing.Text(file), stdout.ToArray());
    }

    [Fact]
    public void Cli_listing_hashes_writes_the_lines_to_out()
    {
        var dir = TestFiles.TempCopy("base1.prg", "base2.prg");
        File.WriteAllBytes(Path.Combine(dir, "x.prg"), new byte[] { 1, 2 });
        var outFile = Path.Combine(TestFiles.TempCopy(), "hashes.txt");

        var stderr = new StringWriter();
        var old = Console.Error;
        Console.SetError(stderr);
        int code;
        try { code = Program.Run(new[] { "listing-hashes", dir, "--out", outFile }, () => Stream.Null); }
        finally { Console.SetError(old); }

        Assert.Equal(0, code);
        var text = File.ReadAllText(outFile);
        Assert.Equal(string.Concat(Listing.HashLines(dir)), text);
        Assert.EndsWith("  base2.prg\nerror  x.prg\n", text);
        Assert.StartsWith("x.prg: InvalidDataException: truncated", stderr.ToString());
        Assert.Equal(new[] { "base1.prg", "base2.prg", "x.prg" }, Files(dir));
    }

    [Theory]
    [InlineData("listing")]
    [InlineData("listing a.prg b.prg")]
    [InlineData("listing-hashes .")]
    [InlineData("listing-hashes . --out")]
    [InlineData("listing-hashes --out x.txt")]
    public void Cli_usage_errors_exit_2(string args)
        => Assert.Equal(2, Program.Run(args.Split(' '), () => Stream.Null));

    [Fact]
    public void Cli_listing_hashes_refuses_an_out_file_inside_the_folder()
    {
        var dir = TestFiles.TempCopy("base1.prg");
        Assert.Equal(2, Program.Run(new[] { "listing-hashes", dir, "--out", Path.Combine(dir, "h.txt") }, () => Stream.Null));
        Assert.Equal(new[] { "base1.prg" }, Files(dir));
    }

    [Fact]
    public void Fixture_SGBDs_cannot_be_listed_by_BESTDIS()
    {
        // The fixture writer leaves the version info (0x94) at -1, and the uses list (0x7C) at -1
        // when an SGBD uses nothing. BESTDIS's dumpInfo and dumpUses (BESTDIS/Program.cs:527,
        // :501) seek to those offsets without checking for -1 and throw an IOException.
        var dir = TestFiles.TempCopy();
        var fixtures = FixtureEcu();
        foreach (var f in FixtureSgbds)
        {
            var b = File.ReadAllBytes(Path.Combine(fixtures, f));
            Assert.Equal(-1, BitConverter.ToInt32(b, 0x94));
            File.Copy(Path.Combine(fixtures, f), Path.Combine(dir, f));
        }

        var errors = new StringWriter();
        Assert.Equal(new[] { "error  fix_core.prg\n", "error  fix_files.prg\n" }, Listing.HashLines(dir, errors).ToList());
        Assert.StartsWith("fix_core.prg: IOException: ", errors.ToString());

        var stderr = new StringWriter();
        var old = Console.Error;
        Console.SetError(stderr);
        int code;
        var stdout = new MemoryStream();
        try { code = Program.Run(new[] { "listing", Path.Combine(dir, "fix_core.prg") }, () => stdout); }
        finally { Console.SetError(old); }
        Assert.Equal(1, code);
        Assert.Empty(stdout.ToArray());
        Assert.StartsWith("census: fix_core.prg: IOException: ", stderr.ToString());
    }
}
