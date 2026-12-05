using System.Text;
using System.Text.Encodings.Web;
using System.Text.Json;
using System.Text.Json.Nodes;
using EdiabasAgent.Core;

namespace EdiabasAgent.Tests;

/// <summary>
/// dev/golden/request-cases.json: hand-written job and jobs request bodies (given) and what the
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
        "error is the error as the stdio front (engine/ediabasd-net) writes it, preceded by the failure's HTTP status. " +
        "Written and checked by vm-agent/EdiabasAgent.Tests/RequestCasesTests.cs (BIMMER_WRITE_FIXTURES=1 writes expect; given is kept as it is).";

    /// Every case, in file order: first each ParseJob or ParseJobs case of RequestParsingTests.cs
    /// under its test's name, then the task's extra cases not already among them.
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

    [Fact]
    public void Fixture_is_what_dotnet_gives()
    {
        var path = GoldenPath(FileName);
        var original = File.ReadAllText(path);
        var text = Build(Parse(original));

        // Built again from its own text: given goes through unchanged and the rest is the same.
        Assert.Equal(text, Build(Parse(text)));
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
        var names = Parse(File.ReadAllText(GoldenPath(FileName)))
            .Select(c => JsonSerializer.Deserialize<string>(c.NameJson)!)
            .ToList();
        Assert.Equal(names.Count, names.Distinct(StringComparer.Ordinal).Count());
        Assert.Equal(Names, names);
        foreach (var (wanted, name) in Required)
        {
            Assert.True(names.Contains(name), $"{wanted}: no case \"{name}\"");
        }
    }

    /// dev/golden/&lt;name&gt;, next to the policy folder at the top of the checkout.
    internal static string GoldenPath(string name) =>
        Path.Combine(Path.GetDirectoryName(JobPolicyTests.PolicyDir())!, "dev", "golden", name);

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

    private static List<Case> Parse(string text)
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

        return cases;
    }

    /// The whole file: given as it was written, expect as .NET gives it.
    private static string Build(List<Case> cases)
    {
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

        sb.Append("  ]\n}\n");
        return sb.ToString();
    }

    private static JsonObject Expect(Case c)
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
