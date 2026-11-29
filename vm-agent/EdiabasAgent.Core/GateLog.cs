using System.Text.RegularExpressions;

namespace EdiabasAgent.Core;

/// <summary>
/// The XGate32.dll interface handler's log (gate/README.md "Log format"), as the telegram check
/// reads it. The gate refuses a telegram before <c>XStd32.dll</c> sees it, so a refused telegram
/// never reaches EDIABAS's <c>IFH.trc</c>: the gate's own log is the only record of it.
/// </summary>
public static class GateLog
{
    /// <summary>The gate's default, used when <c>XGate.ini</c> has no <c>LogPath</c>
    /// (<c>gate/src/ini.zig</c>).</summary>
    public const string DefaultPath = @"C:\EDIABAS\TRACE\XGate.log";

    public const string IniName = "XGate.ini";

    /// <summary><c>XGate.ini</c> beside <c>api32.dll</c>, where the gate reads it.</summary>
    public static string IniBesideDll(string dllPath)
    {
        var cut = Math.Max(dllPath.LastIndexOf('\\'), dllPath.LastIndexOf('/'));
        return cut < 0 ? IniName : dllPath[..(cut + 1)] + IniName;
    }

    /// <summary>The log path the gate uses for this <c>XGate.ini</c> (its bytes; null: no file):
    /// the last <c>LogPath</c> wins, an empty value means the default. A path is returned one
    /// char per byte, as the gate has it.</summary>
    public static string LogPathFrom(byte[]? ini)
    {
        string? path = null;
        foreach (var (key, value) in IniEntries(ini))
        {
            if (AsciiEquals(key, "LogPath"))
            {
                path = value.Length == 0 ? null : value;
            }
        }

        return path ?? DefaultPath;
    }

    /// <summary>The gate log the telegram check reads: null when EDIABAS is not opened through
    /// the gate (<paramref name="usesGate"/> false: there is no gate log to check, and a path
    /// would make every job a <c>gate_not_seen</c> finding), else <see cref="LogPathFrom"/>'s.</summary>
    public static string? LogPathFor(bool usesGate, byte[]? ini) => usesGate ? LogPathFrom(ini) : null;

    /// <summary>The mode the gate runs in for this <c>XGate.ini</c> (its bytes; null: no file):
    /// <c>log</c> only when there is at least one <c>Mode</c> line and every one says <c>log</c>
    /// (any case); else <c>enforce</c>.</summary>
    public static string ModeFrom(byte[]? ini)
    {
        var sawMode = false;
        var allLog = true;
        foreach (var (key, value) in IniEntries(ini))
        {
            if (AsciiEquals(key, "Mode"))
            {
                sawMode = true;
                allLog &= AsciiEquals(value, "log");
            }
        }

        return sawMode && allLog ? "log" : "enforce";
    }

    /// <summary>The UTF-8 byte order mark, one char per byte.</summary>
    private const string Utf8Bom = "\u00EF\u00BB\u00BF";

    /// <summary>The <c>key=value</c> lines of an <c>XGate.ini</c>, read from its bytes exactly as
    /// the gate reads them (<c>gate/src/ini.zig</c>): no decoding (one char per byte), lines split
    /// on <c>\n</c> only, space, tab and <c>\r</c> trimmed, on the first line one UTF-8 byte order
    /// mark (<c>EF BB BF</c>) removed and the line trimmed again; <c>;</c>, <c>#</c> and <c>[</c>
    /// lines and lines without <c>=</c> skipped, spaces and tabs around keys and values
    /// trimmed.</summary>
    private static IEnumerable<(string Key, string Value)> IniEntries(byte[]? ini)
    {
        if (ini is null)
        {
            yield break;
        }

        var first = true;
        foreach (var raw in System.Text.Encoding.Latin1.GetString(ini).Split('\n'))
        {
            var line = raw.Trim(' ', '\t', '\r');
            if (first)
            {
                first = false;
                if (line.StartsWith(Utf8Bom, StringComparison.Ordinal))
                {
                    line = line[Utf8Bom.Length..].Trim(' ', '\t', '\r');
                }
            }

            if (line.Length == 0 || line[0] is ';' or '#' or '[')
            {
                continue;
            }

            var eq = line.IndexOf('=');
            if (eq < 0)
            {
                continue;
            }

            yield return (line[..eq].Trim(' ', '\t'), line[(eq + 1)..].Trim(' ', '\t'));
        }
    }

    /// <summary>Case-insensitive in ASCII only, as the gate compares: no other letter folds to
    /// one of these.</summary>
    private static bool AsciiEquals(string a, string b) =>
        a.Length == b.Length && a.All(char.IsAscii) && string.Equals(a, b, StringComparison.OrdinalIgnoreCase);

    /// <summary>A refusal line: <c>REFUSED</c> (enforce: not sent) or <c>WOULD_REFUSE</c> (log
    /// mode: forwarded all the same), the reason, the function number and the data as hex
    /// (<c>-</c> empty, <c>(null)</c> no pointer, <c>+n</c> bytes not logged).</summary>
    private static readonly Regex RefusalLine = new(
        @"^\S+ \S+ (REFUSED|WOULD_REFUSE) ([a-z_]+) fkt=(-?\d+) frame=(\S*)\r?$",
        RegexOptions.CultureInvariant, TimeSpan.FromSeconds(1));

    /// <summary>A call the gate handled (every dllCallIFH is logged as one).</summary>
    private static readonly Regex CallLine = new(@"^\S+ \S+ CALL ", RegexOptions.CultureInvariant, TimeSpan.FromSeconds(1));

    /// <summary>The line the gate writes at every <c>apiInit</c>, after its compatibility check.</summary>
    private static readonly Regex CheckLine = new(@"^\S+ \S+ CHECK ", RegexOptions.CultureInvariant, TimeSpan.FromSeconds(1));

    /// <summary>The fields a gate that reports them puts in its <c>CHECK</c> line (all or none):
    /// its mode, the version of its telegram list and the first 12 hex digits of the list's
    /// SHA-256. Text may follow.</summary>
    private static readonly Regex CheckFields = new(
        @"^\S+ \S+ CHECK compat=\S+ fwd=\S+ rc=\S+ mode=(\S+) rule=v([0-9]{1,9}) list=([0-9a-f]{12})(?: |\r?$)",
        RegexOptions.CultureInvariant, TimeSpan.FromSeconds(1));

    public sealed record Refusal(bool Sent, string Reason, int Function, string? Frame);

    /// <summary>A <c>CHECK</c> line: all three null when the gate does not report them (a DLL
    /// from before they were added).</summary>
    public sealed record Check(string? Mode, int? Rule, string? List);

    public sealed record Segment(IReadOnlyList<Refusal> Refusals, int Calls, IReadOnlyList<Check> Checks);

    /// <summary>The refusals, the number of calls and the <c>CHECK</c> lines in a part of the log.</summary>
    public static Segment Parse(string text)
    {
        var refusals = new List<Refusal>();
        var checks = new List<Check>();
        var calls = 0;
        foreach (var line in text.Split('\n'))
        {
            if (CallLine.IsMatch(line))
            {
                calls++;
                continue;
            }

            if (CheckLine.IsMatch(line))
            {
                var f = CheckFields.Match(line);
                checks.Add(f.Success
                    ? new Check(f.Groups[1].Value, int.Parse(f.Groups[2].Value, System.Globalization.CultureInfo.InvariantCulture), f.Groups[3].Value)
                    : new Check(null, null, null));
                continue;
            }

            var m = RefusalLine.Match(line);
            if (!m.Success)
            {
                continue;
            }

            refusals.Add(new Refusal(
                Sent: m.Groups[1].Value == "WOULD_REFUSE",
                Reason: m.Groups[2].Value,
                Function: int.Parse(m.Groups[3].Value, System.Globalization.CultureInfo.InvariantCulture),
                Frame: SpacedHex(m.Groups[4].Value)));
        }

        return new Segment(refusals, calls, checks);
    }

    /// <summary><c>8457F1</c> → <c>84 57 F1</c>; anything else (<c>-</c>, <c>(null)</c>, a
    /// capped <c>…+n</c>) as logged, or null when empty.</summary>
    private static string? SpacedHex(string s)
    {
        if (s.Length == 0 || s == "-")
        {
            return null;
        }

        if (s.Length % 2 != 0 || !s.All(Uri.IsHexDigit))
        {
            return s;
        }

        return string.Join(' ', Enumerable.Range(0, s.Length / 2).Select(i => s.Substring(i * 2, 2)));
    }
}
