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
        _host = new EdiabasdHost(HostTests.Config(_state), () =>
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

    [Fact]
    public void Unlatch_IsNotAStdioMethod()
    {
        _host.Latch.Set(RefusalLatchTests.Info());
        var r = Call("unlatch");
        Assert.Equal(ApiErrors.BadRequest, r.Error!.Code);
        Assert.NotNull(_host.Latch.Current);
    }
}
