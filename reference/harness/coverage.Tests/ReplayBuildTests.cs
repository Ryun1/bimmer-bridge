using System.Net.Sockets;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using EdiabasAgent.Core;
using Ediabasd;
using EdiabasLib.Native;
using Replay = EdiabasdReplay.Program;

namespace Coverage.Tests;

/// reference/harness/ediabasd-replay, in process: Program.Run (what its Main runs) and Program.MakeHost. Every
/// test gives it a HOME, XDG_STATE_HOME and XDG_CONFIG_HOME inside its own temp folder, and a
/// config whose port is a path in that folder that does not exist, so nothing here can reach the
/// owner's state or a device. Live jobs run fix_iface's jobs (ediabasd/zig-out/fixtures/Ecu)
/// through the host's API (their names are ones the policy refuses), and fix_job.prg's
/// STATUS_LESEN_TEL through the front (serve), which sends ReadECUIdentification.
public sealed class ReplayBuildTests : IDisposable
{
    readonly string _dir = Directory.CreateTempSubdirectory("ediabasd-replay-").FullName;

    public void Dispose() => Directory.Delete(_dir, recursive: true);

    string Home => Path.Combine(_dir, "home");

    string State => Path.Combine(_dir, "state");

    string StateFolder => Path.Combine(State, NativeConfig.AppDir);

    string Port => Path.Combine(_dir, "no-such-port");

    Dictionary<string, string?> Env(string? xdgState = "") => new()
    {
        ["HOME"] = Home,
        ["XDG_CONFIG_HOME"] = Path.Combine(_dir, "config"),
        ["XDG_STATE_HOME"] = xdgState == "" ? State : xdgState,
    };

    /// A config in the test's folder: the fixture Ecu folder, a port that names nothing, and
    /// the extra keys given (JSON text after a comma, or empty).
    string Config(string extra = "")
    {
        var path = Path.Combine(_dir, "config.json");
        File.WriteAllText(path, "{\"ecuPath\": " + JsonSerializer.Serialize(Golden.FixtureEcu()) + ", \"port\": " + JsonSerializer.Serialize(Port) + extra + "}");
        return path;
    }

    static string ReplayKey(string source, string more = "") => ", \"replay\": " + JsonSerializer.Serialize(source) + more;

    (int Exit, string Out, string Err) Run(Dictionary<string, string?> env, string input, params string[] args)
    {
        var o = new StringWriter();
        var e = new StringWriter();
        var exit = Replay.Run(args, new StringReader(input), o, e, env);
        return (exit, o.ToString(), e.ToString());
    }

    (int Exit, string Out, string Err) Run(params string[] args) => Run(Env(), "", args);

    string Recording(string name, string text = "", string? dir = null)
    {
        var path = Path.Combine(dir ?? _dir, name);
        File.WriteAllText(path, text);
        return path;
    }

    string Folder(string name) => Directory.CreateDirectory(Path.Combine(_dir, name)).FullName;

    /// The host Program.MakeHost makes for config, as Cli.Run would.
    EdiabasdHost Host(string configPath, TextWriter error)
    {
        var (config, errors) = NativeConfig.Load(configPath, Env(), ["replay", "replayStrict"]);
        Assert.True(config != null, string.Join("; ", errors));
        return Replay.MakeHost(config!, error);
    }

    /// One request of fix_iface's jobs on host, then End: each job's API state, error code and,
    /// from its TYPE_IFH result, whether the interface was connected (xconnect's failure ends no
    /// fix_iface job: its xtype then sets IFH-0056, which the job's trap mask lets through).
    static List<(int State, int Code, bool? Connected)> Request(EdiabasdHost host, params string[] jobs)
    {
        host.Api.Mode = RequestMode.Live;
        Assert.True(host.Api.Init(null));
        var answers = new List<(int, int, bool?)>();
        foreach (var job in jobs)
        {
            host.Api.Job("fix_iface", job, "", "");
            while (host.Api.State() == ApiState.Busy) Thread.Sleep(2);
            var state = host.Api.State();
            bool? connected = host.Api.ResultByte("TYPE_IFH", 1, out var ifh) ? ifh == 0 : null;
            answers.Add((state, state == ApiState.Error ? host.Api.ErrorCode() : 0, connected));
        }

        host.Api.End();
        return answers;
    }

    const string Ok = "";

    static readonly (int, int, bool?) Connected = (ApiState.Ready, 0, true);

    static readonly (int, int, bool?) NotConnected = (ApiState.Ready, 0, false);

    [Fact]
    public void A_config_without_replay_is_a_config_error()
    {
        string required = "ediabasd: " + Replay.ReplayRequired + Environment.NewLine;
        foreach (var extra in new[] { "", ", \"replay\": 7", ", \"replay\": null", ", \"replay\": \"\"", ReplayKey(Path.Combine(_dir, "missing.jsonl")) })
        {
            var (exit, output, err) = Run("health", "--config", Config(extra));
            Assert.True(exit == 78, extra);
            Assert.Equal(Ok, output);
            Assert.Equal(required, err);
        }

        var (strictExit, _, strictErr) = Run("health", "--config", Config(ReplayKey(Recording("a.jsonl"), ", \"replayStrict\": \"yes\"")));
        Assert.Equal(78, strictExit);
        Assert.Equal("ediabasd: " + Replay.StrictNotBoolean + Environment.NewLine, strictErr);

        // An extra key is still unknown in the replay build.
        var (unknownExit, _, unknownErr) = Run("health", "--config", Config(ReplayKey(Recording("a.jsonl"), ", \"recording\": 1")));
        Assert.Equal(78, unknownExit);
        Assert.Contains("ediabasd: config: unknown key \"recording\"", unknownErr);
    }

    [Fact]
    public void A_replay_that_is_not_a_regular_file_or_a_folder_is_a_config_error()
    {
        // A socket node: open(2) of it fails, so naming it is safe; it stands for a FIFO here.
        var socketPath = Path.Combine(_dir, "s.jsonl");
        using var socket = new Socket(AddressFamily.Unix, SocketType.Stream, ProtocolType.Unspecified);
        socket.Bind(new UnixDomainSocketEndPoint(socketPath));
        var toNull = Path.Combine(_dir, "null.jsonl");
        File.CreateSymbolicLink(toNull, "/dev/null");
        var withSocket = Folder("with-socket");
        Recording("a.jsonl", dir: withSocket);
        File.CreateSymbolicLink(Path.Combine(withSocket, "b.jsonl"), socketPath);
        var withNull = Folder("with-null");
        File.CreateSymbolicLink(Path.Combine(withNull, "a.jsonl"), "/dev/null");

        foreach (var source in new[] { "/dev/null", socketPath, toNull, withSocket, withNull })
        {
            var (exit, output, err) = Run("health", "--config", Config(ReplayKey(source)));
            Assert.True(exit == 78, source);
            Assert.Equal(Ok, output);
            Assert.Equal("ediabasd: " + Replay.ReplayRequired + Environment.NewLine, err);
        }

        // The controls: a link to a regular file, and a folder holding one, are taken.
        var file = Recording("one.jsonl");
        var toFile = Path.Combine(_dir, "link.jsonl");
        File.CreateSymbolicLink(toFile, file);
        var good = Folder("good");
        Recording("a.jsonl", dir: good);
        File.CreateSymbolicLink(Path.Combine(good, "b.jsonl"), file);
        foreach (var source in new[] { toFile, good })
        {
            var (exit, _, err) = Run("health", "--config", Config(ReplayKey(source)));
            Assert.True(exit == 0, err);
        }
    }

    [Fact]
    public void A_replay_build_with_no_XDG_STATE_HOME_or_the_default_one_is_a_config_error_and_touches_no_state_file()
    {
        // The default state folder exists and holds a latch: unlatch must not clear it, and no
        // command may write anything (the config is read, nothing else).
        var defaultState = Path.Combine(Home, ".local", "state");
        Directory.CreateDirectory(Path.Combine(defaultState, NativeConfig.AppDir));
        var latch = Path.Combine(defaultState, NativeConfig.AppDir, "latch.json");
        File.WriteAllText(latch, "{\"refused\":\"a real refusal\"}");
        var linked = Path.Combine(_dir, "linked-state");
        File.CreateSymbolicLink(linked, defaultState);
        var config = Config(ReplayKey(Recording("a.jsonl")));
        var before = Snapshot(_dir);

        foreach (var xdg in new string?[] { null, defaultState, defaultState + "/", Path.Combine(Home, ".local", "..", ".local", "state"), linked, "relative/state" })
        {
            foreach (var args in new[] { new[] { "health" }, ["unlatch"], ["serve"], ["job", "fix_iface", "IFACE_CONNECT"] })
            {
                var (exit, output, err) = Run(Env(xdg), "{\"id\":1,\"method\":\"health\"}\n", [.. args, "--config", config]);
                Assert.True(exit == 78, $"{xdg ?? "(unset)"} {args[0]}");
                Assert.Equal(Ok, output);
                Assert.Equal("ediabasd: " + Replay.StateRequired + Environment.NewLine, err);
            }
        }

        Assert.Equal(before, Snapshot(_dir));
        Assert.True(File.Exists(latch));
    }

    [Fact]
    public void A_state_folder_that_is_not_a_replay_builds_own_is_refused_and_nothing_in_it_changes()
    {
        // P5-R10: an installed engine may run with any XDG_STATE_HOME; a folder holding its
        // latch or its audit log, with no marker, is not the replay build's to use.
        var config = Config(ReplayKey(Recording("a.jsonl")));
        foreach (var file in new[] { "latch.json", "audit.log" })
        {
            Directory.CreateDirectory(StateFolder);
            File.WriteAllText(Path.Combine(StateFolder, file), "{\"refused\":\"a real refusal\"}");
            var before = Snapshot(_dir);
            foreach (var args in new[] { new[] { "health" }, ["unlatch"], ["serve"], ["job", "fix_iface", "IFACE_CONNECT"] })
            {
                var (exit, output, err) = Run(Env(), "{\"id\":1,\"method\":\"health\"}\n", [.. args, "--config", config]);
                Assert.True(exit == 78, $"{file} {args[0]}: {err}");
                Assert.Equal(Ok, output);
                Assert.Equal("ediabasd: " + Replay.StateNotOwn + Environment.NewLine, err);
            }

            // The host factory refuses it too (a host made in process).
            var (loaded, _) = NativeConfig.Load(config, Env(), ["replay", "replayStrict"]);
            var thrown = Assert.Throws<NativeConfigException>(() => Replay.MakeHost(loaded!, TextWriter.Null));
            Assert.Equal(Replay.StateNotOwn, thrown.Message);
            Assert.Equal(before, Snapshot(_dir));
            Assert.False(File.Exists(Path.Combine(StateFolder, Replay.Marker)));
            Directory.Delete(StateFolder, recursive: true);
        }

        // A state folder that is a file, not a folder: refused, left as it is.
        Directory.CreateDirectory(State);
        File.WriteAllText(StateFolder, "x");
        Assert.Equal(78, Run("health", "--config", config).Exit);
        Assert.Equal("x", File.ReadAllText(StateFolder));
        File.Delete(StateFolder);

        // A marker that is not a regular file: a folder, a link to a file, a dangling link.
        var target = Path.Combine(_dir, "marker-target");
        File.WriteAllText(target, "");
        foreach (var plant in new Action<string>[]
                 {
                     m => Directory.CreateDirectory(m),
                     m => File.CreateSymbolicLink(m, target),
                     m => File.CreateSymbolicLink(m, Path.Combine(_dir, "no-such-marker")),
                 })
        {
            Directory.CreateDirectory(StateFolder);
            plant(Path.Combine(StateFolder, Replay.Marker));
            var before = Snapshot(_dir);
            var (exit, _, err) = Run("health", "--config", config);
            Assert.Equal(78, exit);
            Assert.Equal("ediabasd: " + Replay.StateNotOwn + Environment.NewLine, err);
            Assert.Equal(before, Snapshot(_dir));
            Directory.Delete(StateFolder, recursive: true);
        }

        // A folder that cannot be read: refused, left as it is.
        if (!OperatingSystem.IsWindows() && Environment.UserName != "root")
        {
            Directory.CreateDirectory(StateFolder);
            File.SetUnixFileMode(StateFolder, UnixFileMode.None);
            try
            {
                Assert.False(Replay.ClaimStateDir(StateFolder));
                Assert.Equal(78, Run("health", "--config", config).Exit);
            }
            finally
            {
                File.SetUnixFileMode(StateFolder, UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute);
            }

            Assert.Empty(Directory.EnumerateFileSystemEntries(StateFolder));
            Directory.Delete(StateFolder);
        }

        // A marker that cannot be written: the folders the call created are removed again, and
        // a folder that was there before stays.
        Directory.Delete(State, recursive: true);
        Assert.False(Replay.ClaimStateDir(StateFolder, _ => throw new IOException("disk full")));
        Assert.False(Directory.Exists(State));
        Directory.CreateDirectory(StateFolder);
        Assert.False(Replay.ClaimStateDir(StateFolder, _ => throw new IOException("disk full")));
        Assert.True(Directory.Exists(StateFolder));
        Assert.Empty(Directory.EnumerateFileSystemEntries(StateFolder));
    }

    [Fact]
    public void A_stateDir_that_is_the_default_folder_is_refused_and_its_own_stateDir_needs_no_XDG_STATE_HOME()
    {
        var defaultFolder = Path.Combine(Home, ".local", "state", NativeConfig.AppDir);
        var source = Recording("a.jsonl");
        var before = Snapshot(_dir);
        var (exit, output, err) = Run("health", "--config", Config(ReplayKey(source) + ", \"stateDir\": " + JsonSerializer.Serialize(defaultFolder)));
        Assert.Equal(78, exit);
        Assert.Equal(Ok, output);
        Assert.Equal("ediabasd: " + Replay.StateRequired + Environment.NewLine, err);
        Assert.False(Directory.Exists(Path.Combine(Home, ".local")));

        // Its own stateDir, and no XDG_STATE_HOME: it starts, there.
        var own = Path.Combine(_dir, "own");
        var env = Env();
        env.Remove("XDG_STATE_HOME");
        var (ownExit, ownOutput, ownErr) = Run(env, "", "health", "--config", Config(ReplayKey(source) + ", \"stateDir\": " + JsonSerializer.Serialize(own)));
        Assert.True(ownExit == 0, ownErr);
        var health = JsonNode.Parse(ownOutput)!;
        Assert.Equal(own, health["stateDir"]!.GetValue<string>());
        Assert.Equal("config", health["stateDirFrom"]!.GetValue<string>());
        Assert.True(File.Exists(Path.Combine(own, Replay.Marker)));
    }

    [Fact]
    public void Unlatch_with_a_stateDir_that_is_not_its_own_is_refused_and_latch_json_stays()
    {
        const string latchText = "{\"what\": \"send\"}";
        var source = Recording("a.jsonl");
        // The default folder under HOME, and another engine's folder (no marker), each holding a latch.
        foreach (var folder in new[] { Path.Combine(Home, ".local", "state", NativeConfig.AppDir), Path.Combine(_dir, "other-engine") })
        {
            Directory.CreateDirectory(folder);
            var latch = Path.Combine(folder, "latch.json");
            File.WriteAllText(latch, latchText);
            var (exit, output, err) = Run("unlatch", "--config", Config(ReplayKey(source) + ", \"stateDir\": " + JsonSerializer.Serialize(folder)));
            Assert.Equal(78, exit);
            Assert.Equal(Ok, output);
            Assert.StartsWith("ediabasd: config: this is a replay build; ", err);
            Assert.Equal(latchText, File.ReadAllText(latch));
            Assert.False(File.Exists(Path.Combine(folder, Replay.Marker)));
        }
    }

    [Fact]
    public void The_default_state_folder_with_a_marker_planted_is_still_refused_as_the_default()
    {
        // OwnStateDir runs before ClaimStateDir: a marker in the owner's folder takes nothing.
        var defaultFolder = Path.Combine(Home, ".local", "state", NativeConfig.AppDir);
        Directory.CreateDirectory(defaultFolder);
        File.WriteAllText(Path.Combine(defaultFolder, Replay.Marker), "");
        var config = Config(ReplayKey(Recording("a.jsonl")));
        var before = Snapshot(_dir);
        var (exit, output, err) = Run(Env(Path.Combine(Home, ".local", "state")), "", "health", "--config", config);
        Assert.Equal(78, exit);
        Assert.Equal(Ok, output);
        Assert.Equal("ediabasd: " + Replay.StateRequired + Environment.NewLine, err);
        Assert.Equal(before, Snapshot(_dir));
    }

    [Fact]
    public void An_empty_or_absent_state_folder_is_taken_and_gains_the_marker()
    {
        var config = Config(ReplayKey(Recording("a.jsonl")));

        // Absent.
        Assert.False(Directory.Exists(State));
        var (exit, _, err) = Run("health", "--config", config);
        Assert.True(exit == 0, err);
        Assert.True(File.Exists(Path.Combine(StateFolder, Replay.Marker)));

        // Empty.
        Directory.Delete(StateFolder, recursive: true);
        Directory.CreateDirectory(StateFolder);
        (exit, _, err) = Run("unlatch", "--config", config);
        Assert.True(exit == 0, err);
        Assert.True(File.Exists(Path.Combine(StateFolder, Replay.Marker)));

        // The marker and the replay build's own files: taken, and a latch the build wrote is
        // read (unlatch removes it) where a folder without the marker would have been refused.
        File.WriteAllText(Path.Combine(StateFolder, "audit.log"), "");
        File.WriteAllText(Path.Combine(StateFolder, "variants.json"), "{}");
        new RefusalLatch(Path.Combine(StateFolder, "latch.json")).Set(new LatchInfo("2026-01-01T00:00:00Z", "FIX", "JOB", "send", "service", "010F", "", 0));
        (exit, _, err) = Run("unlatch", "--config", config);
        Assert.True(exit == 0, err);
        Assert.False(File.Exists(Path.Combine(StateFolder, "latch.json")));
        (exit, _, err) = Run("health", "--config", config);
        Assert.True(exit == 0, err);

        // The host factory takes an empty folder too, and marks it.
        Directory.Delete(StateFolder, recursive: true);
        var (loaded, _) = NativeConfig.Load(config, Env(), ["replay", "replayStrict"]);
        using (Replay.MakeHost(loaded!, TextWriter.Null)) { }
        Assert.True(File.Exists(Path.Combine(StateFolder, Replay.Marker)));
    }

    [Fact]
    public void Health_says_replay_and_the_installed_engines_name()
    {
        var source = Folder("empty");
        var (exit, output, err) = Run("health", "--config", Config(ReplayKey(source)));
        Assert.True(exit == 0, err);
        var health = JsonNode.Parse(output)!;
        Assert.Equal("ediabasd-net", health["engine"]!.GetValue<string>());
        Assert.Equal("{\"state\":\"replay\",\"port\":" + JsonSerializer.Serialize(source) + ",\"latency\":null,\"holders\":[]}",
            health["cable"]!.ToJsonString());
        Assert.Equal(StateFolder, health["stateDir"]!.GetValue<string>());
        // The per-request re-read of reviewedJobs accepts the replay keys too.
        Assert.Null(health["approvalsProblem"]);
    }

    [Fact]
    public void The_audit_lines_origin_is_replay_cli_or_replay_stdio()
    {
        var config = Config(ReplayKey(Recording("a.jsonl")));
        Assert.Equal(0, Run("health", "--config", config).Exit);
        Assert.Equal(0, Run(Env(), "{\"id\":1,\"method\":\"health\"}\n", "serve", "--config", config).Exit);
        var origins = File.ReadAllLines(Path.Combine(StateFolder, "audit.log")).Select(l => l.Split('\t')[1]).ToList();
        Assert.Equal(["replay-cli", "replay-stdio"], origins);
    }

    [Fact]
    public void A_folder_gives_one_recording_per_open_and_then_no_device()
    {
        var folder = Folder("one");
        Recording("a.jsonl", dir: folder);
        var err = new StringWriter();
        using var host = Host(Config(ReplayKey(folder)), err);

        // "An open" is one live instance, one per request: this request connects twice (each
        // IFACE_CONNECT ends in xhangup) and both connects replay a.jsonl.
        Assert.Equal(new[] { Connected, Connected }, Request(host, "IFACE_CONNECT", "IFACE_CONNECT"));
        // The next request's open is past the last file: its connect fails.
        Assert.Equal(new[] { NotConnected }, Request(host, "IFACE_CONNECT"));
        Assert.Equal(Ok, err.ToString());

        // As no device, which a job that fails answers as cable_not_found (NativeEdiabasApi.
        // MapCableReason, EdiabasErrorMap): the cables the source gives, asked directly.
        var config = NativeConfig.Load(Config(ReplayKey(folder)), Env(), ["replay", "replayStrict"]).Config!;
        var source = EdiabasdReplay.ReplaySource.FromConfig(config, err);
        Assert.Equal([KlineReason.Ok, KlineReason.NoDevice, KlineReason.NoDevice], Opens(source, 3));
        Assert.Equal(ApiErrors.CableNotFound, EdiabasErrorMap.Failure(NativeErrorCodes.NoDevice, "").Error.Code);

        // At the front (the replay build's serve), on fix_job.prg: two job requests on a folder of
        // one recording are answered, then cable_not_found.
        var front = Folder("front");
        Recording("a.jsonl", IdentRecording(Answer), front);
        var answers = Serve(Config(ReplayKey(front)), "STATUS_LESEN_TEL", "STATUS_LESEN_TEL");
        Assert.Equal([null, "cable_not_found"], answers.Select(Code));
        Assert.Equal(Answer, Antwort(answers[0]));

        // A folder of two recordings is taken in ordinal name order: B.jsonl before a.jsonl.
        var two = Folder("two");
        Recording("a.jsonl", IdentRecording(Answer), two);
        Recording("B.jsonl", IdentRecording(AnswerB), two);
        answers = Serve(Config(ReplayKey(two)), "STATUS_LESEN_TEL", "STATUS_LESEN_TEL", "STATUS_LESEN_TEL");
        Assert.Equal([AnswerB, Answer], answers.Take(2).Select(Antwort));
        Assert.Equal("cable_not_found", Code(answers[2]));
    }

    /// ReadECUIdentification's answer in link-cases.json, and another (its last data byte 01).
    const string Answer = "82F1125A805F";

    const string AnswerB = "82F1125A01E0";

    /// A recording of one ReadECUIdentification exchange (link-cases.json's telegram, echoed)
    /// answered with answer.
    static string IdentRecording(string answer) =>
        "{\"t_us\":0,\"op\":\"open\",\"v\":2}\n{\"t_us\":0,\"op\":\"send\",\"hex\":\"8212F11A801F\"}\n" +
        "{\"t_us\":0,\"op\":\"recv\",\"hex\":\"8212F11A801F\"}\n{\"t_us\":0,\"op\":\"recv\",\"hex\":\"" + answer + "\"}\n";

    /// The replay build's serve, one job request of fix_job.prg per job, in order: each answer.
    List<JsonNode> Serve(string config, params string[] jobs)
    {
        var input = string.Concat(jobs.Select((j, i) => $"{{\"id\":{i + 1},\"method\":\"job\",\"params\":{{\"ecu\":\"FIX_JOB\",\"job\":\"{j}\"}}}}\n"));
        var (exit, output, err) = Run(Env(), input, "serve", "--config", config);
        Assert.True(exit == 0, err);
        var answers = output.Split('\n', StringSplitOptions.RemoveEmptyEntries).Select(l => JsonNode.Parse(l)!).ToList();
        Assert.Equal(jobs.Length, answers.Count);
        return answers;
    }

    static string? Code(JsonNode answer) => answer["ok"]!.GetValue<bool>() ? null : answer["error"]!["code"]!.GetValue<string>();

    static string Antwort(JsonNode answer) => answer["result"]!["sets"]![0]!["ANTWORT"]!.GetValue<string>();

    [Fact]
    public void An_empty_folder_answers_every_open_with_no_device()
    {
        var err = new StringWriter();
        var empty = Config(ReplayKey(Folder("empty")));
        using var host = Host(empty, err);
        Assert.Equal(new[] { NotConnected }, Request(host, "IFACE_CONNECT"));
        Assert.Equal(new[] { NotConnected }, Request(host, "IFACE_CONNECT"));
        var source = EdiabasdReplay.ReplaySource.FromConfig(NativeConfig.Load(empty, Env(), ["replay", "replayStrict"]).Config!, err);
        Assert.Equal([KlineReason.NoDevice, KlineReason.NoDevice], Opens(source, 2));

        // A file, by contrast, is replayed from its first event at every open.
        var fileConfig = Config(ReplayKey(Recording("a.jsonl")));
        using var file = Host(fileConfig, err);
        Assert.Equal(new[] { Connected }, Request(file, "IFACE_CONNECT"));
        Assert.Equal(new[] { Connected }, Request(file, "IFACE_CONNECT"));
        source = EdiabasdReplay.ReplaySource.FromConfig(NativeConfig.Load(fileConfig, Env(), ["replay", "replayStrict"]).Config!, err);
        Assert.Equal([KlineReason.Ok, KlineReason.Ok], Opens(source, 2));
        Assert.Equal(Ok, err.ToString());

        // At the front, on fix_job.prg: every job request that reaches the cable is cable_not_found.
        // (Config writes one file: the empty folder's config is written again.)
        Assert.Equal(["cable_not_found", "cable_not_found"], Serve(Config(ReplayKey(Path.Combine(_dir, "empty"))), "STATUS_LESEN_TEL", "STATUS_LESEN_TEL").Select(Code));
    }

    /// Takes n cables from source, connects each once and closes it: each connect's reason.
    static List<KlineReason> Opens(EdiabasdReplay.ReplaySource source, int n)
    {
        var reasons = new List<KlineReason>();
        for (var i = 0; i < n; i++)
        {
            using var cable = source.Next();
            var iface = Assert.IsType<KlineInterface>(cable.Interface);
            var connected = iface.InterfaceConnectFunc("replay", null);
            Assert.Equal(connected, cable.Reason == KlineReason.Ok);
            reasons.Add(cable.Reason);
            if (connected) iface.InterfaceDisconnectFunc();
        }

        return reasons;
    }

    [Fact]
    public void A_mismatch_is_said_on_stderr_when_the_session_closes()
    {
        // IFACE_XBATT reads DSR once (xbatt); a strict recording that holds a purge there mismatches.
        const string open = "{\"t_us\":0,\"op\":\"open\",\"path\":\"replay\",\"v\":2}\n";
        var err = new StringWriter();
        using (var host = Host(Config(ReplayKey(Recording("wrong.jsonl", open + "{\"t_us\":1,\"op\":\"purge\"}\n"), ", \"replayStrict\": true")), err))
        {
            host.Api.Mode = RequestMode.Live;
            Assert.True(host.Api.Init(null));
            host.Api.Job("fix_iface", "IFACE_XBATT", "", "");
            while (host.Api.State() == ApiState.Busy) Thread.Sleep(2);
            Assert.Equal(Ok, err.ToString()); // said when the session closes, not before
            host.Api.End();
        }

        var lines = err.ToString().Split(Environment.NewLine, StringSplitOptions.RemoveEmptyEntries);
        Assert.StartsWith("ediabasd: recording: event 2 (purge): ", lines[0]);
        Assert.Contains("ediabasd: recording: 1 events left in wrong.jsonl", lines);

        // Strict, events left over and no mismatch: only the count.
        err = new StringWriter();
        using (var host = Host(Config(ReplayKey(Recording("long.jsonl", open + "{\"t_us\":1,\"op\":\"dsr\",\"on\":false}\n{\"t_us\":2,\"op\":\"purge\"}\n"), ", \"replayStrict\": true")), err))
        {
            Assert.Equal(ApiState.Ready, Assert.Single(Request(host, "IFACE_XBATT")).State);
        }

        Assert.Equal("ediabasd: recording: 1 events left in long.jsonl" + Environment.NewLine, err.ToString());

        // Lenient, the same recording: nothing to say (only sends are matched, and none was due).
        err = new StringWriter();
        using (var host = Host(Config(ReplayKey(Path.Combine(_dir, "long.jsonl"))), err))
        {
            Assert.Equal(ApiState.Ready, Assert.Single(Request(host, "IFACE_XBATT")).State);
        }

        Assert.Equal(Ok, err.ToString());
        Assert.Equal(RecordingNames.LacksSends, Replay.LacksSends);

        // Lenient with recordDir, on fix_job.prg: a send the recording lacks is said when the
        // session closes, then that the recording written lacks it and every later send.
        err = new StringWriter();
        var records = Folder("records");
        using (var host = Host(Config(ReplayKey(Recording("open-only.jsonl", open), ", \"recordDir\": " + JsonSerializer.Serialize(records))), err))
        {
            host.Api.Mode = RequestMode.Live;
            Assert.True(host.Api.Init(null));
            host.Api.Job("FIX_JOB", "STATUS_LESEN_TEL", "", "");
            while (host.Api.State() == ApiState.Busy) Thread.Sleep(2);
            Assert.Equal(ApiState.Error, host.Api.State());
            Assert.Equal(Ok, err.ToString());
            host.Api.End();
        }

        lines = err.ToString().Split(Environment.NewLine, StringSplitOptions.RemoveEmptyEntries);
        Assert.Equal(2, lines.Length);
        Assert.StartsWith("ediabasd: recording: ", lines[0]);
        Assert.NotEqual("ediabasd: recording: " + Replay.LacksSends, lines[0]);
        Assert.Equal("ediabasd: recording: " + Replay.LacksSends, lines[1]);
        Assert.Single(Directory.GetFiles(records));
    }

    [Fact]
    public void Only_LiveCable_cs_and_the_replay_build_name_LiveCable_Replay()
    {
        // A scan of the source folders as they are on disk (bin/ and obj/ skipped). The installed
        // engine names libkline's replay only in LiveCable.cs (LiveCable.Replay, for its tests);
        // the replay build makes its own (KlineTransport.Replay, for the strict option and
        // recordDir). Not caught: a replay reached by reflection or a name built at run time, or
        // through another project the engine references (EdiabasLib.Native defines
        // KlineTransport.Replay); the project-reference test below and The_installed_engine_
        // refuses_a_config_that_names_a_recording (CliTests) cover the way in a config gives.
        var root = RepoRoot();
        string[] names = ["LiveCable.Replay", "KlineTransport.Replay"];
        var engine = Sources(Path.Combine(root, "reference", "engine", "ediabasd-net")).ToList();
        Assert.Contains(engine, f => Path.GetFileName(f) == "Program.cs");
        foreach (var file in engine)
        {
            var text = File.ReadAllText(file);
            if (Path.GetFileName(file) == "LiveCable.cs")
            {
                Assert.Contains("KlineTransport.Replay", text); // the scan reads what it walks
                continue;
            }

            foreach (var name in names) Assert.False(text.Contains(name, StringComparison.Ordinal), $"{file} names {name}");
            Assert.False(text.Contains("EdiabasdReplay", StringComparison.Ordinal), $"{file} names the replay build");
            Assert.False(ReachesAReplay(text), $"{file} calls a Replay( or imports LiveCable or KlineTransport by using static or an alias");
        }

        // The positive controls: what the name scan alone would miss, ReachesAReplay catches.
        Assert.True(ReachesAReplay("using static EdiabasLib.Native.KlineTransport;\nvar t = Replay(path, true, null);"));
        Assert.True(ReachesAReplay("using static EdiabasLib.Native.KlineTransport;"));
        Assert.True(ReachesAReplay("using T = EdiabasLib.Native.KlineTransport;\nvar t = T.Replay(path);"));
        Assert.True(ReachesAReplay("using   Cable =  Ediabasd.LiveCable ;"));
        Assert.True(ReachesAReplay("var t = KlineTransport . Replay (path);"));
        Assert.True(ReachesAReplay("Func<string, KlineTransport> f = KlineTransport.Replay;"));
        Assert.False(ReachesAReplay("KlineReason.ReplayMismatch => \"replay_mismatch\","));

        var replay = Sources(Path.Combine(root, "reference", "harness", "ediabasd-replay")).ToList();
        Assert.Equal(["Program.cs"], replay.Select(Path.GetFileName));
        Assert.Contains("KlineTransport.Replay", File.ReadAllText(replay[0]));
    }

    /// A call of any Replay( (a using static or an alias of the transport leaves only that), a
    /// method group named Replay, or a using static or alias naming KlineTransport or LiveCable.
    static bool ReachesAReplay(string text) =>
        Regex.IsMatch(text, @"\bReplay\s*[(;,)]")
        || Regex.IsMatch(text, @"\busing\s+static\s+[\w.]*\b(KlineTransport|LiveCable)\b")
        || Regex.IsMatch(text, @"\busing\s+\w+\s*=\s*[\w.]*\b(KlineTransport|LiveCable)\b");

    [Fact]
    public void The_installed_project_does_not_reference_the_replay_build()
    {
        var root = RepoRoot();
        var installed = File.ReadAllText(Path.Combine(root, "reference", "engine", "ediabasd-net", "Ediabasd.csproj"));
        Assert.DoesNotContain("ediabasd-replay", installed, StringComparison.OrdinalIgnoreCase);
        Assert.DoesNotContain("EdiabasdReplay", installed, StringComparison.OrdinalIgnoreCase);

        // Every project in the repo (the submodule aside): only these tests reference it.
        var referencing = Directory.EnumerateFiles(root, "*.csproj", SearchOption.AllDirectories)
            .Where(p => !Skipped(Path.GetRelativePath(root, p)))
            .Where(p => File.ReadAllText(p).Contains("EdiabasdReplay.csproj", StringComparison.OrdinalIgnoreCase))
            .Select(p => Path.GetRelativePath(root, p).Replace(Path.DirectorySeparatorChar, '/'))
            .ToList();
        Assert.Equal(["reference/harness/coverage.Tests/Coverage.Tests.csproj"], referencing);
    }

    static bool Skipped(string relative)
    {
        var parts = relative.Split(Path.DirectorySeparatorChar);
        return parts[0] is "third_party" or ".worktrees" or "node_modules" || parts.Any(p => p is "bin" or "obj" or "node_modules");
    }

    static IEnumerable<string> Sources(string dir) =>
        Directory.EnumerateFiles(dir, "*.cs", SearchOption.AllDirectories)
            .Where(f => !Skipped(Path.GetRelativePath(dir, f)));

    /// The checkout's root: the folder above the test binary holding reference/engine/ediabasd-net and reference/harness/ediabasd-replay.
    static string RepoRoot()
    {
        for (var dir = new DirectoryInfo(AppContext.BaseDirectory); dir != null; dir = dir.Parent)
        {
            if (File.Exists(Path.Combine(dir.FullName, "reference", "engine", "ediabasd-net", "Ediabasd.csproj"))
                && Directory.Exists(Path.Combine(dir.FullName, "reference", "harness", "ediabasd-replay")))
            {
                return dir.FullName;
            }
        }

        throw new DirectoryNotFoundException("the checkout's root not found above " + AppContext.BaseDirectory);
    }

    /// Every entry under dir (links not followed), with each file's size and contents.
    static string Snapshot(string dir) =>
        string.Join("\n", new DirectoryInfo(dir).EnumerateFileSystemInfos("*", new EnumerationOptions { RecurseSubdirectories = true, AttributesToSkip = 0 })
            .OrderBy(i => i.FullName, StringComparer.Ordinal)
            .Select(i => i is FileInfo { LinkTarget: null } f ? $"{f.FullName} {f.Length} {File.ReadAllText(f.FullName)}" : $"{i.FullName} {i.LinkTarget}"));
}
