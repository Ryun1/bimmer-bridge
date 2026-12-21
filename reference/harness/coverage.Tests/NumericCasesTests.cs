using System.Globalization;
using System.Reflection;
using System.Text;
using System.Text.Encodings.Web;
using System.Text.Json;
using EdiabasLib;

namespace Coverage.Tests;

/// policy/cases/golden/numeric-cases.json: what EdiabasLib gives for number parsing, result formatting and
/// error texts, what System.Text.Json writes for a real, and the double-to-integer casts the engine
/// does. The inputs are fixed here; the outputs are whatever .NET gives. Read by the Zig tests,
/// which must give the same. Every integer is a decimal string and every double its 16 hex digits.
public sealed class NumericCasesTests
{
    const string FileName = "numeric-cases.json";

    /// EdiabasNet's static fields need code page 1252; the engine registers it first
    /// (EdiabasFactory.EnsureEncoding). Without it EdiabasNet's type initializer throws, and .NET
    /// keeps that failure for the life of the process, so it is registered before any test runs.
    static NumericCasesTests() => Encoding.RegisterProvider(CodePagesEncodingProvider.Instance);

    static readonly string[] StringToValueInputs =
    [
        "", " ", "0", "7", "-5", " -5", "-5 ", "+5", "--5", "-",
        "0x10 ", "0X1f", "0x", "0xG", "-0x10", "0xFFFFFFFF", "0xFFFFFFFFFFFFFFFF", "0x10000000000000000",
        "0y011001 ", "0Y1", "0y", "0y2",
        "4294967295", "4294967296", "-2147483649", "9223372036854775807", "9223372036854775808",
        "1e3", "1.9", "1,5", "12abc", "abc", "a1", "7 8", "\t7", "7\n", "０", "٣", "0b101", "017",
    ];

    static readonly string[] StringToFloatInputs =
    [
        "", " ", "1", "-1", "+1", "--1", "1.5", "1,5", "1,5,5", ".5", "5.", "-.5",
        "1e3", "1E-5", "1e", "1e+", "1.2e308", "1e309", "-1e309", "4.9e-324", "1e-400",
        "NaN", "Infinity", "-0", "0x10", " 1 ", "1 2", "abc", "1abc", "ä1", "１",
    ];

    /// The Int64 the engine stores for a B W D C I L result.
    static readonly long[] Integers =
        [0, 1, -1, 127, 128, 255, 256, 32767, 32768, 65535, 65536, 2147483647, 2147483648, 4294967295, -2147483648];

    static readonly double[] Reals =
    [
        0.0, -0.0, 1, -1, 0.1, 1.5, 2.5, 1e20, 1e21, 1e-5, 1e-7, 123456789.125, 1.7976931348623157e308, 5e-324,
        double.NaN, double.PositiveInfinity, double.NegativeInfinity,
    ];

    static readonly string[] Texts = ["", "abc", "12", " 12 ", "0x1F", "1.5", "äöü"];

    static readonly string[] Binaries = ["", "00", "41424300", "FF"];

    static readonly string[] ExtraFormats =
        ["D", "5D", "-5D", "05D", "X", "08X", "-8X", "5.2R", "E", "12.4E", "10T", "-10T", "3T", "Q", "5", " 5 D "];

    static readonly double[] ExtraJsonReals =
        [100, 1e15, 1e16, 1e17, 123456789012345680, 0.000001, 1.0 / 3, 2.0 / 3, 12.5];

    static readonly double[] ExtraCasts = [255.9, -0.5, 2147483648, -2147483649, 4294967296, 1e19, -1e19, 9.3e18];

    static readonly JsonSerializerOptions StringJson = new() { Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping };

    static double[] JsonRealInputs() => [.. Reals.Where(double.IsFinite), .. ExtraJsonReals];

    static double[] CastInputs() => [.. Reals, .. ExtraCasts];

    /// "" first, then every distinct format of reference/harness/coverage/jobs.json's runs (the text after "="),
    /// then the extra ones, each once, in that order.
    static List<string> Formats()
    {
        var fromJobs = JobList.Load(JobList.DefaultPath())
            .SelectMany(r => r.Formats ?? [])
            .Select(f => f[(f.IndexOf('=') + 1)..]);
        return new[] { "" }.Concat(fromJobs).Concat(ExtraFormats).Distinct(StringComparer.Ordinal).ToList();
    }

    static string Str(string? s) => s == null ? "null" : JsonSerializer.Serialize(s, StringJson);

    static string Int(long v) => Str(v.ToString(CultureInfo.InvariantCulture));

    static string Bits(double d) => Str(BitConverter.DoubleToInt64Bits(d).ToString("X16", CultureInfo.InvariantCulture));

    static string Bool(bool b) => b ? "true" : "false";

    /// The outcome's fields, or "throws" with the exception's type name.
    static string Outcome(Func<string> fields)
    {
        try
        {
            return fields();
        }
        catch (Exception ex)
        {
            return "\"throws\": " + Str(ex.GetType().Name);
        }
    }

    static void Section(StringBuilder sb, string name, List<string> cases, bool last = false)
    {
        sb.Append("  ").Append(Str(name)).Append(": [\n");
        for (var i = 0; i < cases.Count; i++)
        {
            sb.Append("    {").Append(cases[i]).Append('}').Append(i < cases.Count - 1 ? ",\n" : "\n");
        }

        sb.Append("  ]").Append(last ? "\n" : ",\n");
    }

    static List<string> StringToValueCases() => StringToValueInputs.Select(s => "\"in\": " + Str(s) + ", " + Outcome(() =>
    {
        var v = EdiabasNet.StringToValue(s, out var valid);
        return "\"value\": " + Int(v) + ", \"valid\": " + Bool(valid);
    })).ToList();

    static List<string> StringToFloatCases() => StringToFloatInputs.Select(s => "\"in\": " + Str(s) + ", " + Outcome(() =>
    {
        var v = EdiabasNet.StringToFloat(s, out var valid);
        return "\"bits\": " + Bits(v) + ", \"valid\": " + Bool(valid);
    })).ToList();

    static List<string> FormatResultCases()
    {
        var values = new List<(string Type, EdiabasNet.ResultType ResType, string Value, object OpData)>();
        foreach (var (letter, type) in new[]
                 {
                     ("B", EdiabasNet.ResultType.TypeB), ("W", EdiabasNet.ResultType.TypeW), ("D", EdiabasNet.ResultType.TypeD),
                     ("C", EdiabasNet.ResultType.TypeC), ("I", EdiabasNet.ResultType.TypeI), ("L", EdiabasNet.ResultType.TypeL),
                 })
        {
            values.AddRange(Integers.Select(v => (letter, type, Int(v), (object)v)));
        }

        values.AddRange(Reals.Select(d => ("R", EdiabasNet.ResultType.TypeR, Bits(d), (object)d)));
        values.AddRange(Texts.Select(s => ("S", EdiabasNet.ResultType.TypeS, Str(s), (object)s)));
        values.AddRange(Binaries.Select(h => ("Y", EdiabasNet.ResultType.TypeY, Str(h), (object)Convert.FromHexString(h))));

        var formats = Formats();
        var cases = new List<string>();
        foreach (var (type, resType, value, opData) in values)
        {
            foreach (var format in formats)
            {
                cases.Add("\"type\": " + Str(type) + ", \"value\": " + value + ", \"format\": " + Str(format) + ", " + Outcome(() =>
                    "\"out\": " + Str(EdiabasNet.FormatResult(new EdiabasNet.ResultData(resType, "RESULT", opData), format))));
            }
        }

        return cases;
    }

    /// As the service writes a real result: System.Text.Json's number text.
    static List<string> JsonRealCases() =>
        JsonRealInputs().Select(d => "\"bits\": " + Bits(d) + ", \"text\": " + Str(JsonSerializer.Serialize(d))).ToList();

    /// As NativeEdiabasApi's Int64 and reference/harness/coverage's Int: (long)d, then each result accessor's
    /// unchecked narrowing of that long.
    static List<string> CastCases() => CastInputs().Select(d =>
    {
        var l = unchecked((long)d);
        return "\"bits\": " + Bits(d) + ", \"long\": " + Int(l)
               + ", \"int\": " + Int(unchecked((int)l)) + ", \"uint\": " + Int(unchecked((uint)l))
               + ", \"short\": " + Int(unchecked((short)l)) + ", \"ushort\": " + Int(unchecked((ushort)l))
               + ", \"sbyte\": " + Int(unchecked((sbyte)l)) + ", \"byte\": " + Int(unchecked((byte)l));
    }).ToList();

    /// Every member of ErrorCodes in numeric order (Enum.GetNames is sorted by value).
    static List<string> ErrorTextCases() => Enum.GetNames<EdiabasNet.ErrorCodes>().Select(name =>
    {
        var code = Enum.Parse<EdiabasNet.ErrorCodes>(name);
        return "\"code\": " + ((uint)code).ToString(CultureInfo.InvariantCulture) + ", \"name\": " + Str(name) + ", "
               + Outcome(() => "\"text\": " + Str(EdiabasNet.GetErrorDescription(code)));
    }).ToList();

    /// One per distinct ErrorCodes number, ascending: the name .NET gives that number
    /// (((ErrorCodes)code).ToString(), one of the names when two share it).
    static List<string> ErrorNameCases() => Enum.GetValues<EdiabasNet.ErrorCodes>()
        .Select(c => (uint)c).Distinct().Order()
        .Select(code => "\"code\": " + code.ToString(CultureInfo.InvariantCulture) + ", \"name\": " + Str(((EdiabasNet.ErrorCodes)code).ToString()))
        .ToList();

    /// EdiabasNet's private static _trapBitDict (the error codes that have their own trap bit,
    /// every other error sets bit 0), filled by the first EdiabasNet constructed in the process.
    static Dictionary<EdiabasNet.ErrorCodes, uint> TrapBitDict()
    {
        var field = typeof(EdiabasNet).GetField("_trapBitDict", BindingFlags.NonPublic | BindingFlags.Static)
                    ?? throw new InvalidOperationException("EdiabasNet._trapBitDict not found");
        if (field.GetValue(null) == null)
        {
            using var ed = new EdiabasNet();
        }

        return field.GetValue(null) as Dictionary<EdiabasNet.ErrorCodes, uint>
               ?? throw new InvalidOperationException("EdiabasNet._trapBitDict is not a Dictionary<ErrorCodes, uint>");
    }

    /// The dates of the date section: three where ISO 8601 and .NET's FirstFourDayWeek rule part
    /// at the year's end (2007-12-31, 2008-12-29, 2024-12-30: .NET counts week 53, ISO 8601 week
    /// 1), two Sundays in a year's first days (2010-01-03, 2021-01-03: weekday 7, week 53 of the
    /// year before), a 29 February (2024-02-29), a Sunday late in a year (2026-12-06), a New
    /// Year's Day that is a Thursday (2026-01-01, week 1) and a day in the middle of a year
    /// (2000-06-15, year byte 00).
    static readonly string[] DateInputs =
        ["2007-12-31", "2008-12-29", "2010-01-03", "2021-01-03", "2024-12-30", "2024-02-29", "2026-12-06", "2026-01-01", "2000-06-15"];

    /// The five bytes OpDate (EdOperations.cs:436) stores for a date, by its expressions: day,
    /// month, year % 100, GetWeekOfYear(FirstFourDayWeek, Monday) on the invariant calendar, and
    /// the weekday with Sunday as 7.
    static byte[] OpDateBytes(DateTime saveNow)
    {
        byte[] resultArray = new byte[5];
        resultArray[0] = (byte)saveNow.Day;
        resultArray[1] = (byte)saveNow.Month;
        resultArray[2] = (byte)(saveNow.Year % 100);
        resultArray[3] = (byte)CultureInfo.InvariantCulture.Calendar.GetWeekOfYear(saveNow, CalendarWeekRule.FirstFourDayWeek, DayOfWeek.Monday);
        byte dayOfWeek = (byte)saveNow.DayOfWeek;
        if (dayOfWeek == 0)
        {
            dayOfWeek = 7;
        }

        resultArray[4] = dayOfWeek;
        return resultArray;
    }

    static List<string> DateCases() => DateInputs.Select(d =>
        "\"date\": " + Str(d) + ", \"bytes\": " + Str(Convert.ToHexString(OpDateBytes(DateTime.ParseExact(d, "yyyy-MM-dd", CultureInfo.InvariantCulture)))))
        .ToList();

    static List<string> TrapBitCases() => TrapBitDict()
        .OrderBy(kv => kv.Value)
        .Select(kv => "\"name\": " + Str(kv.Key.ToString()) + ", \"bit\": " + kv.Value.ToString(CultureInfo.InvariantCulture))
        .ToList();

    static string Build()
    {
        var sb = new StringBuilder();
        sb.Append("{\n");
        sb.Append("  \"comment\": ").Append(Str(
            "What the .NET engine (EdiabasLib) gives, written by reference/harness/coverage.Tests/NumericCasesTests.cs; never edit by hand. "
            + "Integers are decimal strings, doubles their 16 hex digits (IEEE 754 bits, upper case). "
            + "stringToValue/stringToFloat: EdiabasNet.StringToValue/StringToFloat(in, out valid). "
            + "formatResult: EdiabasNet.FormatResult on a result of that type (B W D C I L store an Int64, R a double, S the text, Y bytes given as hex); out null when it returns null. "
            + "jsonReal: System.Text.Json's text for the double, as the service writes a real result. "
            + "casts: (long)d, then that long narrowed unchecked to each type, as the engine's result accessors do. "
            + "errorTexts: EdiabasNet.GetErrorDescription for every ErrorCodes member, in numeric order. "
            + "errorNames: for every distinct ErrorCodes number, ascending, the name ((ErrorCodes)code).ToString() gives (code a JSON number). "
            + "trapBits: EdiabasNet's private _trapBitDict, the errors with their own trap bit (every other error sets bit 0), in bit order (bit a JSON number). "
            + "date: the five bytes OpDate (EdOperations.cs:436) stores on that date, as upper-case hex: day, month, year % 100, the week of the year by .NET's GetWeekOfYear(FirstFourDayWeek, Monday) on the invariant calendar (not ISO 8601 at the year's end), the weekday with Sunday 7. "
            + "\"throws\" names the exception a case threw.")).Append(",\n");
        Section(sb, "stringToValue", StringToValueCases());
        Section(sb, "stringToFloat", StringToFloatCases());
        Section(sb, "formatResult", FormatResultCases());
        Section(sb, "jsonReal", JsonRealCases());
        Section(sb, "casts", CastCases());
        Section(sb, "errorTexts", ErrorTextCases());
        Section(sb, "errorNames", ErrorNameCases());
        Section(sb, "trapBits", TrapBitCases());
        Section(sb, "date", DateCases(), last: true);
        sb.Append("}\n");
        return sb.ToString();
    }

    static string BuildUnder(string culture)
    {
        var old = CultureInfo.CurrentCulture;
        var oldUi = CultureInfo.CurrentUICulture;
        try
        {
            CultureInfo.CurrentCulture = CultureInfo.CurrentUICulture = CultureInfo.GetCultureInfo(culture);
            return Build();
        }
        finally
        {
            CultureInfo.CurrentCulture = old;
            CultureInfo.CurrentUICulture = oldUi;
        }
    }

    [Fact]
    public void Fixture_is_what_dotnet_gives()
    {
        var text = BuildUnder("");

        // The same bytes under cultures with another decimal separator and other casing rules:
        // nothing in the file depends on the machine's culture.
        Assert.Equal(text, BuildUnder("de-DE"));
        Assert.Equal(text, BuildUnder("tr-TR"));

        using (JsonDocument.Parse(text)) { }

        Golden.Check(FileName, text);
    }

    [Fact]
    public void The_input_lists_are_all_there()
    {
        Assert.Equal(40, StringToValueInputs.Length);
        Assert.Equal(31, StringToFloatInputs.Length);
        Assert.Equal(23, JsonRealInputs().Length);
        Assert.Equal(25, CastInputs().Length);
        var errorTexts = ErrorTextCases();
        Assert.Equal(Enum.GetValues<EdiabasNet.ErrorCodes>().Length, errorTexts.Count);
        Assert.DoesNotContain(errorTexts, c => c.Contains("\"throws\"", StringComparison.Ordinal));
    }

    /// The date section is OpDate's expressions on each date: 2007-12-31 is a Monday in .NET's
    /// week 53 (ISO 8601 says week 1 of 2008), 2010-01-03 a Sunday (weekday 7) in week 53 of 2009.
    [Fact]
    public void Date_cases_are_what_OpDate_computes()
    {
        var cases = DateCases();
        Assert.Equal(DateInputs.Length, cases.Count);
        Assert.Contains("\"date\": \"2007-12-31\", \"bytes\": \"1F0C073501\"", cases);
        Assert.Contains("\"date\": \"2010-01-03\", \"bytes\": \"03010A3507\"", cases);
        Assert.Contains("\"date\": \"2024-02-29\", \"bytes\": \"1D02180904\"", cases);
        Assert.Contains(DateInputs, d => DateTime.ParseExact(d, "yyyy-MM-dd", CultureInfo.InvariantCulture).DayOfWeek == DayOfWeek.Sunday);
        Assert.Contains(DateInputs, d => d.EndsWith("-02-29", StringComparison.Ordinal));
    }

    [Fact]
    public void Error_names_and_trap_bits_are_there()
    {
        Assert.Equal(391, ErrorNameCases().Count);
        var bits = TrapBitDict();
        Assert.NotEmpty(bits);
        Assert.All(bits.Values, b => Assert.True(b < 32, $"bit {b}"));
    }
}
