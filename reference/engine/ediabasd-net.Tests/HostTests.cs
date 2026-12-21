using EdiabasAgent.Core;
using EdiabasLib.Native.Tests;

namespace Ediabasd.Tests;

public sealed class HostTests : IDisposable
{
    readonly string _state = Directory.CreateTempSubdirectory("ediabasd-state-").FullName;

    public void Dispose() => Directory.Delete(_state, recursive: true);

    /// A config over upstream's test Ecu folder, with state in stateDir and a port that does
    /// not exist, so nothing probes USB.
    public static NativeConfig Config(string stateDir) => new()
    {
        EcuPath = TestPaths.UpstreamTestEcu,
        StateDir = stateDir,
        Port = TestHost.NoPort,
    };

    [Fact]
    public void Host_DescribeList_UpstreamTestSgbd()
    {
        using var host = TestHost.Create(Config(_state));
        var audit = new RequestAudit();
        var r = host.Service.DescribeList("cmd_test2", null, true, audit, CancellationToken.None);
        Assert.True(r.Ok, r.Failure?.Error.Message);
        var entry = Assert.Single(r.Value!.Jobs, j => j.Name == "TEST_IFACE_FLAGS");
        Assert.NotNull(entry.Verdict);
    }

    [Fact]
    public void Host_NeverRunsJobsInLiveMode_ForDescribe()
    {
        var made = 0;
        using var host = TestHost.Create(Config(_state), () => { made++; throw new InvalidOperationException("no cable in describe"); });
        var r = host.Service.DescribeList("cmd_test1", null, true, new RequestAudit(), CancellationToken.None);
        Assert.True(r.Ok, r.Failure?.Error.Message);
        Assert.Equal(0, made);
    }

    [Fact]
    public void Host_PortFromConfig_Wins()
    {
        var c = Config(_state);
        c.Port = "/dev/cu.usbserial-TEST";
        using var host = TestHost.Create(c);
        Assert.Equal("/dev/cu.usbserial-TEST", host.ResolvePort());
    }

    // ---- libkline's gate and who has the cable open ----

    static string OwnList => TelegramRule.Embedded.Sha256![..12];

    static int OwnVersion => TelegramRule.Embedded.Version!.Value;

    [Fact]
    public void GateProblem_IsNull_WhenVersionAndListMatch()
    {
        using var host = new EdiabasdHost(Config(_state), gateIdentity: () => ((uint)OwnVersion, OwnList), cableHolders: TestHost.NoHolders);
        Assert.Null(host.GateProblem);
        Assert.Equal(((uint?)OwnVersion, OwnList), host.GateIdentity);
    }

    [Fact]
    public void GateProblem_IsNull_ForTheLibraryThisCheckoutBuilt()
    {
        using var host = new EdiabasdHost(Config(_state), cableHolders: TestHost.NoHolders);
        Assert.Null(host.GateProblem);
    }

    [Fact]
    public void GateProblem_NamesAnOlderRule()
    {
        using var host = new EdiabasdHost(Config(_state), gateIdentity: () => (1, OwnList), cableHolders: TestHost.NoHolders);
        Assert.NotNull(host.GateProblem);
        Assert.Contains("rule v1", host.GateProblem);
        Assert.Contains($"rule v{OwnVersion}", host.GateProblem);
        Assert.DoesNotContain("list", host.GateProblem);
    }

    [Fact]
    public void GateProblem_NamesAnotherList()
    {
        using var host = new EdiabasdHost(Config(_state), gateIdentity: () => ((uint)OwnVersion, "000000000000"), cableHolders: TestHost.NoHolders);
        Assert.NotNull(host.GateProblem);
        Assert.Contains("list 000000000000", host.GateProblem);
        Assert.Contains($"list {OwnList}", host.GateProblem);
        Assert.DoesNotContain("rule v", host.GateProblem);
    }

    [Fact]
    public void GateProblem_WhenTheLibraryHasNoSuchExport()
    {
        using var host = new EdiabasdHost(Config(_state), gateIdentity: () => throw new EntryPointNotFoundException("kline_rule_version"), cableHolders: TestHost.NoHolders);
        Assert.NotNull(host.GateProblem);
        Assert.Contains("could not be asked", host.GateProblem);
        Assert.Contains("kline_rule_version", host.GateProblem);
        Assert.Equal((null, null), host.GateIdentity);
    }

    [Fact]
    public void GateProblem_WhenTheLibraryIsMissing()
    {
        using var host = new EdiabasdHost(Config(_state), gateIdentity: () => throw new DllNotFoundException("libkline"), cableHolders: TestHost.NoHolders);
        Assert.Contains("could not be asked", host.GateProblem);
    }

    NativeConfig PortConfig()
    {
        var c = Config(_state);
        c.Port = "/dev/does-not-exist-ediabasd";
        return c;
    }

    [Fact]
    public void CableBusy_NamesTheHolder()
    {
        string? asked = null;
        using var host = new EdiabasdHost(PortConfig(), gateIdentity: TestHost.OwnGate, cableHolders: p => { asked = p; return [new CableHolder(4242, "screen")]; });
        Assert.Equal("screen (pid 4242) has the cable open; close it first.", host.CableBusy());
        Assert.Equal("/dev/does-not-exist-ediabasd", asked);
    }

    [Fact]
    public void CableBusy_NamesEveryHolder()
    {
        using var host = new EdiabasdHost(PortConfig(), gateIdentity: TestHost.OwnGate, cableHolders: _ => [new CableHolder(4242, "screen"), new CableHolder(77, "python3")]);
        Assert.Equal("screen (pid 4242), python3 (pid 77) have the cable open; close them first.", host.CableBusy());
    }

    [Fact]
    public void CableBusy_IsNull_WithNoOtherHolder()
    {
        using var host = new EdiabasdHost(PortConfig(), gateIdentity: TestHost.OwnGate, cableHolders: _ => []);
        Assert.Null(host.CableBusy());
    }

    [Fact]
    public void CableBusy_WithTheDefaultLookup_NamesAProcessHoldingThePort()
    {
        // No cableHolders injected: the host asks the real libkline, through P/Invoke.
        if (OperatingSystem.IsWindows()) return; // ediabasd runs on macOS and Linux
        using var held = new HeldFile();
        var c = Config(_state);
        c.Port = held.Path;
        using var host = new EdiabasdHost(c, gateIdentity: TestHost.OwnGate);
        Assert.Equal([held.Pid], held.WaitForHolders(TimeSpan.FromSeconds(5)));
        Assert.Equal($"tail (pid {held.Pid}) has the cable open; close it first.", host.CableBusy());
    }

    [Fact]
    public void AFailedHolderLookup_RefusesTheLiveJob_WithoutOpeningTheCable()
    {
        var cables = new CableFactory(() => new FakeCable(new FakeInterface()));
        using var host = new EdiabasdHost(PortConfig(), cables.Make, gateIdentity: TestHost.OwnGate,
            cableHolders: p => throw new InvalidOperationException("kline_cable_holders failed for " + p));
        Assert.True(host.Api.Init());
        host.Api.Job("CMD_TEST1", "TEST_MATH", "", "");
        Assert.Equal(ApiState.Error, host.Api.State());
        Assert.Equal(NativeErrorCodes.Locked, host.Api.ErrorCode());
        Assert.Equal(
            "Could not check which processes have the cable open (kline_cable_holders failed for /dev/does-not-exist-ediabasd); nothing was opened.",
            host.Api.ErrorText());
        Assert.Equal(0, cables.Calls);
        host.Api.End();
    }

    [Fact]
    public void AHeldCable_RefusesTheHostsLiveJob()
    {
        var cables = new CableFactory(() => new FakeCable(new FakeInterface()));
        using var host = new EdiabasdHost(PortConfig(), cables.Make, gateIdentity: TestHost.OwnGate, cableHolders: _ => [new CableHolder(4242, "screen")]);
        Assert.True(host.Api.Init());
        host.Api.Job("CMD_TEST1", "TEST_MATH", "", "");
        Assert.Equal(NativeErrorCodes.Locked, host.Api.ErrorCode());
        Assert.Equal("screen (pid 4242) has the cable open; close it first.", host.Api.ErrorText());
        Assert.Equal(0, cables.Calls);
    }

    [Fact]
    public void AuditLog_AppendsOneLinePerRequest()
    {
        var c = Config(_state);
        var log = new AuditLog(c.AuditPath);
        log.Write(DateTimeOffset.UnixEpoch, "describe", 403, ApiErrors.JobNotAllowed, 12, "NVE_65", "_JOBS", "deny.x");
        log.Write(DateTimeOffset.UnixEpoch, "ecus", 200, null, 3, null, null, null);
        var lines = File.ReadAllLines(c.AuditPath);
        Assert.Equal(2, lines.Length);
        Assert.Contains("describe", lines[0]);
        Assert.Contains("job_not_allowed", lines[0]);
        Assert.Contains("NVE_65", lines[0]);
    }

    // ---- reviewedJobs is re-read ----

    const string Pin = "X:Y@111111111111";

    string ConfigFile(string json)
    {
        var path = Path.Combine(_state, "config.json");
        File.WriteAllText(path, json);
        return path;
    }

    static string ConfigJson(string reviewed, string extra = "") =>
        "{\"ecuPath\": " + System.Text.Json.JsonSerializer.Serialize(TestPaths.UpstreamTestEcu) + ", \"reviewedJobs\": " + reviewed + extra + "}";

    NativeConfig FileConfig(string path)
    {
        var c = Config(_state);
        c.ConfigPath = path;
        c.ReviewedJobs = [Pin];
        return c;
    }

    [Fact]
    public void RefreshApprovals_PicksUpARemovedPin()
    {
        var path = ConfigFile(ConfigJson("[\"" + Pin + "\"]"));
        using var host = TestHost.Create(FileConfig(path));
        Assert.Equal(1, host.Approvals.Current.PinnedCount);
        File.WriteAllText(path, ConfigJson("[]"));
        host.RefreshApprovals();
        Assert.Equal(0, host.Approvals.Current.PinnedCount);
        Assert.Empty(host.Approvals.Current.Entries);
    }

    [Fact]
    public void RefreshApprovals_KeepsTheListWhenTheFileIsHalfWritten()
    {
        var path = ConfigFile("{");
        using var host = TestHost.Create(FileConfig(path));
        var before = host.Approvals.Current;
        host.RefreshApprovals();
        host.RefreshApprovals();
        Assert.Same(before, host.Approvals.Current);
        Assert.Equal(1, host.Approvals.Current.PinnedCount);
        File.Delete(path);
        host.RefreshApprovals();
        Assert.Same(before, host.Approvals.Current);
    }

    [Fact]
    public void ApprovalsProblem_NamesTheFailedReRead_UntilAGoodOne()
    {
        var path = ConfigFile(ConfigJson("[\"" + Pin + "\"]"));
        using var host = TestHost.Create(FileConfig(path));
        Assert.Null(host.ApprovalsProblem);
        host.RefreshApprovals();
        Assert.Null(host.ApprovalsProblem);

        File.WriteAllText(path, "{");
        host.RefreshApprovals();
        Assert.NotNull(host.ApprovalsProblem);
        Assert.StartsWith(path + ": ", host.ApprovalsProblem);
        Assert.Equal(1, host.Approvals.Current.PinnedCount);

        File.WriteAllText(path, ConfigJson("[]"));
        host.RefreshApprovals();
        Assert.Null(host.ApprovalsProblem);
        Assert.Equal(0, host.Approvals.Current.PinnedCount);
    }

    [Fact]
    public void RefreshApprovals_DoesNotChangeEcuPathOrPort()
    {
        var path = ConfigFile(ConfigJson("[]", ", \"port\": \"/dev/other\", \"jobTimeoutSeconds\": 5"));
        var config = FileConfig(path);
        using var host = TestHost.Create(config);
        host.RefreshApprovals();
        Assert.Equal(TestPaths.UpstreamTestEcu, host.Config.EcuPath);
        Assert.Equal(TestHost.NoPort, host.Config.Port);
        Assert.Equal(30, host.Config.JobTimeoutSeconds);
        Assert.Equal(0, host.Approvals.Current.PinnedCount);
    }

    [Fact]
    public void RefreshApprovals_NeverReadsAConfigBuiltInCode()
    {
        var c = Config(_state);
        c.ReviewedJobs = [Pin];
        using var host = TestHost.Create(c);
        host.RefreshApprovals();
        Assert.Equal(1, host.Approvals.Current.PinnedCount);
        Assert.Null(host.ApprovalsProblem);
    }
}
