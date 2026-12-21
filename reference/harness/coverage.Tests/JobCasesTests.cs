using System.Security.Cryptography;
using System.Text;
using System.Text.Encodings.Web;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using EdiabasAgent.Core;
using Ediabasd;
using EdiabasdReplay;

namespace Coverage.Tests;

/// <summary>
/// policy/cases/golden/job-cases.json: job requests (given, by hand) and what the .NET engine's whole front
/// (Front over EdiabasdHost, as the installed engine builds it) answers to them on the fixture
/// SGBDs (ediabasd/zig-out/fixtures/Ecu) and hand-written recordings (expect). The Zig job service
/// is held to this file case by case. Each case gets a fresh host, state folder and audit log;
/// the cable is the replay build's (one recording per open, in order, then no device); the
/// host's cable health, gate identity and holder lookup are given, and its port names no
/// device, so nothing here asks libkline about a device. With BIMMER_WRITE_FIXTURES=1 the test
/// writes expect, otherwise it checks the file; given is kept as written.
/// </summary>
public sealed class JobCasesTests : IDisposable
{
    const string FileName = "job-cases.json";

    const string Comment =
        "Job requests and what the .NET engine's front (reference/engine/ediabasd-net Front over EdiabasdHost) answers to them on the fixture SGBDs (ediabasd/src/testing/fixtures.zig: fix_job.prg, fix_job2.prg, fix_ende.prg, fix_group.grp, fix_job_uses.prg, fix_shapes.prg) " +
        "and hand-written recordings. given is written by hand: config holds the keys the case sets (ecuPath is the fixture folder; port names no device); variants and latch are the state files' contents before the first request " +
        "(null for no file; latch \"unreadable\" for a file that is not JSON; a variant's sha256 \"sha256(fix_group.grp)\" stands for that file's hash); holders is what the holder lookup answers for the port (null or a list of {pid, name}: those " +
        "processes; a string: the lookup fails with that message); recordings is one recording per open of the cable, in order (each event a line with t_us 0; an open past the list fails as no device, as the replay build's folder does); " +
        "requests are sent to the front in order. expect: responses are the front's answers ({ok, result} or {ok, error}, then for job and jobs sent, what the request handed to the cable) with every durationMs removed, and in a health answer the values that depend on the build or the machine " +
        "(version, kline, ecuPath, policySha256, gate.list, latchPath, stateDir) written as \"(varies)\" and latch.at removed, and the time of a latch the case wrote, which a frame_refused message quotes, written as \"(the latch's time)\"; audit is each audit line's method, status, error code, ECU, job and rule; latch is latch.json after the " +
        "last request without its at (null for no file, \"unreadable\" for a file that is not JSON); variants is variants.json (null for no file, the group's hash written as in given); opens is how many times the cable factory was " +
        "called (one live instance per request that runs a live job). Written and checked by reference/harness/coverage.Tests/JobCasesTests.cs; rebuild the fixtures with zig build fixtures -Dfixtures_untested=true before rewriting it.";

    /// The cases, by name, in file order.
    static readonly string[] Names =
    [
        "results: every type",
        "results: two sets, the status from the second",
        "results: a results filter",
        "results: a name given twice",
        "results: a name given twice in another case",
        "results: _JOBS as a job",
        "jobs: _JOBCOMMENTS of a job written in lower case",
        "args: plain",
        "args: refused by shape",
        "screen: a term in the description",
        "screen: no description",
        "screen: a term in an argument's comment",
        "screen: arguments that are not described",
        "screen: a pin that matches",
        "screen: a pin for another text",
        "screen: a job the file does not hold",
        "screen: an exact name is not screened",
        "screen: a description written in lower case",
        "screen: a job from a used file",
        "screen: a used file's description is not read, not even its term (no description)",
        "screen: shape: a lower-case jobname: line before the job's own block",
        "screen: shape: a lower-case arg: line as the first argument",
        "screen: shape: an ARGCOMMENT after a RESULT line",
        "screen: shape: two blocks whose names differ only in case",
        "screen: shape: a JOBNAME line ending in CR",
        "screen: shape: a JOBNAME line ending in NUL",
        "screen: shape: a JOBNAME line ending in a space",
        "screen: shape: a JOBNAME line with a leading space, then the name's own block",
        "screen: shape: a line past 1,097 bytes",
        "screen: shape: a pinned description whose line ends in CR",
        "screen: shape: a lower-case jobcomment: line is read by neither",
        "screen: shape: a lower-case argcomment: line is read by neither",
        "screen: shape: an info section that ends without a newline",
        "error: the SGBD raises",
        "error: a job the file does not hold, by exact name",
        "error: no such file",
        "results: _ARGUMENTS with no job named",
        "results: _ARGUMENTS of STATUS_ARGS",
        "cable: none",
        "cable: held by another process",
        "cable: the holder check fails",
        "cable: a recording that ends before the send (replay only: IFH-0003)",
        "cable: answered",
        "refused: a frame the gate refuses fails the job and latches",
        "refused: in a batch, the whole request fails and nothing more starts",
        "refused: during ENDE",
        "latched: every job is refused, before its params are read",
        "latched: an unreadable latch file",
        "latched: describe and health still answer",
        "group: no cached variant, resolved at the car and stored",
        "group: a cached variant that the car confirms",
        "group: a cached variant answers describe without the car",
        "group: no cached variant, describe needs the car",
        "group: variant_changed, and the same call again",
        "group: a stale .grp hash is a miss",
        "group: IDENTIFIKATION gives no variant",
        "group: an exact name on a group",
        "group: a cached variant that exists only as a .grp, a screened job",
        "group: a cached variant that exists only as a .grp, describe",
        "group: a cached variant with no file, describe",
        "group: no cached variant, IDENTIFIKATION names a .grp-only variant",
        "batch: three items, one refused by name, one open and one ENDE",
        "batch: 20 items",
        "timeout: STATUS_ENDLOS with timeoutSeconds 1",
    ];

    /// The brief's 37 cases (with "error: _JOBS as a job" renamed "results: _JOBS as a job",
    /// P5-F16), plus "results: a name given twice" (P5-F17), "jobs: _JOBCOMMENTS of a job
    /// written in lower case" and "screen: a description written in lower case" (P5-F16), the two
    /// used-file screen cases (P5-F20), "cable: the holder check fails" (a lookup that fails
    /// refuses): 43. Task 4's review added two (45): "results: a name given twice in another
    /// case" (the results request is upper-cased before the duplicate check) and "results:
    /// _ARGUMENTS of STATUS_ARGS" (the argument rows), and renamed three to say what they show:
    /// "error: _ARGUMENTS as a job" (it answers ok), "cable: an empty recording" (a replay-only
    /// path), and the used-file case with a term (its description is not found at all: P5-R11 a).
    /// Its re-review added two (47, P5-R12): "group: a cached variant answers describe without
    /// the car" and "group: no cached variant, describe needs the car", because "a cached variant
    /// that the car confirms" answers the same whether or not the cache is read. Task 6's review
    /// added thirteen (60, P5-R14): the "screen: shape:" cases, one per info-section shape on
    /// fix_shapes.prg in which EdiabasLib's reading of a description differs from sgbd.zig's,
    /// and two controls (a lower-case key neither reads), so this file holds the reference's own
    /// answer for each. The follow-up of PR #82 added four (64): a group whose cached variant
    /// exists only as a .grp (a screened job and an offline job; describe), one whose cached
    /// variant has no file at all (describe), and one with no cached variant whose IDENTIFIKATION
    /// names the group itself (fix_group.grp's third answer, 82F1125A03E2).
    const int CaseCount = 64;

    /// Every given.config port: a path that names no device.
    const string NoDevicePort = "/dev/does-not-exist-ediabasd";

    /// What given.variants and expect.variants write for fix_group.grp's SHA-256.
    const string GroupHashToken = "sha256(fix_group.grp)";

    /// What a message gives for the time a latch written during the case holds (the clock's).
    const string LatchTime = "(the latch's time)";

    /// What a health answer gives for a value that depends on the build or the machine.
    const string Varies = "(varies)";

    /// The telegrams a recording may hold: ReadECUIdentification sent and echoed, and four answers
    /// (link-cases.json's, and the three whose last data byte names a FIX_GROUP variant).
    static readonly string[] RecordingHex = ["8212F11A801F", "82F1125A805F", "82F1125A01E0", "82F1125A02E1", "82F1125A03E2"];

    static readonly JsonSerializerOptions Render = new() { Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping, WriteIndented = true };

    static readonly JsonSerializerOptions ApiRender = new(ApiJson.Options) { Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping };

    readonly string _dir = Directory.CreateTempSubdirectory("ediabasd-job-cases-").FullName;

    public void Dispose() => Directory.Delete(_dir, recursive: true);

    sealed record Case(string Name, string NameJson, string GivenJson, JsonObject Given);

    /// What one case gave: the expect object, and what the tests below check besides.
    sealed record Outcome(
        JsonObject Expect,
        List<bool> LatchFileAfterRequest,
        List<string> HolderPorts,
        int HealthAsks,
        bool OwnCable,
        string? ResolvedPort,
        List<JsonNode?> HealthCables,
        string ReplayErrors);

    [Fact]
    public void Fixture_is_what_the_engine_gives()
    {
        var path = Golden.Path(FileName);
        var original = File.ReadAllText(path);
        var text = Build(Parse(original));

        // Built again from its own text: given goes through unchanged and every answer is the same.
        Assert.Equal(text, Build(Parse(text)));
        Golden.Check(FileName, text);
    }

    [Fact]
    public void Every_case_name_is_unique_and_the_named_cases_are_there()
    {
        var names = Parse(File.ReadAllText(Golden.Path(FileName))).Select(c => c.Name).ToList();
        Assert.Equal(CaseCount, names.Count);
        Assert.Equal(names.Count, names.Distinct(StringComparer.Ordinal).Count());
        Assert.Equal(Names, names);
    }

    [Fact]
    public void No_case_holds_a_path_a_time_or_a_duration()
    {
        using var doc = JsonDocument.Parse(File.ReadAllText(Golden.Path(FileName)));
        var timestamp = new Regex(@"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}");
        foreach (var c in doc.RootElement.GetProperty("cases").EnumerateArray())
        {
            var name = c.GetProperty("name").GetString()!;
            var expect = c.GetProperty("expect");
            Assert.True(expect.ValueKind == JsonValueKind.Object, name + ": no expect; BIMMER_WRITE_FIXTURES=1 writes it");
            var text = expect.GetRawText();
            Assert.False(text.Contains('/'), name + ": a path in expect");
            // The one time allowed is a hand-written given latch's, which a message quotes.
            var givenAt = c.GetProperty("given").GetProperty("latch") is { ValueKind: JsonValueKind.Object } l ? l.GetProperty("at").GetString() : null;
            Assert.False(timestamp.IsMatch(givenAt is null ? text : text.Replace(givenAt, "")), name + ": a time in expect");
            foreach (var key in Keys(JsonNode.Parse(text)!))
            {
                Assert.False(key is "durationMs" or "at", $"{name}: {key} in expect");
            }

            // The config's port names no device, and the recordings hold only hand-written events
            // with the telegrams the fixtures send and their answers: never a refused one.
            var given = c.GetProperty("given");
            Assert.Equal(NoDevicePort, given.GetProperty("config").GetProperty("port").GetString());
            Assert.False(given.GetProperty("config").TryGetProperty("ecuPath", out _), name + ": given names an Ecu folder");
            foreach (var recording in given.GetProperty("recordings").EnumerateArray())
            {
                foreach (var e in recording.EnumerateArray())
                {
                    var op = e.GetProperty("op").GetString();
                    Assert.True(op is "open" or "send" or "recv", $"{name}: event {op}");
                    if (op == "send") Assert.Equal("8212F11A801F", e.GetProperty("hex").GetString());
                    if (op == "recv") Assert.Contains(e.GetProperty("hex").GetString(), RecordingHex);
                    Assert.False(e.TryGetProperty("t_us", out _), name + ": a recorded time");
                }
            }
        }
    }

    [Fact]
    public void Sent_on_the_cable_is_the_recordings_send_and_nothing_is_sent_without_it()
    {
        // S5: 'cable: answered' lists the recording's send, spaced, as libkline logged it; a case
        // whose cable factory was never called answers that nothing was sent.
        foreach (var c in Parse(File.ReadAllText(Golden.Path(FileName))))
        {
            var run = RunCase(c);
            foreach (var (response, i) in run.Expect["responses"]!.AsArray().Select((r, i) => (r!.AsObject(), i)))
            {
                var method = c.Given["requests"]![i]!["method"]!.GetValue<string>();
                Assert.Equal(method is "job" or "jobs", response.ContainsKey("sent"));
                if (!response.ContainsKey("sent")) continue;
                Assert.Equal("sent", response.Select(p => p.Key).Last());
                if (run.Expect["opens"]!.GetValue<int>() == 0)
                {
                    Assert.False(response["sent"]!["live"]!.GetValue<bool>(), c.Name);
                    Assert.Empty(response["sent"]!["frames"]!.AsArray());
                }
            }

            if (c.Name != "cable: answered") continue;
            var sent = run.Expect["responses"]![0]!["sent"]!;
            Assert.True(sent["live"]!.GetValue<bool>());
            Assert.True(sent["complete"]!.GetValue<bool>());
            var first = sent["frames"]![0]!;
            Assert.Equal("82 12 F1 1A 80 1F", first["hex"]!.GetValue<string>());
            Assert.Equal("sent", first["status"]!.GetValue<string>());
            Assert.Equal(JsonValueKind.Number, first["concept"]!.GetValueKind());
        }
    }

    [Fact]
    public void A_refusal_is_latched_before_its_response_is_returned()
    {
        // The latch file is there when Handle returns the refusing request's answer (for
        // during ENDE: the answer of the request whose ENDE was refused), and the next request
        // is refused as latched.
        var cases = Parse(File.ReadAllText(Golden.Path(FileName))).Where(c => c.Name.StartsWith("refused: ", StringComparison.Ordinal)).ToList();
        Assert.Equal(3, cases.Count);
        foreach (var c in cases)
        {
            var run = RunCase(c);
            Assert.True(run.LatchFileAfterRequest[0], c.Name + ": no latch file when the first request's answer was returned");
            Assert.True(run.Expect["latch"] is JsonObject, c.Name);
            var responses = run.Expect["responses"]!.AsArray();
            if (responses.Count > 1)
            {
                var next = responses[1]!["error"]!;
                Assert.Equal("frame_refused", next["code"]!.GetValue<string>());
                Assert.True(next["details"]!["latched"]!.GetValue<bool>(), c.Name);
            }
        }
    }

    [Fact]
    public void A_request_that_is_refused_opens_nothing()
    {
        // Every case whose every answer is job_not_allowed, job_needs_review or (with a latch
        // given) frame_refused: the cable factory is never called.
        var refused = 0;
        foreach (var c in Parse(File.ReadAllText(Golden.Path(FileName))))
        {
            var run = RunCase(c);
            var latched = c.Given["latch"] is not null;
            var codes = run.Expect["responses"]!.AsArray().Select(r => r!["error"]?["code"]?.GetValue<string>()).ToList();
            if (codes.All(code => code is "job_not_allowed" or "job_needs_review" || (latched && code == "frame_refused")))
            {
                refused++;
                Assert.True(run.Expect["opens"]!.GetValue<int>() == 0, c.Name + ": the cable was opened");
            }
        }

        // Measured on the reference: args refused by shape; eight screen refusals (a term in the
        // description, no description, a term in an argument's comment, arguments not described,
        // a pin for another text, a job the file does not hold, and both used-file cases, whose
        // descriptions the reference's _JOBCOMMENTS does not find); and the two latched cases
        // whose every request is a job. The two describe cases of P5-R12 are not refusals (one
        // answers ok, the other needs_car), so the count stays 11 at 47 cases. P5-R14's thirteen
        // shape cases on fix_shapes.prg add eleven (every shape is refused; the two controls,
        // a lower-case key neither reading sees, run): 22 at 60 cases.
        Assert.Equal(22, refused);
    }

    [Fact]
    public void No_case_asks_libkline_about_a_device()
    {
        // Every host has its own cable health and its port set, so neither health nor the port's
        // resolution asks libkline about a device (EdiabasdHost.ResolvePort, Front.Health), and
        // every live cable comes from the case's recordings.
        //
        // This holds by construction: RunCase gives the host every seam, and the checks below
        // prove the seams are wired (and that the holder lookup was asked only about the fixed
        // port). It would not catch a new libkline call elsewhere in the front that no seam
        // covers: that call would reach the real library, and nothing here observes it.
        var holderLookups = 0;
        var healthAsks = 0;
        foreach (var c in Parse(File.ReadAllText(Golden.Path(FileName))))
        {
            var run = RunCase(c);
            Assert.True(run.OwnCable, c.Name);
            Assert.Equal(NoDevicePort, run.ResolvedPort);
            foreach (var cable in run.HealthCables)
            {
                Assert.Equal("{\"state\":\"replay\",\"port\":\"recordings\",\"latency\":null,\"holders\":[]}", cable!.ToJsonString());
            }

            Assert.All(run.HolderPorts, port => Assert.Equal(NoDevicePort, port));
            holderLookups += run.HolderPorts.Count;
            healthAsks += run.HealthAsks;
        }

        Assert.False(File.Exists(NoDevicePort));

        // The positive controls: the given seams are what was asked. The holder lookup is asked
        // before every request's first live instance (the case's own, not libkline's), and
        // health's cable came from the case's own CableHealth.
        Assert.True(holderLookups > 0);
        Assert.Equal(1, healthAsks);
    }

    /// The one case whose recording is meant to end before the job's send.
    const string ReplayOnlyCase = "cable: a recording that ends before the send (replay only: IFH-0003)";

    [Fact]
    public void Only_the_replay_only_case_mismatches_its_recording()
    {
        // A fixture change that makes a job send something its case's recording does not hold
        // shows up here by name, not only as a changed answer in the golden comparison.
        foreach (var c in Parse(File.ReadAllText(Golden.Path(FileName))))
        {
            var errors = RunCase(c).ReplayErrors;
            if (c.Name == ReplayOnlyCase)
            {
                Assert.Contains("ediabasd: recording: ", errors);
            }
            else
            {
                Assert.True(errors == "", $"{c.Name}: {errors}");
            }
        }
    }

    // ------------------------------------------------------------------ building the file

    static List<Case> Parse(string text)
    {
        using var doc = JsonDocument.Parse(text);
        return doc.RootElement.GetProperty("cases").EnumerateArray().Select(c =>
        {
            var given = c.GetProperty("given");
            return new Case(c.GetProperty("name").GetString()!, c.GetProperty("name").GetRawText(), given.GetRawText(), JsonNode.Parse(given.GetRawText())!.AsObject());
        }).ToList();
    }

    string Build(List<Case> cases)
    {
        var sb = new StringBuilder();
        sb.Append("{\n");
        sb.Append("  \"comment\": ").Append(JsonSerializer.Serialize(Comment, Render)).Append(",\n");
        sb.Append("  \"cases\": [\n");
        for (var i = 0; i < cases.Count; i++)
        {
            var c = cases[i];
            var expect = RunCase(c).Expect.ToJsonString(Render).Replace("\n", "\n      ");
            sb.Append("    {\n");
            sb.Append("      \"name\": ").Append(c.NameJson).Append(",\n");
            sb.Append("      \"given\": ").Append(c.GivenJson).Append(",\n");
            sb.Append("      \"expect\": ").Append(expect).Append('\n');
            sb.Append(i < cases.Count - 1 ? "    },\n" : "    }\n");
        }

        sb.Append("  ]\n}\n");
        return sb.ToString();
    }

    /// Runs one case on a fresh host, state folder and audit log.
    Outcome RunCase(Case c)
    {
        var dir = Directory.CreateDirectory(System.IO.Path.Combine(_dir, "case-" + Guid.NewGuid().ToString("N"))).FullName;
        var state = System.IO.Path.Combine(dir, "state", NativeConfig.AppDir);
        Directory.CreateDirectory(state);
        var ecu = Golden.FixtureEcu();
        var groupHash = Convert.ToHexStringLower(SHA256.HashData(File.ReadAllBytes(System.IO.Path.Combine(ecu, "fix_group.grp"))));
        var given = c.Given;

        var configNode = given["config"]!.AsObject();
        var config = new NativeConfig
        {
            EcuPath = ecu,
            Port = configNode["port"]!.GetValue<string>(),
            JobTimeoutSeconds = configNode["jobTimeoutSeconds"]!.GetValue<int>(),
            MaxJobTimeoutSeconds = configNode["maxJobTimeoutSeconds"]!.GetValue<int>(),
            ReviewedJobs = configNode["reviewedJobs"]!.AsArray().Select(j => j!.GetValue<string>()).ToList(),
            StateDir = state,
        };
        Assert.Empty(config.Validate());

        if (given["variants"] is JsonObject variants)
        {
            File.WriteAllText(config.VariantsPath, variants.ToJsonString().Replace(GroupHashToken, groupHash));
        }

        switch (given["latch"])
        {
            case JsonValue v when v.GetValue<string>() == "unreadable":
                File.WriteAllText(config.LatchPath, "not a latch");
                break;
            case JsonObject latch:
                File.WriteAllText(config.LatchPath, latch.ToJsonString());
                break;
        }

        // The recordings, one file per open, written as the replay build reads them.
        var recordings = new List<string>();
        foreach (var recording in given["recordings"]!.AsArray())
        {
            var file = System.IO.Path.Combine(dir, $"{recordings.Count:D2}.jsonl");
            File.WriteAllText(file, JsonLines(recording!.AsArray()));
            recordings.Add(file);
        }

        var opens = 0;
        var replayErrors = new StringWriter();
        ILiveCable Cable()
        {
            var n = opens++;
            return new ReplayCable(n < recordings.Count ? recordings[n] : null, strict: false, recordDir: null, replayErrors);
        }

        // The ports asked are recorded and checked after the run: an assert in here would be
        // swallowed (EdiabasdHost.CableBusy answers any exception as "Could not check …").
        var holderPorts = new List<string>();
        IReadOnlyList<CableHolder> Holders(string port)
        {
            holderPorts.Add(port);
            return given["holders"] switch
            {
                null => [],
                JsonArray list => list.Select(h => new CableHolder(h!["pid"]!.GetValue<int>(), h["name"]!.GetValue<string>())).ToList(),
                var failure => throw new InvalidOperationException(failure.GetValue<string>()),
            };
        }

        var healthAsks = 0;
        CableHealth OwnCable()
        {
            healthAsks++;
            return new CableHealth("replay", "recordings", null, []);
        }

        var responses = new JsonArray();
        var latchAfter = new List<bool>();
        var healthCables = new List<JsonNode?>();
        bool ownCable;
        string? resolved;
        using (var host = new EdiabasdHost(config, Cable, latch: null, OwnGate, Holders, OwnCable))
        {
            ownCable = host.OwnCable != null;
            resolved = host.ResolvePort();
            var front = new Front(host, new AuditLog(config.AuditPath));
            foreach (var request in given["requests"]!.AsArray())
            {
                var method = request!["method"]!.GetValue<string>();
                JsonElement? parameters = request["params"] is { } p ? JsonDocument.Parse(p.ToJsonString()).RootElement.Clone() : null;
                var r = front.Handle(method, parameters);
                latchAfter.Add(File.Exists(config.LatchPath));
                var answer = new JsonObject { ["ok"] = r.Ok };
                if (r.Ok)
                {
                    answer["result"] = JsonSerializer.SerializeToNode(r.Result, r.Result!.GetType(), ApiRender);
                }
                else
                {
                    answer["error"] = JsonSerializer.SerializeToNode(r.Error, ApiRender);
                }

                // What the request sent (S5), as stdio writes it: last, on every job and jobs answer.
                if ((method is "job" or "jobs") != (r.Sent != null)) throw new InvalidOperationException($"{method}: sent is {(r.Sent == null ? "missing" : "on another method")}");
                if (r.Sent != null) answer["sent"] = JsonSerializer.SerializeToNode(r.Sent, ApiRender);

                WithoutDurations(answer);
                if (method == "health" && r.Ok)
                {
                    healthCables.Add(answer["result"]!["cable"]!.DeepClone());
                    Redact(answer["result"]!.AsObject());
                }

                responses.Add(answer);
            }
        }

        var audit = new JsonArray();
        if (File.Exists(config.AuditPath))
        {
            foreach (var line in File.ReadAllLines(config.AuditPath))
            {
                // time remote method path status errorCode durationMs ecu job rule target telegrams
                var f = line.Split('\t');
                audit.Add(string.Join(' ', f[2], f[4], f[5], f[7], f[8], f[9]));
            }
        }

        JsonNode? latchAfterAll = null;
        string? latchTime = null;
        if (File.Exists(config.LatchPath))
        {
            try
            {
                var latch = JsonNode.Parse(File.ReadAllText(config.LatchPath))!.AsObject();
                latchTime = latch["at"]?.GetValue<string>();
                latch.Remove("at");
                latchAfterAll = latch;
            }
            catch (JsonException)
            {
                latchAfterAll = "unreadable";
            }
        }

        // A latch this run wrote holds the clock's time, which a frame_refused message quotes:
        // written as LatchTime. A latch given by hand keeps its time as written.
        var givenTime = (given["latch"] as JsonObject)?["at"]?.GetValue<string>();
        if (latchTime is { Length: > 0 } && latchTime != givenTime)
        {
            responses = JsonNode.Parse(responses.ToJsonString(ApiRender).Replace(latchTime, LatchTime))!.AsArray();
        }

        JsonNode? variantsAfter = File.Exists(config.VariantsPath)
            ? JsonNode.Parse(File.ReadAllText(config.VariantsPath).Replace(groupHash, GroupHashToken))
            : null;

        var expect = new JsonObject
        {
            ["responses"] = responses,
            ["audit"] = audit,
            ["latch"] = latchAfterAll,
            ["variants"] = variantsAfter,
            ["opens"] = opens,
        };
        return new Outcome(expect, latchAfter, holderPorts, healthAsks, ownCable, resolved, healthCables, replayErrors.ToString());
    }

    /// This engine's own frame gate identity, so the front's gate check passes without asking
    /// libkline.
    static (uint Version, string List) OwnGate() =>
        ((uint)TelegramRule.Embedded.Version!.Value, TelegramRule.Embedded.Sha256![..12]);

    /// A recording file: each event as a JSON line, t_us 0 first (LinkCasesTests.JsonLines).
    static string JsonLines(JsonArray events)
    {
        var sb = new StringBuilder();
        foreach (var e in events)
        {
            var line = new JsonObject { ["t_us"] = 0 };
            foreach (var (key, value) in e!.AsObject())
            {
                line[key] = value?.DeepClone();
            }

            sb.Append(line.ToJsonString()).Append('\n');
        }

        return sb.ToString();
    }

    /// A health answer's values that depend on the build or the machine, written as Varies; the
    /// latch's time removed.
    static void Redact(JsonObject health)
    {
        foreach (var key in new[] { "version", "kline", "ecuPath", "policySha256", "latchPath", "stateDir" })
        {
            if (health[key] is not null) health[key] = Varies;
        }

        if (health["gate"] is JsonObject gate && gate["list"] is not null) gate["list"] = Varies;
        if (health["latch"] is JsonObject latch) latch.Remove("at");
    }

    /// Removes every durationMs (a run time) from node.
    static void WithoutDurations(JsonNode node)
    {
        switch (node)
        {
            case JsonObject o:
                o.Remove("durationMs");
                foreach (var (_, child) in o.ToList())
                {
                    if (child is not null) WithoutDurations(child);
                }

                break;
            case JsonArray a:
                foreach (var child in a)
                {
                    if (child is not null) WithoutDurations(child);
                }

                break;
        }
    }

    /// Every property name in node, at any depth.
    static IEnumerable<string> Keys(JsonNode node)
    {
        switch (node)
        {
            case JsonObject o:
                foreach (var (key, child) in o)
                {
                    yield return key;
                    if (child is null) continue;
                    foreach (var k in Keys(child)) yield return k;
                }

                break;
            case JsonArray a:
                foreach (var child in a)
                {
                    if (child is null) continue;
                    foreach (var k in Keys(child)) yield return k;
                }

                break;
        }
    }
}
