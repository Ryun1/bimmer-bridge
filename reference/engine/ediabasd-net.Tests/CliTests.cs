using System.Text.Json;
using EdiabasLib.Native.Tests;

namespace Ediabasd.Tests;

public sealed class CliTests : IDisposable
{
    readonly string _dir = Directory.CreateTempSubdirectory("ediabasd-cli-").FullName;

    public void Dispose() => Directory.Delete(_dir, recursive: true);

    string Config(string extra = "")
    {
        var path = Path.Combine(_dir, "config.json");
        File.WriteAllText(path, "{\"ecuPath\": " + JsonSerializer.Serialize(TestPaths.UpstreamTestEcu) + extra + "}");
        return path;
    }

    (int Exit, string Out, string Err) Run(params string[] args)
    {
        var o = new StringWriter();
        var e = new StringWriter();
        var env = new Dictionary<string, string?> { ["HOME"] = _dir, ["XDG_STATE_HOME"] = Path.Combine(_dir, "state") };
        var exit = Cli.Run(args, new StringReader(""), o, e, env);
        return (exit, o.ToString(), e.ToString());
    }

    [Fact]
    public void Describe_NoComments_PrintsJson()
    {
        var (exit, output, err) = Run("describe", "cmd_test2", "--no-comments", "--config", Config());
        Assert.True(exit == 0, err);
        Assert.Equal("CMD_TEST2", JsonDocument.Parse(output).RootElement.GetProperty("ecu").GetString());
    }

    [Fact]
    public void DescribeFile_Table_PrintsJson()
    {
        var (exit, output, err) = Run("describe-file", "cmd_test1", "--table", "NoSuchTable", "--config", Config());
        Assert.Equal(1, exit);
        Assert.Equal("table_not_found", JsonDocument.Parse(output).RootElement.GetProperty("error").GetProperty("code").GetString());
    }

    [Fact]
    public void DescribeFile_Job_WithCode_PrintsJson()
    {
        var (exit, output, err) = Run("describe-file", "cmd_test2", "INFO", "--code", "--config", Config());
        Assert.True(exit == 0, err);
        var root = JsonDocument.Parse(output).RootElement;
        Assert.Equal("file", root.GetProperty("source").GetString());
        Assert.Equal("INFO", root.GetProperty("job").GetString());
    }

    [Fact]
    public void DescribeFile_WithoutEcu_IsUsage()
    {
        Assert.Equal(2, Run("describe-file", "--config", Config()).Exit);
    }

    [Fact]
    public void DescribeFile_TableValueMissing_IsUsage()
    {
        Assert.Equal(2, Run("describe-file", "cmd_test1", "--table").Exit);
    }

    [Fact]
    public void Job_WithoutArgs_IsUsage()
    {
        Assert.Equal(2, Run("job", "--config", Config()).Exit);
    }

    [Fact]
    public void UnknownCommand_IsUsage()
    {
        Assert.Equal(2, Run("flash", "--config", Config()).Exit);
    }

    [Fact]
    public void Vehicle_IsAnUnknownCommand()
    {
        Assert.Equal(2, Run("vehicle", "--config", Config()).Exit);
    }

    [Fact]
    public void BadConfig_Is78()
    {
        var (exit, _, err) = Run("describe", "cmd_test2", "--config", Config(", \"maxJobTimeoutSeconds\": 99"));
        Assert.Equal(78, exit);
        Assert.Contains("maxJobTimeoutSeconds", err);
    }

    [Fact]
    public void ErrorResponse_Exits1()
    {
        var (exit, output, _) = Run("job", "cmd_test2", "TEST_IFACE_FLAGS", "--config", Config());
        Assert.Equal(1, exit);
        Assert.Equal("job_not_allowed", JsonDocument.Parse(output).RootElement.GetProperty("error").GetProperty("code").GetString());
    }

    [Fact]
    public void Health_Exits0()
    {
        var (exit, output, _) = Run("health", "--config", Config());
        Assert.Equal(0, exit);
        Assert.Equal("ediabasd-net", JsonDocument.Parse(output).RootElement.GetProperty("engine").GetString());
    }

    string LatchPath => Path.Combine(_dir, "state", NativeConfig.AppDir, "latch.json");

    [Fact]
    public void Unlatch_PrintsWhatWasRefused_ClearsIt_AndExits0()
    {
        new RefusalLatch(LatchPath).Set(RefusalLatchTests.Info());
        var (exit, output, err) = Run("unlatch", "--config", Config());
        Assert.True(exit == 0, err);
        var printed = JsonDocument.Parse(output[..(output.LastIndexOf('}') + 1)]).RootElement;
        Assert.Equal("service", printed.GetProperty("reason").GetString());
        Assert.Equal("83 12 F1 14 FF FF 98", printed.GetProperty("frame").GetString());
        Assert.Equal("NVE_65", printed.GetProperty("ecu").GetString());
        Assert.Contains("\n  \"", output); // indented, as the other commands print
        Assert.Contains("removed " + LatchPath, output);
        Assert.False(File.Exists(LatchPath));

        // The next job is judged by the policy again, not refused by the latch.
        var (_, job, _) = Run("job", "cmd_test2", "TEST_IFACE_FLAGS", "--config", Config());
        Assert.Equal("job_not_allowed", JsonDocument.Parse(job).RootElement.GetProperty("error").GetProperty("code").GetString());
    }

    [Fact]
    public void Unlatch_WhenNotLatched_SaysSo_AndExits0()
    {
        var (exit, output, err) = Run("unlatch", "--config", Config());
        Assert.True(exit == 0, err);
        Assert.Contains($"not latched ({LatchPath})", output);
    }

    [Fact]
    public void Unlatch_ClearsAnUnreadableLatchFile()
    {
        Directory.CreateDirectory(Path.GetDirectoryName(LatchPath)!);
        File.WriteAllText(LatchPath, "{");
        var (exit, output, _) = Run("unlatch", "--config", Config());
        Assert.Equal(0, exit);
        Assert.Equal("latch_file_unreadable", JsonDocument.Parse(output[..(output.LastIndexOf('}') + 1)]).RootElement.GetProperty("reason").GetString());
        Assert.False(File.Exists(LatchPath));
    }

    [Fact]
    public void Unlatch_WhenTheLatchCannotBeRemoved_SaysSo_AndExits1()
    {
        // A directory where latch.json should be: a latch that cannot be read, nor removed.
        Directory.CreateDirectory(LatchPath);
        var (exit, output, err) = Run("unlatch", "--config", Config());
        Assert.Equal(1, exit);
        Assert.Equal("latch_file_unreadable", JsonDocument.Parse(output[..(output.LastIndexOf('}') + 1)]).RootElement.GetProperty("reason").GetString());
        Assert.DoesNotContain("removed", output);
        Assert.StartsWith($"ediabasd: cannot remove {LatchPath}: ", err);
        Assert.True(Directory.Exists(LatchPath));
    }

    [Fact]
    public void Unlatch_InAReadOnlyStateDirectory_SaysSo_AndExits1()
    {
        if (OperatingSystem.IsWindows() || Environment.UserName == "root") return; // root writes any directory
        new RefusalLatch(LatchPath).Set(RefusalLatchTests.Info());
        var stateDir = Path.GetDirectoryName(LatchPath)!;
        var mode = File.GetUnixFileMode(stateDir);
        File.SetUnixFileMode(stateDir, UnixFileMode.UserRead | UnixFileMode.UserExecute);
        try
        {
            var (exit, output, err) = Run("unlatch", "--config", Config());
            Assert.Equal(1, exit);
            Assert.Contains("\"reason\": \"service\"", output);
            Assert.StartsWith($"ediabasd: cannot remove {LatchPath}: ", err);
            Assert.True(File.Exists(LatchPath));
        }
        finally
        {
            File.SetUnixFileMode(stateDir, mode);
        }
    }

    [Fact]
    public void Unlatch_TakesNoArguments()
    {
        Assert.Equal(2, Run("unlatch", "now", "--config", Config()).Exit);
    }

    [Fact]
    public void Unlatch_WithABadConfig_Is78()
    {
        Assert.Equal(78, Run("unlatch", "--config", Config(", \"maxJobTimeoutSeconds\": 99")).Exit);
    }

    [Fact]
    public void Job_WhenLatched_IsFrameRefused_AndExits1()
    {
        new RefusalLatch(LatchPath).Set(RefusalLatchTests.Info());
        var (exit, output, _) = Run("job", "cmd_test2", "TEST_IFACE_FLAGS", "--config", Config());
        Assert.Equal(1, exit);
        Assert.Equal("frame_refused", JsonDocument.Parse(output).RootElement.GetProperty("error").GetProperty("code").GetString());
    }

    [Fact]
    public void The_installed_engine_refuses_a_config_that_names_a_recording()
    {
        var recording = Path.Combine(_dir, "a.jsonl");
        File.WriteAllText(recording, "");
        foreach (var command in new[] { "health", "serve", "unlatch" })
        {
            var (exit, output, err) = Run(command, "--config", Config(", \"replay\": " + JsonSerializer.Serialize(recording)));
            Assert.Equal(78, exit);
            Assert.Equal("", output);
            Assert.Equal("ediabasd: config: unknown key \"replay\" (keys: ecuPath, port, jobTimeoutSeconds, maxJobTimeoutSeconds, reviewedJobs, traceDir, recordDir, latencyMs, stateDir)"
                         + Environment.NewLine, err);
        }

        var (strictExit, _, strictErr) = Run("health", "--config", Config(", \"replayStrict\": true"));
        Assert.Equal(78, strictExit);
        Assert.Contains("unknown key \"replayStrict\"", strictErr);
        Assert.False(Directory.Exists(Path.Combine(_dir, "state")));
    }

    [Fact]
    public void Program_passes_no_dev_key_and_no_host_factory()
    {
        var engine = EngineSources();
        var program = File.ReadAllText(Path.Combine(engine, "Program.cs"));

        // Every source file of the installed engine: Cli.Run is called in Program.cs only, once.
        foreach (var file in Directory.EnumerateFiles(engine, "*.cs", SearchOption.AllDirectories))
        {
            // bin/ and obj/ as a folder of the project, not anywhere in the absolute path (a
            // checkout under a folder named bin would otherwise skip every file).
            if (Path.GetRelativePath(engine, file).Split(Path.DirectorySeparatorChar).SkipLast(1).Any(p => p is "bin" or "obj")) continue;
            if (Path.GetFileName(file) is "Program.cs" or "Cli.cs") continue;
            Assert.DoesNotContain("Cli.Run(", File.ReadAllText(file));
        }

        var at = program.IndexOf("Cli.Run(", StringComparison.Ordinal);
        Assert.True(at >= 0, "Program.cs calls Cli.Run");
        Assert.Equal(-1, program.IndexOf("Cli.Run(", at + 1, StringComparison.Ordinal));

        // Its arguments, split at the commas outside any parentheses: the five of today.
        var args = new List<string>();
        var depth = 0;
        var start = at + "Cli.Run(".Length;
        for (var i = start; ; i++)
        {
            var ch = program[i];
            if (ch == '(' || ch == '[') depth++;
            else if ((ch == ')' || ch == ']') && depth > 0) depth--;
            else if (ch == ',' && depth == 0) { args.Add(program[start..i].Trim()); start = i + 1; }
            else if (ch == ')' && depth == 0) { args.Add(program[start..i].Trim()); break; }
        }

        Assert.Equal(["args", "stdin", "stdout", "Console.Error", "NativeConfig.ProcessEnv()"], args);
        Assert.DoesNotContain("EdiabasdHost", program);
        Assert.DoesNotContain("replay", program, StringComparison.OrdinalIgnoreCase);
    }

    /// reference/engine/ediabasd-net, found by walking up from the test binary.
    internal static string EngineSources()
    {
        for (var dir = new DirectoryInfo(AppContext.BaseDirectory); dir != null; dir = dir.Parent)
        {
            var candidate = Path.Combine(dir.FullName, "reference", "engine", "ediabasd-net");
            if (File.Exists(Path.Combine(candidate, "Ediabasd.csproj"))) return candidate;
        }

        throw new DirectoryNotFoundException("reference/engine/ediabasd-net not found above " + AppContext.BaseDirectory);
    }
}

