using System.Text.Json;
using System.Text.RegularExpressions;
using Coverage;
using EdiabasLib;
using EdiabasLib.Native;

namespace Coverage.Tests;

/// `coverage run` on upstream's test SGBDs, in place from the submodule.
public sealed class RunTests : IDisposable
{
    readonly string _dir = Directory.CreateTempSubdirectory("coverage-run-").FullName;

    public void Dispose()
    {
        try { Directory.Delete(_dir, recursive: true); } catch (IOException) { }
    }

    string Write(string name, string content)
    {
        var path = Path.Combine(_dir, name);
        File.WriteAllText(path, content);
        return path;
    }

    string Jobs(string run, params string[] jobs) => JobsOn("cmd_test1", run, jobs);

    string JobsOn(string sgbd, string run, params string[] jobs) =>
        Write("jobs.json", JsonSerializer.Serialize(new { runs = new[] { new { run, sgbd, jobs } } }));

    /// Program.Main with stderr captured.
    static (int Code, string Err) Cli(params string[] args)
    {
        var err = new StringWriter();
        var old = Console.Error;
        Console.SetError(err);
        try
        {
            return (Program.Main(args), err.ToString());
        }
        finally
        {
            Console.SetError(old);
        }
    }

    [Fact]
    public void Offline_run_writes_one_record_per_job()
    {
        var output = Path.Combine(_dir, "out.jsonl");
        var (code, err) = Cli("run", "--interface", "offline", "--jobs", Jobs("r1", "TEST_MATH", "_JOBS"), "--out", output);
        Assert.True(code == 0, err);
        var records = Jsonl.ReadFile(output).ToList();
        Assert.Equal(2, records.Count);
        Assert.All(records, r => Assert.True(r.Ok, r.Job + ": " + r.Error));
        Assert.Equal(["TEST_MATH", "_JOBS"], records.Select(r => r.Job));
    }

    [Fact]
    public void Trace_writes_one_file_per_run_with_instruction_lines()
    {
        var trace = Path.Combine(_dir, "trc");
        var (code, err) = Cli("run", "--interface", "offline", "--jobs", Jobs("r1", "TEST_MATH"),
            "--trace", trace, "--out", Path.Combine(_dir, "out.jsonl"));
        Assert.True(code == 0, err);
        var file = Path.Combine(trace, "r1.trc");
        Assert.True(File.Exists(file), string.Join(", ", Directory.Exists(trace) ? Directory.GetFiles(trace) : []));
        Assert.Contains(File.ReadLines(file), l => Regex.IsMatch(l, "^>[0-9A-F]{8}: "));
    }

    /// The lines of a --calls file.
    static List<JsonElement> CallLines(string path) =>
        File.ReadLines(path).Where(l => l.Length > 0).Select(l => JsonDocument.Parse(l).RootElement.Clone()).ToList();

    [Fact]
    public void Run_on_the_capture_interface_connects_and_never_transmits()
    {
        var output = Path.Combine(_dir, "out.jsonl");
        var calls = Path.Combine(_dir, "calls.jsonl");
        var (code, err) = Cli("run", "--interface", "capture", "--jobs", JobsOn("cmd_test2", "r1", "TEST_IFACE_FLAGS"),
            "--calls", calls, "--out", output);
        Assert.True(code == 0, err);
        var record = Assert.Single(Jsonl.ReadFile(output));
        // On offline, Connected is false and xsetpar raises IFH-0056; capture connects.
        Assert.NotEqual((int)EdiabasNet.ErrorCodes.EDIABAS_IFH_0056, record.Error?.Code);
        // The capture interface stops the job at its first send: nothing is transmitted after it.
        var line = Assert.Single(CallLines(calls));
        var names = line.GetProperty("calls").EnumerateArray().Select(c => c.GetString()).ToList();
        Assert.Equal("TransmitData", names[^1]);
        Assert.Equal(1, names.Count(n => n == "TransmitData"));
    }

    [Fact]
    public void Calls_file_has_one_line_per_job_with_what_the_job_asked_of_the_interface()
    {
        var calls = Path.Combine(_dir, "calls.jsonl");
        var (code, err) = Cli("run", "--interface", "capture", "--jobs", JobsOn("cmd_test2", "r1", "TEST_SHMID", "TEST_IFACE_FLAGS", "TEST_SHMID"),
            "--calls", calls, "--out", Path.Combine(_dir, "out.jsonl"));
        Assert.True(code == 0, err);
        var lines = CallLines(calls);
        Assert.Equal(3, lines.Count);
        Assert.Equal([0, 1, 2], lines.Select(l => l.GetProperty("index").GetInt32()));
        Assert.All(lines, l => Assert.Equal("r1", l.GetProperty("run").GetString()));
        Assert.Equal(["TEST_SHMID", "TEST_IFACE_FLAGS", "TEST_SHMID"], lines.Select(l => l.GetProperty("job").GetString()));

        // TEST_IFACE_FLAGS sets BMW-FAST at 115200 once (cmd_test2.b2v:5331) and reads the battery.
        var iface = lines[1];
        Assert.Contains("BatteryVoltage", iface.GetProperty("calls").EnumerateArray().Select(c => c.GetString()));
        Assert.Equal(1, iface.GetProperty("parameterSets").GetInt32());
        uint[] bmwFast = [0x010F, 115200, 1200, 20, 10, 2, 5000];
        Assert.Equal(bmwFast, iface.GetProperty("lastCommParameter").EnumerateArray().Select(v => v.GetUInt32()));

        // Before any xsetpar there is no last array.
        Assert.Equal(0, lines[0].GetProperty("parameterSets").GetInt32());
        Assert.Equal(JsonValueKind.Null, lines[0].GetProperty("lastCommParameter").ValueKind);
        Assert.Equal(JsonValueKind.Null, lines[0].GetProperty("lastCommAnswerLen").ValueKind);

        // The count holds only what was asked since the previous job ended; the last array stays.
        Assert.Equal(0, lines[2].GetProperty("parameterSets").GetInt32());
        Assert.Equal(bmwFast, lines[2].GetProperty("lastCommParameter").EnumerateArray().Select(v => v.GetUInt32()));
    }

    [Fact]
    public void An_output_inside_the_Ecu_folder_is_a_usage_error_before_anything_is_made()
    {
        // Ruling R-outreal, extended, as ediabasd-run run refuses the same: --out, --calls, the
        // trace folder and a run's trace file, by their real paths (links resolved, ASCII case
        // folded).
        var ecu = Golden.CopyEcu(_dir, Golden.UpstreamTestEcu(), Golden.CorpusFiles);
        var jobs = Jobs("one", "_JOBS");
        var sgbd = Path.Combine(ecu, "cmd_test1.prg");
        var bytes = File.ReadAllBytes(sgbd);
        var outside = Path.Combine(_dir, "x.jsonl");
        var link = Path.Combine(_dir, "link.jsonl");
        File.CreateSymbolicLink(link, sgbd);
        var trc = Directory.CreateDirectory(Path.Combine(_dir, "trc")).FullName;
        File.CreateSymbolicLink(Path.Combine(trc, "one.trc"), Path.Combine(ecu, "cmd_test2.prg"));
        var before = Directory.GetFileSystemEntries(ecu).Order().ToList();
        var cases = new (string Flag, string[] Args)[]
        {
            ("--out", ["--out", Path.Combine(ecu, "out.jsonl")]),
            ("--out", ["--out", sgbd]),
            ("--out", ["--out", Path.Combine(_dir, "elsewhere", "ECU", "new.jsonl")]),
            ("--out", ["--out", link]),
            ("--calls", ["--out", outside, "--interface", "capture", "--calls", Path.Combine(ecu, "calls.jsonl")]),
            ("--trace", ["--out", outside, "--interface", "offline", "--trace", Path.Combine(ecu, "trc")]),
            ("--trace", ["--out", outside, "--interface", "offline", "--trace", ecu]),
            ("--trace: the trace file of run one", ["--out", outside, "--interface", "offline", "--trace", trc]),
        };
        foreach (var (flag, args) in cases)
        {
            var (code, err) = Cli(["run", "--ecu", ecu, "--jobs", jobs, .. args]);
            Assert.True(code == 2, $"{string.Join(' ', args)}: exit {code}: {err}");
            Assert.StartsWith($"coverage: {flag} must be outside the Ecu folder it reads: ", err);
            Assert.False(File.Exists(outside));
        }

        Assert.Equal(before, Directory.GetFileSystemEntries(ecu).Order().ToList());
        Assert.Equal(bytes, File.ReadAllBytes(sgbd));
    }

    [Fact]
    public void An_output_that_is_a_link_to_nothing_is_refused_before_anything_is_made()
    {
        // A link to nothing resolves to its own folder, so the inside check passes it; writing it
        // would make its target, here a new file in the Ecu folder. Refused, as ediabasd-run run
        // and follow --trace refuse it (exit 1).
        var ecu = Golden.CopyEcu(_dir, Golden.UpstreamTestEcu(), Golden.CorpusFiles);
        var jobs = Jobs("one", "_JOBS");
        var outside = Path.Combine(_dir, "x.jsonl");
        var dangling = Path.Combine(_dir, "dangling.jsonl");
        File.CreateSymbolicLink(dangling, Path.Combine(ecu, "new.jsonl"));
        var trc = Directory.CreateDirectory(Path.Combine(_dir, "trc")).FullName;
        File.CreateSymbolicLink(Path.Combine(trc, "one.trc"), Path.Combine(ecu, "new.trc"));
        var before = Directory.GetFileSystemEntries(ecu).Order().ToList();
        var cases = new (string What, string[] Args)[]
        {
            (dangling, ["--out", dangling]),
            (dangling, ["--out", outside, "--interface", "capture", "--calls", dangling]),
            ($"{Path.Combine(trc, "one.trc")}, the trace file of run one,", ["--out", outside, "--interface", "offline", "--trace", trc]),
        };
        foreach (var (what, args) in cases)
        {
            var (code, err) = Cli(["run", "--ecu", ecu, "--jobs", jobs, .. args]);
            Assert.True(code == 1, $"{string.Join(' ', args)}: exit {code}: {err}");
            Assert.Equal($"coverage: cannot write {what}: a link to nothing", err.TrimEnd());
            Assert.False(File.Exists(outside));
        }

        Assert.Equal(before, Directory.GetFileSystemEntries(ecu).Order().ToList());
    }

    [Fact]
    public void Calls_without_the_capture_interface_is_a_usage_error()
    {
        var jobs = Jobs("r1", "TEST_MATH");
        var calls = Path.Combine(_dir, "calls.jsonl");
        foreach (var iface in new[] { "offline", "replay" })
        {
            var output = Path.Combine(_dir, iface + ".jsonl");
            var (code, err) = Cli("run", "--interface", iface, "--jobs", jobs, "--calls", calls, "--out", output);
            Assert.True(code == 2, $"{iface}: exit {code}: {err}");
            Assert.False(File.Exists(output));
        }

        var (noIface, noIfaceErr) = Cli("run", "--jobs", jobs, "--calls", calls, "--out", Path.Combine(_dir, "default.jsonl"));
        Assert.True(noIface == 2, $"default interface: exit {noIface}: {noIfaceErr}");
        Assert.False(File.Exists(calls));
    }

    [Fact]
    public void Capture_with_a_replay_option_is_a_usage_error()
    {
        var jobs = Jobs("r1", "TEST_MATH");
        var recording = Write("purge.jsonl", "{\"t_us\":0,\"op\":\"purge\"}\n");
        foreach (var (option, value) in new[] { ("--replay", recording), ("--strict-replay", recording), ("--record", _dir) })
        {
            var output = Path.Combine(_dir, "out.jsonl");
            var (code, err) = Cli("run", "--interface", "capture", option, value, "--jobs", jobs, "--out", output);
            Assert.True(code == 2, $"{option}: exit {code}: {err}");
            Assert.False(File.Exists(output));
        }
    }

    [Fact]
    public void Tail_job_list_is_results11_after_TEST_CFG_FLAGS()
    {
        var results11 = JobList.Load(JobList.DefaultPath()).Single(r => r.Run == "results11");
        Assert.Equal("TEST_CFG_FLAGS", results11.Jobs[30]);

        var tail = JobList.Load(Golden.TailJobs());
        Assert.Equal(["results11_tail", "group_twice"], tail.Select(r => r.Run));
        var r11 = tail[0];
        Assert.Equal(results11.Sgbd, r11.Sgbd);
        Assert.Equal(21, r11.Jobs.Count);
        Assert.Equal(results11.Jobs.Skip(31), r11.Jobs);
        Assert.Equal("TEST_IFACE_FLAGS", r11.Jobs[1]);
    }

    [Fact]
    public void A_non_finite_real_is_written_as_text()
    {
        var formats = new Dictionary<string, List<string>>(StringComparer.OrdinalIgnoreCase);
        foreach (var (d, text) in new[] { (double.NaN, "NaN"), (double.PositiveInfinity, "Infinity"), (double.NegativeInfinity, "-Infinity") })
        {
            var v = Program.Value(new EdiabasNet.ResultData(EdiabasNet.ResultType.TypeR, "R", d), formats, "/ecu", []);
            Assert.Equal("real", v.Type);
            Assert.Equal(JsonValueKind.String, v.Value.ValueKind);
            Assert.Equal(text, v.Value.GetString());
        }
    }

    [Fact]
    public void A_strict_replay_no_job_opened_exits_3()
    {
        var recording = Write("purge.jsonl", "{\"t_us\":0,\"op\":\"purge\"}\n");
        var (code, err) = Cli("run", "--strict-replay", recording, "--jobs", Jobs("r1", "TEST_MATH"),
            "--out", Path.Combine(_dir, "out.jsonl"));
        Assert.True(code == 3, $"exit {code}: {err}");
        Assert.Contains("r1", err);
        Assert.Contains("never opened", err);
    }

    [Fact]
    public void Record_naming_a_file_is_a_usage_error_before_any_job()
    {
        // libkline would refuse to open the replay at all (it cannot record there).
        var notADir = Write("not-a-dir", "");
        var output = Path.Combine(_dir, "out.jsonl");
        var (code, err) = Cli("run", "--jobs", Jobs("r1", "TEST_MATH"), "--record", notADir, "--out", output);
        Assert.True(code == 2, $"exit {code}: {err}");
        Assert.Contains("could not record to " + notADir, err);
        Assert.False(File.Exists(output));
    }

    [Fact]
    public void First_unused_is_the_event_libkline_names_for_the_next_wrong_call()
    {
        // open (1), purge (2), refused (3), dtr (4), purge (5), close (6).
        var text = "{\"t_us\":0,\"op\":\"open\",\"path\":\"replay\",\"v\":2}\n" +
                   "{\"t_us\":1,\"op\":\"purge\"}\n" +
                   "{\"t_us\":2,\"op\":\"refused\",\"hex\":\"\",\"what\":\"concept\",\"reason\":\"x\"}\n" +
                   "{\"t_us\":3,\"op\":\"dtr\",\"on\":true}\n" +
                   "{\"t_us\":4,\"op\":\"purge\"}\n" +
                   "{\"t_us\":5,\"op\":\"close\"}\n";
        var recording = Write("first-unused.jsonl", text);

        // Stopped early: one purge, then the session ends.
        var early = KlineTransport.Replay(recording, strict: true);
        var a = new KlineInterface(early);
        Assert.True(a.InterfaceConnectFunc("replay", null));
        Assert.True(a.InterfacePurgeInBufferFunc());
        Assert.True(a.InterfaceDisconnectFunc());
        Assert.Null(early.ReplayMismatch);
        var firstUnused = StrictReplay.FirstUnused(text, early.ReplayRemaining);
        Assert.NotNull(firstUnused);

        // The same calls, then a wrong one: libkline's mismatch names the same event.
        var wrong = KlineTransport.Replay(recording, strict: true);
        var b = new KlineInterface(wrong);
        Assert.True(b.InterfaceConnectFunc("replay", null));
        Assert.True(b.InterfacePurgeInBufferFunc());
        Assert.False(b.InterfacePurgeInBufferFunc());
        Assert.True(b.InterfaceDisconnectFunc());
        Assert.StartsWith(firstUnused + ": recorded ", wrong.ReplayMismatch);
        Assert.Equal("event 4 (dtr)", firstUnused);
    }
}
