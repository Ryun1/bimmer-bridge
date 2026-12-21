using EdiabasAgent.Core;

namespace EdiabasAgent.Tests;

public class RequestParsingTests
{
    private static string? Param(ApiFailure f) => ((ParameterDetails)f.Error.Details!).Parameter;

    [Fact]
    public void Query()
    {
        static KeyValuePair<string, IReadOnlyList<string?>> Kv(string k, params string?[] v) => new(k, v);

        var ok = RequestParsing.ParseQuery([Kv("ecu", "NVE_65"), Kv("comments", "false")], "ecu", "job", "filter", "comments").Value!;
        Assert.Equal("NVE_65", ok.Get("ecu"));
        Assert.Null(ok.Get("job"));

        Assert.Equal("x", Param(RequestParsing.ParseQuery([Kv("x", "1")], "ecu").Failure!));
        Assert.Equal("ecu", Param(RequestParsing.ParseQuery([Kv("ecu", "A", "B")], "ecu").Failure!));
        Assert.Equal("ECU", Param(RequestParsing.ParseQuery([Kv("ECU", "A")], "ecu").Failure!));
    }

    [Fact]
    public void Nonce_Accepted()
    {
        Assert.Null(RequestParsing.CheckNonce("00112233445566778899aabbccddeeff"));
    }

    [Theory]
    [InlineData(null)]
    [InlineData("")]
    [InlineData("0112233445566778899aabbccddeeff")]
    [InlineData("00112233445566778899aabbccddeeff0")]
    [InlineData("00112233445566778899AABBCCDDEEFF")]
    [InlineData("00112233445566778899aabbccddeefg")]
    [InlineData("00112233445566778899aabbccddeef ")]
    [InlineData("00112233445566778899aabbccddeef\n")]
    [InlineData("\u0660\u0661\u0662\u0663\u0664\u0665\u0666\u0667\u0668\u0669aabbccddeeff0011223344")]
    public void Nonce_Shape(string? nonce)
    {
        var f = RequestParsing.CheckNonce(nonce)!;
        Assert.Equal(400, f.Status);
        Assert.Equal("bad_request", f.Error.Code);
        Assert.Equal("nonce", Param(f));
    }
}
