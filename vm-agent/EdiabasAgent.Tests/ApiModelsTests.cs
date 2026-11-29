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
        var json = ApiJson.Serialize(ApiErrors.Create(ApiErrors.JobNotAllowed, "m", new JobRefusalDetails("NVE_65", "FS_LOESCHEN", "deny.substring:LOESCH")));
        Assert.Equal("""{"error":{"code":"job_not_allowed","message":"m","details":{"ecu":"NVE_65","job":"FS_LOESCHEN","rule":"deny.substring:LOESCH"}}}""", json);
    }

    [Fact]
    public void EdiabasError_ResultsUnread_OnlyWhenSet()
    {
        // An ordinary ediabas_error keeps its shape byte for byte; only unreadable results add the flag.
        Assert.Equal(
            """{"error":{"code":"ediabas_error","message":"m","details":{"errorCode":19,"errorText":"SYS-0008"}}}""",
            ApiJson.Serialize(ApiErrors.Create(ApiErrors.EdiabasError, "m", new EdiabasErrorDetails(19, "SYS-0008"))));
        Assert.Equal(
            """{"error":{"code":"ediabas_error","message":"m","details":{"errorCode":0,"errorText":"","resultsUnread":true}}}""",
            ApiJson.Serialize(ApiErrors.Create(ApiErrors.EdiabasError, "m", new EdiabasErrorDetails(0, "", ResultsUnread: true))));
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
    [InlineData("job_not_allowed", 403)]
    [InlineData("job_needs_review", 403)]
    [InlineData("ecu_not_found", 404)]
    [InlineData("job_not_found", 404)]
    [InlineData("cable_in_use", 409)]
    [InlineData("ediabas_error", 502)]
    [InlineData("ediabas_unavailable", 503)]
    [InlineData("job_timeout", 504)]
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
    public void Batch_Shape()
    {
        var item = new BatchItem(false, null, new ErrorDetail("not_run", "m", null));
        Assert.Equal(
            """{"items":[{"ok":false,"result":null,"error":{"code":"not_run","message":"m","details":null}}],"durationMs":3}""",
            ApiJson.Serialize(new BatchResponse([item], 3)));
    }

    [Fact]
    public void Describe_Shapes()
    {
        var list = new DescribeListResponse("NVE_65", null, 1, [new DescribeJobEntry("FS_LESEN", null, new JobVerdict(true, "allow.global", Review.NotRequired))], 4);
        Assert.Equal(
            """{"ecu":"NVE_65","variant":null,"jobCount":1,"jobs":[{"name":"FS_LESEN","comment":null,"verdict":{"allowed":true,"rule":"allow.global","review":"not_required"}}],"durationMs":4,"commentsCutOff":null}""",
            ApiJson.Serialize(list));

        var one = new DescribeJobResponse("NVE_65", "NVE_65", "FS_LESEN", "c", "84a516841ba7", new JobVerdict(true, "allow.global", Review.NotRequired), [new JobParameterInfo("A", "int", null)], [], 5);
        Assert.Equal(
            """{"ecu":"NVE_65","variant":"NVE_65","job":"FS_LESEN","comment":"c","descriptionHash":"84a516841ba7","verdict":{"allowed":true,"rule":"allow.global","review":"not_required"},"arguments":[{"name":"A","type":"int","comment":null}],"results":[],"durationMs":5}""",
            ApiJson.Serialize(one));

        Assert.Equal(
            """{"ecuPath":"C:\\EDIABAS\\ECU","count":1,"truncated":false,"files":[{"name":"NVE_65","type":"prg"}]}""",
            ApiJson.Serialize(new EcusResponse(@"C:\EDIABAS\ECU", 1, false, [new EcuFile("NVE_65", "prg")])));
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
            Ediabas: new EdiabasInfo(@"C:\EDIABAS\BIN\api32.dll", true, false, true, true),
            LastCableUseAt: null,
            PolicyVersion: 1,
            PolicySha256: new string('a', 64),
            Capabilities: ["ediabas"],
            Approvals: new ApprovalCounts(2, 1, ["A:B@b8ae0dd9d242", "C:D@7b69322a754f"], "0123456789ab"),
            TelegramsVersion: 1,
            TelegramsSha256: new string('b', 64),
            TelegramCheck: new TelegramCheckInfo("enforce", null),
            RemoteShells: ["sshd"]);

        using var doc = JsonDocument.Parse(ApiJson.Serialize(h));
        var root = doc.RootElement;
        string[] expected =
        [
            "agent", "version", "startedAt", "uptimeSeconds", "os", "user", "elevated", "sessionId",
            "bindAddress", "port", "gateway", "conflictingProcesses", "ediabas", "lastCableUseAt",
            "policyVersion", "policySha256", "capabilities", "approvals",
            "telegramsVersion", "telegramsSha256", "telegramCheck", "remoteShells",
        ];
        Assert.Equal(expected, root.EnumerateObject().Select(p => p.Name).ToArray());
        Assert.Equal("ediabas-bridge-agent", root.GetProperty("agent").GetString());
        Assert.Equal("2026-11-21T15:04:05Z", root.GetProperty("startedAt").GetString());
        Assert.Equal(JsonValueKind.Null, root.GetProperty("lastCableUseAt").ValueKind);
        Assert.Equal(JsonValueKind.Null, root.GetProperty("gateway").ValueKind);
        Assert.Equal(512, root.GetProperty("uptimeSeconds").GetInt64());
        Assert.Equal(JsonValueKind.False, root.GetProperty("elevated").ValueKind);
        var os = root.GetProperty("os");
        Assert.Equal(["description", "osArchitecture", "processArchitecture"], os.EnumerateObject().Select(p => p.Name).ToArray());
        var cp = root.GetProperty("conflictingProcesses")[0];
        Assert.Equal("INPALOAD", cp.GetProperty("name").GetString());
        Assert.Equal(4312, cp.GetProperty("pid").GetInt32());
        var ed = root.GetProperty("ediabas");
        Assert.Equal(@"C:\EDIABAS\BIN\api32.dll", ed.GetProperty("dllPath").GetString());
        Assert.True(ed.GetProperty("dllFound").GetBoolean());
        Assert.True(ed.GetProperty("heldOpen").GetBoolean());
        Assert.Equal(["dllPath", "dllFound", "loaded", "stuck", "heldOpen", "interface", "requireGate", "gate"], ed.EnumerateObject().Select(p => p.Name).ToArray());
        Assert.Equal(JsonValueKind.Null, ed.GetProperty("interface").ValueKind);
        Assert.Equal("""{"mode":"enforce","latch":null}""", root.GetProperty("telegramCheck").GetRawText());
        Assert.Equal("""["sshd"]""", root.GetProperty("remoteShells").GetRawText());
        Assert.Equal(JsonValueKind.False, ed.GetProperty("loaded").ValueKind);
        Assert.Equal(JsonValueKind.True, ed.GetProperty("stuck").ValueKind);
        Assert.Equal("""{"pinned":2,"ignored":1,"entries":["A:B@b8ae0dd9d242","C:D@7b69322a754f"],"hash":"0123456789ab"}""", root.GetProperty("approvals").GetRawText());
    }

    [Fact]
    public void Health_RemoteShellsNotChecked_IsAnExplicitNull()
    {
        var h = new HealthResponse(
            HealthResponse.AgentName, "0.1.0", "2026-11-21T15:04:05Z", 512, new OsInfo("Windows", "Arm64", "X86"), "user", false, 1,
            "192.168.64.3", 8765, null, [], new EdiabasInfo(@"C:\EDIABAS\BIN\api32.dll", true, false, false, false),
            null, 1, null, [], new ApprovalCounts(0, 0, [], ""), RemoteShells: null);

        using var doc = JsonDocument.Parse(ApiJson.Serialize(h));
        Assert.Equal(JsonValueKind.Null, doc.RootElement.GetProperty("remoteShells").ValueKind);
    }

    [Fact]
    public void GateInfo_Shape()
    {
        var info = new EdiabasInfo(@"C:\EDIABAS\BIN\api32.dll", true, false, false, false, "GATE:OBD", true, new GateInfo("enforce", "enforce", 2, "5582f713aa89"));
        Assert.Equal(
            """{"iniMode":"enforce","loadedMode":"enforce","loadedRule":2,"loadedList":"5582f713aa89"}""",
            JsonDocument.Parse(ApiJson.Serialize(info)).RootElement.GetProperty("gate").GetRawText());
    }

    /// <summary>No request through the gate yet (all null) is not the same as a gate whose
    /// <c>CHECK</c> line did not report its mode (a DLL from before 0.10.0): that one is
    /// <c>unreported</c>.</summary>
    [Fact]
    public void GateInfo_From_TheLastCheck()
    {
        Assert.Equal(new GateInfo("enforce", null, null, null), GateInfo.From("enforce", null));
        Assert.Equal(new GateInfo("enforce", "unreported", null, null), GateInfo.From("enforce", new GateLog.Check(null, null, null)));
        Assert.Equal(new GateInfo("log", "enforce", 2, "5582f713aa89"), GateInfo.From("log", new GateLog.Check("enforce", 2, "5582f713aa89")));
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
}
