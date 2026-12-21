using System.Globalization;
using System.Reflection;
using System.Text;
using System.Text.Json;
using EdiabasLib;
using EdiabasLib.Native;

namespace Coverage;

/// <summary>
/// <code>
/// coverage run --out FILE [--jobs FILE] [--ecu DIR]
///              [--interface replay|offline|capture]
///              [--replay FILE | --strict-replay FILE | --replay-dir DIR | --strict-replay-dir DIR]
///              [--record DIR] [--trace DIR] [--calls FILE]
/// coverage compare A.jsonl B.jsonl [--labels a,b] [--exact]
/// coverage opcodes --out FILE
/// </code>
/// <c>run</c> executes a coverage job list (upstream's, by default on upstream's test SGBDs)
/// through ediabasd's engine: a fresh EdiabasNet per run, on the offline interface, on the capture
/// interface (CaptureInterface: connected in memory, it records what a job asks of it and stops
/// the job at the first call that would reach a car; --calls writes, one JSON line per job, the
/// calls and the count of parameter sets it recorded since the previous job ended, and its last
/// parameter array and answer-length array) or on KlineInterface over a
/// libkline replay (an empty one unless a recording is named: an xconnect opens no device, any
/// send fails). --replay-dir and --strict-replay-dir give each run its own recording,
/// DIR/&lt;run&gt;.jsonl, and with --record each run's session is moved to OUT/&lt;run&gt;.jsonl
/// (RecordingNames says which run names may name a file). A named lenient replay that mismatched
/// is a warning on stderr, never an exit code. A recording (--replay, --strict-replay, each run's
/// DIR/&lt;run&gt;.jsonl) that is not a regular file, links followed, is refused before libkline
/// would open it: a device node, a FIFO or a folder is never opened as a recording (libkline's
/// open of a tty would move DTR and RTS). What is left: the moment between that check and the
/// open, in which the path could be changed (as the Zig opener, README D45). Its output
/// holds no path and no time (--trace traces every run but those with "trace": false, whose
/// steps would hold the clock): the Ecu folder is written "&lt;ECU&gt;", a run's volatile results
/// "&lt;volatile&gt;". Exit codes: 0 written, 1 error (also a run whose recording --replay-dir
/// lacks; the other runs still run), 2 usage, 3 a run's replay or recording is not as it must be
/// (a strict replay did not go as recorded, or a run's recording could not be moved to
/// OUT/&lt;run&gt;.jsonl): the output is written. 1 wins over 3. <c>compare</c> exits 0 when every
/// job matches. <c>opcodes</c> writes upstream's opcode table (EdiabasNet's private OcList, read
/// by reflection) as a JSON array in table order.
/// </summary>
public static class Program
{
    public static int Main(string[] args)
    {
        try
        {
            return args.FirstOrDefault() switch
            {
                "run" => Run(args.Skip(1).ToList()),
                "compare" => Compare(args.Skip(1).ToList()),
                "opcodes" => Opcodes(args.Skip(1).ToList()),
                _ => Usage(),
            };
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or InvalidOperationException or FormatException or JsonException or ArgumentException)
        {
            Console.Error.WriteLine("coverage: " + ex.Message);
            return 1;
        }
    }

    static int Usage()
    {
        Console.Error.WriteLine("""
            usage: coverage run --out FILE [--jobs FILE] [--ecu DIR] [--interface replay|offline|capture]
                                [--replay FILE | --strict-replay FILE | --replay-dir DIR | --strict-replay-dir DIR]
                                [--record DIR] [--trace DIR] [--calls FILE]
                   coverage compare A.jsonl B.jsonl [--labels a,b] [--exact]
                   coverage opcodes --out FILE
            """);
        return 2;
    }

    /// An output inside the Ecu folder: exit 2, as ediabasd-run's.
    static int Inside(string what, string path)
    {
        Console.Error.WriteLine($"coverage: {what} must be outside the Ecu folder it reads: {path}");
        return 2;
    }

    /// Why a recording that is not a regular file is refused.
    const string NotRegular = "not a regular file: a recording is never opened from a device, a pipe or a folder";

    static int LinkToNothing(string what)
    {
        Console.Error.WriteLine($"coverage: cannot write {what}: a link to nothing");
        return 1;
    }

    static readonly string[] RunOptions = ["--out", "--jobs", "--ecu", "--interface", "--replay", "--strict-replay", "--replay-dir", "--strict-replay-dir", "--record", "--trace", "--calls"];

    /// The options that name what a replay replays: at most one of them.
    static readonly string[] RecordingOptions = ["--replay", "--strict-replay", "--replay-dir", "--strict-replay-dir"];

    /// Each option once, each with a value; null when that is not so or an option is unknown.
    static Dictionary<string, string>? Options(List<string> args, string[] known)
    {
        var o = new Dictionary<string, string>(StringComparer.Ordinal);
        for (var i = 0; i < args.Count; i += 2)
        {
            if (!known.Contains(args[i]) || i + 1 >= args.Count || !o.TryAdd(args[i], args[i + 1]))
            {
                return null;
            }
        }

        return o;
    }

    static string? UpstreamTestEcu()
    {
        for (var dir = new DirectoryInfo(AppContext.BaseDirectory); dir != null; dir = dir.Parent)
        {
            var p = Path.Combine(dir.FullName, "third_party", "ediabaslib", "EdiabasLib", "Test", "Ecu");
            if (Directory.Exists(p)) return p;
        }

        return null;
    }

    static string FullDir(string path) => Path.GetFullPath(path).TrimEnd('/', '\\');

    /// The interface each run's engine is given.
    enum Interface { Replay, Offline, Capture }

    /// How every run of one invocation is set up. Recording is null unless on the replay interface,
    /// and null with ReplayDir, where run R replays ReplayDir/R.jsonl. Named: a recording was named
    /// (--replay, --strict-replay or a replay folder), not the empty one. RecordPerRun: each run
    /// records to RecordDir/R/ and its session is then moved to RecordDir/R.jsonl.
    sealed record Setup(Interface Interface, string Ecu, string? Recording, string? ReplayDir, bool Strict, bool Named,
        string? RecordDir, bool RecordPerRun, string? TraceDir)
    {
        /// The recording run replays: its own under ReplayDir, else the one recording.
        public string? RecordingFor(CoverageRun run) => ReplayDir != null ? Path.Combine(ReplayDir, run.Run + ".jsonl") : Recording;

        /// Where run's replay session is recorded.
        public string? RecordDirFor(CoverageRun run) => RecordPerRun ? Path.Combine(RecordDir!, run.Run) : RecordDir;
    }

    /// What ended a run, beside its records: an error (exit 1), a problem (exit 3), a warning
    /// (no exit code). Each is printed with the run's name.
    sealed class Verdicts
    {
        public List<string> Errors { get; } = [];
        public List<string> Problems { get; } = [];
        public List<string> Warnings { get; } = [];
    }

    /// One line of the --calls file: what the capture interface recorded while one job ran, from
    /// the end of the job before (so a group's IDENTIFIKATION, run while the job's SGBD is
    /// resolved, counts for the job). Calls are CaptureInterface's names, ParameterSets how many
    /// times xsetpar set the parameters in that time, LastCommParameter the interface's last
    /// parameter array once the job ended (null until one is set), LastCommAnswerLen its last
    /// answer-length array from xawlen, as given (null until one is set): what CaptureInterface
    /// exposes.
    sealed record CallsLine(string Run, int Index, string Job, List<string> Calls, int ParameterSets, uint[]? LastCommParameter, short[]? LastCommAnswerLen);

    internal static readonly JsonSerializerOptions CallsOptions = new() { PropertyNamingPolicy = JsonNamingPolicy.CamelCase };

    static int Run(List<string> args)
    {
        var o = Options(args, RunOptions);
        if (o == null || !o.TryGetValue("--out", out var outPath)) return Usage();
        var kind = (o.GetValueOrDefault("--interface") ?? "replay") switch
        {
            "replay" => Interface.Replay,
            "offline" => Interface.Offline,
            "capture" => Interface.Capture,
            _ => (Interface?)null,
        };
        o.TryGetValue("--replay", out var replay);
        o.TryGetValue("--strict-replay", out var strictReplay);
        o.TryGetValue("--replay-dir", out var replayDirArg);
        o.TryGetValue("--strict-replay-dir", out var strictReplayDirArg);
        o.TryGetValue("--calls", out var callsPath);
        var recordingOptions = RecordingOptions.Count(o.ContainsKey);
        if (kind == null || recordingOptions > 1) return Usage();
        if (kind != Interface.Replay && (recordingOptions > 0 || o.ContainsKey("--record"))) return Usage();
        if (callsPath != null && kind != Interface.Capture) return Usage();
        o.TryGetValue("--record", out var recordArg);

        var upstream = UpstreamTestEcu();
        var ecu = FullDir(o.GetValueOrDefault("--ecu")
                          ?? upstream
                          ?? throw new IOException("third_party/ediabaslib/EdiabasLib/Test/Ecu not found; run git submodule update --init"));
        if (!Directory.Exists(ecu)) throw new IOException($"{ecu}: no such folder");
        // Ruling R-outreal, extended, as ediabasd-run run: no output in the Ecu folder, by the
        // real path each output has or will have (links resolved, ASCII case folded), checked
        // before anything is made. A mistyped path there would truncate an SGBD.
        var ecuReal = RealPaths.Of(ecu) ?? ecu;
        o.TryGetValue("--trace", out var traceArg);
        // A link to nothing resolves to its own folder, and writing it would make its target, a
        // path never checked: refused, as ediabasd-run refuses it.
        // The record folder (ruling P4-R15) too: each run's recording is written into it.
        foreach (var path in new[] { outPath, callsPath, recordArg })
        {
            if (path != null && RealPaths.IsLink(RealPaths.WouldBe(path))) return LinkToNothing(path);
        }
        foreach (var (flag, path) in new[] { ("--out", outPath), ("--calls", callsPath), ("--trace", traceArg), ("--record", recordArg) })
        {
            if (path != null && RealPaths.IsInside(ecuReal, RealPaths.WouldBe(path)))
            {
                return Inside(flag, RealPaths.WouldBe(path));
            }
        }

        // libkline refuses to open a replay it cannot record (kline.h, kline_open_replay_ex).
        // After the link check: File.Exists is true for a link to nothing.
        if (recordArg != null && File.Exists(recordArg))
        {
            Console.Error.WriteLine($"coverage: could not record to {recordArg}: it is a file, not a folder");
            return Usage();
        }

        // Upstream's folder holds BMW-derived SGBDs beside its own test SGBDs: only those may run.
        var guarded = upstream != null && string.Equals(ecu, FullDir(upstream), StringComparison.OrdinalIgnoreCase);
        var runs = JobList.Load(o.GetValueOrDefault("--jobs") ?? JobList.DefaultPath(), checkSgbds: guarded);
        if (traceArg != null)
        {
            foreach (var run in runs.Where(r => r.Trace))
            {
                var at = RealPaths.WouldBe(Path.Combine(traceArg, run.Run + ".trc"));
                if (RealPaths.IsInside(ecuReal, at)) return Inside($"--trace: the trace file of run {run.Run}", at);
                if (RealPaths.IsLink(at)) return LinkToNothing($"{Path.Combine(traceArg, run.Run + ".trc")}, the trace file of run {run.Run},");
            }
        }

        var recording = strictReplay ?? replay;
        if (recording != null && !File.Exists(recording) && !Directory.Exists(recording)) throw new FileNotFoundException($"{recording}: no such recording");
        if (recording != null && !RealPaths.IsRegularFile(recording)) throw new IOException($"{recording}: {NotRegular}");
        var replayDirName = strictReplayDirArg ?? replayDirArg;
        var replayDir = replayDirName != null ? FullDir(replayDirName) : null;
        if (replayDir != null && !Directory.Exists(replayDir)) throw new IOException($"{replayDirName}: no such folder");
        if (replayDir != null || traceArg != null)
        {
            // A run's name becomes a file name: in the replay folder, with --record the record folder, the trace folder.
            var bad = RecordingNames.Problem(runs.Select(r => r.Run).ToList());
            if (bad != null) throw new InvalidOperationException($"{o.GetValueOrDefault("--jobs") ?? "the job list"}: {bad}");
        }

        if (replayDir != null && recordArg != null)
        {
            // A run is only ever given a recording this invocation wrote.
            var stale = RecordingNames.Stale(recordArg, runs.Select(r => r.Run).ToList());
            if (stale.Count > 0)
            {
                throw new InvalidOperationException($"{recordArg} holds recordings from an earlier run; use an empty folder, or move them away: "
                                                    + string.Join("; ", stale));
            }
        }

        var recordDir = recordArg != null ? Directory.CreateDirectory(recordArg).FullName : null;
        var traceDir = traceArg != null ? Directory.CreateDirectory(traceArg).FullName : null;
        string? empty = null;
        if (kind == Interface.Replay && recording == null && replayDir == null)
        {
            empty = Path.Combine(Path.GetTempPath(), $"coverage-empty-{Environment.ProcessId}.jsonl");
            File.WriteAllText(empty, "");
        }

        var setup = new Setup(kind.Value, ecu, kind == Interface.Replay && replayDir == null ? recording ?? empty : null, replayDir,
            strictReplay != null || strictReplayDirArg != null, recording != null || replayDir != null,
            recordDir, replayDir != null && recordDir != null, traceDir);
        var verdicts = new Verdicts();
        int jobsWritten = 0, runsRun = 0;
        try
        {
            using var output = new StreamWriter(outPath, append: false);
            using var calls = callsPath == null ? null : new StreamWriter(callsPath, append: false);
            foreach (var run in runs)
            {
                var own = setup.RecordingFor(run);
                if (setup.ReplayDir != null && !File.Exists(own) && !Directory.Exists(own))
                {
                    // Its jobs are not run and not written; the other runs still run.
                    verdicts.Errors.Add($"{run.Run}: no recording {own}: the run was not run");
                    continue;
                }

                if (setup.ReplayDir != null && !RealPaths.IsRegularFile(own!))
                {
                    // A device node, a FIFO or a folder, or a link to one: never opened.
                    verdicts.Errors.Add($"{run.Run}: {own}: not a regular file: the run was not run");
                    continue;
                }

                var callLines = new List<CallsLine>();
                runsRun++;
                jobsWritten += run.Jobs.Count;
                foreach (var rec in RunOne(run, setup, guarded, verdicts, callLines))
                {
                    output.WriteLine(Jsonl.Write(rec));
                }

                foreach (var line in callLines)
                {
                    calls?.WriteLine(JsonSerializer.Serialize(line, CallsOptions));
                }
            }
        }
        catch
        {
            // A run threw: what the runs before it found is still said, then the error.
            PrintVerdicts(verdicts);
            throw;
        }
        finally
        {
            if (empty != null) File.Delete(empty);
        }

        Console.Error.WriteLine($"coverage: {jobsWritten} jobs in {runsRun} runs written to {outPath}");
        PrintVerdicts(verdicts);
        return verdicts.Errors.Count > 0 ? 1 : verdicts.Problems.Count > 0 ? 3 : 0;
    }

    static void PrintVerdicts(Verdicts verdicts)
    {
        foreach (var line in verdicts.Warnings.Concat(verdicts.Errors).Concat(verdicts.Problems))
        {
            Console.Error.WriteLine("coverage: " + line);
        }
    }

    static List<JobRecord> RunOne(CoverageRun run, Setup setup, bool guarded, Verdicts verdicts, List<CallsLine> callLines)
    {
        if (guarded) Sgbds.Check(run);
        var records = new List<JobRecord>();
        var formats = Jsonl.FormatsByName(run.Formats);
        var volatileNames = new HashSet<string>(run.Volatile ?? [], StringComparer.OrdinalIgnoreCase);
        var recording = setup.Interface == Interface.Replay ? setup.RecordingFor(run) : null;
        var recordDir = recording != null ? setup.RecordDirFor(run) : null;
        if (recordDir != null) Directory.CreateDirectory(recordDir);
        var transport = recording == null ? null : KlineTransport.Replay(recording, setup.Strict, recordDir);
        var capture = setup.Interface == Interface.Capture ? new CaptureInterface() : null;
        EdInterfaceBase iface = transport != null ? new KlineInterface(transport) { ComPort = "replay" }
            : capture != null ? capture
            : new OfflineInterface();
        var ed = EdiabasFactory.Create(setup.Ecu, iface, noInitForVJobs: false);
        try
        {
            foreach (var (k, v) in run.Config ?? [])
            {
                ed.SetConfigProperty(k, v);
            }

            if (setup.TraceDir != null && run.Trace)
            {
                ed.SetConfigProperty("TracePath", setup.TraceDir);
                ed.SetConfigProperty("IfhTraceName", run.Run + ".trc");
                ed.SetConfigProperty("IfhTrace", "3");
            }

            for (var i = 0; i < run.Jobs.Count; i++)
            {
                var spec = JobString.Parse(run.Jobs[i]);
                var sgbd = spec.Sgbd ?? run.Sgbd;
                var callsBefore = capture?.Calls.Count ?? 0;
                var setsBefore = capture?.ParameterSets ?? 0;
                try
                {
                    EdiabasFactory.Activate(ed);
                    ed.ArgBinary = null;
                    ed.ArgBinaryStd = null;
                    ed.ResultsRequests = spec.Results;
                    if (spec.ArgsBinary != null) ed.ArgBinary = spec.ArgsBinary;
                    else if (spec.Args != null) ed.ArgString = spec.Args;
                    if (spec.StdArgsBinary != null) ed.ArgBinaryStd = spec.StdArgsBinary;
                    else if (spec.StdArgs != null) ed.ArgStringStd = spec.StdArgs;
                    ed.ResolveSgbdFile(sgbd);
                    ed.ExecuteJob(spec.Job);
                    records.Add(new JobRecord(run.Run, i, sgbd, run.Jobs[i], true, null, Sets(ed.ResultSets, formats, setup.Ecu, volatileNames)));
                }
                catch (Exception ex)
                {
                    var code = ed.ErrorCodeLast != EdiabasNet.ErrorCodes.EDIABAS_ERR_NONE
                        ? ed.ErrorCodeLast
                        : ex is EdiabasNet.EdiabasNetException ene ? ene.ErrorCode : EdiabasNet.ErrorCodes.EDIABAS_SYS_0000;
                    records.Add(new JobRecord(run.Run, i, sgbd, run.Jobs[i], false,
                        new ErrorInfo((int)code, Stable.Text(EdiabasNet.GetErrorDescription(code) ?? ex.Message, setup.Ecu)), []));
                }

                if (capture != null)
                {
                    callLines.Add(new CallsLine(run.Run, i, run.Jobs[i],
                        capture.Calls.Skip(callsBefore).ToList(), capture.ParameterSets - setsBefore, capture.LastCommParameter, capture.LastCommAnswerLen));
                }
            }
        }
        finally
        {
            // Closes the replay (its mismatch and remaining count are kept) and the trace.
            ed.Dispose();
        }

        if (transport != null && setup.Strict)
        {
            var remaining = transport.ReplayRemaining;
            var firstUnused = remaining > 0 ? StrictReplay.FirstUnused(File.ReadAllText(recording!), remaining) : null;
            var problem = StrictReplay.Problem(run.Run, transport.WasOpened, transport.ReplayMismatch, remaining, transport.ReplayOpens, firstUnused);
            if (problem != null) verdicts.Problems.Add(problem);
        }
        else if (transport != null && setup.Named && transport.ReplayMismatch is { } mismatch)
        {
            // Lenient: the run went on, but the recording did not cover what the engine did.
            verdicts.Warnings.Add($"{run.Run}: the lenient replay mismatched: {mismatch}"
                                  + (recordDir != null ? "; " + RecordingNames.LacksSends : ""));
        }

        if (transport != null && setup.RecordPerRun)
        {
            var problem = RecordingNames.MoveSession(setup.RecordDir!, run.Run);
            if (problem != null) verdicts.Problems.Add(problem);
        }

        return records;
    }

    static List<List<ResultValue>> Sets(List<Dictionary<string, EdiabasNet.ResultData>> sets, Dictionary<string, List<string>> formats,
        string ecuPath, HashSet<string> volatileNames) =>
        sets.Select(set => set.Values.Select(rd => Value(rd, formats, ecuPath, volatileNames)).ToList()).ToList();

    /// The value as the EDIABAS API returns it for its format (apiResultFormat, then the
    /// matching apiResultXxx), as NativeEdiabasApi converts it; texts with the Ecu folder as
    /// "&lt;ECU&gt;", a volatile result as "&lt;volatile&gt;" without formatted texts, and a real
    /// that is not finite as the text "NaN", "Infinity" or "-Infinity".
    internal static ResultValue Value(EdiabasNet.ResultData rd, Dictionary<string, List<string>> formats, string ecuPath, HashSet<string> volatileNames)
    {
        object? v;
        string type;
        switch (rd.ResType)
        {
            case EdiabasNet.ResultType.TypeC: type = "char"; v = (sbyte)Int(rd); break;
            case EdiabasNet.ResultType.TypeB: type = "byte"; v = (byte)Int(rd); break;
            case EdiabasNet.ResultType.TypeI: type = "integer"; v = (short)Int(rd); break;
            case EdiabasNet.ResultType.TypeW: type = "word"; v = (ushort)Int(rd); break;
            case EdiabasNet.ResultType.TypeL: type = "long"; v = (int)Int(rd); break;
            case EdiabasNet.ResultType.TypeD: type = "dword"; v = (uint)Int(rd); break;
            case EdiabasNet.ResultType.TypeR: type = "real"; v = Real(rd.OpData switch { double d => d, long l => (double)l, string s => EdiabasNet.StringToFloat(s), _ => null }); break;
            case EdiabasNet.ResultType.TypeS: type = "text"; v = Text(rd.OpData as string ?? EdiabasNet.FormatResult(rd, ""), ecuPath); break;
            case EdiabasNet.ResultType.TypeY: type = "binary"; v = rd.OpData is byte[] b ? Hex.Of(b) : null; break;
            default: type = rd.ResType.ToString(); v = Text(Convert.ToString(rd.OpData, CultureInfo.InvariantCulture), ecuPath); break;
        }

        var formatted = new Dictionary<string, string?>(StringComparer.Ordinal);
        if (volatileNames.Contains(rd.Name))
        {
            return new ResultValue(rd.Name, type, JsonSerializer.SerializeToElement(Stable.VolatileMark), formatted);
        }

        if (formats.TryGetValue(rd.Name, out var list))
        {
            foreach (var f in list)
            {
                formatted[f] = Text(EdiabasNet.FormatResult(rd, f), ecuPath);
            }
        }

        return new ResultValue(rd.Name, type, JsonSerializer.SerializeToElement(v), formatted);
    }

    static string? Text(string? value, string ecuPath) => value == null ? null : Stable.Text(value, ecuPath);

    /// JSON has no NaN or infinity: those are written as text.
    static object? Real(double? d) => d switch
    {
        null => null,
        double.NaN => "NaN",
        double.PositiveInfinity => "Infinity",
        double.NegativeInfinity => "-Infinity",
        _ => d,
    };

    static long Int(EdiabasNet.ResultData rd) => rd.OpData switch
    {
        long l => l,
        double d => (long)d,
        string s => EdiabasNet.StringToValue(s),
        _ => 0,
    };

    /// One entry of upstream's opcode table; implemented is whether it has a handler.
    sealed record OpcodeEntry(string Code, string Mnemonic, bool Implemented);

    static int Opcodes(List<string> args)
    {
        var o = Options(args, ["--out"]);
        if (o == null || !o.TryGetValue("--out", out var outPath)) return Usage();
        const BindingFlags Private = BindingFlags.NonPublic | BindingFlags.Instance;
        var list = typeof(EdiabasNet).GetField("OcList", BindingFlags.NonPublic | BindingFlags.Static)?.GetValue(null) as Array
                   ?? throw new InvalidOperationException("EdiabasNet.OcList not found");
        var entries = new List<OpcodeEntry>();
        foreach (var op in list)
        {
            var t = op!.GetType();
            var code = t.GetField("_oc", Private)?.GetValue(op) as byte?
                       ?? throw new InvalidOperationException("EdiabasNet.OpCode._oc not found");
            var mnemonic = t.GetField("Pneumonic", BindingFlags.Public | BindingFlags.Instance)?.GetValue(op) as string
                           ?? throw new InvalidOperationException("EdiabasNet.OpCode.Pneumonic not found");
            var func = t.GetField("OpFunc", BindingFlags.Public | BindingFlags.Instance)
                       ?? throw new InvalidOperationException("EdiabasNet.OpCode.OpFunc not found");
            entries.Add(new OpcodeEntry(code.ToString("X2", CultureInfo.InvariantCulture), mnemonic, func.GetValue(op) != null));
        }

        var options = new JsonSerializerOptions { PropertyNamingPolicy = JsonNamingPolicy.CamelCase };
        var text = "[\n" + string.Join(",\n", entries.Select(e => "  " + JsonSerializer.Serialize(e, options))) + "\n]\n";
        File.WriteAllText(outPath, text, new UTF8Encoding(false));
        Console.Error.WriteLine($"coverage: {entries.Count} opcodes written to {outPath}");
        return 0;
    }

    static int Compare(List<string> args)
    {
        var files = new List<string>();
        string labelA = "vm", labelB = "mac";
        var exact = false;
        for (var i = 0; i < args.Count; i++)
        {
            if (args[i] == "--exact")
            {
                exact = true;
            }
            else if (args[i] == "--labels" && i + 1 < args.Count)
            {
                var labels = args[++i].Split(',');
                if (labels.Length != 2 || labels.Any(l => l.Length == 0)) return Usage();
                (labelA, labelB) = (labels[0], labels[1]);
            }
            else if (args[i].StartsWith("--", StringComparison.Ordinal))
            {
                return Usage();
            }
            else
            {
                files.Add(args[i]);
            }
        }

        if (files.Count != 2) return Usage();
        var r = Comparison.Run(Jsonl.ReadFile(files[0]), Jsonl.ReadFile(files[1]), labelA, labelB, exact);
        foreach (var d in r.Differences)
        {
            Console.WriteLine(d);
        }

        Console.WriteLine($"matched {r.Matched} of {r.Total} jobs");
        return r.Matched == r.Total ? 0 : 1;
    }
}

/// Run names as file names, for coverage run's --replay-dir, --strict-replay-dir, per-run --record
/// and --trace.
public static class RecordingNames
{
    /// What a lenient replay's recording lacks after a mismatch (kline/src/session.zig: a broken
    /// lenient replay refuses every later send before it is recorded; every other call, receives
    /// included, is still recorded; a reconnect opens a fresh replay, recorded whole).
    public const string LacksSends = "the recording written lacks this send and every later send of the session (the other calls are written): do not replay it strictly";

    /// null when every run name may name a file, else why not. A name must be a plain file name:
    /// not empty, not "." or "..", no '/', '\\', control character or character the system forbids
    /// in a file name. Run R claims R.jsonl (its recording) and R (its record folder); no two runs
    /// may claim the same name, compared in Unicode form C and ignoring case (a Mac's folders do
    /// both), so "a" and "A", or "a" and "a.jsonl", are refused together. Checked before any job
    /// runs: nothing is read or written outside the folders named, and no run's file overwrites
    /// another's.
    public static string? Problem(IReadOnlyList<string> runs)
    {
        var claimed = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        foreach (var run in runs)
        {
            if (run.Length == 0 || run is "." or ".." || run.IndexOfAny(['/', '\\']) >= 0 || run.IndexOfAny(Path.GetInvalidFileNameChars()) >= 0
                || run.Any(char.IsControl))
            {
                return $"run \"{Printable(run)}\" cannot name a file: a run name must be a plain file name";
            }

            var form = run.Normalize(System.Text.NormalizationForm.FormC);
            foreach (var name in new[] { form, form + ".jsonl" })
            {
                if (claimed.TryGetValue(name, out var other))
                {
                    return $"runs \"{other}\" and \"{run}\" would share the file name \"{name}\"";
                }
            }

            claimed[form] = run;
            claimed[form + ".jsonl"] = run;
        }

        return null;
    }

    /// A name as one line: each control character as \uXXXX.
    static string Printable(string name) =>
        string.Concat(name.Select(c => char.IsControl(c) ? $"\\u{(int)c:X4}" : c.ToString()));

    /// What in recordDir a run of runs could take for its own recording: an R.jsonl (or anything
    /// at that name), anything at R but an empty folder; a symbolic link at R too, whatever it
    /// leads to (followed, the session would be written at its target). Empty when there is nothing.
    public static List<string> Stale(string recordDir, IReadOnlyList<string> runs)
    {
        var stale = new List<string>();
        foreach (var run in runs)
        {
            var folder = Path.Combine(recordDir, run);
            var target = Path.Combine(recordDir, run + ".jsonl");
            if (Path.Exists(target)) stale.Add($"{target} already exists");
            if (new FileInfo(folder).LinkTarget != null) stale.Add($"{folder} is a symbolic link");
            else if (File.Exists(folder)) stale.Add($"{folder} is a file");
            else if (Directory.Exists(folder) && Directory.EnumerateFileSystemEntries(folder).Any()) stale.Add($"{folder} is not empty");
        }

        return stale;
    }

    /// Moves run's recording from recordDir/run/ to recordDir/run.jsonl when that folder holds
    /// exactly one file with exactly one "open" event, and removes the folder; null then. Else
    /// nothing moves, nothing is deleted or overwritten, and the answer says why.
    public static string? MoveSession(string recordDir, string run)
    {
        var folder = Path.Combine(recordDir, run);
        var target = Path.Combine(recordDir, run + ".jsonl");
        var files = Directory.Exists(folder) ? Directory.GetFileSystemEntries(folder) : [];
        var why = files.Length != 1 ? $"{folder} holds {files.Length} files, not one"
            : !File.Exists(files[0]) ? $"{files[0]} is not a file"
            : Opens(files[0]) is var n && n != 1 ? $"{files[0]} holds {n} sessions (\"open\" events), not one: split it with node tools/telegrams.ts split"
            : Path.Exists(target) ? $"{target} already exists"
            : null;
        if (why == null)
        {
            try
            {
                File.Move(files[0], target, overwrite: false);
            }
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
            {
                why = ex.Message;
            }
        }

        if (why != null) return $"{run}: its recording was not moved to {target}: {why}; the files stay where they are";
        Directory.Delete(folder);
        return null;
    }

    /// How many lines of the recording are an "open" event.
    static int Opens(string path)
    {
        var n = 0;
        foreach (var raw in File.ReadLines(path))
        {
            var line = raw.Trim(' ', '\r', '\t');
            if (line.Length == 0) continue;
            try
            {
                using var doc = JsonDocument.Parse(line);
                if (doc.RootElement.ValueKind == JsonValueKind.Object && doc.RootElement.TryGetProperty("op", out var op)
                    && op.ValueKind == JsonValueKind.String && op.GetString() == "open") n++;
            }
            catch (JsonException)
            {
                // Not an event: not an open.
            }
        }

        return n;
    }
}
