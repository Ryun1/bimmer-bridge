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

    string Jobs(string run, params string[] jobs) =>
        Write("jobs.json", JsonSerializer.Serialize(new { runs = new[] { new { run, sgbd = "cmd_test1", jobs } } }));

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
