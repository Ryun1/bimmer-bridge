using System.Text;
using System.Text.Encodings.Web;
using System.Text.Json;
using System.Text.Json.Nodes;
using EdiabasAgent.Core;

namespace EdiabasAgent.Tests;

/// <summary>
/// policy/cases/golden/service-cases.json: what the reference EdiabasService answers over a scripted fake
/// engine (FakeEdiabasApi) on a fixed clock (FakeClock), for what fixture SGBDs cannot reach
/// cheaply: result shaping, timeouts, stuck jobs, batches, the description and argument screen
/// with its pins, refusals and the error map. The Zig job service (plan 5, task 7) is held to it
/// case by case. given is written by hand and kept byte for byte; with BIMMER_WRITE_FIXTURES=1 the
/// test writes expect, otherwise it compares and writes nothing.
/// </summary>
public sealed class ServiceCasesTests
{
    private const string FileName = "service-cases.json";

    private const string Comment =
        "What the reference EdiabasService (reference/engine/Core) answers over a scripted engine (FakeEdiabasApi) on a fixed clock (FakeClock), built as reference/engine/ediabasd-net's EdiabasdHost builds it " +
        "(the embedded policy, no BMW-tool conflicts, a CommentScreen over reviewedJobs). shaping: given.sets is a job's result sets, set 0 first (each result {name, format, value}: format char, byte, integer, word, long, dword, real, text, binary or none, " +
        "none being a result whose format cannot be read; value null: the read of that value fails; a real's value a number or \"NaN\", \"Infinity\", \"-Infinity\"; a binary's hex), or given.unreadable {code, text}: the job ends ready but its result sets cannot be read and " +
        "EDIABAS's error is then that code and text; each runs as job E1 IDENT and expect is the answer's variant, jobStatus, systemResults and sets (or its error). cases: given is the config (jobTimeoutSeconds, maxJobTimeoutSeconds, reviewedJobs), the Ecu folder " +
        "(ecus: names, NAME.grp for a group file), policy \"unloaded\" for a policy that did not load (absent: the embedded policy), the request (method job: {ecu, job, args, results, timeoutSeconds}; method jobs: {items: [{ecu, job, args, results}], timeoutSeconds}; " +
        "method describe: {ecu, job}), next (optional: a second request {method, request} to the same service afterwards) and script. A script entry is keyed ECU JOB: busyMs how long the job stays busy on the clock (null: until broken off), stopsAfterBreakMs how long after apiBreak it stops " +
        "(null: never), error {code, text} or null (the job ends in error), sets as in shaping (empty: no results), description (lines, or null for none) and arguments ([{name, comment}], null for none): " +
        "what the screen reads for that job (_JOBCOMMENTS and _ARGUMENTS); those reads take no time and never fail, as a plain file's do on the native engine. Absent keys: busyMs 0, stopsAfterBreakMs 0, error null, sets empty, description null, arguments null. " +
        "A job with no entry is one the file does not hold: its description and arguments are none and running it is EDIABAS error 98 SYS-0008: JOB NOT FOUND. An entry keyed G _JOBCOMMENTS or G _ARGUMENTS, G a group file, gives busyMs, stopsAfterBreakMs and error of " +
        "the screen's read of that table for every job of the group (on the native engine, the read that resolves the group at the car). Times are multiples of 50 ms; the clock moves only by the service's own 50 ms polls, so every time is a fixed fake-clock number, " +
        "not a measured one (policy/cases/golden/README.md has the tie rules). expect: response is the answer ({ok, result} or {ok, error}, the error with its HTTP status); started is every job the engine was asked to run whose name does not start with _, " +
        "as ECU JOB in call order; breaks counts apiBreak; begins counts the engine's opening (apiInit), ended is whether it was closed (apiEnd) and ends how often; stuck is the service's stuck flag; elapsedMs is the clock's time from the request to its answer; audit is the request's audit (ecu, job, rule, " +
        "and per batch item index, ecu, job, rule, errorCode, durationMs); next is the same for the next request. Written and checked by reference/engine/Core.Tests/ServiceCasesTests.cs (BIMMER_WRITE_FIXTURES=1 writes expect; given is kept as written).";

    private static readonly string[] ShapingNames =
    [
        "every format",
        "no variant and no status",
        "the status of the first set that has one",
        "the status in set 0 comes first",
        "a name given twice keeps the first",
        "a real that is not finite is null",
        "binary is upper-case hex",
        "a result with no format",
        "results that cannot be read",
        "an empty set",
    ];

    private static readonly string[] CaseNames =
    [
        "timeout: the default",
        "timeout: clamped to the maximum",
        "timeout: a request for less",
        "timeout: a job still busy at its limit is broken off and answered job_timeout",
        "timeout: the message names the request's limit when the budget ran out first",
        "timeout: a job that ends in the same poll as its limit",
        "timeout: a job that stops as the 10 s grace ends is not stuck",
        "timeout: the budget ends as a group's description is read: its argument read is not_run",
        "timeout: the budget ends as a group's description is read: arguments that would be refused are not read either",
        "stuck: a job that does not stop after the break: 10 s later the request is answered, nothing is ended, and the service is stuck",
        "stuck: in a batch: the rest are not_run with the earlier-job message",
        "stuck: the screen's own group read never stops",
        "stuck: a batch after a stuck job is refused whole and starts nothing",
        "stuck: a describe after a stuck job is refused and reads nothing",
        "batch: per-item verdicts in order, one begin and one end",
        "batch: every item refused: the engine is never asked",
        "batch: 1 item",
        "batch: 20 items",
        "batch: 21 items are a bad request and nothing is begun",
        "batch: the budget runs out: the rest are not_run with the limit message",
        "batch: a hanging second item ends at the budget",
        "batch: a frame refusal in item 2 of 5 fails the whole request and starts nothing more",
        "batch: an EDIABAS error in one item does not stop the next",
        "screen: passes",
        "screen: a term",
        "screen: two terms, in the policy's order",
        "screen: no description",
        "screen: a blank description",
        "screen: ignored words",
        "screen: a pin that matches skips the description screen only",
        "screen: a pin for another text names the new hash",
        "screen: a pinned job with no description now",
        "screen: an argument's name holds a term",
        "screen: an argument's comment holds a term",
        "screen: arguments that are not described",
        "screen: the argument read fails with an EDIABAS error",
        "screen: empty args are not screened",
        "screen: an exact name is not screened",
        "screen: a job the file does not hold",
        "screen: a frame refusal while the group is resolved for the screen fails the whole request",
        "refusal: by name",
        "refusal: by argument shape before the deny list",
        "refusal: no such ECU: nothing is begun",
        "refusal: a policy that did not load",
        "error: an EDIABAS error is mapped",
        "error: code 9005 fails a single job as frame_refused",
        "error: code 9008 is variant_changed",
    ];

    private static readonly string[] GivenKeys = ["jobTimeoutSeconds", "maxJobTimeoutSeconds", "reviewedJobs", "ecus", "policy", "method", "request", "next", "script"];

    private static readonly string[] EntryKeys = ["busyMs", "stopsAfterBreakMs", "error", "sets", "description", "arguments"];

    /// <summary>What running a job the SGBD does not hold answers (job-cases.json, "error: a job the file does not hold, by exact name").</summary>
    private const int NoSuchJobCode = 98;

    private const string NoSuchJobText = "SYS-0008: JOB NOT FOUND";

    private static readonly JsonSerializerOptions Render = new() { Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping, WriteIndented = true };

    private sealed record Entry(string NameJson, string Name, string GivenJson, JsonObject Given);

    private sealed record Golden(List<Entry> Shaping, List<Entry> Cases);

    /// <summary>One request's run: its expect, and the engine calls it made.</summary>
    private sealed record RequestRun(JsonObject Expect, List<string> Calls, ApiFailure? Failure);

    /// <summary>One case's run: the first request, the next one if given, and the service's stuck flag at the end.</summary>
    private sealed record CaseRun(RequestRun First, RequestRun? Next, bool StuckAtEnd);

    // ------------------------------------------------------------------ the tests

    [Fact]
    public void Fixture_is_what_the_service_gives()
    {
        var path = RequestCasesTests.GoldenPath(FileName);
        var original = File.ReadAllText(path);
        var text = Build(Parse(original));

        // Built again from its own text: given goes through unchanged and every answer is the same.
        Assert.Equal(text, Build(Parse(text)));
        RequestCasesTests.AssertMachineIndependent(text);

        if (Environment.GetEnvironmentVariable("BIMMER_WRITE_FIXTURES") == "1")
        {
            File.WriteAllText(path, text, new UTF8Encoding(false));
            return;
        }

        Assert.Equal(original, text);
    }

    [Fact]
    public void Shaping_is_what_ReadAll_gives()
    {
        // The shaping cases run through the service; ReadAll over the same fake job gives the
        // same variant, status and sets (or nothing, for results that cannot be read).
        foreach (var e in Parse(File.ReadAllText(RequestCasesTests.GoldenPath(FileName))).Shaping)
        {
            var api = new FakeEdiabasApi().On("E1 IDENT", ShapingJob(e.Given));
            api.Job("E1", "IDENT", "", "");
            var read = ResultShaping.ReadAll(api);
            var expect = ShapingExpect(e.Given);
            if (read is null)
            {
                Assert.True(expect["error"] is JsonObject, e.Name);
                continue;
            }

            var direct = new JsonObject
            {
                ["variant"] = read.Variant,
                ["jobStatus"] = read.JobStatus,
                ["systemResults"] = JsonSerializer.SerializeToNode(read.SystemResults, ApiJson.Options),
                ["sets"] = JsonSerializer.SerializeToNode(read.Sets, ApiJson.Options),
            };
            Assert.Equal(direct.ToJsonString(), expect.ToJsonString());
        }
    }

    [Fact]
    public void Every_case_name_is_unique_and_the_named_cases_are_there()
    {
        var golden = Parse(File.ReadAllText(RequestCasesTests.GoldenPath(FileName)));
        Assert.Equal(ShapingNames, golden.Shaping.Select(e => e.Name));
        Assert.Equal(CaseNames, golden.Cases.Select(e => e.Name));

        // The brief's 50 (9 shaping, 41 cases), plus "the status in set 0 comes first" (the
        // brief's "(set 0 first)" as a case of its own), "timeout: a job that stops as the 10 s
        // grace ends is not stuck" (the grace's other side) and "batch: 21 items are a bad request
        // and nothing is begun" (the batch's upper bound): 10 and 43. Task 5's review added two
        // (45): what a stuck service answers to a batch and to a describe. Task 7's review
        // (P5-R17) added two (47): the budget used up by a group's description read, so the
        // argument read after it is not_run (EdiabasService.Execute's budget check before
        // _ARGUMENTS), once with argument rows that would pass and once with rows that would
        // be refused.
        Assert.Equal(10, golden.Shaping.Count);
        Assert.Equal(47, golden.Cases.Count);
        var all = golden.Shaping.Select(e => "shaping " + e.Name).Concat(golden.Cases.Select(e => e.Name)).ToList();
        Assert.Equal(all.Count, all.Distinct(StringComparer.Ordinal).Count());
    }

    [Fact]
    public void Started_never_holds_a_job_the_response_refused()
    {
        // Anti-goal 3: a job the screen or the policy refused is never started.
        var refusals = 0;
        foreach (var c in Parse(File.ReadAllText(RequestCasesTests.GoldenPath(FileName))).Cases)
        {
            foreach (var r in Requests(RunCase(c.Given)))
            {
                var (count, violations) = RefusedButStarted(r.Expect);
                refusals += count;
                Assert.True(violations.Count == 0, $"{c.Name}: started {string.Join(", ", violations)}");
            }
        }

        // Measured on the reference: 12 screen cases answer job_needs_review (a term, two terms,
        // no description, a blank one, the three pin cases, both argument terms, arguments not
        // described, an argument read that fails, a job the file does not hold), 3 refusal cases
        // job_not_allowed (by name, by argument shape, the policy that did not load), and 4 batch
        // items job_not_allowed (one in "per-item verdicts", three in "every item refused"): 19.
        // The not_run items of the stuck batch are not refusals: the poisoned check comes first.
        Assert.Equal(19, refusals);

        // Positive control: a refused job that was started anyway, named in another case than
        // the engine was asked (the policy upper-cases), is found.
        var control = JsonNode.Parse("""
            {"response": {"ok": true, "result": {"items": [{"ok": false, "error": {"code": "job_needs_review", "details": {"ecu": "e1", "job": "status_x"}}}]}},
             "started": ["E1 STATUS_X"]}
            """)!.AsObject();
        var (controlCount, controlViolations) = RefusedButStarted(control);
        Assert.Equal(1, controlCount);
        Assert.Equal(["e1 status_x"], controlViolations);
    }

    /// <summary>How many refused answers (job_not_allowed, job_needs_review: the request's, or
    /// a batch item's) one request's expect holds, and those whose ECU and job are in started
    /// (compared as the policy does: case-insensitively, since it upper-cases both).</summary>
    private static (int Count, List<string> Violations) RefusedButStarted(JsonObject expect)
    {
        var started = expect["started"]!.AsArray().Select(s => s!.GetValue<string>()).ToHashSet(StringComparer.OrdinalIgnoreCase);
        var response = expect["response"]!;
        var errors = new List<JsonNode>();
        if (!response["ok"]!.GetValue<bool>())
        {
            errors.Add(response["error"]!);
        }
        else if (response["result"]!["items"] is JsonArray resultItems)
        {
            errors.AddRange(resultItems.Select(i => i!["error"]).OfType<JsonNode>());
        }

        var count = 0;
        var violations = new List<string>();
        foreach (var error in errors.Where(e => e["code"]!.GetValue<string>() is "job_not_allowed" or "job_needs_review"))
        {
            count++;
            var job = $"{error["details"]!["ecu"]!.GetValue<string>()} {error["details"]!["job"]!.GetValue<string>()}";
            if (started.Contains(job))
            {
                violations.Add(job);
            }
        }

        return (count, violations);
    }

    [Fact]
    public void A_mistyped_script_key_and_a_describe_without_a_job_fail_the_case()
    {
        // Controls for the runner's own checks: neither is ignored without a word.
        var plain = """
            {"jobTimeoutSeconds": 30, "maxJobTimeoutSeconds": 60, "reviewedJobs": [], "ecus": ["G1.grp"],
             "method": "job", "request": {"ecu": "G1", "job": "STATUS_X"}, "script": {"G1 STATUS_X": {"description": ["Status lesen"]}}}
            """;
        RunCase(JsonNode.Parse(plain)!.AsObject());

        var typo = JsonNode.Parse(plain)!.AsObject();
        typo["script"]!.AsObject()["G1 _JOBCOMMENT"] = new JsonObject { ["error"] = new JsonObject { ["code"] = 19, ["text"] = "IFH-0009: NO RESPONSE FROM CONTROLUNIT" } };
        var e = Assert.ThrowsAny<Xunit.Sdk.XunitException>(() => RunCase(typo));
        Assert.Contains("G1 _JOBCOMMENT:", e.Message);

        var list = JsonNode.Parse(plain)!.AsObject();
        list["method"] = "describe";
        list["request"] = new JsonObject { ["ecu"] = "G1" };
        e = Assert.ThrowsAny<Xunit.Sdk.XunitException>(() => RunCase(list));
        Assert.Contains("describe needs a job", e.Message);
    }

    [Fact]
    public void A_stuck_case_never_ends_and_every_other_case_ends_once_or_never_begins()
    {
        var golden = Parse(File.ReadAllText(RequestCasesTests.GoldenPath(FileName))).Cases;
        foreach (var c in golden)
        {
            var problems = EndingProblems(c.Name, RunCase(c.Given));
            Assert.True(problems.Count == 0, $"{c.Name}: {string.Join("; ", problems)}");
        }

        // Positive controls: a case that stops within the grace, read as a stuck case, and a stuck
        // case read as an ordinary one, each break the invariant.
        var notStuck = golden.Single(c => c.Name == "timeout: a job that stops as the 10 s grace ends is not stuck");
        var stuck = golden.First(c => c.Name.StartsWith("stuck: ", StringComparison.Ordinal));
        Assert.NotEmpty(EndingProblems("stuck: control", RunCase(notStuck.Given)));
        Assert.NotEmpty(EndingProblems("control", RunCase(stuck.Given)));
    }

    /// <summary>A stuck: case breaks the job off, never ends, leaves the service stuck, and its next
    /// request calls nothing and is answered ediabas_unavailable. Every other case is not stuck and
    /// each request opens the engine at most once and closes it as often as it opened it.</summary>
    private static List<string> EndingProblems(string name, CaseRun run)
    {
        var problems = new List<string>();
        void Check(bool ok, string what)
        {
            if (!ok)
            {
                problems.Add(what);
            }
        }

        int Count(List<string> calls, string call) => calls.Count(x => x == call);
        var first = run.First;
        if (name.StartsWith("stuck: ", StringComparison.Ordinal))
        {
            Check(Count(first.Calls, "Break") >= 1, "no apiBreak");
            Check(Count(first.Calls, "End") == 0, "apiEnd called");
            Check(run.StuckAtEnd, "the service is not stuck");
            Check(!first.Expect["ended"]!.GetValue<bool>(), "expect.ended");
            Check(first.Expect["stuck"]!.GetValue<bool>(), "expect.stuck");
            Check(run.Next is { Calls.Count: 0 }, "the next request called the engine, or there is none");
            Check(run.Next?.Failure?.Error.Code == "ediabas_unavailable", "the next request is not ediabas_unavailable");
            return problems;
        }

        Check(!run.StuckAtEnd, "the service is stuck");
        foreach (var r in Requests(run))
        {
            var inits = Count(r.Calls, "Init");
            Check(inits <= 1, "more than one apiInit");
            Check(inits == Count(r.Calls, "End"), "apiInit and apiEnd differ");
            Check(inits == r.Expect["begins"]!.GetValue<int>(), "expect.begins");
            Check(inits == r.Expect["ends"]!.GetValue<int>(), "expect.ends");
            Check((inits == 1) == r.Expect["ended"]!.GetValue<bool>(), "expect.ended");
        }

        return problems;
    }

    private static IEnumerable<RequestRun> Requests(CaseRun run) => run.Next is null ? [run.First] : [run.First, run.Next];

    // ------------------------------------------------------------------ building the file

    private static Golden Parse(string text)
    {
        using var doc = JsonDocument.Parse(text);
        List<Entry> Section(string key) => doc.RootElement.GetProperty(key).EnumerateArray().Select(c =>
        {
            var given = c.GetProperty("given");
            return new Entry(c.GetProperty("name").GetRawText(), c.GetProperty("name").GetString()!, given.GetRawText(), JsonNode.Parse(given.GetRawText())!.AsObject());
        }).ToList();
        return new Golden(Section("shaping"), Section("cases"));
    }

    private static string Build(Golden golden)
    {
        var sb = new StringBuilder();
        sb.Append("{\n");
        sb.Append("  \"comment\": ").Append(JsonSerializer.Serialize(Comment, Render)).Append(",\n");
        Section(sb, "shaping", golden.Shaping, e => ShapingExpect(e.Given), last: false);
        Section(sb, "cases", golden.Cases, e => CaseExpect(RunCase(e.Given)), last: true);
        sb.Append("}\n");
        return sb.ToString();
    }

    private static void Section(StringBuilder sb, string key, List<Entry> entries, Func<Entry, JsonObject> expect, bool last)
    {
        sb.Append("  \"").Append(key).Append("\": [\n");
        for (var i = 0; i < entries.Count; i++)
        {
            var e = entries[i];
            sb.Append("    {\n");
            sb.Append("      \"name\": ").Append(e.NameJson).Append(",\n");
            sb.Append("      \"given\": ").Append(e.GivenJson).Append(",\n");
            sb.Append("      \"expect\": ").Append(expect(e).ToJsonString(Render).Replace("\n", "\n      ")).Append('\n');
            sb.Append(i < entries.Count - 1 ? "    },\n" : "    }\n");
        }

        sb.Append(last ? "  ]\n" : "  ],\n");
    }

    private static JsonObject CaseExpect(CaseRun run)
    {
        var expect = run.First.Expect.DeepClone().AsObject();
        if (run.Next is { } next)
        {
            expect["next"] = next.Expect.DeepClone();
        }

        return expect;
    }

    // ------------------------------------------------------------------ shaping

    /// <summary>A shaping case run as job E1 IDENT: the answer's variant, status and sets, or its error.</summary>
    private static JsonObject ShapingExpect(JsonObject given)
    {
        var api = new FakeEdiabasApi().On("E1 IDENT", ShapingJob(given));
        var r = NewService(api, new FakeClock(), new DllLoadState(), JobPolicy.Embedded, [], ["E1"], 30, 60)
            .RunJob(new JobRequest("E1", "IDENT"), null, new RequestAudit(), default);
        if (!r.Ok)
        {
            return new JsonObject { ["error"] = RequestCasesTests.FrontError(r.Failure!) };
        }

        var v = r.Value!;
        return new JsonObject
        {
            ["variant"] = v.Variant,
            ["jobStatus"] = v.JobStatus,
            ["systemResults"] = JsonSerializer.SerializeToNode(v.SystemResults, ApiJson.Options),
            ["sets"] = JsonSerializer.SerializeToNode(v.Sets, ApiJson.Options),
        };
    }

    private static FakeJob ShapingJob(JsonObject given)
    {
        Assert.All(given.Select(p => p.Key), k => Assert.Contains(k, new[] { "sets", "unreadable" }));
        if (given["unreadable"] is JsonObject u)
        {
            return new FakeJob { ResultSetsFail = true, ErrorCode = u["code"]!.GetValue<int>(), ErrorText = u["text"]!.GetValue<string>() };
        }

        return new FakeJob { Sets = Sets(given["sets"]) };
    }

    // ------------------------------------------------------------------ cases

    private static EdiabasService NewService(FakeEdiabasApi api, FakeClock clock, DllLoadState dll, JobPolicy policy, IEnumerable<string> reviewed, string[] ecus, int jobTimeout, int maxTimeout) =>
        // As EdiabasdHost builds it (reference/engine/ediabasd-net/EdiabasdHost.cs): no BMW-tool conflicts
        // (FakeConflicts with nothing running, for its NoConflicts), the policy's screen over
        // reviewedJobs, the shortest idle release.
        new(
            api,
            new FakeConflicts(),
            new FakeEcus(ecus),
            policy,
            new CommentScreen(policy.ScreenTerms, policy.ScreenIgnore, reviewed),
            clock,
            new CableUse(),
            new FakeLog(),
            dll,
            jobTimeout,
            maxTimeout,
            AgentConfig.MinIdleReleaseSeconds);

    private static CaseRun RunCase(JsonObject given)
    {
        Assert.All(given.Select(p => p.Key), k => Assert.Contains(k, GivenKeys));
        var policy = given["policy"] switch
        {
            null => JobPolicy.Embedded,
            JsonValue v when v.GetValue<string>() == "unloaded" => JobPolicy.Parse("{}"),
            var other => throw new InvalidOperationException($"policy {other}"),
        };
        Assert.False(given["policy"] is not null && policy.Loaded);

        var api = new FakeEdiabasApi();
        var clock = new FakeClock();
        var dll = new DllLoadState();
        var service = NewService(
            api,
            clock,
            dll,
            policy,
            given["reviewedJobs"]!.AsArray().Select(j => j!.GetValue<string>()),
            given["ecus"]!.AsArray().Select(e => e!.GetValue<string>()).ToArray(),
            given["jobTimeoutSeconds"]!.GetValue<int>(),
            given["maxJobTimeoutSeconds"]!.GetValue<int>());

        var requests = new List<(string Method, JsonObject Request)> { (given["method"]!.GetValue<string>(), given["request"]!.AsObject()) };
        if (given["next"] is JsonObject next)
        {
            Assert.All(next.Select(p => p.Key), k => Assert.Contains(k, new[] { "method", "request" }));
            requests.Add((next["method"]!.GetValue<string>(), next["request"]!.AsObject()));
        }

        var groups = given["ecus"]!.AsArray().Select(e => e!.GetValue<string>())
            .Where(e => e.EndsWith(".grp", StringComparison.OrdinalIgnoreCase)).Select(e => e[..^4].ToUpperInvariant()).ToHashSet(StringComparer.Ordinal);
        Script(api, given["script"]!.AsObject(), requests.SelectMany(r => Items(r.Method, r.Request)), groups);

        var first = RunRequest(service, api, clock, dll, requests[0].Method, requests[0].Request);
        var second = requests.Count > 1 ? RunRequest(service, api, clock, dll, requests[1].Method, requests[1].Request) : null;
        return new CaseRun(first, second, dll.Stuck);
    }

    /// <summary>The job requests of a job or jobs request, as given.</summary>
    private static IEnumerable<JsonObject> Items(string method, JsonObject request) => method switch
    {
        "job" => [request],
        "jobs" => request["items"]!.AsArray().Select(i => i!.AsObject()),
        "describe" => [],
        _ => throw new InvalidOperationException($"method {method}"),
    };

    private static JobRequest Job(JsonObject item) =>
        new(item["ecu"]?.GetValue<string>(), item["job"]?.GetValue<string>(), item["args"]?.GetValue<string>(), item["results"]?.GetValue<string>());

    private static RequestRun RunRequest(EdiabasService service, FakeEdiabasApi api, FakeClock clock, DllLoadState dll, string method, JsonObject request)
    {
        Assert.All(request.Select(p => p.Key), k => Assert.Contains(k, method switch
        {
            "job" => new[] { "ecu", "job", "args", "results", "timeoutSeconds" },
            "jobs" => new[] { "items", "timeoutSeconds" },
            _ => new[] { "ecu", "job" },
        }));

        // describe is DescribeJob only: a job is required. DescribeList's only difference a
        // scripted engine could show is the stuck refusal, which both share (RequestRefusal).
        Assert.True(method != "describe" || request["job"] is not null, "describe needs a job");
        var callsBefore = api.Calls.Count;
        var start = clock.ElapsedMs;
        var audit = new RequestAudit();
        var timeout = request["timeoutSeconds"]?.GetValue<int>();
        JsonObject response;
        ApiFailure? failure;
        if (method == "job")
        {
            var r = service.RunJob(Job(request), timeout, audit, default);
            (response, failure) = (Answer(r.Value, r.Failure), r.Failure);
        }
        else if (method == "jobs")
        {
            var r = service.RunJobs(Items(method, request).Select(Job).ToList(), timeout, audit, default);
            (response, failure) = (Answer(r.Value, r.Failure), r.Failure);
        }
        else
        {
            var r = service.DescribeJob(request["ecu"]!.GetValue<string>(), request["job"]!.GetValue<string>(), audit, default);
            (response, failure) = (Answer(r.Value, r.Failure), r.Failure);
        }

        var calls = api.Calls.Skip(callsBefore).ToList();
        var started = new JsonArray();
        foreach (var call in calls.Where(c => c.StartsWith("Job ", StringComparison.Ordinal)))
        {
            // "Job ECU JOB [parameters] [results]"
            var parts = call.Split(' ');
            if (!parts[2].StartsWith('_'))
            {
                started.Add($"{parts[1]} {parts[2]}");
            }
        }

        var items = new JsonArray();
        foreach (var i in audit.Items)
        {
            items.Add(new JsonObject
            {
                ["index"] = i.Index,
                ["ecu"] = i.Ecu,
                ["job"] = i.Job,
                ["rule"] = i.Rule,
                ["errorCode"] = i.ErrorCode,
                ["durationMs"] = i.DurationMs,
            });
        }

        var expect = new JsonObject
        {
            ["response"] = response,
            ["started"] = started,
            ["breaks"] = calls.Count(c => c == "Break"),
            ["begins"] = calls.Count(c => c == "Init"),
            ["ended"] = calls.Contains("End"),
            ["ends"] = calls.Count(c => c == "End"),
            ["stuck"] = dll.Stuck,
            ["elapsedMs"] = clock.ElapsedMs - start,
            ["audit"] = new JsonObject { ["ecu"] = audit.Ecu, ["job"] = audit.Job, ["rule"] = audit.Rule, ["items"] = items },
        };
        return new RequestRun(expect, calls, failure);
    }

    private static JsonObject Answer(object? value, ApiFailure? failure) =>
        failure is null
            ? new JsonObject { ["ok"] = true, ["result"] = JsonSerializer.SerializeToNode(value, value!.GetType(), ApiJson.Options) }
            : new JsonObject { ["ok"] = false, ["error"] = RequestCasesTests.FrontError(failure) };

    // ------------------------------------------------------------------ the script

    /// <summary>
    /// Scripts the fake for every job the script holds and every job the requests name (upper
    /// case, as the policy passes them on): the job itself, and the screen's _JOBCOMMENTS and
    /// _ARGUMENTS reads for it. A job with no entry is one the file does not hold.
    /// </summary>
    private static void Script(FakeEdiabasApi api, JsonObject script, IEnumerable<JsonObject> items, ISet<string> groups)
    {
        var entries = new Dictionary<string, JsonObject>(StringComparer.Ordinal);
        foreach (var (key, value) in script)
        {
            var entry = value!.AsObject();
            Assert.All(entry.Select(p => p.Key), k => Assert.Contains(k, EntryKeys));
            var parts = key.Split(' ');
            Assert.Equal(2, parts.Length);
            Assert.Equal(key, key.ToUpperInvariant());
            // After the ECU, a name starting with _ is one of the screen's two reads, or a typo
            // (G1 _JOBCOMMENT) that would leave the case scripting nothing.
            Assert.True(!parts[1].StartsWith('_') || parts[1] is "_JOBCOMMENTS" or "_ARGUMENTS", $"{key}: the only script keys starting with _ are ECU _JOBCOMMENTS and ECU _ARGUMENTS");
            if (parts[1] is "_JOBCOMMENTS" or "_ARGUMENTS")
            {
                // A screen read's own timing and error; what it reads is each job's. Only a group's
                // read can take time or fail (it resolves the group at the car): a plain file's
                // is a file read on the native engine (P5-R13 a).
                Assert.True(entry["sets"] is null && entry["description"] is null && entry["arguments"] is null, key);
                Assert.True(groups.Contains(parts[0]), $"{key}: only a group's screen read can be slow or fail");
            }

            entries[key] = entry;
        }

        var jobs = entries.Keys.Where(k => !k.Split(' ')[1].StartsWith('_'))
            .Concat(items.Where(i => i["ecu"] is not null && i["job"] is not null).Select(i => $"{i["ecu"]!.GetValue<string>()} {i["job"]!.GetValue<string>()}".ToUpperInvariant()))
            .Distinct(StringComparer.Ordinal);
        foreach (var key in jobs)
        {
            var ecu = key.Split(' ')[0];
            var job = key.Split(' ')[1];
            var entry = entries.GetValueOrDefault(key);
            api.On(key, entry is null ? FakeJob.Error(NoSuchJobCode, NoSuchJobText) : Run(entry, Sets(entry["sets"])));

            // _JOBCOMMENTS: one job set of JOBCOMMENTn lines; none for no description.
            var description = entry?["description"] is JsonArray lines
                ? new List<List<FakeResult>> { new(), lines.Select((l, i) => new FakeResult("JOBCOMMENT" + i, ApiResultFormat.Text, l!.GetValue<string>())).ToList() }
                : [[]];
            api.On($"{ecu} _JOBCOMMENTS {job}", Run(entries.GetValueOrDefault($"{ecu} _JOBCOMMENTS"), description));

            // _ARGUMENTS: one job set per argument (ARG, ARGCOMMENT0); none for no arguments.
            var arguments = entry?["arguments"];
            var rows = new List<List<FakeResult>> { new() };
            foreach (var a in arguments?.AsArray() ?? [])
            {
                Assert.All(a!.AsObject().Select(p => p.Key), k => Assert.Contains(k, new[] { "name", "comment" }));
                var row = new List<FakeResult> { new("ARG", ApiResultFormat.Text, a["name"]!.GetValue<string>()) };
                if (a["comment"] is { } comment)
                {
                    row.Add(new FakeResult("ARGCOMMENT0", ApiResultFormat.Text, comment.GetValue<string>()));
                }

                rows.Add(row);
            }

            api.On($"{ecu} _ARGUMENTS {job}", Run(entries.GetValueOrDefault($"{ecu} _ARGUMENTS"), rows));
        }
    }

    /// <summary>
    /// A job that stays busy for busyMs and stops stopsAfterBreakMs after apiBreak. The service
    /// polls every 50 ms on the clock and the clock moves only by those polls, so a job busy for
    /// n polls is busy for 50 n ms: busy at a poll exactly when the time since the call (or the
    /// break) is below busyMs (or stopsAfterBreakMs). Times are multiples of 50.
    /// </summary>
    private static FakeJob Run(JsonObject? entry, List<List<FakeResult>> sets)
    {
        var busy = entry?["busyMs"];
        var stop = entry?["stopsAfterBreakMs"];
        var error = entry?["error"];
        return new FakeJob
        {
            NeverFinishes = entry is not null && entry.ContainsKey("busyMs") && busy is null,
            BusyPolls = busy is null ? 0 : Polls(busy.GetValue<int>()),
            BusyPollsAfterBreak = entry is not null && entry.ContainsKey("stopsAfterBreakMs") && stop is null ? int.MaxValue : Polls(stop?.GetValue<int>() ?? 0),
            FinalState = error is null ? ApiState.Ready : ApiState.Error,
            ErrorCode = error?["code"]!.GetValue<int>() ?? 0,
            ErrorText = error?["text"]!.GetValue<string>() ?? "",
            Sets = sets,
        };
    }

    private static int Polls(int ms)
    {
        Assert.True(ms >= 0 && ms % EdiabasService.PollIntervalMs == 0, $"{ms} ms is not a multiple of the 50 ms poll");
        return ms / EdiabasService.PollIntervalMs;
    }

    /// <summary>Result sets as given (set 0 first); none given is an empty set 0.</summary>
    private static List<List<FakeResult>> Sets(JsonNode? sets)
    {
        var list = (sets?.AsArray() ?? []).Select(s => s!.AsArray().Select(Result).ToList()).ToList();
        return list.Count == 0 ? [[]] : list;
    }

    private static FakeResult Result(JsonNode? node)
    {
        var r = node!.AsObject();
        Assert.All(r.Select(p => p.Key), k => Assert.Contains(k, new[] { "name", "format", "value" }));
        var name = r["name"]!.GetValue<string>();
        var format = r["format"]!.GetValue<string>();
        var v = r["value"];
        if (format == "none")
        {
            // A format no api.h constant names: the shaping cannot read it.
            Assert.Null(v);
            return new FakeResult(name, -1, null);
        }

        if (v is null)
        {
            // The read of this value fails.
            return new FakeResult(name, Format(format), null);
        }

        object value = format switch
        {
            "char" => (sbyte)v.GetValue<int>(),
            "byte" => (byte)v.GetValue<int>(),
            "integer" => (short)v.GetValue<int>(),
            "word" => (ushort)v.GetValue<int>(),
            "long" => v.GetValue<int>(),
            "dword" => (uint)v.GetValue<long>(),
            "real" => v.GetValueKind() == JsonValueKind.String
                ? v.GetValue<string>() switch
                {
                    "NaN" => double.NaN,
                    "Infinity" => double.PositiveInfinity,
                    "-Infinity" => double.NegativeInfinity,
                    var s => throw new InvalidOperationException($"real {s}"),
                }
                : v.GetValue<double>(),
            "text" => v.GetValue<string>(),
            "binary" => Convert.FromHexString(v.GetValue<string>()),
            _ => throw new InvalidOperationException($"format {format}"),
        };
        return new FakeResult(name, Format(format), value);
    }

    private static int Format(string format) => format switch
    {
        "char" => ApiResultFormat.Char,
        "byte" => ApiResultFormat.Byte,
        "integer" => ApiResultFormat.Integer,
        "word" => ApiResultFormat.Word,
        "long" => ApiResultFormat.Long,
        "dword" => ApiResultFormat.DWord,
        "real" => ApiResultFormat.Real,
        "text" => ApiResultFormat.Text,
        "binary" => ApiResultFormat.Binary,
        _ => throw new InvalidOperationException($"format {format}"),
    };
}
