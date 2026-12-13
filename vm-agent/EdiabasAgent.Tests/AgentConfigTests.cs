using EdiabasAgent.Core;

namespace EdiabasAgent.Tests;

public class AgentConfigTests
{
    private static AgentConfig LoadOk(string json)
    {
        var result = AgentConfig.Parse(json);
        Assert.True(result.Ok, string.Join("; ", result.Errors));
        Assert.NotNull(result.Config);
        return result.Config!;
    }

    private static IReadOnlyList<string> LoadErrors(string json)
    {
        var result = AgentConfig.Parse(json);
        Assert.False(result.Ok);
        Assert.Null(result.Config);
        Assert.NotEmpty(result.Errors);
        return result.Errors;
    }

    [Fact]
    public void EmptyObject_TakesAllDefaults()
    {
        var c = LoadOk("{}");
        Assert.Equal("auto", c.BindAddress);
        Assert.Equal(8765, c.Port);
        Assert.Equal(@"C:\ProgramData\EdiabasBridge\token.txt", c.TokenFile);
        Assert.Equal(@"C:\EDIABAS\BIN\api32.dll", c.EdiabasDll);
        Assert.Equal(@"C:\ProgramData\EdiabasBridge\logs", c.LogDirectory);
        Assert.Equal(new[] { @"C:\EDIABAS\TRACE", @"C:\NCSEXPER\WORK" }, c.LogRoots);
        Assert.Equal(new[] { "INPALOAD", "TOOL32", "NCSEXPER", "WINKFPT", "BMW Coding Tool", "WINKFP", "ISTAGUI" }, c.ConflictProcesses);
    }

    [Fact]
    public void Defaults_ConflictProcesses_IncludeWinkfpAndIsta()
    {
        var c = LoadOk("{}");
        Assert.Equal(
            new[] { "INPALOAD", "TOOL32", "NCSEXPER", "WINKFPT", "BMW Coding Tool", "WINKFP", "ISTAGUI" },
            c.ConflictProcesses);
    }

    [Fact]
    public void Defaults_AreValid()
    {
        Assert.Empty(new AgentConfig().Validate());
    }

    [Fact]
    public void PlanExample_Loads()
    {
        const string json = """
        {
          "bindAddress": "auto",
          "port": 8765,
          "tokenFile": "C:\\ProgramData\\EdiabasBridge\\token.txt",
          "ediabasDll": "C:\\EDIABAS\\BIN\\api32.dll",
          "logRoots": ["C:\\EDIABAS\\TRACE", "C:\\NCSEXPER\\WORK"],
          "conflictProcesses": ["INPALOAD", "TOOL32", "NCSEXPER", "WINKFPT", "BMW Coding Tool"]
        }
        """;
        var r = AgentConfig.Parse(json);
        Assert.True(r.Ok, string.Join("; ", r.Errors));
        Assert.Empty(r.Warnings);
        Assert.Equal(8765, r.Config!.Port);
    }

    [Fact]
    public void PartialConfig_MissingFieldsTakeDefaults()
    {
        var c = LoadOk("""{ "port": 9000, "logRoots": ["D:\\x"] }""");
        Assert.Equal(9000, c.Port);
        Assert.Equal(new[] { @"D:\x" }, c.LogRoots);
        Assert.Equal("auto", c.BindAddress);
    }

    [Fact]
    public void CommentsAndTrailingCommas_Tolerated()
    {
        const string json = """
        {
          // line comment
          "port": 8766, /* block comment */
          "conflictProcesses": ["A", "B",],
        }
        """;
        var c = LoadOk(json);
        Assert.Equal(8766, c.Port);
        Assert.Equal(new[] { "A", "B" }, c.ConflictProcesses);
    }

    [Fact]
    public void UnknownProperties_Ignored()
    {
        var c = LoadOk("""{ "somethingNew": { "deep": [1,2,3] }, "port": 8765 }""");
        Assert.Equal(8765, c.Port);
    }

    // A typo in a key is otherwise silent: "logRoot" would leave the default roots in place.
    [Fact]
    public void UnknownTopLevelKey_IsAWarning_LoadStillSucceeds()
    {
        var r = AgentConfig.Parse("""{ "logRoot": ["D:\\x"], "port": 8765, /* note */ }""");
        Assert.True(r.Ok);
        Assert.Equal(new[] { @"C:\EDIABAS\TRACE", @"C:\NCSEXPER\WORK" }, r.Config!.LogRoots);
        var w = Assert.Single(r.Warnings);
        Assert.Contains("\"logRoot\"", w);
        Assert.Contains("ignored", w);
        Assert.Equal(r.Warnings, r.Config.Warnings);
    }

    // install.ps1 and update.ps1 record the conflict defaults they offered; the agent ignores it.
    [Fact]
    public void ConflictDefaultsOfferedKey_LoadsWithoutErrorsOrWarnings_ConflictProcessesAsWritten()
    {
        var r = AgentConfig.Parse("""
            {
              "conflictProcesses": ["INPALOAD", "TOOL32"],
              "conflictDefaultsOffered": ["INPALOAD", "TOOL32", "NCSEXPER", "WINKFPT", "BMW Coding Tool", "WINKFP", "ISTAGUI"]
            }
            """);
        Assert.True(r.Ok, string.Join("; ", r.Errors));
        Assert.Empty(r.Warnings);
        Assert.Equal(new[] { "INPALOAD", "TOOL32" }, r.Config!.ConflictProcesses);
    }

    [Fact]
    public void KnownKeys_AnyCase_NoWarnings()
    {
        var r = AgentConfig.Parse("""{ "Port": 8765, "conflictprocesses": ["INPALOAD"], "EDIABASDLL": "C:\\EDIABAS\\BIN\\api32.dll" }""");
        Assert.True(r.Ok);
        Assert.Empty(r.Warnings);
    }

    [Theory]
    [InlineData("""[ { "ecu": "NVE_65", "job": "STATUS_BORDNETZSPANNUNG" } ]""")]
    [InlineData("[]")]
    [InlineData("null")]
    [InlineData("\"nonsense\"")]
    public void Config_VoltageSourcesKey_IsWarningNotError(string value)
    {
        var r = AgentConfig.Parse($$"""{ "voltageSources": {{value}} }""");
        Assert.True(r.Ok);
        Assert.Equal(["voltageSources is no longer used; set it on the Mac"], r.Warnings);
    }

    [Fact]
    public void Defaults_NoWarnings()
    {
        Assert.Empty(AgentConfig.Parse("{}").Warnings);
        Assert.Empty(new AgentConfig().Warnings);
    }

    [Fact]
    public void LogRootThePathRulesRefuse_IsAWarning()
    {
        var r = AgentConfig.Parse("""{ "logRoots": ["C:/EDIABAS/TRACE", "C:\\NCSEXPER\\WORK\\", "C:\\"] }""");
        Assert.True(r.Ok);
        Assert.Equal(2, r.Warnings.Count);
        Assert.Contains("logRoots[0]", r.Warnings[0]);
        Assert.Contains("C:/EDIABAS/TRACE", r.Warnings[0]);
        Assert.Contains(PathRules.ForwardSlash, r.Warnings[0]);
        Assert.Contains("logRoots[2]", r.Warnings[1]);
    }

    [Fact]
    public void ConfigThatFails_HasNoWarnings()
    {
        var r = AgentConfig.Parse("""{ "port": 0, "reviewJobs": [] }""");
        Assert.False(r.Ok);
        Assert.Empty(r.Warnings);
    }

    [Fact]
    public void Utf8Bom_Tolerated()
    {
        var c = LoadOk("\uFEFF{ \"port\": 8770 }");
        Assert.Equal(8770, c.Port);
    }

    [Theory]
    [InlineData(0)]
    [InlineData(-1)]
    [InlineData(65536)]
    [InlineData(100000)]
    public void Port_OutOfRange_Rejected(int port)
    {
        var errors = LoadErrors($$"""{ "port": {{port}} }""");
        Assert.Contains(errors, e => e.Contains("port", StringComparison.OrdinalIgnoreCase));
    }

    [Theory]
    [InlineData(1)]
    [InlineData(65535)]
    public void Port_Boundaries_Accepted(int port)
    {
        Assert.Equal(port, LoadOk($$"""{ "port": {{port}} }""").Port);
    }

    [Theory]
    [InlineData("0.0.0.0")]
    [InlineData("*")]
    [InlineData("+")]
    [InlineData("::")]
    [InlineData("[::]")]
    [InlineData("")]
    [InlineData("   ")]
    [InlineData("localhost")]
    [InlineData("vm.local")]
    [InlineData("example.com")]
    [InlineData("::1")]
    [InlineData("fe80::1")]
    [InlineData("0")]
    [InlineData("1")]
    [InlineData("127.1")]
    [InlineData("0x7f.0.0.1")]
    [InlineData("192.168.64.300")]
    [InlineData("192.168.064.3")]
    [InlineData("192.168.64.3:8765")]
    [InlineData("http://192.168.64.3")]
    [InlineData(" 192.168.64.3")]
    [InlineData("192.168.64.3 ")]
    [InlineData("0.1.2.3")]
    [InlineData("255.255.255.255")]
    [InlineData("224.0.0.1")]
    [InlineData("AUTO ")]
    public void BindAddress_Forbidden_Rejected(string value)
    {
        var json = "{ \"bindAddress\": " + System.Text.Json.JsonSerializer.Serialize(value) + " }";
        var errors = LoadErrors(json);
        Assert.Contains(errors, e => e.Contains("bindAddress", StringComparison.Ordinal));
    }

    [Fact]
    public void BindAddress_Null_Rejected()
    {
        var errors = LoadErrors("""{ "bindAddress": null }""");
        Assert.Contains(errors, e => e.Contains("bindAddress", StringComparison.Ordinal));
    }

    [Theory]
    [InlineData("auto")]
    [InlineData("Auto")]
    [InlineData("192.168.64.3")]
    [InlineData("10.0.0.1")]
    [InlineData("127.0.0.1")]
    public void BindAddress_Allowed(string value)
    {
        var c = LoadOk("{ \"bindAddress\": \"" + value + "\" }");
        Assert.Equal(value, c.BindAddress);
    }

    [Fact]
    public void IsAutoBind_RecognisesAuto()
    {
        Assert.True(new AgentConfig { BindAddress = "AUTO" }.IsAutoBind);
        Assert.False(new AgentConfig { BindAddress = "10.0.0.1" }.IsAutoBind);
    }

    [Fact]
    public void MultipleErrors_ReportedTogether()
    {
        var errors = LoadErrors("""{ "port": 0, "bindAddress": "0.0.0.0", "tokenFile": "" }""");
        Assert.True(errors.Count >= 3, string.Join("; ", errors));
        Assert.Contains(errors, e => e.Contains("port", StringComparison.Ordinal));
        Assert.Contains(errors, e => e.Contains("bindAddress", StringComparison.Ordinal));
        Assert.Contains(errors, e => e.Contains("tokenFile", StringComparison.Ordinal));
    }

    [Theory]
    [InlineData("tokenFile")]
    [InlineData("ediabasDll")]
    [InlineData("logDirectory")]
    public void RequiredPaths_MustNotBeEmpty(string field)
    {
        var errors = LoadErrors($$"""{ "{{field}}": "" }""");
        Assert.Contains(errors, e => e.Contains(field, StringComparison.Ordinal));
    }

    [Theory]
    [InlineData("logRoots")]
    [InlineData("conflictProcesses")]
    [InlineData("tokenFile")]
    public void NullValues_Rejected(string field)
    {
        var errors = LoadErrors($$"""{ "{{field}}": null }""");
        Assert.Contains(errors, e => e.Contains(field, StringComparison.Ordinal));
    }

    [Fact]
    public void ConflictProcesses_EmptyEntry_Rejected()
    {
        var errors = LoadErrors("""{ "conflictProcesses": ["INPALOAD", " "] }""");
        Assert.Contains(errors, e => e.Contains("conflictProcesses", StringComparison.Ordinal));
    }

    [Theory]
    [InlineData("not json")]
    [InlineData("[]")]
    [InlineData("{ \"port\": \"abc\" }")]
    [InlineData("")]
    [InlineData("null")]
    public void MalformedJson_ReportedAsError(string json)
    {
        LoadErrors(json);
    }

    [Fact]
    public void Load_MissingFile_ReportedAsError()
    {
        var result = AgentConfig.Load(Path.Combine(Path.GetTempPath(), Guid.NewGuid().ToString("N"), "config.json"));
        Assert.False(result.Ok);
        Assert.Contains(result.Errors, e => e.Contains("config", StringComparison.OrdinalIgnoreCase));
    }

    [Fact]
    public void Load_File_Works()
    {
        var path = Path.Combine(Path.GetTempPath(), Guid.NewGuid().ToString("N") + ".json");
        File.WriteAllText(path, "{ \"port\": 8799 }");
        try
        {
            var result = AgentConfig.Load(path);
            Assert.True(result.Ok);
            Assert.Equal(8799, result.Config!.Port);
        }
        finally
        {
            File.Delete(path);
        }
    }

    [Theory]
    [InlineData("ecuPath", "\"C:\\\\EDIABAS\\\\ECU\"")]
    [InlineData("reviewedJobs", "[]")]
    [InlineData("jobTimeoutSeconds", "30")]
    [InlineData("maxJobTimeoutSeconds", "60")]
    [InlineData("ediabasIdleReleaseSeconds", "20")]
    [InlineData("telegramCheck", "\"enforce\"")]
    [InlineData("ediabasInterface", "\"GATE:OBD\"")]
    [InlineData("requireGate", "true")]
    // Values 0.15.0 refused as config errors: still one warning, and the agent starts.
    [InlineData("ecuPath", "\"\"")]
    [InlineData("reviewedJobs", "null")]
    [InlineData("jobTimeoutSeconds", "0")]
    [InlineData("maxJobTimeoutSeconds", "61")]
    [InlineData("ediabasIdleReleaseSeconds", "4")]
    [InlineData("telegramCheck", "\"sometimes\"")]
    [InlineData("ediabasInterface", "\"GATE OBD\"")]
    [InlineData("requireGate", "\"yes\"")]
    public void A_key_of_the_removed_EDIABAS_path_is_one_warning_and_the_agent_starts(string key, string value)
    {
        var r = AgentConfig.Parse($"{{ \"port\": 8765, \"{key}\": {value} }}");
        Assert.True(r.Ok);
        Assert.Equal(8765, r.Config!.Port);
        var w = Assert.Single(r.Warnings);
        Assert.Contains(key, w);
        Assert.Contains("no longer used", w);
        Assert.DoesNotContain("a typo?", w);          // not the unknown-key wording
    }

    // A config.json of 0.15.0: what install.ps1 wrote (ConvertTo-Json of its ordered table), plus
    // the four EDIABAS keys an owner added by hand (docs/install.md, the telegram check and the gate).
    [Fact]
    public void A_whole_config_of_0_15_0_loads_with_one_warning_per_EDIABAS_key()
    {
        const string json = """
        {
            "bindAddress":  "auto",
            "port":  8765,
            "tokenFile":  "C:\\ProgramData\\EdiabasBridge\\token.txt",
            "logDirectory":  "C:\\ProgramData\\EdiabasBridge\\logs",
            "ediabasDll":  "C:\\EDIABAS\\BIN\\api32.dll",
            "ecuPath":  "C:\\EDIABAS\\ECU",
            "logRoots":  [
                             "C:\\EDIABAS\\TRACE",
                             "C:\\NCSEXPER\\WORK"
                         ],
            "conflictProcesses":  [
                                      "INPALOAD",
                                      "TOOL32",
                                      "NCSEXPER",
                                      "WINKFPT",
                                      "BMW Coding Tool",
                                      "WINKFP",
                                      "ISTAGUI"
                                  ],
            "conflictDefaultsOffered":  [
                                            "INPALOAD",
                                            "TOOL32",
                                            "NCSEXPER",
                                            "WINKFPT",
                                            "BMW Coding Tool",
                                            "WINKFP",
                                            "ISTAGUI"
                                        ],
            "reviewedJobs":  [
                                 "NVE_65:STATUS_B@7b69322a754f"
                             ],
            "jobTimeoutSeconds":  30,
            "maxJobTimeoutSeconds":  60,
            "ediabasIdleReleaseSeconds":  20,
            "telegramCheck":  "enforce",
            "ediabasInterface":  "GATE:OBD",
            "requireGate":  true
        }
        """;
        var r = AgentConfig.Parse(json);
        Assert.True(r.Ok, string.Join("; ", r.Errors));
        Assert.Equal(8, r.Warnings.Count);
        Assert.All(r.Warnings, w => Assert.Contains("is no longer used: this agent has no EDIABAS path", w));
        Assert.Equal(AgentConfig.RemovedEdiabasKeys.Order(StringComparer.Ordinal),
            r.Warnings.Select(w => w.Split(' ')[1]).Order(StringComparer.Ordinal));
        Assert.Equal(8765, r.Config!.Port);
    }
}
