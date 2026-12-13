using System.Text.Json;
using Coverage;

namespace Coverage.Tests;

public class CoverageModelTests
{
    [Fact]
    public void Parse_NameOnly()
    {
        var j = JobString.Parse("TEST_MATH");
        Assert.Equal("TEST_MATH", j.Job);
        Assert.Null(j.Args);
        Assert.Null(j.ArgsBinary);
        Assert.Equal("", j.Results);
        Assert.Null(j.StdArgs);
        Assert.Null(j.Sgbd);
    }

    [Fact]
    public void Parse_BinaryArgs()
    {
        var j = JobString.Parse("TEST_PARY#|12131415");
        Assert.Equal(new byte[] { 0x12, 0x13, 0x14, 0x15 }, j.ArgsBinary);
        Assert.Null(j.Args);
    }

    [Fact]
    public void Parse_EmptyBinaryArgs()
    {
        Assert.Equal(Array.Empty<byte>(), JobString.Parse("TEST_PARY#|").ArgsBinary);
    }

    [Fact]
    public void Parse_StdArgsAndSgbd()
    {
        var j = JobString.Parse("TEST_SHMID###EXIT_EXCEPTION#cmd_test1.prg");
        Assert.Equal("TEST_SHMID", j.Job);
        Assert.Equal("", j.Args);
        Assert.Equal("", j.Results);
        Assert.Equal("EXIT_EXCEPTION", j.StdArgs);
        Assert.Equal("cmd_test1", j.Sgbd);
    }

    [Fact]
    public void Parse_EmptyStdArgsAndSgbd()
    {
        var j = JobString.Parse("TEST_SHMID####cmd_test1.prg");
        Assert.Equal("", j.StdArgs);
        Assert.Equal("cmd_test1", j.Sgbd);
    }

    [Fact]
    public void Parse_ArgsWithSpacesKept()
    {
        Assert.Equal(" 123.45 ", JobString.Parse("TEST_PARR# 123.45 ").Args);
    }

    [Fact]
    public void Parse_EmptyJobName_Throws()
    {
        Assert.Throws<FormatException>(() => JobString.Parse("#ARGS"));
    }

    [Theory]
    [InlineData("cmd_test1", true)]
    [InlineData("CMD_TEST2.prg", true)]
    [InlineData("base1", true)]
    [InlineData("base2.PRG", true)]
    [InlineData("cmd_ident.grp", true)]
    [InlineData("dm338ds1_interbyte", false)]
    [InlineData("d60m47a0_dcan", false)]
    [InlineData("adapter_prg", false)]
    [InlineData("NVE_65", false)]
    [InlineData("../cmd_test1", false)]
    public void AllowedSgbds(string name, bool allowed)
    {
        Assert.Equal(allowed, Sgbds.IsAllowed(name));
    }

    [Fact]
    public void JobList_LoadsAndEverySgbdIsAllowed()
    {
        var runs = JobList.Load(JobList.DefaultPath());
        Assert.True(runs.Count > 100);
        Assert.All(runs, r => Assert.True(Sgbds.IsAllowed(r.Sgbd), r.Run));
        Assert.All(runs.SelectMany(r => r.Jobs), j => Assert.True(JobString.Parse(j).Sgbd is null || Sgbds.IsAllowed(JobString.Parse(j).Sgbd!), j));
    }

    [Fact]
    public void JobList_RefusesAForbiddenSgbd()
    {
        var path = Path.Combine(Path.GetTempPath(), Guid.NewGuid() + ".json");
        File.WriteAllText(path, "{\"runs\":[{\"run\":\"x\",\"sgbd\":\"dm338ds1_interbyte\",\"jobs\":[\"_JOBS\"]}]}");
        try
        {
            Assert.Throws<InvalidOperationException>(() => JobList.Load(path));
        }
        finally
        {
            File.Delete(path);
        }
    }

    [Fact]
    public void JobList_RefusesAForbiddenSgbdInAJobString()
    {
        var path = Path.Combine(Path.GetTempPath(), Guid.NewGuid() + ".json");
        File.WriteAllText(path, "{\"runs\":[{\"run\":\"x\",\"sgbd\":\"cmd_test1\",\"jobs\":[\"TEST####d60m47a0_dcan.prg\"]}]}");
        try
        {
            Assert.Throws<InvalidOperationException>(() => JobList.Load(path));
        }
        finally
        {
            File.Delete(path);
        }
    }

    /// "trace": false (default true) runs the jobs and records them, writes no trace file for the
    /// run, and leaves it out of the steps; a trace key that is not a boolean is refused.
    [Fact]
    public void A_run_with_trace_false_is_recorded_and_left_out_of_the_steps()
    {
        var dir = Directory.CreateTempSubdirectory("coverage-trace-false-").FullName;
        try
        {
            var jobs = Path.Combine(dir, "jobs.json");
            File.WriteAllText(jobs, """
                {"runs":[
                  {"run":"traced","sgbd":"cmd_test1","jobs":["TEST_SHMID"]},
                  {"run":"untraced","sgbd":"cmd_test1","jobs":["TEST_SHMID","_JOBS"],"trace":false},
                  {"run":"traced_too","sgbd":"cmd_test1","jobs":["TEST_SHMID"],"trace":true}
                ]}
                """);
            var runs = JobList.Load(jobs);
            Assert.Equal([true, false, true], runs.Select(r => r.Trace));

            var trace = Path.Combine(dir, "trace");
            var text = Golden.Cli(dir, "out.jsonl", "run", "--interface", "offline", "--ecu", Golden.UpstreamTestEcu(), "--jobs", jobs, "--trace", trace);
            var records = text.Split('\n', StringSplitOptions.RemoveEmptyEntries).Select(Jsonl.Read).ToList();
            Assert.Equal(["traced", "untraced", "untraced", "traced_too"], records.Select(r => r.Run));
            Assert.All(records, r => Assert.True(r.Ok, r.Job));

            Assert.True(File.Exists(Path.Combine(trace, "traced.trc")));
            Assert.False(File.Exists(Path.Combine(trace, "untraced.trc")));
            var steps = TraceSteps.FromRuns(runs, trace);
            Assert.Equal(["run traced", "run traced_too"], steps.Split('\n').Where(l => l.StartsWith("run ", StringComparison.Ordinal)));

            // A traced run whose file is missing is an error, not an empty run.
            File.Delete(Path.Combine(trace, "traced_too.trc"));
            Assert.Throws<FileNotFoundException>(() => TraceSteps.FromRuns(runs, trace));

            foreach (var bad in new[] { "\"false\"", "0", "null", "[]" })
            {
                File.WriteAllText(jobs, "{\"runs\":[{\"run\":\"x\",\"sgbd\":\"cmd_test1\",\"jobs\":[\"_JOBS\"],\"trace\":" + bad + "}]}");
                Assert.Throws<JsonException>(() => JobList.Load(jobs));
            }
        }
        finally
        {
            try { Directory.Delete(dir, recursive: true); } catch (IOException) { }
        }
    }

    static JobRecord Rec(string run, int index, params ResultValue[] set1) =>
        new(run, index, "cmd_test1", "TEST", true, null,
            [[new ResultValue("SAETZE", "word", JsonSerializer.SerializeToElement(1), [])], [.. set1]]);

    static ResultValue V(string name, object value, Dictionary<string, string?>? formatted = null) =>
        new(name, "long", JsonSerializer.SerializeToElement(value), formatted ?? []);

    [Fact]
    public void Compare_EqualRecords_Match()
    {
        var r = Comparison.Run([Rec("a", 0, V("X", 1))], [Rec("a", 0, V("X", 1))]);
        Assert.Equal(1, r.Matched);
        Assert.Empty(r.Differences);
    }

    [Fact]
    public void Compare_ValueDifference_NamesSetAndResult()
    {
        var r = Comparison.Run([Rec("a", 0, V("X", 1))], [Rec("a", 0, V("X", 2))]);
        Assert.Equal(0, r.Matched);
        var d = Assert.Single(r.Differences);
        Assert.Contains("a#0", d);
        Assert.Contains("set 1", d);
        Assert.Contains("X", d);
    }

    [Fact]
    public void Compare_ResultOrderInASet_DoesNotMatter()
    {
        var r = Comparison.Run([Rec("a", 0, V("X", 1), V("Y", 2))], [Rec("a", 0, V("Y", 2), V("X", 1))]);
        Assert.Equal(1, r.Matched);
    }

    [Fact]
    public void Compare_FormattedDifference_Reported()
    {
        var r = Comparison.Run(
            [Rec("a", 0, V("X", 1, new() { ["6.4W"] = "  1.0" }))],
            [Rec("a", 0, V("X", 1, new() { ["6.4W"] = "1.0" }))]);
        Assert.Contains("6.4W", Assert.Single(r.Differences));
    }

    [Fact]
    public void Compare_MissingJob_Reported()
    {
        var r = Comparison.Run([Rec("a", 0), Rec("a", 1)], [Rec("a", 0)]);
        Assert.Contains(r.Differences, d => d.Contains("a#1") && d.Contains("missing"));
    }

    [Fact]
    public void Compare_ErrorCodes()
    {
        var vm = new JobRecord("a", 0, "cmd_test1", "T", false, new ErrorInfo(91, "BIP-0001"), []);
        var mac = new JobRecord("a", 0, "cmd_test1", "T", false, new ErrorInfo(91, "BIP-0001: other text"), []);
        Assert.Equal(1, Comparison.Run([vm], [mac]).Matched);
        var mac2 = mac with { Error = new ErrorInfo(92, "x") };
        Assert.Contains("error", Assert.Single(Comparison.Run([vm], [mac2]).Differences));
    }

    [Fact]
    public void Jsonl_RoundTrip()
    {
        var rec = Rec("a", 0, V("X", 1.5, new() { ["R"] = "1.5" }));
        var line = Jsonl.Write(rec);
        Assert.DoesNotContain('\n', line);
        var back = Jsonl.Read(line);
        Assert.Equal(1, Comparison.Run([rec], [back]).Matched);
    }

    [Fact]
    public void Stable_text_replaces_the_ecu_path_with_or_without_its_separator()
    {
        Assert.Equal("<ECU>/base1.prg and <ECU>", Stable.Text("/tmp/x/Ecu/base1.prg and /tmp/x/Ecu", "/tmp/x/Ecu/"));
        Assert.Equal("<ECU>/base1.prg", Stable.Text("/tmp/x/Ecu/base1.prg", "/tmp/x/Ecu"));
        Assert.Equal("no path here", Stable.Text("no path here", "/tmp/x/Ecu"));
    }

    static ResultValue Real(string name, string rawJson) =>
        new(name, "real", JsonDocument.Parse(rawJson).RootElement.Clone(), []);

    [Fact]
    public void Compare_treats_reals_as_numbers()
    {
        var same = Comparison.Run([Rec("a", 0, Real("R", "1E+20"))], [Rec("a", 0, Real("R", "1e20"))]);
        Assert.Equal(1, same.Matched);
        Assert.Empty(same.Differences);

        var near = Comparison.Run([Rec("a", 0, Real("R", "0.1"))], [Rec("a", 0, Real("R", "0.10000000000000002"))]);
        Assert.Equal(0, near.Matched);
        Assert.Single(near.Differences);

        var text = Comparison.Run([Rec("a", 0, Real("R", "\"NaN\""))], [Rec("a", 0, Real("R", "\"NaN\""))]);
        Assert.Equal(1, text.Matched);
        var textDiff = Comparison.Run([Rec("a", 0, Real("R", "\"NaN\""))], [Rec("a", 0, Real("R", "\"Infinity\""))]);
        Assert.Single(textDiff.Differences);
    }

    [Fact]
    public void Exact_compare_sees_order_name_case_and_error_text()
    {
        JobRecord[] xy = [Rec("a", 0, V("X", 1), V("Y", 2))];
        JobRecord[] yx = [Rec("a", 0, V("Y", 2), V("X", 1))];
        Assert.Equal(1, Comparison.Run(xy, yx).Matched);
        Assert.Equal(0, Comparison.Run(xy, yx, exact: true).Matched);
        Assert.Single(Comparison.Run(xy, yx, exact: true).Differences);

        JobRecord[] done = [Rec("a", 0, V("Done", 1))];
        JobRecord[] upper = [Rec("a", 0, V("DONE", 1))];
        Assert.Equal(1, Comparison.Run(done, upper).Matched);
        Assert.Equal(0, Comparison.Run(done, upper, exact: true).Matched);
        Assert.Single(Comparison.Run(done, upper, exact: true).Differences);

        var e1 = new JobRecord("a", 0, "cmd_test1", "T", false, new ErrorInfo(91, "BIP-0001"), []);
        var e2 = e1 with { Error = new ErrorInfo(91, "BIP-0001: other text") };
        Assert.Equal(1, Comparison.Run([e1], [e2]).Matched);
        Assert.Equal(0, Comparison.Run([e1], [e2], exact: true).Matched);
        Assert.Contains("BIP-0001: other text", Assert.Single(Comparison.Run([e1], [e2], exact: true).Differences));

        Assert.Equal(1, Comparison.Run(xy, xy, exact: true).Matched);
    }

    [Fact]
    public void Compare_prints_the_labels_it_was_given()
    {
        var r = Comparison.Run([Rec("a", 0, V("X", 1))], [Rec("a", 0, V("X", 2))], "net", "zig");
        var d = Assert.Single(r.Differences);
        Assert.Contains("net=", d);
        Assert.Contains("zig=", d);
        Assert.Contains(Comparison.Run([Rec("a", 0)], [], "net", "zig").Differences, l => l.Contains("zig"));
    }

    [Fact]
    public void A_job_list_outside_upstreams_folder_may_name_any_sgbd()
    {
        var path = Path.Combine(Path.GetTempPath(), Guid.NewGuid() + ".json");
        File.WriteAllText(path, "{\"runs\":[{\"run\":\"x\",\"sgbd\":\"fix_files\",\"jobs\":[\"_JOBS\"],\"volatile\":[\"TIME\"]}]}");
        try
        {
            var run = Assert.Single(JobList.Load(path, checkSgbds: false));
            Assert.Equal("fix_files", run.Sgbd);
            Assert.Equal(["TIME"], run.Volatile!);
            Assert.Throws<InvalidOperationException>(() => JobList.Load(path, checkSgbds: true));
        }
        finally
        {
            File.Delete(path);
        }
    }

    [Fact]
    public void Strict_replay_problem_names_the_run_and_what_went_wrong()
    {
        Assert.Null(StrictReplay.Problem("r1", true, null, 0));

        var mismatch = StrictReplay.Problem("r1", true, "event 3 (send): recorded 81, asked 82", 0);
        Assert.NotNull(mismatch);
        Assert.Contains("r1", mismatch);
        Assert.Contains("event 3 (send)", mismatch);

        var left = StrictReplay.Problem("r1", true, null, 2);
        Assert.NotNull(left);
        Assert.Contains("r1", left);
        Assert.Contains("2 events", left);

        var never = StrictReplay.Problem("r1", false, null, 0);
        Assert.NotNull(never);
        Assert.Contains("r1", never);
        Assert.Contains("never opened", never);
        // What to do when the recording predates "want" (libkline refuses it as a bad recording).
        Assert.Contains("want", never);
        Assert.Contains("2026-12-04", never);
        Assert.Contains("coverage run --replay OLD --record DIR", never);
    }

    /// open (1), a blank line (not an event), purge (2), refused (3), dtr (4), send (5), close (6).
    const string FirstUnusedRecording =
        "{\"t_us\":0,\"op\":\"open\",\"path\":\"replay\",\"v\":2}\n" +
        "\n" +
        "{\"t_us\":1,\"op\":\"purge\"}\n" +
        "{\"t_us\":2,\"op\":\"refused\",\"hex\":\"\",\"what\":\"concept\",\"reason\":\"x\"}\n" +
        "  {\"t_us\":3,\"op\":\"dtr\",\"on\":true}\r\n" +
        "{\"t_us\":4,\"op\":\"send\",\"hex\":\"8212F11A80\"}\n" +
        "{\"t_us\":5,\"op\":\"close\"}\n";

    [Fact]
    public void First_unused_event_is_numbered_as_libkline_numbers_a_mismatch()
    {
        // Countable (not open, close or refused): purge, dtr, send. Blank lines are not events,
        // and a line is trimmed of spaces, tabs and \r first, as libkline's loader does.
        Assert.Equal("event 4 (dtr)", StrictReplay.FirstUnused(FirstUnusedRecording, 2));
        Assert.Equal("event 5 (send)", StrictReplay.FirstUnused(FirstUnusedRecording, 1));
        Assert.Equal("event 2 (purge)", StrictReplay.FirstUnused(FirstUnusedRecording, 3));
        Assert.Null(StrictReplay.FirstUnused(FirstUnusedRecording, 0));
        Assert.Null(StrictReplay.FirstUnused(FirstUnusedRecording, 4));
        Assert.Null(StrictReplay.FirstUnused("", 1));
    }

    [Fact]
    public void First_unused_skips_a_sendfail_as_libkline_does()
    {
        // Format 3: a send the port took only part of is followed by sendfail (written, reason),
        // which a strict replay skips as it skips refused (kline/README.md, replay rule 3).
        // open (1), send (2), sendfail (3), recv (4), close (5).
        const string recording =
            "{\"t_us\":0,\"op\":\"open\",\"path\":\"replay\",\"v\":3}\n" +
            "{\"t_us\":1,\"op\":\"send\",\"hex\":\"8212F11A80\",\"concept\":\"kwp2000\"}\n" +
            "{\"t_us\":2,\"op\":\"sendfail\",\"written\":2,\"reason\":\"cancelled\"}\n" +
            "{\"t_us\":3,\"op\":\"recv\",\"hex\":\"\",\"want\":1,\"timeout_ms\":50,\"tel_end_ms\":0,\"start_us\":3}\n" +
            "{\"t_us\":4,\"op\":\"close\"}\n";
        Assert.Equal("event 4 (recv)", StrictReplay.FirstUnused(recording, 1));
        Assert.Equal("event 2 (send)", StrictReplay.FirstUnused(recording, 2));
        Assert.Null(StrictReplay.FirstUnused(recording, 3));
    }

    [Fact]
    public void First_unused_of_a_recording_libkline_would_refuse_is_null()
    {
        // libkline refuses the whole file for a line that is not an event: no index to give.
        Assert.Null(StrictReplay.FirstUnused(FirstUnusedRecording + "{\"t_us\":6,\"op\":\"se", 1));
        Assert.Null(StrictReplay.FirstUnused(FirstUnusedRecording + "{\"t_us\":6,\"op\":\"nope\"}\n", 1));
        Assert.Null(StrictReplay.FirstUnused("[1,2]\n{\"op\":\"purge\"}\n", 1));
        Assert.Null(StrictReplay.FirstUnused("{\"op\":7}\n", 1));
    }

    [Fact]
    public void Leftover_events_name_the_first_unused()
    {
        var left = StrictReplay.Problem("r1", true, null, 2, 1, "event 7 (send)");
        Assert.Contains("has 2 events left over, the first unused is event 7 (send)", left);
        Assert.Contains("2 events left over", StrictReplay.Problem("r1", true, null, 2));
    }

    [Fact]
    public void Strict_replay_opened_more_than_once_is_a_failure()
    {
        var twice = StrictReplay.Problem("r1", true, null, 0, 2);
        Assert.NotNull(twice);
        Assert.Contains("r1", twice);
        Assert.Contains("2 times", twice);
        Assert.Contains("one session", twice);
        Assert.Contains("split", twice);

        // A mismatch is reported before the opens.
        var both = StrictReplay.Problem("r1", true, "event 3 (send): recorded 81, asked 82", 0, 2);
        Assert.Contains("event 3 (send)", both);
        Assert.DoesNotContain("2 times", both);

        // And the opens before events left over.
        Assert.Contains("2 times", StrictReplay.Problem("r1", true, null, 4, 2));
        Assert.Null(StrictReplay.Problem("r1", true, null, 0, 1));
    }
}
