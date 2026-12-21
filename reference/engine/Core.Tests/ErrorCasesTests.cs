using System.Globalization;
using System.Text;
using System.Text.Json.Nodes;
using EdiabasAgent.Core;

namespace EdiabasAgent.Tests;

/// <summary>
/// policy/cases/golden/error-cases.json: the failure EdiabasErrorMap gives for every EDIABAS error code
/// from 0 to 400 and every native code from 9000 to 9010, each with the text "T". The Zig job
/// service maps the same codes and must give the same. With BIMMER_WRITE_FIXTURES=1 the test
/// writes the file instead of comparing it.
/// </summary>
public class ErrorCasesTests
{
    private const string FileName = "error-cases.json";

    private const string Comment =
        "The failure the agent reports for an EDIABAS error code and text: EdiabasErrorMap.Failure(code, text) for every code from 0 to 400 and from 9000 to 9010, each with the text T. " +
        "expect is the error as the stdio front (reference/engine/ediabasd-net) writes it, preceded by the failure's HTTP status. " +
        "Written and checked by reference/engine/Core.Tests/ErrorCasesTests.cs (BIMMER_WRITE_FIXTURES=1 writes it).";

    private const string Text = "T";

    private static IEnumerable<int> Codes => Enumerable.Range(0, 401).Concat(Enumerable.Range(9000, 11));

    [Fact]
    public void Fixture_is_what_dotnet_gives()
    {
        var path = RequestCasesTests.GoldenPath(FileName);
        var text = Build();
        Assert.Equal(text, Build());
        RequestCasesTests.AssertMachineIndependent(text);

        if (Environment.GetEnvironmentVariable("BIMMER_WRITE_FIXTURES") == "1")
        {
            File.WriteAllText(path, text, new UTF8Encoding(false));
            return;
        }

        Assert.Equal(text, File.ReadAllText(path));
    }

    [Theory]
    [InlineData(9001, "cable_not_found")]
    [InlineData(9002, "cable_in_use")]
    [InlineData(9003, "cable_unsupported")]
    [InlineData(9004, "cable_permission")]
    [InlineData(9005, "frame_refused")]
    [InlineData(9006, "needs_car")]
    [InlineData(9007, "ediabas_error")]
    [InlineData(9008, "variant_changed")]
    [InlineData(9000, "ediabas_error")]
    [InlineData(9009, "ediabas_error")]
    [InlineData(9010, "ediabas_error")]
    public void The_native_codes_map_as_documented(int code, string expected)
    {
        Assert.Equal(expected, EdiabasErrorMap.Failure(code, Text).Error.Code);
    }

    private static string Build()
    {
        var sb = new StringBuilder();
        sb.Append("{\n");
        sb.Append("  \"comment\": ").Append(RequestCasesTests.Json(JsonValue.Create(Comment))).Append(",\n");
        sb.Append("  \"cases\": [\n");
        var codes = Codes.ToList();
        for (var i = 0; i < codes.Count; i++)
        {
            var expect = RequestCasesTests.FrontError(EdiabasErrorMap.Failure(codes[i], Text));
            sb.Append("    { \"code\": ").Append(codes[i].ToString(CultureInfo.InvariantCulture))
                .Append(", \"text\": \"").Append(Text)
                .Append("\", \"expect\": ").Append(RequestCasesTests.Json(expect))
                .Append(i < codes.Count - 1 ? " },\n" : " }\n");
        }

        sb.Append("  ]\n}\n");
        return sb.ToString();
    }
}
