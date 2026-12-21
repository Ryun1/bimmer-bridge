using System.Text;
using EdiabasAgent.Core;

namespace EdiabasAgent.Tests;

/// <summary>
/// policy/cases/win1252-cases.json is what .NET says about each Windows-1252 byte: the character it
/// decodes to, its invariant upper and lower case, and three character classes. The Zig engine's
/// table is checked against the same file, so its casing and white space match the agent's.
/// With BIMMER_WRITE_FIXTURES=1 the test writes the file instead of comparing it.
/// </summary>
public class Win1252CasesTests
{
    [Fact]
    public void Fixture_is_what_dotnet_gives()
    {
        var path = Path.Combine(JobPolicyTests.PolicyDir(), "cases", "win1252-cases.json");
        var text = Build();

        if (Environment.GetEnvironmentVariable("BIMMER_WRITE_FIXTURES") == "1")
        {
            File.WriteAllText(path, text, new UTF8Encoding(false));
            return;
        }

        Assert.Equal(text, File.ReadAllText(path));
    }

    private static string Build()
    {
        var sb = new StringBuilder();
        sb.Append("{\n");
        sb.Append("  \"comment\": \"Each Windows-1252 byte as .NET sees it: cp is Win1252.Encoding.GetString, upper and lower are char.ToUpperInvariant and char.ToLowerInvariant, the flags are char.IsLower, char.IsLetterOrDigit and char.IsWhiteSpace. Written and checked by reference/engine/Core.Tests/Win1252CasesTests.cs (BIMMER_WRITE_FIXTURES=1 writes it).\",\n");
        sb.Append("  \"bytes\": [\n");
        for (var b = 0; b < 256; b++)
        {
            var c = Win1252.Encoding.GetString([(byte)b])[0];
            sb.Append("    {\"byte\": \"").Append(b.ToString("X2"))
                .Append("\", \"cp\": \"").Append(Hex(c))
                .Append("\", \"upper\": \"").Append(Hex(char.ToUpperInvariant(c)))
                .Append("\", \"lower\": \"").Append(Hex(char.ToLowerInvariant(c)))
                .Append("\", \"isLower\": ").Append(Bool(char.IsLower(c)))
                .Append(", \"letterOrDigit\": ").Append(Bool(char.IsLetterOrDigit(c)))
                .Append(", \"whiteSpace\": ").Append(Bool(char.IsWhiteSpace(c)))
                .Append(b < 255 ? "},\n" : "}\n");
        }

        sb.Append("  ]\n}\n");
        return sb.ToString();
    }

    private static string Hex(char c) => ((int)c).ToString("X4");

    private static string Bool(bool v) => v ? "true" : "false";
}
