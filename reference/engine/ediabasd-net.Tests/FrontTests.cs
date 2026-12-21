using System.Text.Json;
using EdiabasAgent.Core;

namespace Ediabasd.Tests;

public sealed class FrontTests : IDisposable
{
    readonly string _state = Directory.CreateTempSubdirectory("ediabasd-front-").FullName;
    readonly EdiabasdHost _host;
    readonly Front _front;
    int _cables;

    public FrontTests()
    {
        _host = TestHost.Create(HostTests.Config(_state), () =>
        {
            _cables++;
            throw new InvalidOperationException("no live cable in these tests");
        });
        _front = new Front(_host, new AuditLog(Path.Combine(_state, "audit.log")));
    }

    public void Dispose()
    {
        _host.Dispose();
        Directory.Delete(_state, recursive: true);
    }

    FrontResponse Call(string method, string? json = null) =>
        _front.Handle(method, json == null ? null : JsonDocument.Parse(json).RootElement);

    [Fact]
    public void Describe_Ok()
    {
        var r = Call("describe", "{\"ecu\":\"cmd_test2\"}");
        Assert.True(r.Ok, r.Error?.Message);
        var list = Assert.IsType<DescribeListResponse>(r.Result);
        Assert.Contains(list.Jobs, j => j.Name == "TEST_IFACE_FLAGS");
        Assert.Equal(RequestMode.Offline, _host.Api.Mode);
    }

    [Fact]
    public void DescribeOneJob_Ok()
    {
        var r = Call("describe", "{\"ecu\":\"cmd_test2\",\"job\":\"TEST_IFACE_FLAGS\"}");
        Assert.True(r.Ok, r.Error?.Message);
        Assert.IsType<DescribeJobResponse>(r.Result);
    }

    JsonElement Body(FrontResponse r)
    {
        Assert.True(r.Ok, r.Error?.Message);
        return JsonSerializer.SerializeToElement(r.Result, r.Result!.GetType(), ApiJson.Options);
    }

    [Fact]
    public void DescribeFile_List_ReadsTheFile()
    {
        var r = Call("describeFile", "{\"ecu\":\"cmd_test1\"}");
        var b = Body(r);
        Assert.Equal("file", b.GetProperty("source").GetString());
        Assert.Equal("cmd_test1.prg", b.GetProperty("file").GetString());
        Assert.True(b.GetProperty("jobs").GetArrayLength() > 0);
        Assert.Equal(JsonValueKind.Array, b.GetProperty("tables").ValueKind);
        Assert.Equal(RequestMode.Offline, _host.Api.Mode);
        Assert.Equal(0, _cables);
    }

    [Fact]
    public void DescribeFile_Detail_ListsEachJobsArgumentsAndResults()
    {
        var r = Call("describeFile", "{\"ecu\":\"cmd_test1\",\"detail\":true}");
        Assert.True(r.Ok);
        var json = JsonSerializer.Serialize(r.Result, ApiJson.Options);
        Assert.Contains("\"arguments\":[", json);
        Assert.Contains("\"results\":[", json);
    }

    [Fact]
    public void DescribeFile_WithoutDetail_HasNeitherKey()
    {
        var json = JsonSerializer.Serialize(Call("describeFile", "{\"ecu\":\"cmd_test1\"}").Result, ApiJson.Options);
        Assert.DoesNotContain("\"arguments\"", json);
        Assert.DoesNotContain("\"results\"", json);
    }

    [Theory]
    [InlineData("{\"ecu\":\"cmd_test1\",\"job\":\"TEST_MATH\",\"detail\":true}", "detail applies to the job list, not one job or a table.")]
    [InlineData("{\"ecu\":\"cmd_test1\",\"detail\":\"yes\"}", "detail must be true or false.")]
    public void DescribeFile_Detail_Misused_IsBadRequest(string body, string message)
    {
        var r = Call("describeFile", body);
        Assert.Equal(ApiErrors.BadRequest, r.Error!.Code);
        Assert.Equal(message, r.Error.Message);
    }

    [Fact]
    public void DescribeFile_OneJob_HasArgumentsAndResults()
    {
        var b = Body(Call("describeFile", "{\"ecu\":\"cmd_test2\",\"job\":\"INFO\"}"));
        Assert.Equal("file", b.GetProperty("source").GetString());
        Assert.Equal("INFO", b.GetProperty("job").GetString());
        Assert.Equal(JsonValueKind.Array, b.GetProperty("arguments").ValueKind);
        Assert.NotEqual(0, b.GetProperty("results").GetArrayLength());
        Assert.Equal("SGBD Info", b.GetProperty("comment").GetString());
    }

    [Fact]
    public void DescribeFile_Table_HasColumnsAndRowCount()
    {
        var list = Body(Call("describeFile", "{\"ecu\":\"cmd_test1\"}"));
        var table = list.GetProperty("tables")[0].GetString();
        var b = Body(Call("describeFile", JsonSerializer.Serialize(new { ecu = "cmd_test1", table })));
        Assert.Equal(table, b.GetProperty("table").GetString());
        Assert.True(b.GetProperty("columns").GetArrayLength() > 0);
        Assert.True(b.TryGetProperty("rowCount", out _));
    }

    [Fact]
    public void DescribeFile_Code_OnList_IsAccepted()
    {
        Assert.True(Call("describeFile", "{\"ecu\":\"cmd_test1\",\"code\":true}").Ok);
    }

    [Fact]
    public void DescribeFile_Group_IsSgbdUnreadable()
    {
        var r = Call("describeFile", "{\"ecu\":\"cmd_ident\"}");
        Assert.False(r.Ok);
        Assert.Equal(ApiErrors.SgbdUnreadable, r.Error!.Code);
        var d = JsonSerializer.SerializeToElement(r.Error.Details, ApiJson.Options);
        Assert.Equal("group_file", d.GetProperty("reason").GetString());
    }

    [Theory]
    [InlineData("{}", "ecu")]
    [InlineData("{\"ecu\":\"cmd_test1\",\"job\":\"X\",\"table\":\"Y\"}", "table")]
    [InlineData("{\"ecu\":\"cmd_test1\",\"table\":\"Y\",\"code\":true}", "code")]
    [InlineData("{\"ecu\":\"cmd_test1\",\"code\":\"yes\"}", "code")]
    [InlineData("{\"ecu\":\"cmd_test1\",\"code\":1}", "code")]
    [InlineData("{\"ecu\":\"cmd_test1\",\"table\":\"a-b\"}", "table")]
    [InlineData("{\"ecu\":\"cmd_test1\",\"verbose\":true}", "verbose")]
    public void DescribeFile_BadRequest(string json, string parameter)
    {
        var r = Call("describeFile", json);
        Assert.False(r.Ok);
        Assert.Equal(ApiErrors.BadRequest, r.Error!.Code);
        var d = JsonSerializer.SerializeToElement(r.Error.Details, ApiJson.Options);
        Assert.Equal(parameter, d.GetProperty("parameter").GetString());
    }

    [Fact]
    public void DescribeFile_CodeNotBool_SaysSo()
    {
        Assert.Equal("code must be true or false.", Call("describeFile", "{\"ecu\":\"cmd_test1\",\"code\":\"yes\"}").Error!.Message);
    }

    [Fact]
    public void UnknownMethod_ListsDescribeFile()
    {
        Assert.Contains("describeFile", Call("clear_faults", "{}").Error!.Message);
    }

    [Fact]
    public void Describe_WithoutEcu_IsBadRequest()
    {
        var r = Call("describe", "{}");
        Assert.False(r.Ok);
        Assert.Equal(ApiErrors.BadRequest, r.Error!.Code);
        Assert.Contains("ecu", r.Error.Message);
    }

    [Fact]
    public void Describe_UnknownParam_IsBadRequest()
    {
        var r = Call("describe", "{\"ecu\":\"cmd_test2\",\"verbose\":true}");
        Assert.Equal(ApiErrors.BadRequest, r.Error!.Code);
    }

    [Fact]
    public void Describe_CommentsNotBool_IsBadRequest()
    {
        var r = Call("describe", "{\"ecu\":\"cmd_test2\",\"comments\":\"yes\"}");
        Assert.Equal(ApiErrors.BadRequest, r.Error!.Code);
    }

    [Fact]
    public void Job_RefusedByPolicy_CreatesNoCable()
    {
        var r = Call("job", "{\"ecu\":\"cmd_test2\",\"job\":\"TEST_IFACE_FLAGS\"}");
        Assert.False(r.Ok);
        Assert.Equal(ApiErrors.JobNotAllowed, r.Error!.Code);
        Assert.Equal(0, _cables);
        Assert.Equal(RequestMode.Live, _host.Api.Mode);
    }

    [Fact]
    public void Jobs_ItemsAnswered()
    {
        var r = Call("jobs", "{\"items\":[{\"ecu\":\"cmd_test2\",\"job\":\"TEST_IFACE_FLAGS\"}]}");
        Assert.True(r.Ok, r.Error?.Message);
        var batch = Assert.IsType<BatchResponse>(r.Result);
        Assert.Equal(ApiErrors.JobNotAllowed, Assert.Single(batch.Items).Error!.Code);
    }

    [Fact]
    public void Ecus_Filtered()
    {
        var r = Call("ecus", "{\"filter\":\"cmd_test\"}");
        Assert.True(r.Ok, r.Error?.Message);
        var json = JsonSerializer.Serialize(r.Result, ApiJson.Options);
        Assert.Contains("CMD_TEST1", json, StringComparison.OrdinalIgnoreCase);
    }

    [Fact]
    public void DescribeGroup_NoCachedVariant_NeedsCar()
    {
        var r = Call("describe", "{\"ecu\":\"cmd_ident\"}");
        Assert.False(r.Ok);
        Assert.Equal(ApiErrors.NeedsCar, r.Error!.Code);
        Assert.Equal(0, _cables);
    }

    [Fact]
    public void UnknownMethod_IsBadRequest()
    {
        Assert.Equal(ApiErrors.BadRequest, Call("clear_faults", "{}").Error!.Code);
    }

    [Fact]
    public void Vehicle_IsAnUnknownMethod()
    {
        // Vehicle status is a jobs batch from the MCP server (main, 0.5.0).
        var r = Call("vehicle", "{}");
        Assert.Equal(ApiErrors.BadRequest, r.Error!.Code);
        Assert.DoesNotContain("vehicle", r.Error.Message.Split("use ")[^1]);
    }

    [Fact]
    public void Health_SaysEngineAndEcuPath()
    {
        var r = Call("health");
        Assert.True(r.Ok);
        var json = JsonSerializer.Serialize(r.Result, ApiJson.Options);
        Assert.Contains("\"engine\":\"ediabasd-net\"", json);
        Assert.Contains("\"ecuPath\"", json);
        Assert.Contains("\"cable\"", json);
    }

    [Fact]
    public void Health_ReportsCableStateLatencyAndPolicySha()
    {
        _host.Config.Port = "/dev/does-not-exist-ediabasd";
        var r = Call("health");
        Assert.True(r.Ok);
        using var doc = JsonDocument.Parse(JsonSerializer.Serialize(r.Result, ApiJson.Options));
        var cable = doc.RootElement.GetProperty("cable");
        Assert.Equal("absent", cable.GetProperty("state").GetString());
        Assert.Equal("/dev/does-not-exist-ediabasd", cable.GetProperty("port").GetString());
        Assert.Equal(JsonValueKind.Null, cable.GetProperty("latency").ValueKind);
        var sha = doc.RootElement.GetProperty("policySha256").GetString();
        Assert.Matches("^[0-9a-f]{64}$", sha);
        Assert.Equal(JobPolicy.Embedded.Sha256, sha);
    }

    [Fact]
    public void EveryRequest_IsAudited()
    {
        Call("describe", "{\"ecu\":\"cmd_test2\",\"comments\":false}");
        Call("job", "{\"ecu\":\"cmd_test2\",\"job\":\"TEST_IFACE_FLAGS\"}");
        var lines = File.ReadAllLines(Path.Combine(_state, "audit.log"));
        Assert.Equal(2, lines.Length);
        Assert.Contains("job_not_allowed", lines[1]);
    }

    // ---- the refusal latch ----

    [Fact]
    public void TheHostsLatch_IsTheFileInTheStateDirectory()
    {
        _host.Latch.Set(RefusalLatchTests.Info());
        Assert.True(File.Exists(Path.Combine(_state, "latch.json")));
        Assert.Equal(Path.Combine(_state, "latch.json"), _host.Config.LatchPath);
    }

    [Fact]
    public void Job_WhenLatched_IsFrameRefused_WithLatchedDetails_AndCreatesNoCable()
    {
        _host.Latch.Set(RefusalLatchTests.Info());
        var r = Call("job", "{\"ecu\":\"cmd_test1\",\"job\":\"TEST_MATH\"}");
        Assert.False(r.Ok);
        Assert.Equal(ApiErrors.FrameRefused, r.Error!.Code);
        Assert.Equal(403, ApiErrors.Status(r.Error.Code));
        Assert.Equal(
            "The bridge stopped using the cable at 2026-11-30T21:05:09Z: the frame gate refused a send (service) during NVE_65 FS_LESEN. " +
            "Every job is refused until the owner runs \"ediabasd unlatch\" in a terminal.",
            r.Error.Message);
        Assert.Equal(new FrameRefusalDetails("send", "service", "010F", "83 12 F1 14 FF FF 98", Latched: true), r.Error.Details);
        var json = JsonSerializer.Serialize(new ErrorBody(r.Error), ApiJson.Options);
        Assert.Contains("\"details\":{\"what\":\"send\",\"reason\":\"service\",\"concept\":\"010F\",\"frame\":\"83 12 F1 14 FF FF 98\",\"latched\":true}", json);
        Assert.Equal(0, _cables);
    }

    [Fact]
    public void Job_WhenLatched_IsRefusedBeforeTheBodyIsRead()
    {
        _host.Latch.Set(RefusalLatchTests.Info());
        Assert.Equal(ApiErrors.FrameRefused, Call("job", "{\"nonsense\":1}").Error!.Code);
    }

    [Fact]
    public void Jobs_WhenLatched_IsFrameRefused()
    {
        _host.Latch.Set(RefusalLatchTests.Info());
        var r = Call("jobs", "{\"items\":[{\"ecu\":\"cmd_test1\",\"job\":\"TEST_MATH\"}]}");
        Assert.False(r.Ok);
        Assert.Equal(ApiErrors.FrameRefused, r.Error!.Code);
        Assert.True(Assert.IsType<FrameRefusalDetails>(r.Error.Details).Latched);
        Assert.Equal(0, _cables);
    }

    [Fact]
    public void Job_AfterUnlatch_IsJudgedAsBefore()
    {
        _host.Latch.Set(RefusalLatchTests.Info());
        Assert.True(_host.Latch.Clear());
        var r = Call("job", "{\"ecu\":\"cmd_test2\",\"job\":\"TEST_IFACE_FLAGS\"}");
        Assert.Equal(ApiErrors.JobNotAllowed, r.Error!.Code);
    }

    [Fact]
    public void Describe_AndEcus_WhenLatched_StillAnswer()
    {
        _host.Latch.Set(RefusalLatchTests.Info());
        Assert.True(Call("describe", "{\"ecu\":\"cmd_test2\"}").Ok);
        Assert.True(Call("describe", "{\"ecu\":\"cmd_test2\",\"job\":\"TEST_IFACE_FLAGS\"}").Ok);
        Assert.True(Call("ecus", "{\"filter\":\"cmd_test\"}").Ok);
        Assert.True(Call("health").Ok);
    }

    [Fact]
    public void Health_ShowsTheLatch()
    {
        Assert.Null(Assert.IsType<NativeHealth>(Call("health").Result).Latch);
        _host.Latch.Set(RefusalLatchTests.Info());
        var r = Call("health");
        var health = Assert.IsType<NativeHealth>(r.Result);
        Assert.Equal("service", health.Latch!.Reason);
        using var doc = JsonDocument.Parse(JsonSerializer.Serialize(r.Result, ApiJson.Options));
        var latch = doc.RootElement.GetProperty("latch");
        Assert.Equal("2026-11-30T21:05:09Z", latch.GetProperty("at").GetString());
        Assert.Equal(7, latch.GetProperty("frameLength").GetInt32());
    }

    // ---- libkline's gate and who has the cable open ----

    [Fact]
    public void Job_WithAGateProblem_IsTelegramCheckUnavailable_AndCreatesNoCable()
    {
        var cables = 0;
        using var host = new EdiabasdHost(HostTests.Config(_state), () =>
        {
            cables++;
            throw new InvalidOperationException("no live cable in these tests");
        }, gateIdentity: () => (1, TelegramRule.Embedded.Sha256![..12]), cableHolders: TestHost.NoHolders);
        var front = new Front(host, new AuditLog(Path.Combine(_state, "audit.log")));
        var expected = $"The engine's frame gate is not this engine's own ({host.GateProblem}), so nothing is sent. Rebuild ediabasd from one checkout.";

        foreach (var (method, body) in new[]
        {
            ("job", "{\"ecu\":\"cmd_test1\",\"job\":\"TEST_MATH\"}"),
            ("jobs", "{\"items\":[{\"ecu\":\"cmd_test1\",\"job\":\"TEST_MATH\"}]}"),
            ("job", "{\"nonsense\":1}"),
        })
        {
            var r = front.Handle(method, JsonDocument.Parse(body).RootElement);
            Assert.False(r.Ok);
            Assert.Equal(ApiErrors.TelegramCheckUnavailable, r.Error!.Code);
            Assert.Equal(expected, r.Error.Message);
            Assert.Contains("rule v1", r.Error.Message);
            Assert.Equal(new ReasonDetails("gate_mismatch"), r.Error.Details);
        }

        Assert.Equal(0, cables);
        Assert.True(front.Handle("describe", JsonDocument.Parse("{\"ecu\":\"cmd_test2\"}").RootElement).Ok);
        var health = Assert.IsType<NativeHealth>(front.Handle("health", null).Result);
        Assert.False(health.Gate.Matches);
        Assert.Equal(1, health.Gate.RuleVersion);
    }

    [Fact]
    public void Job_WhenLatched_AndWithAGateProblem_IsFrameRefused()
    {
        using var host = new EdiabasdHost(HostTests.Config(_state), () => throw new InvalidOperationException("no cable"),
            gateIdentity: () => (1, "000000000000"), cableHolders: TestHost.NoHolders);
        host.Latch.Set(RefusalLatchTests.Info());
        var front = new Front(host, new AuditLog(Path.Combine(_state, "audit.log")));
        Assert.Equal(ApiErrors.FrameRefused, front.Handle("job", JsonDocument.Parse("{}").RootElement).Error!.Code);
    }

    [Fact]
    public void Health_ReportsTheGate()
    {
        var r = Call("health");
        var health = Assert.IsType<NativeHealth>(r.Result);
        Assert.Equal(1, health.SentLog);
        Assert.Equal(2, health.Gate.RuleVersion);
        Assert.Equal(TelegramRule.Embedded.Sha256![..12], health.Gate.List);
        Assert.True(health.Gate.Matches);
        using var doc = JsonDocument.Parse(JsonSerializer.Serialize(r.Result, ApiJson.Options));
        var gate = doc.RootElement.GetProperty("gate");
        Assert.Equal(2, gate.GetProperty("ruleVersion").GetInt32());
        Assert.True(gate.GetProperty("matches").GetBoolean());
    }

    [Fact]
    public void Health_ReportsItsFolders()
    {
        var c = HostTests.Config(_state);
        c.TraceDir = Directory.CreateDirectory(Path.Combine(_state, "trace")).FullName;
        c.RecordDir = Directory.CreateDirectory(Path.Combine(_state, "record")).FullName;
        using var host = TestHost.Create(c);
        var health = Assert.IsType<NativeHealth>(new Front(host, new AuditLog(Path.Combine(_state, "audit.log"))).Handle("health", null).Result);
        Assert.Equal(Path.GetDirectoryName(health.LatchPath), health.StateDir);
        Assert.Equal(_state, health.StateDir);
        Assert.Equal("environment", health.StateDirFrom);
        Assert.Equal(Path.Combine(_state, "trace"), health.TraceDir);
        Assert.Equal(Path.Combine(_state, "record"), health.RecordDir);
    }

    [Fact]
    public void Health_WithALatchInMemory_HasNoStateFolder()
    {
        var c = HostTests.Config("");
        c.TraceDir = _state;
        using var host = TestHost.Create(c);
        var r = new Front(host, new AuditLog(Path.Combine(_state, "audit.log"))).Handle("health", null);
        var health = Assert.IsType<NativeHealth>(r.Result);
        Assert.Null(health.LatchPath);
        Assert.Null(health.StateDir);
        Assert.Null(health.StateDirFrom);
        Assert.Equal(_state, health.TraceDir);
        Assert.Null(health.RecordDir);
        var b = Body(r);
        Assert.Equal(JsonValueKind.Null, b.GetProperty("stateDir").ValueKind);
        Assert.Equal(JsonValueKind.Null, b.GetProperty("stateDirFrom").ValueKind);
        Assert.Equal(JsonValueKind.Null, b.GetProperty("recordDir").ValueKind);
    }

    /// policy/cases/golden/health-folders.json, which ediabasd/src/health.zig's "health: the shared
    /// folder cases" reads too: the same config and environment give both engines the same keys,
    /// in the same order, and the same folders.
    [Fact]
    public void Health_FolderCases()
    {
        var text = File.ReadAllText(GoldenFile("health-folders.json"));
        using var file = JsonDocument.Parse(text);
        var keys = file.RootElement.GetProperty("keys").EnumerateArray().Select(k => k.GetString()).ToArray();
        var n = 0;
        foreach (var c in file.RootElement.GetProperty("cases").EnumerateArray())
        {
            var name = c.GetProperty("name").GetString();
            var root = Directory.CreateDirectory(Path.Combine(_state, "case" + n++)).FullName;
            string Rooted(string s) => s.Replace("$ROOT", root);
            var path = Path.Combine(root, "config.json");
            File.WriteAllText(path, Rooted(c.GetProperty("config").GetRawText()));
            var env = c.GetProperty("env").EnumerateObject().ToDictionary(p => p.Name, p => (string?)Rooted(p.Value.GetString()!));
            var (config, errors) = NativeConfig.Load(path, env);
            Assert.True(config != null, name + ": " + string.Join("; ", errors));
            using var host = TestHost.Create(config!);
            var b = Body(new Front(host, new AuditLog(Path.Combine(root, "audit.log"))).Handle("health", null));
            Assert.Equal(keys, b.EnumerateObject().Select(p => p.Name).ToArray());
            Assert.Equal(["latchPath", "stateDir", "stateDirFrom", "traceDir", "recordDir"], c.GetProperty("expect").EnumerateObject().Select(p => p.Name).ToArray());
            foreach (var want in c.GetProperty("expect").EnumerateObject())
            {
                var got = b.GetProperty(want.Name);
                Assert.True(want.Value.ValueKind == got.ValueKind, $"{name}: {want.Name} is {got.GetRawText()}");
                if (want.Value.ValueKind == JsonValueKind.String)
                {
                    Assert.Equal(Rooted(want.Value.GetString()!), got.GetString());
                }
            }
        }

        Assert.Equal(10, n);
    }

    static string GoldenFile(string name)
    {
        for (var dir = new DirectoryInfo(AppContext.BaseDirectory); dir != null; dir = dir.Parent)
        {
            var candidate = Path.Combine(dir.FullName, "policy", "cases", "golden", name);
            if (File.Exists(candidate)) return candidate;
        }

        throw new FileNotFoundException("policy/cases/golden/" + name + " not found above " + AppContext.BaseDirectory);
    }

    [Fact]
    public void Health_ListsCableHolders()
    {
        var c = HostTests.Config(_state);
        c.Port = "/dev/does-not-exist-ediabasd";
        string? asked = null;
        using var host = new EdiabasdHost(c, () => throw new InvalidOperationException("no cable"),
            gateIdentity: TestHost.OwnGate, cableHolders: p => { asked = p; return [new CableHolder(4242, "screen")]; });
        var r = new Front(host, new AuditLog(Path.Combine(_state, "audit.log"))).Handle("health", null);
        var health = Assert.IsType<NativeHealth>(r.Result);
        Assert.Equal(new CableHolder(4242, "screen"), Assert.Single(health.Cable.Holders));
        Assert.Equal("/dev/does-not-exist-ediabasd", asked);
        using var doc = JsonDocument.Parse(JsonSerializer.Serialize(r.Result, ApiJson.Options));
        var holder = doc.RootElement.GetProperty("cable").GetProperty("holders")[0];
        Assert.Equal(4242, holder.GetProperty("pid").GetInt32());
        Assert.Equal("screen", holder.GetProperty("name").GetString());
        // A lookup that answered has no holdersFailed (health.zig gives none either).
        Assert.False(doc.RootElement.GetProperty("cable").TryGetProperty("holdersFailed", out _));
    }

    [Fact]
    public void Health_gives_the_hosts_own_cable_when_it_has_one()
    {
        // A configured port: the installed engine's health asks libkline about it and for its
        // holders. The control below shows that path counts.
        var c = HostTests.Config(_state);
        c.Port = TestHost.NoPort;
        var holders = 0;
        var own = 0;
        using var host = new EdiabasdHost(c, () => throw new InvalidOperationException("no cable"), new MemoryLatch(), TestHost.OwnGate,
            _ => { holders++; return []; }, () => { own++; return new CableHealth("replay", "/recordings/one.jsonl", null, []); });
        var r = new Front(host, new AuditLog(Path.Combine(_state, "audit.log"))).Handle("health", null);
        var cable = Assert.IsType<NativeHealth>(r.Result).Cable;
        Assert.Equal("replay", cable.State);
        Assert.Equal("/recordings/one.jsonl", cable.Port);
        Assert.Null(cable.Latency);
        Assert.Empty(cable.Holders);
        Assert.Equal(1, own);
        Assert.Equal(0, holders);
        using (var doc = JsonDocument.Parse(JsonSerializer.Serialize(r.Result, ApiJson.Options)))
        {
            Assert.Equal("{\"state\":\"replay\",\"port\":\"/recordings/one.jsonl\",\"latency\":null,\"holders\":[]}", doc.RootElement.GetProperty("cable").GetRawText());
        }

        // With no port configured, a host with its own cable has no port to resolve: it does
        // not look for an FTDI cable, so a job's holder check asks nothing.
        c.Port = null;
        Assert.Null(host.ResolvePort());
        Assert.Null(host.CableBusy());
        Assert.Equal(0, holders);

        // The control: the same config and holder lookup without an own cable asks for the
        // port's holders, and the cable is not the replay's.
        c.Port = TestHost.NoPort;
        using var installed = new EdiabasdHost(c, () => throw new InvalidOperationException("no cable"), new MemoryLatch(), TestHost.OwnGate,
            _ => { holders++; return []; });
        var control = Assert.IsType<NativeHealth>(new Front(installed, new AuditLog(Path.Combine(_state, "audit.log"))).Handle("health", null).Result);
        Assert.Equal(1, holders);
        Assert.NotEqual("replay", control.Cable.State);
        Assert.Null(installed.OwnCable);
        Assert.Equal(1, own);
    }

    [Fact]
    public void Health_WhenTheHolderLookupFails_ListsNoHolders_AndSaysItFailed()
    {
        var c = HostTests.Config(_state);
        c.Port = "/dev/does-not-exist-ediabasd";
        using var host = new EdiabasdHost(c, () => throw new InvalidOperationException("no cable"),
            gateIdentity: TestHost.OwnGate, cableHolders: _ => throw new InvalidOperationException("kline_cable_holders failed"));
        var r = new Front(host, new AuditLog(Path.Combine(_state, "audit.log"))).Handle("health", null);
        Assert.True(r.Ok);
        var cable = Assert.IsType<NativeHealth>(r.Result).Cable;
        Assert.Empty(cable.Holders);
        Assert.True(cable.HoldersFailed);
        using var doc = JsonDocument.Parse(JsonSerializer.Serialize(r.Result, ApiJson.Options));
        var json = doc.RootElement.GetProperty("cable");
        // health.zig's keys, in its order (latency is the process's last session's, so not pinned).
        Assert.Equal(["state", "port", "latency", "holders", "holdersFailed"], json.EnumerateObject().Select(p => p.Name).ToArray());
        Assert.True(json.GetProperty("holdersFailed").GetBoolean());
    }

    [Fact]
    public void Unlatch_IsNotAStdioMethod()
    {
        _host.Latch.Set(RefusalLatchTests.Info());
        var r = Call("unlatch");
        Assert.Equal(ApiErrors.BadRequest, r.Error!.Code);
        Assert.NotNull(_host.Latch.Current);
    }

    [Fact]
    public void Health_ReportsApprovals()
    {
        _host.Approvals.Current = new ApprovalList(["X:Y@111111111111"]);
        var health = Assert.IsType<NativeHealth>(Call("health").Result);
        Assert.Equal(1, health.Approvals.Pinned);
        Assert.Equal(["X:Y@111111111111"], health.Approvals.Entries);
        Assert.NotEmpty(health.Approvals.Hash);
    }

    [Fact]
    public void Health_ReReadsTheConfigFirst()
    {
        var path = Path.Combine(_state, "config.json");
        File.WriteAllText(path, "{\"ecuPath\": " + JsonSerializer.Serialize(EdiabasLib.Native.Tests.TestPaths.UpstreamTestEcu) + ", \"reviewedJobs\": [\"X:Y@111111111111\"]}");
        var c = HostTests.Config(_state);
        c.ConfigPath = path;
        using var host = TestHost.Create(c);
        var front = new Front(host, new AuditLog(Path.Combine(_state, "audit2.log")));
        var health = Assert.IsType<NativeHealth>(front.Handle("health", null).Result);
        Assert.Equal(1, health.Approvals.Pinned);
    }

    [Fact]
    public void Health_ReportsAFailedReRead_AndClearsItAfterAGoodOne()
    {
        var path = Path.Combine(_state, "config.json");
        var good = "{\"ecuPath\": " + JsonSerializer.Serialize(EdiabasLib.Native.Tests.TestPaths.UpstreamTestEcu) + ", \"reviewedJobs\": [\"X:Y@111111111111\"]}";
        File.WriteAllText(path, good);
        var c = HostTests.Config(_state);
        c.ConfigPath = path;
        using var host = TestHost.Create(c);
        var front = new Front(host, new AuditLog(Path.Combine(_state, "audit2.log")));
        Assert.Null(Assert.IsType<NativeHealth>(front.Handle("health", null).Result).ApprovalsProblem);

        File.WriteAllText(path, "{");
        var r = front.Handle("health", null);
        var health = Assert.IsType<NativeHealth>(r.Result);
        Assert.StartsWith(path + ": ", health.ApprovalsProblem);
        Assert.Equal(1, health.Approvals.Pinned);
        using var doc = JsonDocument.Parse(JsonSerializer.Serialize(r.Result, ApiJson.Options));
        Assert.Equal(health.ApprovalsProblem, doc.RootElement.GetProperty("approvalsProblem").GetString());

        File.WriteAllText(path, good);
        Assert.Null(Assert.IsType<NativeHealth>(front.Handle("health", null).Result).ApprovalsProblem);
    }

    [Fact]
    public void Health_ApprovalsProblem_IsNull_ForAConfigBuiltInCode()
    {
        using var doc = JsonDocument.Parse(JsonSerializer.Serialize(Call("health").Result, ApiJson.Options));
        Assert.Equal(JsonValueKind.Null, doc.RootElement.GetProperty("approvalsProblem").ValueKind);
    }

    [Fact]
    public void Health_ReportsTheLatchFilesPath()
    {
        var r = Call("health");
        Assert.Equal(Path.Combine(_state, "latch.json"), Assert.IsType<NativeHealth>(r.Result).LatchPath);
        using var doc = JsonDocument.Parse(JsonSerializer.Serialize(r.Result, ApiJson.Options));
        Assert.Equal(Path.Combine(_state, "latch.json"), doc.RootElement.GetProperty("latchPath").GetString());
    }

    [Fact]
    public void Health_LatchPath_IsNull_ForALatchInMemory()
    {
        using var host = TestHost.Create(HostTests.Config(_state), latch: new MemoryLatch());
        var front = new Front(host, new AuditLog(Path.Combine(_state, "audit2.log")));
        Assert.Null(Assert.IsType<NativeHealth>(front.Handle("health", null).Result).LatchPath);
    }

    [Fact]
    [System.Runtime.Versioning.UnsupportedOSPlatform("windows")]
    public void TheAuditLog_IsMode0600()
    {
        if (OperatingSystem.IsWindows()) return;
        var dir = Path.Combine(_state, "fresh", "nested");
        var log = Path.Combine(dir, "audit.log");
        new AuditLog(log).Write(DateTimeOffset.UtcNow, "health", 200, null, 1, null, null, null);
        Assert.Equal(UnixFileMode.UserRead | UnixFileMode.UserWrite, File.GetUnixFileMode(log));
        Assert.Equal(UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute, File.GetUnixFileMode(dir));
    }
}
