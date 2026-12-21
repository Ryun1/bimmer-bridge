using System.Text;
using System.Text.Json;

namespace Ediabasd.Tests;

/// <summary>
/// policy/cases/golden/state-files.json: the exact bytes RefusalLatch.Set writes to latch.json and
/// VariantCache.Store writes to variants.json, for inputs chosen to show the file's shape (null
/// ecu, job and concept; frames of 0, 64 and 65 bytes; one variant, two, one replaced) and its
/// escaping (a quote, a backslash, &lt;, &gt;, &amp;, +, an apostrophe, a backtick, control
/// characters, DEL, U+0080, a non-ASCII letter, U+2028, U+FEFF and a character outside the BMP in
/// the names, as they reach the file: the reference does not neutralise a name it latches or
/// stores). The Zig engine, which shares the state folder, is held to the same bytes
/// (ediabasd/src/latch.zig and variants.zig read this file). With BIMMER_WRITE_FIXTURES=1 the
/// test writes the file, otherwise it checks it.
/// </summary>
public sealed class StateFilesTests : IDisposable
{
    const string FileName = "state-files.json";

    const string Comment =
        "The bytes the .NET engine writes to its state files: latch[].text is latch.json as RefusalLatch.Set writes latch[].given, variants[].text is variants.json as VariantCache.Store " +
        "leaves it after variants[].stores (in order, into an empty folder), and variants[].lookups what VariantCache.Lookup then answers. Written and checked by " +
        "reference/engine/ediabasd-net.Tests/StateFilesTests.cs (BIMMER_WRITE_FIXTURES=1 writes the file); the Zig engine's latch.zig and variants.zig tests compare their own writes with each text.";

    readonly string _dir = Directory.CreateTempSubdirectory("ediabasd-state-files-").FullName;
    int _folders;

    public void Dispose() => Directory.Delete(_dir, recursive: true);

    static readonly JsonSerializerOptions Json = new()
    {
        PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
        WriteIndented = true,
    };

    sealed record LatchCase(string Name, LatchInfo Given, string Text);

    sealed record Store(string Group, string Sha256, string Variant);

    sealed record Lookup(string Group, string Sha256, string? Variant);

    sealed record VariantCase(string Name, Store[] Stores, string Text, Lookup[] Lookups);

    sealed record Golden(string Comment, LatchCase[] Latch, VariantCase[] Variants);

    /// A quote, a backslash, the HTML-sensitive characters, a control character, DEL, a non-ASCII
    /// letter and a character outside the BMP.
    static readonly string Escaped = "q\"b\\l<g>a&p+c" + (char)1 + "d" + (char)0x7F + "n" + (char)0xE4 + "s" + char.ConvertFromUtf32(0x1F600) + "e";

    /// The rest the default encoder escapes, and the short forms.
    static readonly string Escaped2 = "a'b`c\nd\te\bf\fg\rh" + (char)0x80 + "i" + (char)0x2028 + "j" + (char)0xFEFF + "k" + (char)0 + "l";

    const string At = "2026-11-30T21:05:09Z";

    /// A frame of n bytes as KlineTransport.ReadRefusal writes it: its first 64 bytes as spaced hex.
    static string Frame(int n) => string.Join(" ", Enumerable.Range(0, Math.Min(n, 64)).Select(i => ((byte)(0x80 + i)).ToString("X2")));

    static IEnumerable<(string Name, LatchInfo Info)> LatchInputs() =>
    [
        ("RefusalLatchTests.Info()", RefusalLatchTests.Info()),
        ("job-cases.json: refused: a frame the gate refuses fails the job and latches", new LatchInfo("2026-12-01T12:00:00Z", "FIX_JOB", "STATUS_VERBOTEN", "send", "service", "010F", "83 12 F1 14 FF FF 98", 7)),
        ("a concept refusal: ecu, job and concept null, no frame", new LatchInfo(At, null, null, "concept", "ds2", null, "", 0)),
        ("a break: ecu and job null", new LatchInfo(At, null, null, "break", "no_concept", null, "", 0)),
        ("a send of a frame of 0 bytes, with a concept", new LatchInfo(At, "NVE_65", "FS_LESEN", "send", "malformed", "0100", "", 0)),
        ("a send of a frame of 64 bytes", new LatchInfo(At, "NVE_65", "FS_LESEN", "send", "service", "010F", Frame(64), 64)),
        ("a send of a frame of 65 bytes", new LatchInfo(At, "NVE_65", "FS_LESEN", "send", "service", "010F", Frame(65), 65)),
        ("names with characters the encoder escapes", new LatchInfo(At, Escaped, Escaped2, "send", "service", "ABCDE", "83", 1)),
        ("LatchInfo.Unreadable", LatchInfo.Unreadable),
    ];

    static IEnumerable<(string Name, Store[] Stores, Lookup[] Asks)> VariantInputs() =>
    [
        ("one variant", [new("d_motor", "AA", "N62_TUE2")],
            [new("D_MOTOR", "aa", null), new("d_motor", "AA", null), new("D_MOTOR", "bb", null)]),
        ("two variants", [new("d_motor", "AA", "N62_TUE2"), new("cmd_ident", "0123ABCDEF", "cmd_test1")],
            [new("D_MOTOR", "aa", null), new("CMD_IDENT", "0123abcdef", null)]),
        ("one of two replaced, keeping its place", [new("D_MOTOR", "aa", "OLD_VARIANT"), new("cmd_ident", "0123ABCDEF", "cmd_test1"), new("d_motor", "AA", "N62_TUE2")],
            [new("D_MOTOR", "aa", null), new("CMD_IDENT", "0123abcdef", null)]),
        ("names with characters the encoder escapes", [new("d_" + Escaped, "Ab", Escaped2), new("plain", "ff", "V")],
            [new("d_" + Escaped, "AB", null), new("PLAIN", "FF", null)]),
    ];

    string NewFolder() => Path.Combine(_dir, (++_folders).ToString(System.Globalization.CultureInfo.InvariantCulture));

    string Build()
    {
        var latch = new List<LatchCase>();
        foreach (var (name, info) in LatchInputs())
        {
            var path = Path.Combine(NewFolder(), "latch.json");
            new RefusalLatch(path).Set(info);
            var text = File.ReadAllText(path, new UTF8Encoding(false, true));
            // Read back by the reference itself.
            Assert.Equal(info, new RefusalLatch(path).Current);
            latch.Add(new LatchCase(name, info, text));
        }

        var variants = new List<VariantCase>();
        foreach (var (name, stores, asks) in VariantInputs())
        {
            var path = Path.Combine(NewFolder(), "variants.json");
            foreach (var s in stores) new VariantCache(path).Store(s.Group, s.Sha256, s.Variant);
            var text = File.ReadAllText(path, new UTF8Encoding(false, true));
            var cache = new VariantCache(path);
            var lookups = asks.Select(a => a with { Variant = cache.Lookup(a.Group, a.Sha256) }).ToArray();
            Assert.All(lookups.Where(l => l.Sha256 != "bb"), l => Assert.NotNull(l.Variant));
            variants.Add(new VariantCase(name, stores, text, lookups));
        }

        return JsonSerializer.Serialize(new Golden(Comment, latch.ToArray(), variants.ToArray()), Json) + "\n";
    }

    [Fact]
    public void Fixture_is_what_the_reference_writes()
    {
        var text = Build();
        // Written again into new folders: the same bytes (no path, time or random name in them).
        Assert.Equal(text, Build());
        Assert.DoesNotContain(_dir, text);

        if (Environment.GetEnvironmentVariable("BIMMER_WRITE_FIXTURES") == "1")
        {
            File.WriteAllText(GoldenPath(), text, new UTF8Encoding(false));
            return;
        }

        Assert.Equal(File.ReadAllText(GoldenPath()), text);
    }

    /// policy/cases/golden/state-files.json above the test's folder (the file need not exist yet).
    static string GoldenPath()
    {
        for (var dir = new DirectoryInfo(AppContext.BaseDirectory); dir != null; dir = dir.Parent)
        {
            var golden = Path.Combine(dir.FullName, "policy", "cases", "golden");
            if (Directory.Exists(golden)) return Path.Combine(golden, FileName);
        }

        throw new DirectoryNotFoundException("policy/cases/golden not found above " + AppContext.BaseDirectory);
    }
}
