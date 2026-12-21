using System.Text;
using System.Text.Encodings.Web;
using System.Text.Json;
using System.Text.Json.Nodes;
using EdiabasAgent.Core;

namespace Ediabasd.Tests;

/// <summary>
/// policy/cases/golden/stdio-cases.json: request lines (given by hand) and what this engine's stdio front
/// answers to each (expect). Each case of request-cases.json is sent as the line
/// <c>{"id":7,"method":"&lt;method&gt;","params":&lt;its body's bytes&gt;}</c>, so what the line
/// reader and the front do before and after RequestParsing shows; four more lines sit at the
/// line limit. The Zig front answers the same lines (its job and jobs tests read this file).
/// The front runs on a host with an empty Ecu folder, a latch in memory and a cable and holder
/// lookup that fail the test if asked for. With BIMMER_WRITE_FIXTURES=1 the test writes expect,
/// otherwise it checks the file.
/// </summary>
public sealed class StdioCasesTests : IDisposable
{
    const string FileName = "stdio-cases.json";

    const string Comment =
        "Request lines and what the .NET stdio front (reference/engine/ediabasd-net StdioServer over Front) answers to each. given is written by hand: line is the line as text (sent as its UTF-8 bytes and a line end), " +
        "lineHex the line as hex bytes (for a line that is not valid UTF-8 or holds a line end of its own). The cases are those of request-cases.json, in its order and under its names, each sent as " +
        "{\"id\":7,\"method\":<method>,\"params\":<the case's body, as its bytes>}, then four lines at the limit, each {\"ecu\":\"A\",\"job\":\"B\",\"args\":<padding>} as params: 65,536 and 65,537 bytes of ASCII, 40,000 é in args (80,064 bytes, fewer UTF-16 units than the limit), " +
        "and params of exactly 65,536 bytes, mostly é (65,569 bytes, fewer UTF-16 units than the limit); a line with a bare \\r inside params, which the reader splits into two lines; then a job whose args hold C0 AF, " +
        "and four lines with a lone surrogate escape (in method, in id, in a root key, in describe's ecu). The line is read as the engine's stdin is read (UTF-8, an ill-formed sequence becomes U+FFFD, " +
        "a line ends at \\n, \\r or \\r\\n) and its length is measured in UTF-16 units. expect is every line the front wrote for it, in order, as JSON, with each durationMs (a batch item's run time) written as null; when the server throws out of its loop (the process would end), last {\"unhandled\": <the exception's type>}. The front's host has an empty Ecu folder, a latch in memory, " +
        "this engine's own frame gate, and a cable and holder lookup that are never asked for. Written and checked by reference/engine/ediabasd-net.Tests/StdioCasesTests.cs (BIMMER_WRITE_FIXTURES=1 writes expect; given is kept as it is).";

    /// The cases after those of request-cases.json, in file order.
    static readonly string[] LineNames =
    [
        "line: 65,536 bytes",
        "line: 65,537 bytes",
        "line: 40,000 é in args (80,000 bytes)",
        "line: params of 65,536 bytes, mostly é (65,569 bytes)",
        "line: a bare carriage return inside params",
        // A well-formed job whose args hold an ill-formed UTF-8 sequence (ruling P5-R8): read
        // as U+FFFD, the line is a request, and the front judges it.
        "line: C0 AF (ill-formed UTF-8) in the args of a well-formed job",
        // A lone surrogate escape outside a job's params: what the reference does with each
        // (task 10, fix round 1, B5 b).
        "line: lone surrogate escape in method",
        "line: lone surrogate escape in id",
        "line: lone surrogate escape in a root key",
        "line: lone surrogate escape in describe's ecu",
    ];

    /// Cases the line reader refuses before the front sees a method: the first line written has
    /// id null and the parameter "request". Measured on the reference: 60 = 3 lines longer than
    /// 65,536 UTF-16 units ("64 KiB + 1", "64 KiB exactly" with the line around it, "line: 65,537
    /// bytes") + 57 lines that are not one JSON object once read as stdin is read: 46 bodies that
    /// are not valid JSON, the empty body, the 3 that start with a byte-order mark (U+FEFF is not
    /// JSON whitespace), the 5 whose ill-formed UTF-8 lies outside any string (read as U+FFFD,
    /// which is not JSON; inside a string it is text and the request reaches the front),
    /// "whitespace around the object" (its \r\n ends the line early) and the bare \r line.
    const int LineLevelRefusals = 60;

    static readonly UTF8Encoding StrictUtf8 = new(encoderShouldEmitUTF8Identifier: false, throwOnInvalidBytes: true);

    /// As Program.cs reads stdin.
    static readonly UTF8Encoding StdinUtf8 = new(encoderShouldEmitUTF8Identifier: false);

    static readonly JsonSerializerOptions Render = new() { Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping };

    readonly string _dir = Directory.CreateTempSubdirectory("ediabasd-stdio-cases-").FullName;
    readonly EdiabasdHost _host;
    int _cables;
    int _holders;

    public StdioCasesTests()
    {
        var ecu = Directory.CreateDirectory(Path.Combine(_dir, "ecu")).FullName;
        var state = Directory.CreateDirectory(Path.Combine(_dir, "state")).FullName;
        var config = new NativeConfig { EcuPath = ecu, StateDir = state, Port = TestHost.NoPort };
        _config = config;
        _host = new EdiabasdHost(
            config,
            MakeCable,
            new MemoryLatch(),
            TestHost.OwnGate,
            _ =>
            {
                _holders++;
                throw new InvalidOperationException("a stdio case asked for the cable's holders");
            });
    }

    readonly NativeConfig _config;

    ILiveCable MakeCable()
    {
        _cables++;
        throw new InvalidOperationException("a stdio case asked for the cable");
    }

    public void Dispose()
    {
        _host.Dispose();
        Directory.Delete(_dir, recursive: true);
    }

    sealed record Case(string NameJson, string Name, string GivenJson, byte[] Line);

    [Fact]
    public void Fixture_is_what_the_stdio_front_answers()
    {
        var path = GoldenFile(FileName);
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
    public void Every_request_case_has_a_stdio_case()
    {
        var cases = Parse(File.ReadAllText(GoldenFile(FileName)));
        using var requests = JsonDocument.Parse(File.ReadAllText(GoldenFile("request-cases.json")));
        var wanted = new List<string>();
        var i = 0;
        foreach (var r in requests.RootElement.GetProperty("cases").EnumerateArray())
        {
            var name = r.GetProperty("name").GetString()!;
            wanted.Add(name);
            var given = r.GetProperty("given");
            var body = given.TryGetProperty("body", out var b) ? StrictUtf8.GetBytes(b.GetString()!) : Convert.FromHexString(given.GetProperty("bodyHex").GetString()!);
            var line = Encoding.ASCII.GetBytes($"{{\"id\":7,\"method\":\"{r.GetProperty("method").GetString()}\",\"params\":").Concat(body).Append((byte)'}').ToArray();
            Assert.True(i < cases.Count, $"no stdio case for \"{name}\"");
            Assert.Equal(name, cases[i].Name);
            Assert.Equal(line, cases[i].Line);
            Assert.Equal(IsText(line) ? "{\"line\"" : "{\"lineHex\"", cases[i].GivenJson[..cases[i].GivenJson.IndexOf(':')]);
            i++;
        }

        wanted.AddRange(LineNames);
        Assert.Equal(wanted, cases.Select(c => c.Name));
        Assert.Equal(cases.Count, cases.Select(c => c.Name).Distinct(StringComparer.Ordinal).Count());

        using var doc = JsonDocument.Parse(Build(cases));
        var lineLevel = doc.RootElement.GetProperty("cases").EnumerateArray().Count(c =>
        {
            var first = c.GetProperty("expect")[0];
            return first.TryGetProperty("id", out var id) && id.ValueKind == JsonValueKind.Null
                && first.GetProperty("error").GetProperty("details").GetProperty("parameter").GetString() == "request";
        });
        Assert.Equal(LineLevelRefusals, lineLevel);
    }

    [Fact]
    public void No_case_reached_the_cable()
    {
        foreach (var c in Parse(File.ReadAllText(GoldenFile(FileName))))
        {
            Answer(c.Line);
        }

        Assert.Equal(0, _cables);
        Assert.Equal(0, _holders);

        // The control: a live job through a host asks for both, and each counter counts it.
        // The test's own host asks for the holders first (its lookup fails, so the job is
        // refused there); one whose lookup finds none goes on to ask for the cable.
        _host.Api.Mode = RequestMode.Live;
        Assert.True(_host.Api.Init());
        _host.Api.Job("A", "B", "", "");
        Assert.Equal(1, _holders);
        Assert.Equal(0, _cables);
        using var control = new EdiabasdHost(_config, MakeCable, new MemoryLatch(), TestHost.OwnGate, TestHost.NoHolders);
        control.Api.Mode = RequestMode.Live;
        Assert.True(control.Api.Init());
        Assert.Throws<InvalidOperationException>(() => control.Api.Job("A", "B", "", ""));
        Assert.Equal(1, _cables);
    }

    [Fact]
    public void A_line_of_65_537_bytes_is_refused_and_one_of_65_536_is_read()
    {
        var cases = Parse(File.ReadAllText(GoldenFile(FileName))).ToDictionary(c => c.Name, c => c.Line);
        Assert.Equal(65536, cases["line: 65,536 bytes"].Length);
        Assert.Equal(65537, cases["line: 65,537 bytes"].Length);
        const string tooLong = "a request line must be at most 65536 bytes.";

        var read = Assert.Single(Answer(cases["line: 65,536 bytes"]));
        Assert.Equal(7, read["id"]!.GetValue<int>());
        Assert.NotEqual(tooLong, read["error"]?["message"]?.GetValue<string>());

        var refused = Assert.Single(Answer(cases["line: 65,537 bytes"]));
        Assert.Null(refused["id"]);
        Assert.Equal(tooLong, refused["error"]!["message"]!.GetValue<string>());

        // The reference measures the line in UTF-16 units: these two are longer than 65,536
        // bytes and are read (the Zig engine refuses both, measuring bytes).
        foreach (var name in new[] { "line: 40,000 é in args (80,000 bytes)", "line: params of 65,536 bytes, mostly é (65,569 bytes)" })
        {
            Assert.True(cases[name].Length > 65536, name);
            var answer = Assert.Single(Answer(cases[name]));
            Assert.Equal(7, answer["id"]!.GetValue<int>());
        }
    }

    /// Every line the front writes for `line` and a line end, as the engine's stdin reads it.
    List<JsonNode> Answer(byte[] line)
    {
        var server = new StdioServer(new Front(_host, new AuditLog(Path.Combine(_dir, "audit.log"))), _host);
        using var input = new StreamReader(new MemoryStream([.. line, (byte)'\n']), StdinUtf8);
        var output = new StringWriter();
        string? unhandled = null;
        try
        {
            Assert.Equal(0, server.Run(input, output));
        }
        catch (Exception e) when (e is not Xunit.Sdk.XunitException)
        {
            // Nothing in StdioServer or Program catches it: the process ends here.
            unhandled = e.GetType().Name;
        }

        var lines = output.ToString().Split('\n', StringSplitOptions.RemoveEmptyEntries).Select(l => JsonNode.Parse(l)!).ToList();
        if (unhandled != null)
        {
            lines.Add(new JsonObject { ["unhandled"] = unhandled });
        }

        return lines;
    }

    /// `node` with the value of every durationMs (a batch item's run time) replaced by null: the
    /// file holds no duration.
    static JsonNode WithoutDurations(JsonNode node)
    {
        switch (node)
        {
            case JsonObject o:
                foreach (var key in o.Select(p => p.Key).ToList())
                {
                    if (key == "durationMs")
                    {
                        o[key] = null;
                    }
                    else if (o[key] is { } child)
                    {
                        WithoutDurations(child);
                    }
                }

                break;
            case JsonArray a:
                foreach (var child in a)
                {
                    if (child is not null)
                    {
                        WithoutDurations(child);
                    }
                }

                break;
        }

        return node;
    }

    /// Valid UTF-8 with no line end of its own: written as line, else as lineHex.
    static bool IsText(byte[] line)
    {
        try
        {
            var text = StrictUtf8.GetString(line);
            return !text.Contains('\r') && !text.Contains('\n');
        }
        catch (DecoderFallbackException)
        {
            return false;
        }
    }

    static List<Case> Parse(string text)
    {
        using var doc = JsonDocument.Parse(text);
        var cases = new List<Case>();
        foreach (var c in doc.RootElement.GetProperty("cases").EnumerateArray())
        {
            var (key, value) = c.EnumerateObject().Select(p => (p.Name, p.Value)).Single(p => p.Name is "line" or "lineHex");
            var line = key == "line" ? StrictUtf8.GetBytes(value.GetString()!) : Convert.FromHexString(value.GetString()!);
            var nameEl = c.GetProperty("name");
            cases.Add(new Case(nameEl.GetRawText(), nameEl.GetString()!, $"{{\"{key}\": {value.GetRawText()}}}", line));
        }

        return cases;
    }

    /// The whole file: each case's name and line as written, expect as the front answers.
    string Build(List<Case> cases)
    {
        var sb = new StringBuilder();
        sb.Append("{\n");
        sb.Append("  \"comment\": ").Append(JsonValue.Create(Comment).ToJsonString(Render)).Append(",\n");
        sb.Append("  \"cases\": [\n");
        for (var i = 0; i < cases.Count; i++)
        {
            var c = cases[i];
            var given = c.GivenJson[1..^1];
            var expect = new JsonArray(Answer(c.Line).Select(WithoutDurations).ToArray<JsonNode?>());
            sb.Append("    {\n");
            sb.Append("      \"name\": ").Append(c.NameJson).Append(",\n");
            sb.Append("      ").Append(given).Append(",\n");
            sb.Append("      \"expect\": ").Append(expect.ToJsonString(Render)).Append('\n');
            sb.Append(i < cases.Count - 1 ? "    },\n" : "    }\n");
        }

        sb.Append("  ]\n}\n");
        return sb.ToString();
    }

    /// No folder of this machine in the text: not the build output, the temp folder, the home
    /// folder or this test's own folder.
    void AssertMachineIndependent(string text)
    {
        foreach (var dir in new[] { AppContext.BaseDirectory, Path.GetTempPath(), Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), _dir })
        {
            var trimmed = dir.TrimEnd(Path.DirectorySeparatorChar);
            if (trimmed.Length > 1)
            {
                Assert.DoesNotContain(trimmed, text);
            }
        }
    }

    static string GoldenFile(string name)
    {
        for (var dir = new DirectoryInfo(AppContext.BaseDirectory); dir != null; dir = dir.Parent)
        {
            var candidate = Path.Combine(dir.FullName, "policy", "cases", "golden", name);
            if (File.Exists(candidate)) return candidate;
        }

        throw new FileNotFoundException("policy/cases/golden/" + name + " not found above " + AppContext.BaseDirectory);
    }
}
