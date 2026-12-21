using EdiabasAgent.Core;

namespace EdiabasAgent.Tests;

public class ApiModelsTests
{
    [Fact]
    public void Error_Shape()
    {
        var json = ApiJson.Serialize(ApiErrors.Create(ApiErrors.InternalError, "Something failed."));
        Assert.Equal("""{"error":{"code":"internal_error","message":"Something failed.","details":null}}""", json);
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
        Assert.Equal("bad_request", ApiErrors.BadRequest);
        Assert.Equal("internal_error", ApiErrors.InternalError);
    }
}
