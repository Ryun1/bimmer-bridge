using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using EdiabasLib.Native;

namespace EdiabasLib.Native.Tests;

/// policy/cases/golden/concept-cases.json: hand-written communication parameter blocks (given: params) and
/// what the .NET engine answers when an SGBD sets each one (expect): ErrorCodeLast after
/// CommParameter = params on an interface connected to an empty libkline replay, whether the setter
/// threw, the transport's last reason, the gate's refusal (null unless the transport latched) and
/// every cable call the setter made. The Zig link layer parses the same blocks and must give the
/// same answers and make exactly those calls. given is never touched by the test; with
/// BIMMER_WRITE_FIXTURES=1 it writes expect, otherwise it checks the file.
public sealed class ConceptCasesTests
{
    const string FileName = "concept-cases.json";

    const string Comment = "Every communication concept's answer. given (params, the block an SGBD's xsetpar sets) is written by hand; expect is what the .NET engine (EdiabasLib on libkline) gives when CommParameter is set to it on an interface connected to an empty lenient replay: error, ErrorCodeLast afterwards; failed, whether the setter threw (an EDIABAS error, or the IndexOutOfRangeException of a block upstream reads past its end); lastReason, the transport's last reason; refusal, the reason libkline's gate gave when it latched (null if it did not); and strict, every cable call the setter made (the recording of the replay, open and close dropped, t_us and start_us removed), which replays strictly with the same answers. Written and checked by reference/engine/EdiabasLib.Native.Tests/ConceptCasesTests.cs (BIMMER_WRITE_FIXTURES=1 writes expect; given is kept as it is).";

    /// The fields an event of expect.strict may carry: none names a path, a time or a process.
    static readonly HashSet<string> StrictFields =
        ["op", "baud", "bits", "parity", "on", "params", "ms", "hex", "want", "timeout_ms", "tel_end_ms", "reason", "what", "concept"];

    sealed record Case(string Name, string NameJson, string GivenJson, uint[] Params);

    sealed record Outcome(string Error, bool Failed, KlineReason LastReason, string Refusal, string Mismatch, int Remaining, int Opens);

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
    public void Every_case_name_is_unique()
    {
        var names = Parse(File.ReadAllText(GoldenPath())).Select(c => c.Name).ToList();
        // 41, and since the final review (C, Minor 5) a D-CAN block too short for upstream.
        Assert.Equal(42, names.Count);
        Assert.Equal(names.Count, names.Distinct().Count());
    }

    /// The gate refuses DS1, DS2 (`ds2`) and KWP2000 BMW (0x010C) when the concept is declared, before
    /// EdiabasLib's setter runs; the transport is latched from then on. A block too short for the
    /// concept fails the setter's own length check (IFH-0041, EdInterfaceObd.cs:674, :717); a long
    /// enough one gets to the line, which the latched transport refuses, and fails there
    /// (InterfaceSetConfigFuncUse, IFH-0041, :871-884). Run on the engine, not read from the golden
    /// file, so a write run under BIMMER_WRITE_FIXTURES=1 does not depend on the order of tests.
    [Fact]
    public void A_refused_concept_latches_and_the_job_gets_IFH_0041()
    {
        var refused = Parse(File.ReadAllText(GoldenPath()))
            .Where(c => c.Params.Length > 0 && c.Params[0] is 0x0005 or 0x0006 or 0x010C)
            .ToList();
        Assert.Equal(6, refused.Count);
        using var rec = new Recordings();
        foreach (var c in refused)
        {
            var o = Run(c.Params, rec.Write(""), strict: false, recordDir: null);
            Assert.True(o.Error == "EDIABAS_IFH_0041", c.Name + ": " + o.Error);
            Assert.True(o.Failed, c.Name + ": the setter did not throw");
            Assert.True(o.Refusal != null, c.Name + ": no refusal");
            Assert.Equal(KlineReason.GateRefused, o.LastReason);
        }
    }

    /// A concept no case of the switch names takes its default branch (EdInterfaceObd.cs:847):
    /// IFH-0014. The gate has refused it already (unknown_concept).
    [Fact]
    public void An_unknown_concept_is_IFH_0014()
    {
        using var rec = new Recordings();
        foreach (var concept in new uint[] { 0x000E, 0x000F, 0x0111, 0xFFFF })
        {
            var o = Run([concept, 9600, 1200, 20, 10], rec.Write(""), strict: false, recordDir: null);
            Assert.Equal("EDIABAS_IFH_0014", o.Error);
            Assert.True(o.Failed);
            Assert.Equal("unknown_concept", o.Refusal);
        }
    }

    /// policy/cases/golden/concept-cases.json, found by walking up from the test binary.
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
                c.GetProperty("name").GetString(),
                c.GetProperty("name").GetRawText(),
                given.GetRawText(),
                node["params"]!.AsArray().Select(p => p!.GetValue<uint>()).ToArray()));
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

            // The setter on an empty lenient replay, recorded.
            var dir = rec.NewDir();
            var lenient = Run(c.Params, rec.Write(""), strict: false, recordDir: dir);
            Assert.True(lenient.Mismatch == null, c.Name + ": lenient replay mismatch: " + lenient.Mismatch);
            Assert.True(lenient.Remaining == 0, c.Name + ": lenient replay left " + lenient.Remaining + " events");
            var strictEvents = StrictEvents(Recordings.OnlyFile(dir), c.Name);

            // The recording of those calls, replayed strictly: the same calls, the same answers.
            var strict = Run(c.Params, rec.Write(JsonLines(strictEvents)), strict: true, recordDir: null);
            Assert.True(strict.Mismatch == null, c.Name + ": strict replay mismatch: " + strict.Mismatch);
            Assert.True(strict.Remaining == 0, c.Name + ": strict replay left " + strict.Remaining + " events");
            Assert.True(strict.Opens == 1, c.Name + ": strict replay opened the recording " + strict.Opens + " times");
            Assert.True(lenient with { Mismatch = null, Remaining = 0, Opens = 0 } == strict with { Mismatch = null, Remaining = 0, Opens = 0 },
                c.Name + ": strict " + strict + ", lenient " + lenient);

            sb.Append("    {\n");
            sb.Append("      \"name\": ").Append(c.NameJson).Append(",\n");
            sb.Append("      \"given\": ").Append(c.GivenJson).Append(",\n");
            sb.Append("      \"expect\": {\n");
            sb.Append("        \"error\": \"").Append(lenient.Error).Append("\",\n");
            sb.Append("        \"failed\": ").Append(lenient.Failed ? "true" : "false").Append(",\n");
            sb.Append("        \"lastReason\": \"").Append(lenient.LastReason).Append("\",\n");
            sb.Append("        \"refusal\": ").Append(lenient.Refusal == null ? "null" : JsonSerializer.Serialize(lenient.Refusal)).Append(",\n");
            if (strictEvents.Count == 0)
            {
                sb.Append("        \"strict\": []\n");
            }
            else
            {
                sb.Append("        \"strict\": [\n");
                var lines = strictEvents.Select(e => Render(e!.AsObject())).ToList();
                for (var j = 0; j < lines.Count; j++)
                    sb.Append("          ").Append(lines[j]).Append(j < lines.Count - 1 ? ",\n" : "\n");
                sb.Append("        ]\n");
            }
            sb.Append("      }\n");
            sb.Append(i < cases.Count - 1 ? "    },\n" : "    }\n");
        }
        sb.Append("  ]\n}\n");
        return sb.ToString();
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

    /// One event on one line: { "op": "line", "baud": 115200, ... }.
    static string Render(JsonObject e) =>
        "{ " + string.Join(", ", e.Select(p => JsonSerializer.Serialize(p.Key) + ": " + RenderValue(p.Value))) + " }";

    static string RenderValue(JsonNode value) => value is JsonArray a
        ? "[" + string.Join(", ", a.Select(RenderValue)) + "]"
        : value.ToJsonString();

    /// Sets CommParameter = parameters on an interface connected to the recording, as BEST's
    /// xsetpar does after xconnect. The setter throws an EdiabasNetException for every error it
    /// sets (no error is masked), and an IndexOutOfRangeException for a block it reads past the
    /// end of; anything else fails the test.
    static Outcome Run(uint[] parameters, string recordingPath, bool strict, string recordDir)
    {
        var transport = KlineTransport.Replay(recordingPath, strict, recordDir);
        var iface = new KlineInterface(transport) { ComPort = "replay" };
        using var ed = EdiabasFactory.Create(TestPaths.UpstreamTestEcu, iface, noInitForVJobs: true);
        Assert.True(iface.InterfaceConnect());
        Assert.Equal(EdiabasNet.ErrorCodes.EDIABAS_ERR_NONE, ed.ErrorCodeLast);

        var failed = false;
        try
        {
            iface.CommParameter = (uint[])parameters.Clone();
        }
        catch (Exception e) when (e is EdiabasNet.EdiabasNetException or IndexOutOfRangeException)
        {
            failed = true;
        }

        var error = ed.ErrorCodeLast.ToString();
        var reason = transport.LastReason;
        var refusal = transport.Refusal?.Reason;
        Assert.True(iface.InterfaceDisconnect());
        return new Outcome(error, failed, reason, refusal, transport.ReplayMismatch, transport.ReplayRemaining, transport.ReplayOpens);
    }
}
