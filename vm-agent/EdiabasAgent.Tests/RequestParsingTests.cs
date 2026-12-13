using System.Text;
using EdiabasAgent.Core;

namespace EdiabasAgent.Tests;

public class RequestParsingTests
{
    private static byte[] B(string s) => Encoding.UTF8.GetBytes(s);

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

    [Theory]
    [InlineData(null, true, true)]
    [InlineData("true", false, true)]
    [InlineData("false", true, false)]
    [InlineData("TRUE", true, null)]
    [InlineData("1", true, null)]
    [InlineData("", true, null)]
    public void ParseBool(string? value, bool absent, bool? expected)
    {
        Assert.Equal(expected, RequestParsing.ParseBool(value, absent));
    }

    [Fact]
    public void ParseDetail_OnlyForTheJobList()
    {
        Assert.Null(RequestParsing.ParseDetail("true", null, null, out var on));
        Assert.True(on);
        Assert.Null(RequestParsing.ParseDetail(null, null, null, out var absent));
        Assert.False(absent);
        Assert.Null(RequestParsing.ParseDetail("false", "FS_LESEN", null, out var off));
        Assert.False(off);

        foreach (var (job, table) in new[] { ((string?)null, (string?)"FORTTEXTE"), ("FS_LESEN", null) })
        {
            var f = RequestParsing.ParseDetail("true", job, table, out var d)!;
            Assert.Equal(ApiErrors.BadRequest, f.Error.Code);
            Assert.Equal("detail", ((ParameterDetails)f.Error.Details!).Parameter);
            Assert.False(d);
        }

        Assert.NotNull(RequestParsing.ParseDetail("yes", null, null, out _));
    }

    [Fact]
    public void Filter()
    {
        Assert.Null(RequestParsing.CheckFilter(null));
        Assert.Null(RequestParsing.CheckFilter("status_"));
        Assert.NotNull(RequestParsing.CheckFilter(new string('a', 65)));
        Assert.NotNull(RequestParsing.CheckFilter("a\nb"));
        Assert.NotNull(RequestParsing.CheckFilter("ä"));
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
