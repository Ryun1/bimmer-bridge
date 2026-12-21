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
        // trace folder, a run's trace file and (P4-R15) the record folder, by their real paths (links resolved, ASCII case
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
            // Ruling P4-R15: the record folder too (each run's recording is written into it).
            ("--record", ["--out", outside, "--record", Path.Combine(ecu, "rec")]),
            ("--record", ["--out", outside, "--record", ecu]),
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
        var danglingDir = Path.Combine(_dir, "dangling-rec");
        Directory.CreateSymbolicLink(danglingDir, Path.Combine(ecu, "rec"));
        var trc = Directory.CreateDirectory(Path.Combine(_dir, "trc")).FullName;
        File.CreateSymbolicLink(Path.Combine(trc, "one.trc"), Path.Combine(ecu, "new.trc"));
        var before = Directory.GetFileSystemEntries(ecu).Order().ToList();
        var cases = new (string What, string[] Args)[]
        {
            (dangling, ["--out", dangling]),
            (dangling, ["--out", outside, "--interface", "capture", "--calls", dangling]),
            ($"{Path.Combine(trc, "one.trc")}, the trace file of run one,", ["--out", outside, "--interface", "offline", "--trace", trc]),
            (danglingDir, ["--out", outside, "--record", danglingDir]),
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

    [System.Runtime.InteropServices.DllImport("libc", EntryPoint = "mkfifo", SetLastError = true)]
    static extern int MkFifo([System.Runtime.InteropServices.MarshalAs(System.Runtime.InteropServices.UnmanagedType.LPUTF8Str)] string path, uint mode);

    /// A FIFO at path (mode 0600): a file that is not a regular file and needs no device.
    static void Fifo(string path) => Assert.True(MkFifo(path, 0x180) == 0, $"mkfifo {path}");

    [Fact]
    public void A_recording_that_is_not_a_regular_file_is_refused_before_libkline_opens_it()
    {
        // Final review B's seam and C Minor 1 (ruled SAFETY, P4-R23): File.Exists is true for a
        // device node or a FIFO, and libkline's replay open of a tty moves DTR and RTS. As the Zig
        // opener refuses it (P4-R10 b): only a regular file, links followed and judged, before
        // anything is run. /dev/null and a FIFO stand in for a device; TEST_MATH never connects,
        // so nothing would open either even unrefused.
        var fifo = Path.Combine(_dir, "pipe.jsonl");
        Fifo(fifo);
        var toNull = Path.Combine(_dir, "to-null.jsonl");
        File.CreateSymbolicLink(toNull, "/dev/null");
        var toFifo = Path.Combine(_dir, "to-pipe.jsonl");
        File.CreateSymbolicLink(toFifo, fifo);
        var toFolder = Path.Combine(_dir, "to-folder.jsonl");
        File.CreateSymbolicLink(toFolder, Folder("a-folder"));
        var output = Path.Combine(_dir, "out.jsonl");
        var jobs = Jobs("r1", "TEST_MATH");
        foreach (var flag in new[] { "--replay", "--strict-replay" })
        {
            foreach (var path in new[] { "/dev/null", toNull, fifo, toFifo, toFolder })
            {
                var (code, err) = Cli("run", flag, path, "--jobs", jobs, "--out", output);
                Assert.True(code == 1, $"{flag} {path}: exit {code}: {err}");
                Assert.Equal($"coverage: {path}: not a regular file: a recording is never opened from a device, a pipe or a folder", err.TrimEnd());
                Assert.False(File.Exists(output));
            }
        }

        // Each run's own recording, DIR/R.jsonl: that run is not run, the others are.
        var dir = Folder("sessions");
        File.CreateSymbolicLink(Path.Combine(dir, "r1.jsonl"), "/dev/null");
        Fifo(Path.Combine(dir, "r2.jsonl"));
        File.WriteAllText(Path.Combine(dir, "r3.jsonl"), OpenOnly);
        Directory.CreateDirectory(Path.Combine(dir, "r4.jsonl"));
        var runs = RunList(("r1", "cmd_test1", ["TEST_MATH"]), ("r2", "cmd_test1", ["TEST_MATH"]),
            ("r3", "cmd_test1", ["TEST_MATH"]), ("r4", "cmd_test1", ["TEST_MATH"]));
        foreach (var flag in new[] { "--replay-dir", "--strict-replay-dir" })
        {
            var (code, err) = Cli("run", flag, dir, "--out", output, "--jobs", runs);
            Assert.True(code == 1, $"{flag}: exit {code}: {err}");
            foreach (var run in new[] { "r1", "r2", "r4" })
            {
                Assert.Contains($"coverage: {run}: {Path.Combine(dir, run + ".jsonl")}: not a regular file: the run was not run", err);
            }

            Assert.Equal(["r3"], Jsonl.ReadFile(output).Select(r => r.Run));
        }
    }

    /// A job list of several runs, each one SGBD and its jobs.
    string RunList(params (string Run, string Sgbd, string[] Jobs)[] runs) =>
        Write("runs.json", JsonSerializer.Serialize(new { runs = runs.Select(r => new { run = r.Run, sgbd = r.Sgbd, jobs = r.Jobs }) }));

    /// A folder under the test's folder, created.
    string Folder(string name) => Directory.CreateDirectory(Path.Combine(_dir, name)).FullName;

    /// A recording of one session that holds nothing but its open: TEST_IFACE_FLAGS connects to it
    /// and its first send finds the recording ended.
    const string OpenOnly = "{\"t_us\":0,\"op\":\"open\",\"path\":\"replay\",\"v\":2}\n";

    /// OpenOnly and the two sends TEST_IFACE_FLAGS makes (cmd_test2.b2v:5349 and :5388, with
    /// their sums): a lenient replay of it matches every send.
    const string BothSends = OpenOnly
                             + "{\"t_us\":1,\"op\":\"send\",\"hex\":\"8412F11802FFFF9F\"}\n"
                             + "{\"t_us\":2,\"op\":\"send\",\"hex\":\"8312F11802FF9F\"}\n";

    const string Mismatched = "the lenient replay mismatched: recording ended: asked send 8412F11802FFFF9F";
    const string Lacks = "the recording written lacks this send and every later send of the session (the other calls are written): do not replay it strictly";

    /// How many lines of a recording are an open event.
    static int Opens(string path) => File.ReadLines(path).Count(l => l.Contains("\"op\":\"open\"", StringComparison.Ordinal));

    [Fact]
    public void A_lenient_replay_that_mismatched_warns_and_names_the_run()
    {
        var jobs = JobsOn("cmd_test2", "r1", "TEST_IFACE_FLAGS");
        var recording = Write("open-only.jsonl", OpenOnly);
        var output = Path.Combine(_dir, "out.jsonl");

        // The exit code stays what it was: the run is written.
        var (code, err) = Cli("run", "--replay", recording, "--jobs", jobs, "--out", output);
        Assert.True(code == 0, $"exit {code}: {err}");
        Assert.Contains("coverage: r1: " + Mismatched + "\n", err.ReplaceLineEndings("\n"));
        Assert.DoesNotContain(Lacks, err);
        Assert.Single(Jsonl.ReadFile(output));

        // With --record, it says what the recording lacks.
        var (recCode, recErr) = Cli("run", "--replay", recording, "--jobs", jobs, "--record", Path.Combine(_dir, "rec"), "--out", output);
        Assert.True(recCode == 0, $"exit {recCode}: {recErr}");
        Assert.Contains("coverage: r1: " + Mismatched + "; " + Lacks, recErr);

        // A replay that matched every send, and the empty replay no recording was named for, say nothing.
        var (okCode, okErr) = Cli("run", "--replay", Write("both.jsonl", BothSends), "--jobs", jobs, "--out", output);
        Assert.True(okCode == 0, $"exit {okCode}: {okErr}");
        Assert.DoesNotContain("mismatched", okErr);
        var (emptyCode, emptyErr) = Cli("run", "--jobs", jobs, "--out", output);
        Assert.True(emptyCode == 0, $"exit {emptyCode}: {emptyErr}");
        Assert.DoesNotContain("mismatched", emptyErr);
    }

    [Fact]
    public void Replay_dir_gives_each_run_its_own_recording()
    {
        var dir = Folder("sessions");
        File.WriteAllText(Path.Combine(dir, "r1.jsonl"), BothSends);
        File.WriteAllText(Path.Combine(dir, "r2.jsonl"), OpenOnly);
        var output = Path.Combine(_dir, "out.jsonl");
        var (code, err) = Cli("run", "--replay-dir", dir, "--out", output,
            "--jobs", RunList(("r1", "cmd_test2", ["TEST_IFACE_FLAGS"]), ("r2", "cmd_test2", ["TEST_IFACE_FLAGS"])));
        Assert.True(code == 0, $"exit {code}: {err}");
        // r1's sends are in its own recording, r2's is not in its own.
        Assert.DoesNotContain("r1: the lenient", err);
        Assert.Contains("coverage: r2: " + Mismatched, err);
        Assert.Equal(["r1", "r2"], Jsonl.ReadFile(output).Select(r => r.Run));
    }

    [Fact]
    public void Replay_dir_with_a_missing_recording_fails_that_run_only()
    {
        var dir = Folder("sessions");
        File.WriteAllText(Path.Combine(dir, "r1.jsonl"), OpenOnly);
        File.WriteAllText(Path.Combine(dir, "r3.jsonl"), OpenOnly);
        var output = Path.Combine(_dir, "out.jsonl");
        var (code, err) = Cli("run", "--strict-replay-dir", dir, "--out", output,
            "--jobs", RunList(("r1", "cmd_test1", ["TEST_MATH"]), ("r2", "cmd_test1", ["TEST_MATH"]), ("r3", "cmd_test1", ["TEST_MATH"])));
        // TEST_MATH never connects, so r1 and r3 are strict problems (exit 3); r2's missing file is an error, and 1 wins.
        Assert.True(code == 1, $"exit {code}: {err}");
        Assert.Contains("coverage: r2: no recording " + Path.Combine(dir, "r2.jsonl"), err);
        Assert.Contains("r1: the strict replay was never opened", err);
        Assert.Contains("r3: the strict replay was never opened", err);
        Assert.Equal(["r1", "r3"], Jsonl.ReadFile(output).Select(r => r.Run));
        Assert.Contains("2 jobs in 2 runs", err);
    }

    [Fact]
    public void Record_under_replay_dir_writes_one_recording_per_run()
    {
        var dir = Folder("sessions");
        File.WriteAllText(Path.Combine(dir, "r1.jsonl"), BothSends);
        File.WriteAllText(Path.Combine(dir, "r2.jsonl"), OpenOnly);
        var record = Path.Combine(_dir, "derived");
        var jobs = RunList(("r1", "cmd_test2", ["TEST_IFACE_FLAGS"]), ("r2", "cmd_test2", ["TEST_IFACE_FLAGS"]));
        var (code, err) = Cli("run", "--replay-dir", dir, "--record", record, "--jobs", jobs, "--out", Path.Combine(_dir, "out.jsonl"));
        Assert.True(code == 0, $"exit {code}: {err}");
        Assert.Contains("coverage: r2: " + Mismatched + "; " + Lacks, err);
        Assert.Equal(["r1.jsonl", "r2.jsonl"], Directory.GetFileSystemEntries(record).Select(Path.GetFileName).Order());
        foreach (var run in new[] { "r1", "r2" })
        {
            Assert.Equal(1, Opens(Path.Combine(record, run + ".jsonl")));
        }

        // r1's derived recording holds both sends; r2's none (the mismatched send is not written).
        Assert.Equal(2, File.ReadLines(Path.Combine(record, "r1.jsonl")).Count(l => l.Contains("\"op\":\"send\"", StringComparison.Ordinal)));
        Assert.DoesNotContain(File.ReadLines(Path.Combine(record, "r2.jsonl")), l => l.Contains("\"op\":\"send\"", StringComparison.Ordinal));

        // Again into the same folder: refused before any job; nothing is run, written or moved.
        var before = File.ReadAllText(Path.Combine(record, "r1.jsonl"));
        var output2 = Path.Combine(_dir, "out2.jsonl");
        var (again, againErr) = Cli("run", "--replay-dir", dir, "--record", record, "--jobs", jobs, "--out", output2);
        Assert.True(again == 1, $"exit {again}: {againErr}");
        Assert.Contains(Path.Combine(record, "r1.jsonl") + " already exists", againErr);
        Assert.Contains(Path.Combine(record, "r2.jsonl") + " already exists", againErr);
        Assert.False(File.Exists(output2));
        Assert.Equal(before, File.ReadAllText(Path.Combine(record, "r1.jsonl")));
        Assert.Equal(["r1.jsonl", "r2.jsonl"], Directory.GetFileSystemEntries(record).Select(Path.GetFileName).Order());
    }

    [Fact]
    public void Record_under_replay_dir_never_takes_a_recording_an_earlier_invocation_left()
    {
        var sessions = Folder("sessions");
        File.WriteAllText(Path.Combine(sessions, "r1.jsonl"), OpenOnly);
        var record = Path.Combine(_dir, "derived");
        var output = Path.Combine(_dir, "out.jsonl");
        // r1 never connects (TEST_MATH): this invocation records no session for it.
        var jobs = RunList(("r1", "cmd_test1", ["TEST_MATH"]));
        string[] args = ["run", "--replay-dir", sessions, "--record", record, "--jobs", jobs, "--out", output];

        // A stale folder: OUT/r1/ holds one file with one open, as the "files stay where they are"
        // path leaves it. It must not become this run's recording.
        var stale = Folder(Path.Combine("derived", "r1"));
        var staleFile = Path.Combine(stale, "kline-old.jsonl");
        File.WriteAllText(staleFile, OpenOnly);
        var (code, err) = Cli(args);
        Assert.True(code == 1, $"exit {code}: {err}");
        Assert.Contains(stale + " is not empty", err);
        Assert.False(File.Exists(output));
        Assert.False(File.Exists(Path.Combine(record, "r1.jsonl")));
        Assert.Equal(OpenOnly, File.ReadAllText(staleFile));

        // A stale file: OUT/r1.jsonl from an earlier invocation is refused too, and kept.
        File.Delete(staleFile);
        File.WriteAllText(Path.Combine(record, "r1.jsonl"), OpenOnly);
        (code, err) = Cli(args);
        Assert.True(code == 1, $"exit {code}: {err}");
        Assert.Contains(Path.Combine(record, "r1.jsonl") + " already exists", err);
        Assert.Equal(OpenOnly, File.ReadAllText(Path.Combine(record, "r1.jsonl")));

        // The review's sequence: a run that connects is moved; a second invocation is refused; the
        // user deletes OUT/r1.jsonl, a file is left in OUT/r1/, and r1 now never connects: refused,
        // never exit 0 with the old file passed off as this run's.
        File.Delete(Path.Combine(record, "r1.jsonl"));
        // (jobs.json, not runs.json: args keeps its never-connecting list.)
        var connecting = JobsOn("cmd_test2", "r1", "TEST_IFACE_FLAGS");
        (code, err) = Cli("run", "--replay-dir", sessions, "--record", record, "--jobs", connecting, "--out", output);
        Assert.True(code == 0, $"exit {code}: {err}");
        (code, err) = Cli("run", "--replay-dir", sessions, "--record", record, "--jobs", connecting, "--out", output);
        Assert.True(code == 1, $"exit {code}: {err}");
        Folder(Path.Combine("derived", "r1"));
        File.Move(Path.Combine(record, "r1.jsonl"), staleFile);
        (code, err) = Cli(args);
        Assert.True(code == 1, $"exit {code}: {err}");
        Assert.False(File.Exists(Path.Combine(record, "r1.jsonl")));
        Assert.True(File.Exists(staleFile));

        // An empty OUT/r1/ is no recording: it is used.
        File.Delete(staleFile);
        (code, err) = Cli(args);
        Assert.True(code == 3, $"exit {code}: {err}");
        Assert.Contains("holds 0 files, not one", err);
    }

    [Fact]
    public void Record_under_replay_dir_refuses_a_link_at_a_runs_folder()
    {
        // Final review B, Minor 3, and task 2's carried minor: a link at OUT/R, even to an empty
        // folder, would have the run's session written at the link's target, which may lie inside
        // the Ecu folder --record may not name. Refused as an earlier run's leftover is.
        var sessions = Folder("sessions");
        File.WriteAllText(Path.Combine(sessions, "r1.jsonl"), OpenOnly);
        var target = Folder("target");
        var record = Folder("derived");
        Directory.CreateSymbolicLink(Path.Combine(record, "r1"), target);
        var output = Path.Combine(_dir, "out.jsonl");
        var (code, err) = Cli("run", "--replay-dir", sessions, "--record", record, "--jobs", JobsOn("cmd_test2", "r1", "TEST_IFACE_FLAGS"), "--out", output);
        Assert.True(code == 1, $"exit {code}: {err}");
        Assert.Contains(Path.Combine(record, "r1") + " is a symbolic link", err);
        Assert.False(File.Exists(output));
        Assert.Empty(Directory.GetFileSystemEntries(target));
    }

    [Fact]
    public void Verdicts_already_made_are_printed_when_a_later_run_fails()
    {
        if (OperatingSystem.IsWindows()) return;
        var sessions = Folder("sessions");
        File.WriteAllText(Path.Combine(sessions, "r1.jsonl"), OpenOnly);
        File.WriteAllText(Path.Combine(sessions, "r2.jsonl"), OpenOnly);
        // OUT may not be written: r1's own folder exists (so r1 records), r2's cannot be made.
        var record = Folder("derived");
        Folder(Path.Combine("derived", "r1"));
        File.SetUnixFileMode(record, UnixFileMode.UserRead | UnixFileMode.UserExecute);
        try
        {
            var (code, err) = Cli("run", "--replay-dir", sessions, "--record", record, "--out", Path.Combine(_dir, "out.jsonl"),
                "--jobs", RunList(("r1", "cmd_test2", ["TEST_IFACE_FLAGS"]), ("r2", "cmd_test2", ["TEST_IFACE_FLAGS"])));
            Assert.True(code == 1, $"exit {code}: {err}");
            // r1's warning and its recording that could not be moved, then r2's failure.
            Assert.Contains("coverage: r1: " + Mismatched + "; " + Lacks, err);
            Assert.Contains("r1: its recording was not moved to " + Path.Combine(record, "r1.jsonl"), err);
            Assert.Contains("the files stay where they are", err);
            Assert.Single(Directory.GetFiles(Path.Combine(record, "r1")));
        }
        finally
        {
            File.SetUnixFileMode(record, UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute);
        }
    }

    [Fact]
    public void Record_under_replay_dir_reports_a_run_whose_folder_is_not_one_session()
    {
        var record = Folder("derived");

        // No session: a run that never connected.
        var sessions = Folder("sessions");
        File.WriteAllText(Path.Combine(sessions, "r1.jsonl"), OpenOnly);
        var (code, err) = Cli("run", "--replay-dir", sessions, "--record", record, "--out", Path.Combine(_dir, "out.jsonl"),
            "--jobs", RunList(("r1", "cmd_test1", ["TEST_MATH"])));
        Assert.True(code == 3, $"exit {code}: {err}");
        Assert.Contains("holds 0 files, not one", err);
        Assert.False(File.Exists(Path.Combine(record, "r1.jsonl")));

        // Two sessions in one file (a run that connected twice within a second): it stays, whole.
        var two = Folder(Path.Combine("derived", "r2"));
        var text = OpenOnly + "{\"t_us\":5,\"op\":\"close\"}\n" + OpenOnly;
        File.WriteAllText(Path.Combine(two, "kline-x.jsonl"), text);
        var problem = RecordingNames.MoveSession(record, "r2");
        Assert.NotNull(problem);
        Assert.Contains("holds 2 sessions", problem);
        Assert.Equal(text, File.ReadAllText(Path.Combine(two, "kline-x.jsonl")));
        Assert.False(File.Exists(Path.Combine(record, "r2.jsonl")));

        // Two files: both stay.
        var files = Folder(Path.Combine("derived", "r3"));
        File.WriteAllText(Path.Combine(files, "kline-1.jsonl"), OpenOnly);
        File.WriteAllText(Path.Combine(files, "kline-2.jsonl"), OpenOnly);
        Assert.Contains("holds 2 files, not one", RecordingNames.MoveSession(record, "r3"));
        Assert.Equal(2, Directory.GetFiles(files).Length);
    }

    [Fact]
    public void A_run_name_that_is_not_a_plain_file_name_cannot_name_a_recording()
    {
        Assert.Null(RecordingNames.Problem(["r1", "results11_tail", "a.b"]));
        foreach (var bad in new[] { "", ".", "..", "../x", "a/b", "a\\b", "a\0b", "a\nb", "a\rb", "a\tb", "a\u001bb", "a\u0085b" })
        {
            Assert.Contains("a run name must be a plain file name", RecordingNames.Problem(["ok", bad]));
        }

        // Two runs that would claim one name: the same, the same but for case, or a run's file as another's folder.
        Assert.Contains("would share", RecordingNames.Problem(["a", "a"]));
        Assert.Contains("would share", RecordingNames.Problem(["a", "A"]));
        Assert.Contains("would share", RecordingNames.Problem(["a", "a.jsonl"]));
        Assert.Contains("would share", RecordingNames.Problem(["a.JSONL", "a"]));
        // One name in two Unicode forms (NFC and NFD é) is one file on a Mac.
        Assert.Contains("would share", RecordingNames.Problem(["caf\u00e9", "cafe\u0301"]));

        // Refused before any job: nothing written, nothing outside the folders.
        var dir = Folder("sessions");
        File.WriteAllText(Path.Combine(dir, "x.jsonl"), OpenOnly);
        var record = Path.Combine(_dir, "derived");
        var output = Path.Combine(_dir, "out.jsonl");
        var (code, err) = Cli("run", "--replay-dir", dir, "--record", record, "--out", output,
            "--jobs", RunList(("../x", "cmd_test2", ["TEST_IFACE_FLAGS"])));
        Assert.True(code == 1, $"exit {code}: {err}");
        Assert.Contains("run \"../x\" cannot name a file", err);
        Assert.False(File.Exists(output));
        Assert.False(Directory.Exists(record));
        Assert.False(File.Exists(Path.Combine(_dir, "x.jsonl")));

        // --trace names a file by the run too: the same rule, with no replay folder.
        var trace = Path.Combine(_dir, "trc");
        var (traceCode, traceErr) = Cli("run", "--interface", "offline", "--trace", trace, "--out", output,
            "--jobs", RunList(("../escaped", "cmd_test1", ["TEST_MATH"])));
        Assert.True(traceCode == 1, $"exit {traceCode}: {traceErr}");
        Assert.Contains("run \"../escaped\" cannot name a file", traceErr);
        Assert.False(File.Exists(Path.Combine(_dir, "escaped.trc")));
        Assert.False(File.Exists(output));
    }

    [Fact]
    public void Two_recording_options_together_are_a_usage_error()
    {
        var jobs = Jobs("r1", "TEST_MATH");
        var recording = Write("open-only.jsonl", OpenOnly);
        var dir = Folder("sessions");
        var options = new[] { ("--replay", recording), ("--strict-replay", recording), ("--replay-dir", dir), ("--strict-replay-dir", dir) };
        var output = Path.Combine(_dir, "out.jsonl");
        for (var i = 0; i < options.Length; i++)
        {
            for (var j = i + 1; j < options.Length; j++)
            {
                var (code, err) = Cli("run", options[i].Item1, options[i].Item2, options[j].Item1, options[j].Item2, "--jobs", jobs, "--out", output);
                Assert.True(code == 2, $"{options[i].Item1} with {options[j].Item1}: exit {code}: {err}");
                Assert.Contains("usage: coverage run", err);
                Assert.False(File.Exists(output));
            }
        }

        // Nor does a replay folder go with another interface.
        foreach (var iface in new[] { "offline", "capture" })
        {
            var (code, err) = Cli("run", "--interface", iface, "--replay-dir", dir, "--jobs", jobs, "--out", output);
            Assert.True(code == 2, $"{iface}: exit {code}: {err}");
        }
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
