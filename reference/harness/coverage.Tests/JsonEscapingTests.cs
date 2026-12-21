using System.Globalization;
using System.Text;
using System.Text.Json;
using Coverage;

namespace Coverage.Tests;

/// policy/cases/golden/json-escaping.txt: how `coverage run`'s two writers escape a string. The calls file
/// is serialized with Program.CallsOptions (System.Text.Json's default encoder), the records with
/// Jsonl.Write (UnsafeRelaxedJsonEscaping). Read by the Zig tests, whose writers must give the
/// same. Lines:
///   `calls FROM-TO` / `record FROM-TO`: a range of BMP code points (hex, surrogates left out) that
///     writer escapes when the character stands alone in a string;
///   `case HEX<TAB>CALLS<TAB>RECORD`: the string of the UTF-16 code units HEX (4 hex digits each),
///     then each writer's JSON text for it, quotes included, as .NET writes it.
public sealed class JsonEscapingTests
{
    const string FileName = "json-escaping.txt";

    static string Calls(string s) => JsonSerializer.Serialize(s, Program.CallsOptions);

    /// The record writer's text for s: Jsonl.Write of a record whose run is s, its run field cut
    /// out (the record's first field, `{"run":` then the string then `,"index":`).
    static string Record(string s)
    {
        var line = Jsonl.Write(new JobRecord(s, 0, "", "", true, null, []));
        const string head = "{\"run\":";
        var end = line.IndexOf(",\"index\":", StringComparison.Ordinal);
        Assert.StartsWith(head, line);
        return line[head.Length..end];
    }

    static string Hex(string s) => string.Concat(s.Select(c => ((int)c).ToString("X4", CultureInfo.InvariantCulture)));

    static IEnumerable<string> Ranges(string name, Func<string, string> write)
    {
        int? start = null;
        for (var cp = 0; cp <= 0x10000; cp++)
        {
            var escaped = false;
            if (cp < 0x10000 && (cp < 0xD800 || cp > 0xDFFF))
            {
                var s = ((char)cp).ToString();
                escaped = write(s) != "\"" + s + "\"";
            }
            else if (cp >= 0xD800 && cp <= 0xDFFF)
            {
                continue; // a lone surrogate is not text a UTF-8 input can hold
            }

            if (escaped && start == null) start = cp;
            if (!escaped && start != null)
            {
                yield return $"{name} {start:X4}-{cp - 1:X4}";
                start = null;
            }
        }
    }

    [Fact]
    public void Json_escaping_is_what_the_writers_give()
    {
        var lines = new List<string>
        {
            "# What coverage run's writers escape (reference/harness/coverage.Tests/JsonEscapingTests.cs); never edited by hand.",
        };
        lines.AddRange(Ranges("calls", Calls));
        lines.AddRange(Ranges("record", Record));
        var cases = new List<string>();
        for (var c = 0; c < 0x80; c++) cases.Add(((char)c).ToString());
        cases.AddRange(["\u0080", "\u009F", "\u00A0", "\u00AD", "\u00E4", "\u00FF", "\u0100", "\u2028", "\u2029", "\u20AC", "\uFEFF", "\uFFFD", "\uFFFF", "\U0001F600", "\uD800", "\uDC00",
            "a\"b\\c<d>&'+`\u00E4\U0001F600z"]);
        foreach (var s in cases) lines.Add($"case {Hex(s)}\t{Calls(s)}\t{Record(s)}");

        var text = string.Join("\n", lines) + "\n";
        Assert.DoesNotContain("\t\t", text);
        Golden.Check(FileName, text);
    }
}
