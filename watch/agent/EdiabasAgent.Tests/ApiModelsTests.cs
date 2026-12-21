using System.Text.Json;
using EdiabasAgent.Core;

namespace EdiabasAgent.Tests;

public class ApiModelsTests
{
    [Fact]
    public void Error_Shape()
    {
        var json = ApiJson.Serialize(ApiErrors.Create(ApiErrors.Unauthorized, "Missing or invalid bearer token."));
        Assert.Equal("""{"error":{"code":"unauthorized","message":"Missing or invalid bearer token.","details":null}}""", json);
    }

    [Fact]
    public void Error_WithDetails()
    {
        var json = ApiJson.Serialize(ApiErrors.Create(ApiErrors.PathNotAllowed, "m", new ReasonDetails("outside_roots")));
        Assert.Equal("""{"error":{"code":"path_not_allowed","message":"m","details":{"reason":"outside_roots"}}}""", json);
    }

    [Fact]
    public void Hello_Shape()
    {
        Assert.Equal(
            """{"agent":"ediabas-bridge-agent","proof":"496e963110d8963be46b16878c70fbd5003960c525362880c4f7514a06a608bd"}""",
            ApiJson.Serialize(new HelloResponse(HealthResponse.AgentName, "496e963110d8963be46b16878c70fbd5003960c525362880c4f7514a06a608bd")));
    }

    [Theory]
    [InlineData("bad_request", 400)]
    [InlineData("internal_error", 500)]
    [InlineData("path_not_allowed", 403)]
    [InlineData("file_not_found", 404)]
    [InlineData("window_not_found", 404)]
    [InlineData("window_minimized", 409)]
    [InlineData("desktop_unavailable", 503)]
    [InlineData("capture_busy", 503)]
    [InlineData("capture_failed", 500)]
    [InlineData("something_new", 500)]
    public void Status(string code, int status)
    {
        Assert.Equal(status, ApiErrors.Status(code));
    }

    [Fact]
    public void ErrorCodes()
    {
        Assert.Equal("unauthorized", ApiErrors.Unauthorized);
        Assert.Equal("forbidden", ApiErrors.Forbidden);
        Assert.Equal("not_found", ApiErrors.NotFound);
        Assert.Equal("method_not_allowed", ApiErrors.MethodNotAllowed);
        Assert.Equal("internal_error", ApiErrors.InternalError);
    }

    [Fact]
    public void Health_Shape_CamelCaseAndExplicitNulls()
    {
        var h = new HealthResponse(
            Agent: HealthResponse.AgentName,
            Version: "0.1.0",
            StartedAt: ApiFormat.Timestamp(new DateTimeOffset(2026, 11, 21, 15, 4, 5, 999, TimeSpan.Zero)),
            UptimeSeconds: 512,
            Os: new OsInfo("Microsoft Windows 10.0.26100", "Arm64", "X86"),
            User: "user",
            Elevated: false,
            SessionId: 1,
            BindAddress: "192.168.64.3",
            Port: 8765,
            Gateway: null,
            ConflictingProcesses: [new ConflictingProcess("INPALOAD", 4312)],
            Capabilities: ["capture", "logs"],
            RemoteShells: ["sshd"]);

        using var doc = JsonDocument.Parse(ApiJson.Serialize(h));
        var root = doc.RootElement;
        string[] expected =
        [
            "agent", "version", "startedAt", "uptimeSeconds", "os", "user", "elevated", "sessionId",
            "bindAddress", "port", "gateway", "conflictingProcesses", "capabilities", "remoteShells",
        ];
        Assert.Equal(expected, root.EnumerateObject().Select(p => p.Name).ToArray());
        Assert.Equal("ediabas-bridge-agent", root.GetProperty("agent").GetString());
        Assert.Equal("2026-11-21T15:04:05Z", root.GetProperty("startedAt").GetString());
        Assert.Equal(JsonValueKind.Null, root.GetProperty("gateway").ValueKind);
        Assert.Equal(512, root.GetProperty("uptimeSeconds").GetInt64());
        Assert.Equal(JsonValueKind.False, root.GetProperty("elevated").ValueKind);
        var os = root.GetProperty("os");
        Assert.Equal(["description", "osArchitecture", "processArchitecture"], os.EnumerateObject().Select(p => p.Name).ToArray());
        var cp = root.GetProperty("conflictingProcesses")[0];
        Assert.Equal("INPALOAD", cp.GetProperty("name").GetString());
        Assert.Equal(4312, cp.GetProperty("pid").GetInt32());
        Assert.Equal("""["capture","logs"]""", root.GetProperty("capabilities").GetRawText());
        Assert.Equal("""["sshd"]""", root.GetProperty("remoteShells").GetRawText());
    }

    [Fact]
    public void Health_RemoteShellsNotChecked_IsAnExplicitNull()
    {
        var h = new HealthResponse(
            HealthResponse.AgentName, "0.1.0", "2026-11-21T15:04:05Z", 512, new OsInfo("Windows", "Arm64", "X86"), "user", false, 1,
            "192.168.64.3", 8765, null, [], [], RemoteShells: null);

        using var doc = JsonDocument.Parse(ApiJson.Serialize(h));
        Assert.Equal(JsonValueKind.Null, doc.RootElement.GetProperty("remoteShells").ValueKind);
    }

    [Fact]
    public void Windows_Shape()
    {
        var w = new WindowsResponse(
        [
            new WindowInfo("0x000A0B2C", "INPA - BMW Group", "INPALOAD", 4312, new Bounds(0, 0, 1280, 800), false),
            new WindowInfo("0x00000001", "x", null, 7, new Bounds(-32000, -32000, 160, 28), true),
        ]);
        var json = ApiJson.Serialize(w);
        Assert.Equal(
            """{"windows":[{"handle":"0x000A0B2C","title":"INPA - BMW Group","processName":"INPALOAD","pid":4312,"bounds":{"x":0,"y":0,"width":1280,"height":800},"minimized":false},{"handle":"0x00000001","title":"x","processName":null,"pid":7,"bounds":{"x":-32000,"y":-32000,"width":160,"height":28},"minimized":true}]}""",
            json);
    }

    [Theory]
    [InlineData(0x000A0B2CL, "0x000A0B2C")]
    [InlineData(0L, "0x00000000")]
    [InlineData(0xFFFFFFFFL, "0xFFFFFFFF")]
    [InlineData(0xABCL, "0x00000ABC")]
    public void Handle_Format(long value, string expected)
    {
        Assert.Equal(expected, ApiFormat.Handle(value));
    }

    [Fact]
    public void Timestamp_IsUtcSecondsWithZ()
    {
        var t = new DateTimeOffset(2026, 11, 21, 16, 4, 5, 500, TimeSpan.FromHours(1));
        Assert.Equal("2026-11-21T15:04:05Z", ApiFormat.Timestamp(t));
    }

    [Fact]
    public void Serialize_NonAsciiTitle_IsValidJson()
    {
        var w = new WindowsResponse([new WindowInfo("0x00000001", "Fahrzeug \u00fc \"x\" \\ </script>", null, 1, new Bounds(0, 0, 1, 1), false)]);
        using var doc = JsonDocument.Parse(ApiJson.Serialize(w));
        Assert.Equal("Fahrzeug \u00fc \"x\" \\ </script>", doc.RootElement.GetProperty("windows")[0].GetProperty("title").GetString());
    }

    /// <summary>A <see cref="HealthResponse"/> with every field set.</summary>
    private static HealthResponse SampleHealth() => new(
        Agent: HealthResponse.AgentName,
        Version: "0.1.0",
        StartedAt: "2026-11-21T15:04:05Z",
        UptimeSeconds: 512,
        Os: new OsInfo("Microsoft Windows 10.0.26100", "Arm64", "X86"),
        User: "user",
        Elevated: true,
        SessionId: 1,
        BindAddress: "192.168.64.3",
        Port: 8765,
        Gateway: "192.168.64.1",
        ConflictingProcesses: [new ConflictingProcess("INPALOAD", 4312)],
        Capabilities: ["capture", "logs"],
        RemoteShells: ["sshd"]);

    [Fact]
    public void Health_has_what_the_watch_server_reads_and_nothing_of_EDIABAS()
    {
        using var doc = JsonDocument.Parse(ApiJson.SerializeToUtf8(SampleHealth()));
        var keys = doc.RootElement.EnumerateObject().Select(p => p.Name).Order().ToArray();
        Assert.Equal(
            new[] { "agent", "bindAddress", "capabilities", "conflictingProcesses", "elevated", "gateway", "os", "port", "remoteShells", "sessionId", "startedAt", "uptimeSeconds", "user", "version" },
            keys);
        Assert.Equal("ediabas-bridge-agent", doc.RootElement.GetProperty("agent").GetString());
    }
}
