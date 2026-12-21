using System.Globalization;
using System.Text.Json;
using EdiabasAgent.Core;

namespace EdiabasAgent.Tests;

/// <summary>
/// The jsonReal cases of policy/cases/golden/numeric-cases.json were made with System.Text.Json's default
/// options. The service writes a real result through ApiJson.Options: the same text must come out,
/// or the Zig job service, which writes the cases' text, would differ from the agent.
/// </summary>
public class JsonRealTests
{
    [Fact]
    public void The_service_writes_a_real_as_the_json_real_cases_say()
    {
        using var doc = JsonDocument.Parse(File.ReadAllText(RequestCasesTests.GoldenPath("numeric-cases.json")));
        var cases = doc.RootElement.GetProperty("jsonReal").EnumerateArray().ToList();
        Assert.NotEmpty(cases);
        foreach (var c in cases)
        {
            var bits = long.Parse(c.GetProperty("bits").GetString()!, NumberStyles.HexNumber, CultureInfo.InvariantCulture);
            Assert.Equal(c.GetProperty("text").GetString(), JsonSerializer.Serialize(BitConverter.Int64BitsToDouble(bits), ApiJson.Options));
        }
    }
}
