using System.Text;
using System.Text.Encodings.Web;
using System.Text.Json;
using System.Text.Json.Nodes;
using EdiabasAgent.Core;

namespace EdiabasAgent.Tests;

/// <summary>
/// policy/cases/golden/request-cases.json: hand-written job and jobs request bodies (given) and what the
/// agent's RequestParsing makes of each (expect). The Zig job service parses the same bodies and
/// must give the same. given is never touched by the test; with BIMMER_WRITE_FIXTURES=1 it writes
/// expect, otherwise it checks the file.
/// </summary>
public class RequestCasesTests
{
    private const string FileName = "request-cases.json";

    private const string Comment =
        "Job request bodies and what the agent's parser gives for each. given is written by hand: body is the request body as text (sent as its UTF-8 bytes), " +
        "bodyHex the body as hex bytes (for a body that is not valid UTF-8). method job is RequestParsing.ParseJob, jobs is RequestParsing.ParseJobs. " +
        "expect is what .NET gives: ok is the parsed request ({ecu, job, args, results, timeoutSeconds} for job; {items: [{ecu, job, args, results}], timeoutSeconds} for jobs; null where absent), " +
        "error is the error as the stdio front (reference/engine/ediabasd-net) writes it, preceded by the failure's HTTP status. " +
        "A case whose expect is throws is one where the parser throws instead of answering (the stdio front then answers internal_error; policy/cases/golden/stdio-cases.json shows it). " +
        "argBytes: job argument texts (args, written by hand) and the Windows-1252 bytes the engine passes for each (hex, upper case: Win1252.Encoding.GetBytes(args), '?' for a character Windows-1252 lacks). " +
        "Written and checked by reference/engine/Core.Tests/RequestCasesTests.cs (BIMMER_WRITE_FIXTURES=1 writes expect and hex; given and args are kept as they are).";

    /// Every case, in file order: first each ParseJob or ParseJobs case of RequestParsingTests.cs
    /// under its test's name, then the task's extra cases not already among them, then (from
    /// "job: timeoutSeconds 2147483647" on) the job service plan's: the edges a parser written
    /// from the bytes up can get wrong (number forms, escapes, surrogates, UTF-8, the order of
    /// the checks), and from "job: args [1,]" on one case for each grammar class the Zig
    /// reader decides (src/service/request.zig), so none rests on reading the code alone; last,
    /// the ill-formed UTF-8 forms not pinned before them (an overlong 3-byte and 4-byte form, a
    /// stray continuation byte), each inside a string value and once outside any string.
    /// "job: 64 KiB exactly" sits beside the case one byte longer.
    private static readonly string[] Names =
    [
        "job: Job_Minimal",
        "job: Job_Full_AndNullsMeanAbsent: every field",
        "job: Job_Full_AndNullsMeanAbsent: every optional field null",
        "job: Job_BadRequests: empty body",
        "job: Job_BadRequests: []",
        "job: Job_BadRequests: null",
        "job: Job_BadRequests: unclosed object",
        "job: Job_BadRequests: trailing comma",
        "job: Job_BadRequests: comment after the object",
        "job: Job_BadRequests: second value after the object",
        "job: Job_BadRequests: ecu missing",
        "job: Job_BadRequests: ecu null",
        "job: Job_BadRequests: ecu 1",
        "job: Job_BadRequests: job missing",
        "job: Job_BadRequests: job an array of strings",
        "job: Job_BadRequests: args 5",
        "job: Job_BadRequests: results an object",
        "job: Job_BadRequests: unknown key raw",
        "job: Job_BadRequests: unknown key Job (case differs)",
        "job: Job_BadRequests: duplicate key job",
        "job: Job_BadRequests: timeoutSeconds 0",
        "job: Job_BadRequests: timeoutSeconds -1",
        "job: Job_BadRequests: timeoutSeconds 1.5",
        "job: Job_BadRequests: timeoutSeconds \"30\"",
        "job: Job_BadRequests: timeoutSeconds 99999999999",
        "job: Body_InvalidUtf8_Bom_TooLarge: invalid UTF-8",
        "job: Body_InvalidUtf8_Bom_TooLarge: byte-order mark",
        "job: Body_InvalidUtf8_Bom_TooLarge: 64 KiB + 1",
        "job: 64 KiB exactly",
        "job: Body_DeepNesting: 100 arrays deep",
        "jobs: Jobs_Ok",
        "jobs: Jobs_BadRequests: items missing",
        "jobs: Jobs_BadRequests: items an object",
        "jobs: Jobs_BadRequests: items empty",
        "jobs: Jobs_BadRequests: items holding 1",
        "jobs: Jobs_BadRequests: second item without job",
        "jobs: Jobs_BadRequests: item with timeoutSeconds",
        "jobs: Jobs_BadRequests: unknown key extra",
        "jobs: Jobs_TooMany: 21 items",
        "job: ecu \"\"",
        "job: ecu [78, 86]",
        "job: timeoutSeconds 61",
        "job: nesting 8 deep",
        "job: nesting 9 deep",
        "job: lone surrogate escape in ecu",
        "jobs: 20 items",
        "jobs: items holding null",
        "job: timeoutSeconds 2147483647",
        "job: timeoutSeconds 2147483648",
        "job: timeoutSeconds -2147483648",
        "job: timeoutSeconds -0",
        "job: timeoutSeconds 1.0",
        "job: timeoutSeconds 1e2",
        "job: timeoutSeconds true",
        "job: timeoutSeconds of 400 digits",
        "job: timeoutSeconds 01",
        "job: known key written with an escape",
        "job: duplicate key written with an escape",
        "job: duplicate key timeoutSeconds",
        "job: duplicate key args, null first",
        "job: unknown key of 70 characters",
        "job: unknown key é",
        "job: unknown key outside the BMP",
        "job: unknown key \\u0000",
        "job: unknown key \"\"",
        "job: unknown key before a missing ecu",
        "job: lone surrogate escape in a key",
        "job: lone surrogate escape in an unknown key's value",
        "job: lone surrogate escape in args, ecu missing",
        "job: lone low surrogate escape in job",
        "job: reversed surrogate escapes in args",
        "job: high surrogate escape before a letter in results",
        "job: surrogate pair escape in ecu",
        "job: \\u0000 in ecu",
        "job: raw NUL in a string",
        "job: raw tab in a string",
        "job: raw DEL and U+2028 in args",
        "job: non-ASCII args",
        "job: every escape in args",
        "job: whitespace around the object",
        "job: whitespace only",
        "job: x after the object",
        "job: a string at the top",
        "job: literal True",
        "job: escape \\x",
        "job: escape \\u with three hex digits",
        "job: duplicate keys inside an args object",
        "job: invalid UTF-8: overlong slash",
        "job: invalid UTF-8: encoded surrogate",
        "job: invalid UTF-8: above U+10FFFF",
        "job: invalid UTF-8: truncated at the end",
        "job: byte-order mark only",
        "job: byte-order mark, then invalid UTF-8",
        "jobs: 1 item",
        "jobs: 21 items, the last without job",
        "jobs: 20 items and timeoutSeconds 0",
        "jobs: timeoutSeconds 0 and items missing",
        "jobs: items null",
        "jobs: items holding a string",
        "jobs: duplicate key items",
        "jobs: item with a duplicate key ecu",
        "jobs: item with an unknown key of 70 characters",
        "jobs: lone surrogate escape in the second item's ecu",
        "jobs: lone surrogate escape in an item's key",
        "job: args [1,]",
        "job: args [,1]",
        "job: args [1 2]",
        "job: two commas between members",
        "job: comma before the first member",
        "job: no comma between members",
        "job: no colon after a name",
        "job: a name without quotes",
        "job: single quotes",
        "job: unclosed string",
        "job: unclosed array in args",
        "job: ] at the top",
        "job: {} (empty object)",
        "job: a number at the top",
        "job: timeoutSeconds +1",
        "job: timeoutSeconds .5",
        "job: timeoutSeconds 1.",
        "job: timeoutSeconds -",
        "job: timeoutSeconds 1E2",
        "job: timeoutSeconds 1e+2",
        "job: timeoutSeconds 1e",
        "job: timeoutSeconds -01",
        "job: timeoutSeconds 0x10",
        "job: timeoutSeconds 5.0e0",
        "job: NUL byte after the object",
        "job: NUL byte between members",
        "job: U+FEFF between members",
        "job: U+FEFF inside args",
        "job: U+00A0 between members",
        "job: U+2028 between members",
        "job: form feed between members",
        "job: control character 0x1F in a string",
        "job: literal nul",
        "job: literal nulll",
        "job: literal true as args",
        "job: escape \\U",
        "job: escape \\u with a letter that is not hex",
        "job: backslash at the end of a string",
        "job: duplicate key ecu",
        "job: duplicate key results",
        "jobs: items with a trailing comma",
        "jobs: nesting 9 deep inside an item",
        "jobs: nesting 8 deep inside an item",
        "job: literal false as args",
        "job: args []",
        "job: timeoutSeconds -1.5e-3",
        "job: object with members left open",
        "job: invalid UTF-8: overlong 3-byte slash in a string",
        "job: invalid UTF-8: overlong 4-byte slash in a string",
        "job: invalid UTF-8: stray continuation byte in a string",
        "job: invalid UTF-8: overlong 3-byte slash outside a string",
        "job: invalid UTF-8: overlong 4-byte slash outside a string",
        "job: invalid UTF-8: stray continuation byte outside a string",
    ];

    /// The task's list of cases the file must hold, and the case that is each.
    private static readonly Dictionary<string, string> Required = new()
    {
        ["an empty body"] = "job: Job_BadRequests: empty body",
        ["a body of 64 KiB + 1"] = "job: Body_InvalidUtf8_Bom_TooLarge: 64 KiB + 1",
        ["[]"] = "job: Job_BadRequests: []",
        ["null"] = "job: Job_BadRequests: null",
        ["a duplicate key"] = "job: Job_BadRequests: duplicate key job",
        ["an unknown key"] = "job: Job_BadRequests: unknown key raw",
        ["\"ecu\": 5 (an integer)"] = "job: Job_BadRequests: ecu 1",
        ["\"ecu\": \"\""] = "job: ecu \"\"",
        ["\"ecu\": [78, 86]"] = "job: ecu [78, 86]",
        ["timeoutSeconds 0"] = "job: Job_BadRequests: timeoutSeconds 0",
        ["timeoutSeconds -1"] = "job: Job_BadRequests: timeoutSeconds -1",
        ["timeoutSeconds 1.5"] = "job: Job_BadRequests: timeoutSeconds 1.5",
        ["timeoutSeconds \"5\" (a string)"] = "job: Job_BadRequests: timeoutSeconds \"30\"",
        ["timeoutSeconds 61"] = "job: timeoutSeconds 61",
        ["items empty"] = "jobs: Jobs_BadRequests: items empty",
        ["items of 20"] = "jobs: 20 items",
        ["items of 21"] = "jobs: Jobs_TooMany: 21 items",
        ["items holding null"] = "jobs: items holding null",
        ["items holding an item with timeoutSeconds"] = "jobs: Jobs_BadRequests: item with timeoutSeconds",
        ["nesting deeper than 8"] = "job: nesting 9 deep",
        ["a lone surrogate escape in a value"] = "job: lone surrogate escape in ecu",
        ["a UTF-8 BOM before the body"] = "job: Body_InvalidUtf8_Bom_TooLarge: byte-order mark",
        ["invalid UTF-8 (bodyHex)"] = "job: Body_InvalidUtf8_Bom_TooLarge: invalid UTF-8",
    };

    private static readonly UTF8Encoding StrictUtf8 = new(encoderShouldEmitUTF8Identifier: false, throwOnInvalidBytes: true);

    /// Compact JSON that shows letters and quotes as written, so the file reads plainly.
    private static readonly JsonSerializerOptions Render = new() { Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping };

    private sealed record Case(string NameJson, string Method, string GivenJson, byte[] Body);

    /// An argBytes entry: args as written (its JSON text, kept as it is) and its value.
    private sealed record ArgCase(string ArgsJson, string Args);

    private sealed record Cases(List<Case> All, List<ArgCase> Args);

    [Fact]
    public void Fixture_is_what_dotnet_gives()
    {
        var path = GoldenPath(FileName);
        var original = File.ReadAllText(path);
        var text = Build(Parse(original));

        // Built again from its own text: given goes through unchanged and the rest is the same.
        Assert.Equal(text, Build(Parse(text)));
        Assert.Equal(Names.Length, Parse(text).All.Count);
        AssertMachineIndependent(text);

        if (Environment.GetEnvironmentVariable("BIMMER_WRITE_FIXTURES") == "1")
        {
            File.WriteAllText(path, text, new UTF8Encoding(false));
            return;
        }

        Assert.Equal(original, text);
    }

    [Fact]
    public void Every_case_name_is_unique_and_the_table_is_complete()
    {
        var names = Parse(File.ReadAllText(GoldenPath(FileName))).All
            .Select(c => JsonSerializer.Deserialize<string>(c.NameJson)!)
            .ToList();
        Assert.Equal(names.Count, names.Distinct(StringComparer.Ordinal).Count());
        Assert.Equal(Names, names);
        foreach (var (wanted, name) in Required)
        {
            Assert.True(names.Contains(name), $"{wanted}: no case \"{name}\"");
        }
    }

    [Fact]
    public void A_body_of_exactly_64_KiB_is_parsed()
    {
        var c = Assert.Single(Parse(File.ReadAllText(GoldenPath(FileName))).All, c => JsonSerializer.Deserialize<string>(c.NameJson) == "job: 64 KiB exactly");
        Assert.Equal(RequestParsing.MaxBodyBytes, c.Body.Length);
        Assert.Equal(RequestParsing.MaxBodyBytes, 65536);
        Assert.True(RequestParsing.ParseJob(c.Body).Ok);
        Assert.False(RequestParsing.ParseJob([.. c.Body, (byte)' ']).Ok);
        using var doc = JsonDocument.Parse(Build(Parse(File.ReadAllText(GoldenPath(FileName)))));
        var expect = doc.RootElement.GetProperty("cases").EnumerateArray()
            .Single(e => e.GetProperty("name").GetString() == "job: 64 KiB exactly").GetProperty("expect");
        Assert.True(expect.TryGetProperty("ok", out _));
    }

    /// The hex of each args text's Windows-1252 bytes; Fixture_is_what_dotnet_gives writes and
    /// checks it with the rest of the file, this holds the list's givens.
    [Fact]
    public void ArgBytes_are_what_Win1252_gives()
    {
        var args = Parse(File.ReadAllText(GoldenPath(FileName))).Args.Select(a => a.Args).ToList();
        string[] wanted = ["", "1;2", "1;A\u0081ÿ€", "äöüß", "Ā", "\u0080", "a\0b", "😀", new string('ÿ', 400)];
        foreach (var w in wanted)
        {
            Assert.Contains(w, args);
        }

        Assert.Equal(args.Count, args.Distinct(StringComparer.Ordinal).Count());
        Assert.Equal("313B4181FF80", ArgHex("1;A\u0081ÿ€"));
        Assert.Equal(new string('F', 800), ArgHex(new string('ÿ', 400)));
    }

    /// Win1252.Encoding.GetBytes(args) as upper-case hex: what NativeEdiabasApi passes as a job's arguments.
    private static string ArgHex(string args) => Convert.ToHexString(Win1252.Encoding.GetBytes(args));

    /// policy/cases/golden/&lt;name&gt;, inside the policy folder at the top of the checkout.
    internal static string GoldenPath(string name) =>
        Path.Combine(JobPolicyTests.PolicyDir(), "cases", "golden", name);

    /// A failure's error as the stdio front writes it (StdioServer: the ErrorDetail through
    /// ApiJson.Options), preceded by the failure's HTTP status, which the front does not write.
    internal static JsonObject FrontError(ApiFailure f)
    {
        var error = new JsonObject { ["status"] = f.Status };
        foreach (var (key, value) in JsonSerializer.SerializeToNode(f.Error, ApiJson.Options)!.AsObject())
        {
            error[key] = value?.DeepClone();
        }

        return error;
    }

    internal static string Json(JsonNode node) => node.ToJsonString(Render);

    /// No folder of this machine in the text: not the build output, the temp folder or the home folder.
    internal static void AssertMachineIndependent(string text)
    {
        foreach (var dir in new[] { AppContext.BaseDirectory, Path.GetTempPath(), Environment.GetFolderPath(Environment.SpecialFolder.UserProfile) })
        {
            var trimmed = dir.TrimEnd(Path.DirectorySeparatorChar);
            if (trimmed.Length > 1)
            {
                Assert.DoesNotContain(trimmed, text);
            }
        }
    }

    private static Cases Parse(string text)
    {
        using var doc = JsonDocument.Parse(text);
        var cases = new List<Case>();
        foreach (var c in doc.RootElement.GetProperty("cases").EnumerateArray())
        {
            var given = c.GetProperty("given");
            var (key, value) = Assert.Single(given.EnumerateObject().Select(p => (p.Name, p.Value)));
            var body = key switch
            {
                "body" => StrictUtf8.GetBytes(value.GetString()!),
                "bodyHex" => Convert.FromHexString(value.GetString()!),
                _ => throw new InvalidDataException("unknown given key " + key),
            };
            cases.Add(new Case(c.GetProperty("name").GetRawText(), c.GetProperty("method").GetString()!, given.GetRawText(), body));
        }

        var args = new List<ArgCase>();
        foreach (var a in doc.RootElement.GetProperty("argBytes").EnumerateArray())
        {
            var value = a.GetProperty("args");
            args.Add(new ArgCase(value.GetRawText(), value.GetString()!));
        }

        return new Cases(cases, args);
    }

    /// The whole file: given as it was written, expect as .NET gives it.
    private static string Build(Cases all)
    {
        var cases = all.All;
        var sb = new StringBuilder();
        sb.Append("{\n");
        sb.Append("  \"comment\": ").Append(Json(JsonValue.Create(Comment))).Append(",\n");
        sb.Append("  \"cases\": [\n");
        for (var i = 0; i < cases.Count; i++)
        {
            var c = cases[i];
            sb.Append("    {\n");
            sb.Append("      \"name\": ").Append(c.NameJson).Append(",\n");
            sb.Append("      \"method\": ").Append(Json(JsonValue.Create(c.Method))).Append(",\n");
            sb.Append("      \"given\": ").Append(c.GivenJson).Append(",\n");
            sb.Append("      \"expect\": ").Append(Json(Expect(c))).Append('\n');
            sb.Append(i < cases.Count - 1 ? "    },\n" : "    }\n");
        }

        sb.Append("  ],\n");
        sb.Append("  \"argBytes\": [\n");
        for (var i = 0; i < all.Args.Count; i++)
        {
            var a = all.Args[i];
            sb.Append("    { \"args\": ").Append(a.ArgsJson).Append(", \"hex\": ").Append(Json(JsonValue.Create(ArgHex(a.Args))));
            sb.Append(i < all.Args.Count - 1 ? " },\n" : " }\n");
        }

        sb.Append("  ]\n}\n");
        return sb.ToString();
    }

    /// What the parser gives for the case's body. The parser reads every property name before it
    /// knows the key, and a name holding a lone surrogate escape throws there (JsonProperty.Name)
    /// instead of answering; that is recorded as throws, with the exception's type.
    private static JsonObject Expect(Case c)
    {
        try
        {
            return Answer(c);
        }
        catch (InvalidOperationException ex)
        {
            return new JsonObject { ["throws"] = ex.GetType().Name };
        }
    }

    private static JsonObject Answer(Case c)
    {
        switch (c.Method)
        {
            case "job":
            {
                var r = RequestParsing.ParseJob(c.Body);
                if (!r.Ok)
                {
                    return new JsonObject { ["error"] = FrontError(r.Failure!) };
                }

                var ok = Request(r.Value!.Request);
                ok["timeoutSeconds"] = r.Value.TimeoutSeconds;
                return new JsonObject { ["ok"] = ok };
            }

            case "jobs":
            {
                var r = RequestParsing.ParseJobs(c.Body);
                if (!r.Ok)
                {
                    return new JsonObject { ["error"] = FrontError(r.Failure!) };
                }

                var items = new JsonArray();
                foreach (var item in r.Value!.Items)
                {
                    items.Add(Request(item));
                }

                return new JsonObject { ["ok"] = new JsonObject { ["items"] = items, ["timeoutSeconds"] = r.Value.TimeoutSeconds } };
            }

            default:
                throw new InvalidDataException("unknown method " + c.Method);
        }
    }

    /// {ecu, job, args, results}: the JobRequest as the API writes it.
    private static JsonObject Request(JobRequest request) =>
        JsonSerializer.SerializeToNode(request, ApiJson.Options)!.AsObject();
}
