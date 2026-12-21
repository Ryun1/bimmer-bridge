using System.Text.Json;
using System.Text.Json.Nodes;
using EdiabasAgent.Core;

namespace EdiabasAgent.Tests;

public class JobPolicyTests
{
    /// <summary>The repo's policy/ folder, found by walking up from the test binaries.</summary>
    internal static string PolicyDir()
    {
        for (var dir = new DirectoryInfo(AppContext.BaseDirectory); dir is not null; dir = dir.Parent)
        {
            var candidate = Path.Combine(dir.FullName, "policy", "cases", "policy-cases.json");
            if (File.Exists(candidate))
            {
                return Path.Combine(dir.FullName, "policy");
            }
        }

        throw new InvalidOperationException("policy/cases/policy-cases.json not found above the test directory");
    }

    public static TheoryData<int, string> Cases()
    {
        using var doc = JsonDocument.Parse(File.ReadAllText(Path.Combine(PolicyDir(), "cases", "policy-cases.json")));
        var data = new TheoryData<int, string>();
        var i = 0;
        foreach (var c in doc.RootElement.GetProperty("cases").EnumerateArray())
        {
            // Index plus a readable label; the case itself is re-read in the test.
            data.Add(i++, c.GetProperty("ecu").GetString() + " " + c.GetProperty("job").GetString());
        }

        return data;
    }

    [Theory]
    [MemberData(nameof(Cases))]
    public void Fixture(int index, string label)
    {
        using var doc = JsonDocument.Parse(File.ReadAllText(Path.Combine(PolicyDir(), "cases", "policy-cases.json")));
        var c = doc.RootElement.GetProperty("cases")[index];
        string? Opt(string name) => c.TryGetProperty(name, out var v) ? v.GetString() : null;

        var verdict = JobPolicy.Embedded.Evaluate(c.GetProperty("ecu").GetString(), c.GetProperty("job").GetString(), Opt("args"), Opt("results"));

        Assert.True(c.GetProperty("allowed").GetBoolean() == verdict.Allowed, $"{label}: allowed");
        Assert.Equal(c.GetProperty("rule").GetString(), verdict.Rule);
        Assert.Equal(c.GetProperty("screen").GetBoolean(), verdict.Screen);
    }

    public static TheoryData<int, string> ParseCases()
    {
        using var doc = JsonDocument.Parse(File.ReadAllText(Path.Combine(PolicyDir(), "cases", "policy-parse-cases.json")));
        var data = new TheoryData<int, string>();
        var i = 0;
        foreach (var c in doc.RootElement.GetProperty("cases").EnumerateArray())
        {
            data.Add(i++, c.GetProperty("name").GetString()!);
        }

        return data;
    }

    /// <summary>policy/cases/policy-parse-cases.json: the Mac's parser runs the same cases, so both
    /// sides accept and refuse exactly the same policy texts.</summary>
    [Theory]
    [MemberData(nameof(ParseCases))]
    public void ParseFixture(int index, string name)
    {
        using var doc = JsonDocument.Parse(File.ReadAllText(Path.Combine(PolicyDir(), "cases", "policy-parse-cases.json")));
        var c = doc.RootElement.GetProperty("cases")[index];

        var p = JobPolicy.Parse(c.GetProperty("text").GetString()!);

        Assert.True(c.GetProperty("valid").GetBoolean() == p.Loaded, $"{name}: {p.LoadError ?? "loaded"}");
    }

    [Fact]
    public void ParseFixture_HasBothKinds()
    {
        using var doc = JsonDocument.Parse(File.ReadAllText(Path.Combine(PolicyDir(), "cases", "policy-parse-cases.json")));
        var valid = doc.RootElement.GetProperty("cases").EnumerateArray().Select(c => c.GetProperty("valid").GetBoolean()).ToList();
        Assert.Contains(true, valid);
        Assert.True(valid.Count(v => !v) > 30);
    }

    [Fact]
    public void Fixture_IsNotEmpty()
    {
        Assert.True(Cases().Count > 50);
    }

    [Fact]
    public void Embedded_IsTheRepoFile()
    {
        using var stream = typeof(JobPolicy).Assembly.GetManifestResourceStream(JobPolicy.ResourceName)!;
        using var ms = new MemoryStream();
        stream.CopyTo(ms);
        Assert.Equal(File.ReadAllBytes(Path.Combine(PolicyDir(), "policy.json")), ms.ToArray());
    }

    [Fact]
    public void Embedded_Sha256_MatchesFileBytes()
    {
        var expected = Convert.ToHexStringLower(System.Security.Cryptography.SHA256.HashData(File.ReadAllBytes(Path.Combine(PolicyDir(), "policy.json"))));
        Assert.Equal(expected, JobPolicy.Embedded.Sha256);
    }

    [Fact]
    public void ParsedFromText_HasNoSha256()
    {
        Assert.Null(JobPolicy.Parse("{}").Sha256);
    }

    [Fact]
    public void Embedded_Loads()
    {
        Assert.True(JobPolicy.Embedded.Loaded, JobPolicy.Embedded.LoadError);
        Assert.Equal(8, JobPolicy.Embedded.Version);
        Assert.StartsWith("2026-12-12: ", JobPolicy.Embedded.Revision);
        Assert.Contains("lösch", JobPolicy.Embedded.ScreenTerms);
        Assert.Equal(["beschreibung", "umsetzer"], JobPolicy.Embedded.ScreenIgnore);
    }

    [Fact]
    public void AllowedVerdict_CarriesUpperCasedNames()
    {
        var v = JobPolicy.Embedded.Evaluate("nve_65", "fs_lesen");
        Assert.Equal("NVE_65", v.Ecu);
        Assert.Equal("FS_LESEN", v.Job);
    }

    [Fact]
    public void ShapeFailure_HasNoNames()
    {
        var v = JobPolicy.Embedded.Evaluate("NVE_65", "FS_LESEN\n");
        Assert.Null(v.Ecu);
        Assert.Null(v.Job);
    }

    [Fact]
    public void Null_IsShapeFailure()
    {
        Assert.Equal("shape.ecu", JobPolicy.Embedded.Evaluate(null, "IDENT").Rule);
        Assert.Equal("shape.job", JobPolicy.Embedded.Evaluate("NVE_65", null).Rule);
    }

    [Fact]
    public void TrailingNewline_NeverPassesAPattern()
    {
        // The STATUS_ pattern alone, not just the name shape, must refuse a trailing newline.
        var policy = JobPolicy.Parse(Mutate(n => n["namePattern"] = "^[\\s\\S]{1,80}$"));
        Assert.True(policy.Loaded, policy.LoadError);
        Assert.Equal("default_deny", policy.Evaluate("NVE_65", "STATUS_X\n").Rule);
        Assert.Equal("shape.ecu", JobPolicy.Embedded.Evaluate("NVE_65\n", "IDENT").Rule);
        Assert.Equal("shape.ecu", JobPolicy.Embedded.Evaluate("TMODE\n", "INFO").Rule);
    }

    // ---- fail closed ----

    public static TheoryData<string> BrokenPolicies() =>
    [
        "",
        "not json",
        "[]",
        "{}",
        "{ \"version\": 1 }",
        "null",
        Mutate(n => n["version"] = "1"),
        Mutate(n => n["version"] = 0),
        Mutate(n => n["namePattern"] = "("),
        Mutate(n => n["namePattern"] = ""),
        Mutate(n => n["maxArgLength"] = -1),
        Mutate(n => n["extra"] = 1),
        Mutate(n => n["deny"]!["patterns"] = new JsonArray("X")),
        Mutate(n => n["deny"]!.AsObject().Remove("tokens")),
        Mutate(n => n["deny"]!.AsObject().Remove("ecuJobs")),
        Mutate(n => n["deny"]!["ecuJobs"] = new JsonArray()),
        Mutate(n => n["deny"]!["ecuJobs"] = new JsonObject { ["ACSM60"] = "STATUS_ROC" }),
        Mutate(n => n["deny"]!["ecuJobs"] = new JsonObject { ["ACSM60"] = new JsonArray("status_roc") }),
        Mutate(n => n["deny"]!["substrings"] = new JsonArray("SCHREIB", 5)),
        Mutate(n => n["deny"]!["substrings"] = new JsonArray("SCHREIB", "")),
        Mutate(n => n["allow"]!["patterns"] = new JsonArray("[")),
        Mutate(n => n["allow"]!["restrictedEcus"] = new JsonArray()),
        Mutate(n => n["descriptionScreen"]!["terms"] = new JsonArray()),
        Mutate(n => n.Remove("descriptionScreen")),
        Mutate(n => n["descriptionScreen"]!.AsObject().Remove("ignore")),
        Mutate(n => n["descriptionScreen"]!["ignore"] = new JsonArray("beschreibung", "Umsetzer")),
        Mutate(n => n["descriptionScreen"]!["ignore"] = new JsonArray("umsetzer", "umsetzer")),
        Mutate(n => n["descriptionScreen"]!["ignore"] = new JsonArray("umsetzer", "")),
        Mutate(n => n["descriptionScreen"]!["ignore"] = "umsetzer"),
        Text().Replace("\"version\": 8,", "\"version\": 8, \"version\": 9,", StringComparison.Ordinal),
        Text().Replace("\"version\": 8,", "// comment\n\"version\": 8,", StringComparison.Ordinal),
    ];

    [Theory]
    [MemberData(nameof(BrokenPolicies))]
    public void BrokenPolicy_RefusesEverything(string json)
    {
        var policy = JobPolicy.Parse(json);
        Assert.False(policy.Loaded);
        Assert.NotNull(policy.LoadError);
        Assert.Null(policy.Version);
        Assert.Empty(policy.ScreenTerms);
        Assert.Empty(policy.ScreenIgnore);

        foreach (var (ecu, job) in new[] { ("NVE_65", "IDENT"), ("TMODE", "INFO"), ("NVE_65", "STATUS_X"), ("NVE_65", "_JOBS") })
        {
            var v = policy.Evaluate(ecu, job);
            Assert.False(v.Allowed);
            Assert.Equal(JobPolicy.RuleUnavailable, v.Rule);
        }
    }

    /// <summary>A lone surrogate, written raw in the text or as a JSON escape, is a refusal
    /// like any other bad policy: Parse never throws. (A fact, not a theory: test data
    /// serialisation would turn a lone surrogate into U+FFFD.)</summary>
    [Fact]
    public void LoneSurrogate_IsARefusal()
    {
        (string Entry, string Replacement)[] cases =
        [
            ("\"IDENT\"", "\"ID" + (char)0xD800 + "\""),
            ("\"LOESCH\"", "\"" + (char)0xDC00 + "\""),
            ("\"IDENT\"", "\"ID\\ud800\""),
            ("\"start\"", "\"st\\udfffart\""),
            ("\"TMODE\"", "\"\\ud800\""),
        ];

        var text = Text();
        foreach (var (entry, replacement) in cases)
        {
            Assert.Contains(entry, text);
            var policy = JobPolicy.Parse(text.Replace(entry, replacement, StringComparison.Ordinal));
            Assert.False(policy.Loaded, replacement);
            Assert.NotNull(policy.LoadError);
            Assert.Equal(JobPolicy.RuleUnavailable, policy.Evaluate("NVE_65", "IDENT").Rule);
        }
    }

    [Fact]
    public void RepoPolicy_Parses()
    {
        Assert.True(JobPolicy.Parse(Text()).Loaded);
    }

    [Fact]
    public void ByteArgs_DecoderTakesUpTo400Characters()
    {
        var p = JobPolicy.Embedded;
        Assert.Equal("allow.ecu", p.Evaluate("FA", "FA_STREAM2STRUCT", new string('A', 400)).Rule);
        Assert.Equal("allow.ecu", p.Evaluate("FA", "FA_STREAM2STRUCT", new string('\u00ff', 400)).Rule);
        Assert.Equal("allow.ecu", p.Evaluate("FA", "FA_STREAM2STRUCT", "").Rule);
        Assert.Equal("shape.args", p.Evaluate("FA", "FA_STREAM2STRUCT", new string('A', 401)).Rule);
    }

    /// <summary>The byte rule's characters are exactly what policy/cases/win1252-cases.json (written
    /// from .NET's Windows-1252) decodes bytes 0x01-0xFF to; the Mac and the Zig engine check
    /// the same file.</summary>
    [Fact]
    public void ByteArgs_AcceptExactlyTheNonZeroWin1252Bytes()
    {
        using var doc = JsonDocument.Parse(File.ReadAllText(Path.Combine(PolicyDir(), "cases", "win1252-cases.json")));
        var decoded = new HashSet<int>();
        foreach (var b in doc.RootElement.GetProperty("bytes").EnumerateArray())
        {
            if (b.GetProperty("byte").GetString() != "00")
            {
                decoded.Add(Convert.ToInt32(b.GetProperty("cp").GetString(), 16));
            }
        }

        Assert.Equal(255, decoded.Count);
        var wrong = new List<string>();
        for (var u = 0; u <= 0xFFFF; u++)
        {
            var v = JobPolicy.Embedded.Evaluate("FA", "FA_STREAM2STRUCT", ((char)u).ToString());
            if (v.Allowed != decoded.Contains(u))
            {
                wrong.Add(u.ToString("x4"));
            }
        }

        Assert.Empty(wrong);
        Assert.Equal("shape.args", JobPolicy.Embedded.Evaluate("FA", "FA_STREAM2STRUCT", "\U0001F600").Rule);
    }

    [Fact]
    public void ByteArgs_NoOtherJobOrResultFilter()
    {
        var p = JobPolicy.Embedded;
        Assert.Equal("shape.args", p.Evaluate("FA", "INFO", new string('A', 201)).Rule);
        Assert.Equal("shape.results", p.Evaluate("FA", "FA_STREAM2STRUCT", null, new string('A', 201)).Rule);
        Assert.Equal("shape.results", p.Evaluate("FA", "FA_STREAM2STRUCT", null, "\u00e4").Rule);
        Assert.Equal("shape.args", p.Evaluate("CAS", "C_FA_LESEN", "\u20ac").Rule);
    }

    [Fact]
    public void ByteArgs_JobOutsideTheRestrictedList_DoesNotLoad()
    {
        var policy = JobPolicy.Parse(Mutate(n => n["allow"]!["byteArgs"]!["FA"]!["FA_STREAM_FOR_ECU"] = 400));
        Assert.False(policy.Loaded);
        Assert.Contains("FA_STREAM_FOR_ECU", policy.LoadError);
    }

    [Fact]
    public void Version7File_WithoutByteArgs_Loads()
    {
        var policy = JobPolicy.Parse(Mutate(n =>
        {
            n["version"] = 7;
            n["allow"]!.AsObject().Remove("byteArgs");
        }));
        Assert.True(policy.Loaded, policy.LoadError);
        Assert.Equal(7, policy.Version);
        Assert.Equal("allow.ecu", policy.Evaluate("FA", "FA_STREAM2STRUCT", "1;A").Rule);
        Assert.Equal("shape.args", policy.Evaluate("FA", "FA_STREAM2STRUCT", "\u00ff").Rule);
    }

    private static string Text() => File.ReadAllText(Path.Combine(PolicyDir(), "policy.json"));

    private static string Mutate(Action<JsonObject> change)
    {
        var node = JsonNode.Parse(Text())!.AsObject();
        change(node);
        return node.ToJsonString();
    }
}
