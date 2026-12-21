using System.Globalization;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using EdiabasLib.Native;

namespace EdiabasLib.Native.Tests;

/// policy/cases/golden/link-cases.json: hand-written BMW-FAST and KWP2000* link scenarios (given: the parameters, a
/// libkline recording, the calls) and what the .NET engine does with each (expect: its answers,
/// the transport's last reason, and every cable call it made). The Zig link layer replays
/// expect.strict strictly and must make exactly those calls. given is never touched by the test;
/// with BIMMER_WRITE_FIXTURES=1 it writes expect, otherwise it checks the file.
public sealed class LinkCasesTests
{
    const string FileName = "link-cases.json";

    const string Comment = "BMW-FAST (0x010F) and KWP2000* (0x010D) link cases. given (params, a libkline recording, the calls) is written by hand; expect is what the .NET engine (EdiabasLib on libkline) gives on a lenient replay of the recording: the results, the transport's last reason, and strict, every cable call it made (the recording of the replay, open and close dropped, t_us and start_us removed), which replays strictly. Written and checked by reference/engine/EdiabasLib.Native.Tests/LinkCasesTests.cs (BIMMER_WRITE_FIXTURES=1 writes expect; given is kept as it is).";

    static readonly string[] Names =
    [
        "ident answered",
        "800 ms module",
        "no echo",
        "wrong echo",
        "no answer",
        "short answer",
        "bad checksum",
        "length in byte 3",
        "16-bit length",
        "response pending, then the answer",
        "response pending three times (RetryNr78 2)",
        "response pending four times (RetryNr78 2)",
        "pending from another address",
        "two functional answers",
        "a retry that succeeds",
        "a retry that is not made after an echo failure",
        "header that is not a response",
        "DSR high",
        "DSR low",
        "refused write",
        "KWP2000*: answered",
        "KWP2000*: no answer",
        "KWP2000*: wrong echo",
        "KWP2000*: bad checksum",
        "KWP2000*: response pending, then the answer",
        "checksum flags 0: the request is sent as given",
        "checksum flags 2: a wrong checksum is taken",
        "a refused block after a block: no transmit",
    ];

    /// The fields an event of expect.strict may carry: none names a path, a time or a process.
    static readonly HashSet<string> StrictFields =
        ["op", "baud", "bits", "parity", "on", "params", "ms", "hex", "want", "timeout_ms", "tel_end_ms", "reason", "what", "concept"];

    sealed record Case(string NameJson, string GivenJson, uint[] Params, uint Repeats, JsonArray Recording, JsonArray Calls);

    sealed record Outcome(List<string> Results, KlineReason LastReason, string Mismatch, int Remaining, int Opens);

    [Fact]
    public void Fixture_is_what_the_engine_gives()
    {
        var path = GoldenPath();
        var original = File.ReadAllText(path);
        var cases = Parse(original);

        string text;
        using (var first = new Recordings())
            text = Build(cases, first);
        using (var second = new Recordings())
            Assert.Equal(text, Build(cases, second));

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
        var names = Parse(File.ReadAllText(GoldenPath()))
            .Select(c => JsonSerializer.Deserialize<string>(c.NameJson))
            .ToList();
        // 25, and since the final review (A1, Minor 2) the checksum flags and a setter after a
        // setter: three more.
        Assert.Equal(28, names.Count);
        Assert.Equal(names.Count, names.Distinct().Count());
        Assert.Equal(Names, names);
    }

    /// policy/cases/golden/link-cases.json, found by walking up from the test binary.
    static string GoldenPath()
    {
        for (var dir = new DirectoryInfo(AppContext.BaseDirectory); dir != null; dir = dir.Parent)
        {
            var golden = Path.Combine(dir.FullName, "policy", "cases", "golden");
            if (Directory.Exists(golden)) return Path.Combine(golden, FileName);
        }

        throw new DirectoryNotFoundException("policy/cases/golden not found above " + AppContext.BaseDirectory);
    }

    static List<Case> Parse(string text)
    {
        using var doc = JsonDocument.Parse(text);
        var cases = new List<Case>();
        foreach (var c in doc.RootElement.GetProperty("cases").EnumerateArray())
        {
            var given = c.GetProperty("given");
            var node = JsonNode.Parse(given.GetRawText())!.AsObject();
            cases.Add(new Case(
                c.GetProperty("name").GetRawText(),
                given.GetRawText(),
                node["params"]!.AsArray().Select(p => p!.GetValue<uint>()).ToArray(),
                node["repeats"]!.GetValue<uint>(),
                node["recording"]!.AsArray(),
                node["calls"]!.AsArray()));
        }
        return cases;
    }

    /// The whole file: given as it was written, expect as the engine gives it.
    static string Build(List<Case> cases, Recordings rec)
    {
        var sb = new StringBuilder();
        sb.Append("{\n");
        sb.Append("  \"comment\": ").Append(JsonSerializer.Serialize(Comment)).Append(",\n");
        sb.Append("  \"cases\": [\n");
        for (var i = 0; i < cases.Count; i++)
        {
            var c = cases[i];
            var name = JsonSerializer.Deserialize<string>(c.NameJson);

            // Lenient replay of the hand-written recording, recorded.
            var dir = rec.NewDir();
            var lenient = Run(c, rec.Write(JsonLines(c.Recording)), strict: false, recordDir: dir);
            Assert.True(lenient.Mismatch == null, name + ": lenient replay mismatch: " + lenient.Mismatch);
            // A refused send consumes no event: "refused write" leaves its recording's ident send
            // unused, so its lenient replay ends with exactly that one send left.
            var unusedSends = name == "refused write" ? 1 : 0;
            Assert.True(lenient.Remaining == unusedSends, name + ": lenient replay left " + lenient.Remaining + " sends, expected " + unusedSends);
            var strictEvents = StrictEvents(Recordings.OnlyFile(dir), name);

            // The recording of those calls, replayed strictly: the same calls, the same answers.
            var strict = Run(c, rec.Write(JsonLines(strictEvents)), strict: true, recordDir: null);
            Assert.True(strict.Mismatch == null, name + ": strict replay mismatch: " + strict.Mismatch);
            Assert.True(strict.Remaining == 0, name + ": strict replay left " + strict.Remaining + " events");
            Assert.True(strict.Opens == 1, name + ": strict replay opened the recording " + strict.Opens + " times");
            Assert.True(lenient.Results.SequenceEqual(strict.Results),
                name + ": strict results " + string.Join(", ", strict.Results) + ", lenient " + string.Join(", ", lenient.Results));
            Assert.True(lenient.LastReason == strict.LastReason, name + ": strict reason " + strict.LastReason + ", lenient " + lenient.LastReason);

            sb.Append("    {\n");
            sb.Append("      \"name\": ").Append(c.NameJson).Append(",\n");
            sb.Append("      \"given\": ").Append(c.GivenJson).Append(",\n");
            sb.Append("      \"expect\": {\n");
            sb.Append("        \"results\": [\n");
            AppendLines(sb, lenient.Results, "          ");
            sb.Append("        ],\n");
            sb.Append("        \"lastReason\": \"").Append(lenient.LastReason).Append("\",\n");
            sb.Append("        \"strict\": [\n");
            AppendLines(sb, strictEvents.Select(e => Render(e.AsObject())).ToList(), "          ");
            sb.Append("        ]\n");
            sb.Append("      }\n");
            sb.Append(i < cases.Count - 1 ? "    },\n" : "    }\n");
        }
        sb.Append("  ]\n}\n");
        return sb.ToString();
    }

    static void AppendLines(StringBuilder sb, List<string> lines, string indent)
    {
        for (var i = 0; i < lines.Count; i++)
            sb.Append(indent).Append(lines[i]).Append(i < lines.Count - 1 ? ",\n" : "\n");
    }

    /// A recording file: each event as a JSON line, t_us 0 first.
    static string JsonLines(JsonArray events)
    {
        var sb = new StringBuilder();
        foreach (var e in events)
        {
            var line = new JsonObject { ["t_us"] = 0 };
            foreach (var (key, value) in e!.AsObject())
                line[key] = value?.DeepClone();
            sb.Append(line.ToJsonString()).Append('\n');
        }
        return sb.ToString();
    }

    /// The recording a replay wrote, without open and close, t_us and start_us.
    static JsonArray StrictEvents(string recording, string name)
    {
        var events = new JsonArray();
        foreach (var line in File.ReadAllLines(recording))
        {
            if (line.Length == 0) continue;
            var e = JsonNode.Parse(line)!.AsObject();
            var op = e["op"]!.GetValue<string>();
            if (op is "open" or "close") continue;
            e.Remove("t_us");
            e.Remove("start_us");
            foreach (var (key, _) in e)
                Assert.True(StrictFields.Contains(key), name + ": unexpected field " + key + " in " + line);
            events.Add(e);
        }
        return events;
    }

    /// One event on one line: { "op": "recv", "hex": "...", "want": 6 }.
    static string Render(JsonObject e) =>
        "{ " + string.Join(", ", e.Select(p => JsonSerializer.Serialize(p.Key) + ": " + RenderValue(p.Value))) + " }";

    static string RenderValue(JsonNode value) => value is JsonArray a
        ? "[" + string.Join(", ", a.Select(RenderValue)) + "]"
        : value.ToJsonString();

    static Outcome Run(Case c, string recordingPath, bool strict, string recordDir)
    {
        var transport = KlineTransport.Replay(recordingPath, strict, recordDir);
        var iface = new KlineInterface(transport) { ComPort = "replay" };
        using var ed = EdiabasFactory.Create(TestPaths.UpstreamTestEcu, iface, noInitForVJobs: true);
        Assert.True(iface.InterfaceConnect());
        iface.CommParameter = (uint[])c.Params.Clone();
        iface.CommRepeats = c.Repeats;

        var results = new List<string>();
        foreach (var call in c.Calls)
        {
            var (kind, arg) = Assert.Single(call!.AsObject());
            switch (kind)
            {
                case "transmit":
                    var request = Convert.FromHexString(arg!.GetValue<string>());
                    results.Add(Transmit(iface, request, out var response)
                        ? "{ \"ok\": true, \"hex\": \"" + Convert.ToHexString(response) + "\" }"
                        : "{ \"ok\": false, \"error\": \"" + ed.ErrorCodeLast + "\" }");
                    break;
                case "params":
                    // A setter after the case's own block. A refused block throws (no error is
                    // trapped): its error, as a transmit's.
                    try
                    {
                        iface.CommParameter = arg!.AsArray().Select(p => p!.GetValue<uint>()).ToArray();
                        results.Add(Value("set"));
                    }
                    catch (EdiabasNet.EdiabasNetException)
                    {
                        results.Add("{ \"ok\": false, \"error\": \"" + ed.ErrorCodeLast + "\" }");
                    }

                    break;
                case "battery":
                    results.Add(Value(iface.BatteryVoltage.ToString(CultureInfo.InvariantCulture)));
                    break;
                case "ignition":
                    results.Add(Value(iface.IgnitionVoltage.ToString(CultureInfo.InvariantCulture)));
                    break;
                case "state":
                    results.Add(Value(Convert.ToHexString(iface.State)));
                    break;
                default:
                    Assert.Fail("unknown call " + kind);
                    break;
            }
        }

        var reason = transport.LastReason;
        Assert.True(iface.InterfaceDisconnect());
        return new Outcome(results, reason, transport.ReplayMismatch, transport.ReplayRemaining, transport.ReplayOpens);
    }

    static string Value(string v) => "{ \"value\": \"" + v + "\" }";

    /// TransmitData as BEST's xsend calls it: room for the checksum, which EdiabasLib fills in. An
    /// empty request is a receive only.
    static bool Transmit(KlineInterface iface, byte[] request, out byte[] response)
    {
        var buf = request.Length == 0 ? [] : new byte[request.Length + 1];
        request.CopyTo(buf, 0);
        try
        {
            return iface.TransmitData(buf, out response);
        }
        catch (EdiabasNet.EdiabasNetException)
        {
            response = null;
            return false;
        }
    }
}
