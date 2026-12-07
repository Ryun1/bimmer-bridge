using EdiabasLib.Native.Tests;

namespace Ediabasd.Tests;

public sealed class NativeConfigTests : IDisposable
{
    readonly string _home = Directory.CreateTempSubdirectory("ediabasd-home-").FullName;

    public void Dispose() => Directory.Delete(_home, recursive: true);

    Dictionary<string, string?> Env(string? xdgConfig = null, string? xdgState = null) => new()
    {
        ["HOME"] = _home,
        ["XDG_CONFIG_HOME"] = xdgConfig,
        ["XDG_STATE_HOME"] = xdgState,
    };

    string WriteConfig(string json, string? dir = null)
    {
        dir ??= Path.Combine(_home, ".config", NativeConfig.AppDir);
        Directory.CreateDirectory(dir);
        var path = Path.Combine(dir, "config.json");
        File.WriteAllText(path, json);
        return path;
    }

    static string Json(string extra = "") =>
        "{\"ecuPath\": " + System.Text.Json.JsonSerializer.Serialize(TestPaths.UpstreamTestEcu) + extra + "}";

    [Fact]
    public void Defaults()
    {
        WriteConfig(Json());
        var (c, errors) = NativeConfig.Load(null, Env());
        Assert.Empty(errors);
        Assert.NotNull(c);
        Assert.Equal(30, c!.JobTimeoutSeconds);
        Assert.Equal(60, c.MaxJobTimeoutSeconds);
        Assert.Null(c.Port);
        Assert.Empty(c.ReviewedJobs);
        Assert.Equal(Path.Combine(_home, ".local", "state", NativeConfig.AppDir, "audit.log"), c.AuditPath);
        Assert.Equal(Path.Combine(_home, ".local", "state", NativeConfig.AppDir, "variants.json"), c.VariantsPath);
    }

    [Fact]
    public void LatencyMs_DefaultsTo1()
    {
        WriteConfig(Json());
        var (c, errors) = NativeConfig.Load(null, Env());
        Assert.Empty(errors);
        Assert.Equal(1, c!.LatencyMs);
    }

    [Fact]
    public void LatencyMs_16_Parses()
    {
        WriteConfig(Json(", \"latencyMs\": 16"));
        var (c, errors) = NativeConfig.Load(null, Env());
        Assert.Empty(errors);
        Assert.Equal(16, c!.LatencyMs);
    }

    [Fact]
    public void LatencyMs_Other_IsError()
    {
        WriteConfig(Json(", \"latencyMs\": 5"));
        var (c, errors) = NativeConfig.Load(null, Env());
        Assert.Null(c);
        Assert.Contains(errors, e => e.Contains("latencyMs: must be 1 or 16"));
    }

    [Fact]
    public void MaxJobTimeoutAbove60_IsError()
    {
        WriteConfig(Json(", \"maxJobTimeoutSeconds\": 61"));
        var (c, errors) = NativeConfig.Load(null, Env());
        Assert.Null(c);
        Assert.Contains(errors, e => e.Contains("maxJobTimeoutSeconds"));
    }

    [Fact]
    public void JobTimeoutAboveMax_IsError()
    {
        WriteConfig(Json(", \"jobTimeoutSeconds\": 50, \"maxJobTimeoutSeconds\": 40"));
        var (_, errors) = NativeConfig.Load(null, Env());
        Assert.Contains(errors, e => e.Contains("jobTimeoutSeconds"));
    }

    [Fact]
    public void MissingEcuPath_IsError()
    {
        WriteConfig("{}");
        var (_, errors) = NativeConfig.Load(null, Env());
        Assert.Contains(errors, e => e.Contains("ecuPath"));
    }

    [Fact]
    public void EcuPathThatDoesNotExist_IsError()
    {
        WriteConfig("{\"ecuPath\": \"/nonexistent/ecu\"}");
        var (_, errors) = NativeConfig.Load(null, Env());
        Assert.Contains(errors, e => e.Contains("ecuPath"));
    }

    [Fact]
    public void MissingFile_IsError()
    {
        var (_, errors) = NativeConfig.Load(null, Env());
        Assert.Contains(errors, e => e.Contains("config.json"));
    }

    [Fact]
    public void XdgDirectories_AreHonoured()
    {
        var cfg = Path.Combine(_home, "cfg");
        var state = Path.Combine(_home, "st");
        WriteConfig(Json(), Path.Combine(cfg, NativeConfig.AppDir));
        var (c, errors) = NativeConfig.Load(null, Env(cfg, state));
        Assert.Empty(errors);
        Assert.Equal(Path.Combine(state, NativeConfig.AppDir, "audit.log"), c!.AuditPath);
    }

    [Theory]
    [InlineData("home")]
    [InlineData("")]
    [InlineData(null)]
    public void AHomeThatIsNotAbsolute_IsNotUsed_ForTheStateDirectory(string? home)
    {
        // A relative state directory would move with the current directory, and the latch with it.
        var path = WriteConfig(Json(), Path.Combine(_home, "elsewhere"));
        var (c, errors) = NativeConfig.Load(path, new Dictionary<string, string?> { ["HOME"] = home, ["XDG_STATE_HOME"] = "state" });
        Assert.Null(c);
        Assert.Equal(["config: no state folder: HOME is not set or not an absolute path, and XDG_STATE_HOME is not an absolute path"], errors);
    }

    [Fact]
    public void AHomeThatIsNotAbsolute_IsNotUsed_ForTheConfigPath()
    {
        var (c, errors) = NativeConfig.Load(null, new Dictionary<string, string?> { ["HOME"] = "home", ["XDG_CONFIG_HOME"] = "cfg" });
        Assert.Null(c);
        Assert.Equal(["config: no config path: HOME is not set or not an absolute path, and XDG_CONFIG_HOME is not an absolute path"], errors);
    }

    [Fact]
    public void AnAbsoluteXdgStateHome_NeedsNoHome()
    {
        var path = WriteConfig(Json(), Path.Combine(_home, "elsewhere"));
        var state = Path.Combine(_home, "st");
        var (c, errors) = NativeConfig.Load(path, new Dictionary<string, string?> { ["HOME"] = "home", ["XDG_STATE_HOME"] = state });
        Assert.Empty(errors);
        Assert.Equal(Path.Combine(state, NativeConfig.AppDir), c!.StateDir);
    }

    [Fact]
    public void ExplicitPath_Wins()
    {
        var path = WriteConfig(Json(), Path.Combine(_home, "elsewhere"));
        var (c, errors) = NativeConfig.Load(path, Env());
        Assert.Empty(errors);
        Assert.Equal(path, c!.ConfigPath);
    }

    [Fact]
    public void UnknownKey_IsError()
    {
        WriteConfig(Json(", \"reviewJobs\": []"));
        var (_, errors) = NativeConfig.Load(null, Env());
        Assert.Contains(errors, e => e.Contains("reviewJobs"));
    }

    [Fact]
    public void PortReviewedJobsAndDirs_Parse()
    {
        WriteConfig(Json(", \"port\": \"/dev/cu.usbserial-X\", \"reviewedJobs\": [\"NVE_65.STATUS_X\"], \"traceDir\": \"/tmp/t\", \"recordDir\": \"/tmp/r\""));
        var (c, errors) = NativeConfig.Load(null, Env());
        Assert.Empty(errors);
        Assert.Equal("/dev/cu.usbserial-X", c!.Port);
        Assert.Equal("NVE_65.STATUS_X", Assert.Single(c.ReviewedJobs));
        Assert.Equal("/tmp/t", c.TraceDir);
        Assert.Equal("/tmp/r", c.RecordDir);
    }

    [Fact]
    public void VoltageSources_IsAnUnknownKey()
    {
        // Vehicle status is a job batch run by the MCP server; voltageSources lives in its
        // config.local.json (main, 0.5.0: /ediabas/vehicle removed).
        WriteConfig(Json(", \"voltageSources\": [{\"ecu\": \"NVE_65\", \"job\": \"STATUS_SPANNUNG\"}]"));
        var (c, errors) = NativeConfig.Load(null, Env());
        Assert.Null(c);
        Assert.Contains(errors, e => e.Contains("unknown key \"voltageSources\""));
    }

    [Fact]
    public void InvalidJson_IsError()
    {
        WriteConfig("{nope");
        var (_, errors) = NativeConfig.Load(null, Env());
        Assert.Contains(errors, e => e.Contains("JSON"));
    }

    [Fact]
    public void AKeyGivenTwice_IsAnError()
    {
        WriteConfig(Json(", \"reviewedJobs\": [\"X:Y@111111111111\"], \"reviewedJobs\": []"));
        var (c, errors) = NativeConfig.Load(null, Env());
        Assert.Null(c);
        Assert.Contains("config: key \"reviewedJobs\" is given twice", errors);
    }

    const string InstalledKeys = "ecuPath, port, jobTimeoutSeconds, maxJobTimeoutSeconds, reviewedJobs, traceDir, recordDir, latencyMs";

    [Fact]
    public void A_dev_key_is_an_unknown_key_unless_it_is_asked_for()
    {
        var path = WriteConfig(Json(", \"replay\": \"/nowhere/a.jsonl\""));
        var (c, errors) = NativeConfig.Load(path, Env());
        Assert.Null(c);
        Assert.Equal($"config: unknown key \"replay\" (keys: {InstalledKeys})", Assert.Single(errors));

        // Asked for a different key, it is still unknown.
        (c, errors) = NativeConfig.Load(path, Env(), ["replayStrict"]);
        Assert.Null(c);
        Assert.Equal($"config: unknown key \"replay\" (keys: {InstalledKeys})", Assert.Single(errors));
    }

    [Fact]
    public void A_dev_key_that_is_asked_for_is_returned_and_not_validated()
    {
        // Wrong types on purpose: the dev build validates its own keys.
        var path = WriteConfig(Json(", \"replay\": 7, \"replayStrict\": \"no\""));
        var (c, errors) = NativeConfig.Load(path, Env(), ["replay", "replayStrict"]);
        Assert.Empty(errors);
        Assert.Equal(7, c!.Dev["replay"].GetInt32());
        Assert.Equal("no", c.Dev["replayStrict"].GetString());
        Assert.Equal(2, c.Dev.Count);

        // An extra key that was not asked for is still an error, and the message lists the
        // installed engine's keys only.
        path = WriteConfig(Json(", \"replay\": \"x\", \"recording\": \"y\""));
        (c, errors) = NativeConfig.Load(path, Env(), ["replay", "replayStrict"]);
        Assert.Null(c);
        Assert.Equal($"config: unknown key \"recording\" (keys: {InstalledKeys})", Assert.Single(errors));

        // The installed engine's load returns no dev keys.
        WriteConfig(Json());
        (c, errors) = NativeConfig.Load(null, Env());
        Assert.Empty(errors);
        Assert.Empty(c!.Dev);
    }
}
