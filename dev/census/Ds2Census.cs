using System.Diagnostics;
using System.Globalization;
using System.Reflection;
using System.Text;
using System.Text.RegularExpressions;
using EdiabasLib;
using EdiabasLib.Native;

namespace Census;

/// A telegram as the SGBD handed it to the interface. Kind: transmit (xsend), frequent (xsendf)
/// or raw (xraw). Concept: the concept in force (the last xsetpar's first value; null before any).
/// Address and Data: the frame cut as the telegram rule's step D2 cuts it, with or without the
/// SGBD's own checksum (data = bytes 2 to LEN-2), only under concept 6 and only when D2 takes the
/// frame; null otherwise. Malformed: under concept 6, D2 refuses the frame (ruling P10-F6).
public sealed record Ds2Send(string Hex, string Kind, uint? Concept, string Address, string Data, bool Malformed);

/// One run of a job: the fake's filler and default answer length, what the job's segment sent,
/// every interface call in it (at most Ds2FakeModule.RecordCap of each), and how the segment
/// ended (null, "aborted", "capped" (the record cap), an EDIABAS error's name, or
/// "exception: TYPE"). JobStatus: the job's JOB_STATUS result when it ended normally
/// (the first that is not OKAY if a result set has one), null when it has none (ruling P10-R4);
/// always null on INITIALISIERUNG's and ENDE's rows.
public sealed record Ds2Run(int Filler, int AnswerLength, Ds2Send[] Sends, string[] Calls, string Error, string JobStatus = null);

/// One job of a DS2 file. Class: init, exit, read (IDENT, FS_LESEN, STATUS_*, as written) or
/// other. Status, the first that holds: args, reaches, unlisted, error, incomplete, not_okay,
/// no_send, variable, constant (Ds2Census.StatusOf). Sends: the first run's. AnswerLens: the first run's
/// xawlen values. OtherConcepts: concepts other than 6 any run set. Ds2Params: every concept-6
/// block any run set (INITIALISIERUNG's first is the file's Params). Reaches: the reaching calls
/// any run made and the reaching mnemonics of the job's listing. Listed: BESTDIS listed the job.
/// Error: the runs' errors, distinct, or null.
public sealed record Ds2JobRow(string Job, string Class, string Status, Ds2Send[] Sends,
    short[][] AnswerLens, bool UsesFrequent, bool ReadsArguments, uint[] OtherConcepts, string Error,
    uint[][] Ds2Params, string[] Reaches, bool Listed, Ds2Run[] Runs);

/// A DS2 file: its INITIALISIERUNG's first parameter block, and its jobs.
public sealed record Ds2FileRow(string File, uint[] Params, Ds2JobRow[] Jobs);

/// An address and data a read sent (a constant read job, or a constant INITIALISIERUNG or ENDE,
/// whose telegrams G3 makes entries) and some job outside the read class sent too (a job of class
/// other, or an INITIALISIERUNG or ENDE that is not constant), in any run, whatever its status.
public sealed record Ds2Conflict(string Address, string Data, string[] ReadJobs, string[] OtherJobs);

/// A .prg entry of the folder that is not a DS2 file, and why: not_a_file (a link, FIFO, folder or
/// empty file, never opened), uses_not_a_file (a file it uses is one), unreadable, init_failed
/// (INITIALISIERUNG ended before it set parameters), no_xsetpar, not_ds2 (its first block's
/// concept is not 6).
public sealed record Ds2LeftOut(string File, string Reason);

/// Rulings P10-R3 and P10-R8: a job of class other whose sends the fake could not show in full
/// (any status but constant: it takes arguments, its bytes varied, it stopped, it ended not OKAY,
/// it reaches, it is unlisted) may send on the car what it never sent here. What the census can
/// see: a read-side telegram (as Ds2Conflict's) and a send of such a job with the same address
/// and the same first data byte, whatever the length. Evidence for the person deciding the list;
/// it changes no status. An exact conflict between the same two jobs is listed here too.
/// ArgumentJobs keeps its name from P10-R3: it holds every such job.
public sealed record Ds2PossibleConflict(string Address, string FirstByte, string[] ReadJobs, string[] ArgumentJobs);

/// Part: the run was over part of the folder (--only), so Conflicts and PossibleConflicts are
/// only among the files run (ruling P10-R6); the tally says so.
public sealed record Ds2Report(IReadOnlyList<Ds2FileRow> Files, IReadOnlyList<Ds2Conflict> Conflicts,
    IReadOnlyList<Ds2LeftOut> LeftOut, IReadOnlyList<Ds2PossibleConflict> PossibleConflicts, bool Part = false);

/// One line of the partial file beside --json (ruling P10-R6): a finished file's row, or a file
/// left out. Exactly one of the two is set.
public sealed record Ds2PartialLine(Ds2FileRow File, Ds2LeftOut LeftOut);

/// The DS2 census (the DS2 plan, task 1): what each DS2 file's jobs send, run without arguments
/// against Ds2FakeModule. The evidence for which read jobs may ever be exact telegram entries, so
/// every doubt moves a job away from `constant`, the one status that can make it eligible.
/// Nothing here opens a port or talks to a car; nothing is written into the folder.
public static partial class Ds2Census
{
    /// The clock limit of one run at the desk (ruling P10-F8). It cannot cut a `wait`: EdiabasLib
    /// checks the abort between opcodes only (EdiabasNet.cs:5825; OpWait is Thread.Sleep).
    public static readonly TimeSpan DefaultRunLimit = TimeSpan.FromSeconds(10);

    /// The opcode limit of one run: the abort is asked once per opcode (EdiabasNet.cs:5825), so
    /// this cap is the same on any machine under any load. A million: DS2 jobs are straight-line
    /// code with short loops over answer bytes and tables (tabseek is one opcode), thousands of
    /// opcodes at most, so a real job meeting it is unexpected, and one that did would be
    /// `error`/`incomplete` and tallied ("runs aborted at the limit"), never `constant`. A loop
    /// costs about a second of one core before it is cut.
    public const long DefaultMaxOpcodes = 1_000_000;

    /// The four runs of every job: three fillers at the default length 8, then length 12 (P10-F7).
    static readonly (byte Filler, int Length)[] RunPlan = [(0x00, 8), (0x55, 8), (0xFF, 8), (0x00, 12)];

    const string Init = "INITIALISIERUNG";
    const string Exit = "ENDE";

    static readonly HashSet<string> ArgMnemonics = new(["parb", "parw", "parl", "pars", "parr", "pary", "parn"], StringComparer.Ordinal);
    static readonly HashSet<string> FrequentMnemonics = new(["xsendf", "xrequf"], StringComparer.Ordinal);
    /// The opcodes of Ds2FakeModule.Reaching's calls, and the interface opcodes EdiabasLib does
    /// not implement (a job that has one ends in an exception where it runs).
    static readonly HashSet<string> ReachMnemonics = new(
        ["xraw", "xreset", "xboot", "xloopt", "xgetport", "xsetport", "xprog", "xsireset",
         "xdownl", "xstoptr", "xsendr", "xrecv", "xinfo", "xparraw", "xopen", "xclose", "xcloseex", "xswitch", "xsendex", "xrecvex"],
        StringComparer.Ordinal);

    /// EdiabasNet's private CloseSgbdFs: runs ENDE and throws what it throws. Dispose calls it
    /// too, but swallows ENDE's errors and clears the abort first (EdiabasNet.cs:3380-3388).
    static readonly MethodInfo CloseSgbdFs = typeof(EdiabasNet).GetMethod("CloseSgbdFs", BindingFlags.NonPublic | BindingFlags.Instance)
        ?? throw new InvalidOperationException("EdiabasNet.CloseSgbdFs not found; the DS2 census needs it (check the EdiabasLib pin)");

    /// EdiabasNet's private `_requestInit`: CloseSgbdFs runs ENDE only when it is false
    /// (EdiabasNet.cs:3966). Set true on an interrupted run, so Dispose closes the files and runs
    /// no job on that instance (ruling P10-R5).
    static readonly FieldInfo RequestInit = typeof(EdiabasNet).GetField("_requestInit", BindingFlags.NonPublic | BindingFlags.Instance)
        ?? throw new InvalidOperationException("EdiabasNet._requestInit not found; the DS2 census needs it (check the EdiabasLib pin)");

    /// For the tests: called with each entry's name before it is read, inside the guard that
    /// turns an exception into a left-out row.
    internal static Action<string> BeforeFile;

    /// runLimit: the clock limit of each run; Timeout.InfiniteTimeSpan for none (the tests: no test
    /// may depend on machine load). maxOpcodes: the opcode limit of each run, always in force.
    /// progress: called before each entry run with its number and the count, counts only.
    /// skip: names already done (a resumed run), not run again. onLine: called as each file is
    /// finished, with its line for the partial file. cancel: stops the census between runs, and
    /// interrupts a run that sleeps (OperationCanceledException; the file in hand is not finished).
    public static Ds2Report Run(string ecuPath, IReadOnlyCollection<string> only = null, TimeSpan? runLimit = null,
        long maxOpcodes = DefaultMaxOpcodes, Action<int, int> progress = null, IReadOnlySet<string> skip = null,
        Action<Ds2PartialLine> onLine = null, CancellationToken cancel = default)
    {
        var limit = new Limits(runLimit ?? DefaultRunLimit, maxOpcodes, cancel);
        var files = new List<Ds2FileRow>();
        var leftOut = new List<Ds2LeftOut>();
        var names = InitEntries.Find(ecuPath)
            .Where(n => only == null || only.Contains(n, StringComparer.OrdinalIgnoreCase)).ToList();
        for (int i = 0; i < names.Count; i++)
        {
            var name = names[i];
            if (skip != null && skip.Contains(name)) continue;
            cancel.ThrowIfCancellationRequested();
            progress?.Invoke(i + 1, names.Count);
            Ds2FileRow row;
            string reason;
            try
            {
                BeforeFile?.Invoke(name);
                reason = OneFile(ecuPath, name, limit, out row);
            }
            catch (OperationCanceledException) { throw; }
            catch (Exception)
            {
                // A listing, run or dispose that throws: the file is left out and the census goes
                // on (P10-R6). The exception's text is not kept: it could name a file.
                (row, reason) = (null, "failed");
            }
            var line = row != null ? new Ds2PartialLine(row, null) : new Ds2PartialLine(null, new Ds2LeftOut(name, reason));
            if (row != null) files.Add(row);
            else leftOut.Add(line.LeftOut);
            onLine?.Invoke(line);
        }
        return Report(files, leftOut, part: only != null);
    }

    /// The report over every row, resumed and new: files and left-out entries in the folder's
    /// order (Utf8Order, as InitEntries), jobs in each file's order; the conflicts computed over
    /// all of them (P10-R6), so two runs on one folder give the same bytes.
    public static Ds2Report Report(IEnumerable<Ds2FileRow> files, IEnumerable<Ds2LeftOut> leftOut, bool part)
    {
        var f = files.OrderBy(x => x.File, InitEntries.Utf8Order.Instance).ToList();
        var l = leftOut.OrderBy(x => x.File, InitEntries.Utf8Order.Instance).ToList();
        return new Ds2Report(f, Conflicts(f), l, PossibleConflicts(f), part);
    }

    static readonly System.Text.Json.JsonSerializerOptions PartialJson = new() { PropertyNamingPolicy = System.Text.Json.JsonNamingPolicy.CamelCase };

    /// A finished file's line for the partial file, without its newline.
    public static string PartialLine(Ds2FileRow row) => System.Text.Json.JsonSerializer.Serialize(new Ds2PartialLine(row, null), PartialJson);

    public static string PartialLine(Ds2PartialLine line) => System.Text.Json.JsonSerializer.Serialize(line, PartialJson);

    /// The partial file's lines: every line ended by a newline; a last line without one (a stop
    /// during its write) is dropped, and `keep` is the length up to it, so its file is run again.
    /// False when a whole line cannot be read: then nothing is to be written over it.
    public static bool ReadPartial(string path, out List<Ds2PartialLine> lines, out long keep)
    {
        lines = [];
        var bytes = System.IO.File.ReadAllBytes(path);
        int end = Array.LastIndexOf(bytes, (byte)'\n');
        keep = end + 1;
        foreach (var text in Encoding.UTF8.GetString(bytes, 0, end + 1).Split('\n', StringSplitOptions.RemoveEmptyEntries))
        {
            try
            {
                var line = System.Text.Json.JsonSerializer.Deserialize<Ds2PartialLine>(text, PartialJson);
                if (line == null || (line.File == null) == (line.LeftOut == null)) return false;
                lines.Add(line);
            }
            catch (System.Text.Json.JsonException) { return false; }
        }
        return true;
    }

    /// The file's row, or null and why it is left out.
    static string OneFile(string ecuPath, string name, Limits limit, out Ds2FileRow row)
    {
        row = null;
        var path = Path.Combine(ecuPath, name);
        // Never opened: a link (wherever it points), a FIFO, a folder, an empty file (P10-F10).
        if (!InitEntries.IsNonEmptyFile(path)) return "not_a_file";
        // EdiabasNet opens the files an SGBD uses when it reads its job list: each must be a
        // regular file too, checked before the engine opens anything.
        var uses = UsedFiles(path);
        if (uses == null) return "unreadable";
        if (uses.Any(u => !InitEntries.IsNonEmptyFile(Path.Combine(ecuPath, u.ToLowerInvariant() + ".prg")))) return "uses_not_a_file";

        var sgbd = Path.GetFileNameWithoutExtension(name);
        var meta = Metadata(ecuPath, sgbd);
        if (meta == null) return "unreadable";

        var probe = Carrier(ecuPath, sgbd, Init, RunPlan[0], limit);
        var initSets = probe.Init.ParameterSets;
        if (initSets.Count == 0) return probe.InitError != null ? "init_failed" : "no_xsetpar";
        if (initSets[0] is not [6, ..]) return "not_ds2";

        var listing = Sections(path);
        bool IsInit(string j) => j.Equals(Init, StringComparison.OrdinalIgnoreCase);
        bool IsExit(string j) => j.Equals(Exit, StringComparison.OrdinalIgnoreCase);

        var jobs = new List<Ds2JobRow>();
        var carriers = new List<Carried>();
        foreach (var job in meta.Jobs.Where(j => !IsInit(j) && !IsExit(j)))
        {
            var runs = RunPlan.Select(p => Carrier(ecuPath, sgbd, job, p, limit)).ToList();
            carriers.AddRange(runs);
            jobs.Add(Row(job, ClassOf(job), runs.Select(r => (r.Plan, r.Job, r.JobError, r.JobStatus)).ToList(), listing, meta, inherited: !meta.Own.Contains(job)));
        }
        // A file with no other job carries its INITIALISIERUNG and ENDE on explicit runs of
        // INITIALISIERUNG, whose own job segment is dropped.
        if (carriers.Count == 0)
            carriers.AddRange(RunPlan.Select(p => Carrier(ecuPath, sgbd, Init, p, limit)));

        var initName = meta.Jobs.FirstOrDefault(IsInit) ?? Init;
        var initRow = Row(initName, "init", carriers.Select(c => (c.Plan, c.Init, c.InitError, (string)null)).ToList(), listing, meta, inherited: !meta.Own.Contains(initName));
        var all = new List<Ds2JobRow> { initRow };
        all.AddRange(jobs);
        var exitName = meta.Jobs.FirstOrDefault(IsExit);
        if (exitName != null)
            all.Add(Row(exitName, "exit", carriers.Select(c => (c.Plan, c.Exit, c.ExitError, (string)null)).ToList(), listing, meta, inherited: !meta.Own.Contains(exitName)));

        row = new Ds2FileRow(name, initSets[0], all.ToArray());
        return null;
    }

    public static string ClassOf(string job) =>
        job == "IDENT" || job == "FS_LESEN" || job.StartsWith("STATUS_", StringComparison.Ordinal) ? "read" : "other";

    // The job list and the declared arguments.

    sealed record Meta(IReadOnlyList<string> Jobs, HashSet<string> Own, IReadOnlyDictionary<string, int> DeclaredArgs);

    /// Every job of the file (its own and those of the files it uses, as `_JOBS ALL` lists them),
    /// which are its own, and how many arguments each declares (`_ARGUMENTS`). Null when the file
    /// cannot be read. Runs no job of the SGBD: virtual jobs only, without INITIALISIERUNG.
    static Meta Metadata(string ecuPath, string sgbd)
    {
        try
        {
            using var ed = EdiabasFactory.Create(ecuPath, new Ds2FakeModule(0, 8), noInitForVJobs: true);
            ed.ResolveSgbdFile(sgbd);
            JobDescriptions.IgnoreCase(ed);
            List<string> JobNames(string arg)
            {
                ed.ArgString = arg;
                ed.ExecuteJob("_JOBS");
                return ed.ResultSets.Skip(1)
                    .Select(s => s.TryGetValue("JOBNAME", out var v) ? v.OpData as string : null)
                    .Where(n => n != null).ToList();
            }
            var all = JobNames("ALL");
            var own = new HashSet<string>(JobNames(""), StringComparer.Ordinal);
            var args = new Dictionary<string, int>(StringComparer.Ordinal);
            foreach (var job in all)
            {
                // A description that cannot be read counts as declaring an argument: the job is
                // then `args`, never `constant`.
                try
                {
                    ed.ArgString = job;
                    ed.ExecuteJob("_ARGUMENTS");
                    args[job] = ed.ResultSets.Skip(1).Count(s => s.ContainsKey("ARG"));
                }
                catch (Exception) { args[job] = 1; }
            }
            ed.ArgString = "";
            return new Meta(all, own, args);
        }
        catch (Exception)
        {
            return null;
        }
    }

    /// The names of the files the SGBD uses (0x7C: a plain count, then names XOR'd, 0x100 each),
    /// as EdiabasNet.ReadAllUses reads them; null when the file is too short for what it says.
    static List<string> UsedFiles(string path)
    {
        try
        {
            var b = System.IO.File.ReadAllBytes(path);
            if (b.Length < 0x80) return null;
            int at = BitConverter.ToInt32(b, 0x7C);
            if (at < 0) return [];
            if (at > b.Length - 4) return null;
            int count = BitConverter.ToInt32(b, at);
            if (count < 0 || count > (b.Length - at - 4) / 0x100) return null;
            var names = new List<string>();
            for (int i = 0; i < count; i++)
            {
                var field = new byte[0x100];
                for (int k = 0; k < 0x100; k++) field[k] = (byte)(b[at + 4 + i * 0x100 + k] ^ 0xF7);
                int end = Array.IndexOf(field, (byte)0);
                names.Add(Encoding.Latin1.GetString(field, 0, end < 0 ? field.Length : end));
            }
            return names;
        }
        catch (IOException) { return null; }
        catch (UnauthorizedAccessException) { return null; }
    }

    // The listing.

    [GeneratedRegex(@"^(\S+)#\r?$", RegexOptions.Multiline)]
    private static partial Regex JobHeader();

    /// BESTDIS's listing of the file split into one section per job (from its `NAME#` line to the
    /// next), each section's mnemonics; null when BESTDIS cannot list the file (P10-F2).
    static Dictionary<string, HashSet<string>> Sections(string path)
    {
        string text;
        try { text = Encoding.GetEncoding(1252).GetString(Listing.Text(path)); }
        catch (Exception) { return null; }
        var sections = new Dictionary<string, HashSet<string>>(StringComparer.Ordinal);
        var heads = JobHeader().Matches(text);
        for (int i = 0; i < heads.Count; i++)
        {
            int from = heads[i].Index + heads[i].Length;
            int to = i + 1 < heads.Count ? heads[i + 1].Index : text.Length;
            var mnemonics = new HashSet<string>(OpcodeCensus.Mnemonics(text[from..to]), StringComparer.Ordinal);
            var job = heads[i].Groups[1].Value;
            if (sections.TryGetValue(job, out var seen)) seen.UnionWith(mnemonics);
            else sections[job] = mnemonics;
        }
        return sections;
    }

    // Runs.

    /// One run on a fresh engine: the segments of INITIALISIERUNG, the job and ENDE, and the
    /// error that ended each (ruling P10-F5).
    /// A run's two limits, the clock (InfiniteTimeSpan: none) and the opcodes, and the census's
    /// stop (Ctrl-C), which interrupts a run as the clock does.
    sealed record Limits(TimeSpan Clock, long Opcodes, CancellationToken Cancel);

    /// Interrupts the thread a run is on when its clock limit is reached (ruling P10-R5): the abort
    /// is asked only between opcodes (EdiabasNet.cs:5825), and `wait`/`waitex` are Thread.Sleep
    /// (EdOperations.cs:3267-3276), which an interrupt ends with ThreadInterruptedException. Armed
    /// for one part of one run at a time; Disarm stops the timer, so no interrupt can be sent after
    /// it, and clears one already sent and not yet taken, so it cannot land in a later run.
    public sealed class Interrupter
    {
        readonly object _gate = new();
        readonly Thread _thread = Thread.CurrentThread;
        Timer _timer;
        bool _armed;

        /// True once the interrupt was sent for the part now armed (or last armed).
        public bool Fired { get; private set; }

        public void Arm(TimeSpan limit, CancellationToken stop = default)
        {
            lock (_gate)
            {
                Fired = false;
                _armed = true;
                if (limit != Timeout.InfiniteTimeSpan) _timer = new Timer(_ => Fire(), null, limit, Timeout.InfiniteTimeSpan);
            }
            // A stop that came before the arm (its own Fire found nothing armed).
            if (stop.IsCancellationRequested) Fire();
        }

        public void Fire()
        {
            lock (_gate)
            {
                if (!_armed || Fired) return;
                Fired = true;
                _thread.Interrupt();
            }
        }

        public void Disarm()
        {
            lock (_gate)
            {
                _armed = false;
                _timer?.Dispose();
                _timer = null;
            }
            // An interrupt sent while the thread was not blocked is pending until it next blocks.
            try { Thread.Sleep(0); } catch (ThreadInterruptedException) { }
        }
    }

    sealed record Carried((byte Filler, int Length) Plan, Ds2Segment Init, string InitError, Ds2Segment Job, string JobError,
        Ds2Segment Exit, string ExitError, string JobStatus);

    static Carried Carrier(string ecuPath, string sgbd, string job, (byte Filler, int Length) plan, Limits limit)
    {
        var fake = new Ds2FakeModule(plan.Filler, plan.Length);
        var clock = new Interrupter();
        using var onStop = limit.Cancel.Register(clock.Fire);
        long opcodes = 0;
        bool aborted = false, interrupted = false;
        string runError = null, exitError = null, jobStatus = null;
        int exitAt;
        EdiabasNet ed = null;
        try
        {
            ed = EdiabasFactory.Create(ecuPath, fake, noInitForVJobs: true);
            // Asked once per opcode: past the opcode limit, or once the clock has fired, the job
            // is aborted (P10-F8). The clock's interrupt ends a sleep the abort cannot (P10-R5).
            ed.AbortJobFunc = () =>
            {
                bool past = ++opcodes > limit.Opcodes || clock.Fired || fake.Capped;
                if (past) aborted = true;
                return past;
            };
            try
            {
                ed.ResolveSgbdFile(sgbd);
                opcodes = 0;
                clock.Arm(limit.Clock, limit.Cancel);
                ed.ExecuteJob(job);
                jobStatus = JobStatusOf(ed); // before ENDE runs a job of its own
            }
            catch (Exception ex) { runError = fake.Capped ? "capped" : ErrorName(ex, ed, aborted || clock.Fired); }
            finally
            {
                interrupted = clock.Fired;
                clock.Disarm();
            }
            exitAt = fake.Segments.Count;
            fake.MarkExit();
            if (interrupted)
            {
                // The instance is not used again (P10-R5): no ENDE on it, and Dispose runs none.
                RequestInit.SetValue(ed, true);
                exitError = "skipped: the run was interrupted";
            }
            else
            {
                aborted = false;
                opcodes = 0;
                clock.Arm(limit.Clock, limit.Cancel);
                try { CloseSgbdFs.Invoke(ed, null); }
                catch (TargetInvocationException tie) { exitError = fake.Capped ? "capped" : ErrorName(tie.InnerException ?? tie, ed, aborted || clock.Fired); }
                finally
                {
                    if (clock.Fired) RequestInit.SetValue(ed, true);
                    clock.Disarm();
                }
            }
        }
        catch (Exception ex)
        {
            clock.Disarm();
            runError ??= ErrorName(ex, ed, aborted);
            exitAt = fake.Segments.Count;
            fake.MarkExit();
            if (ed != null) RequestInit.SetValue(ed, true);
        }
        finally
        {
            try { ed?.Dispose(); } catch (Exception) { /* ENDE already ran above, or must not run */ }
        }

        // A stopped census: the file in hand is not finished (it is run again on --resume).
        limit.Cancel.ThrowIfCancellationRequested();

        // Segment 0 is before any job start; 1 is INITIALISIERUNG's; 2 on, up to the exit mark, the
        // job's; from the mark on, ENDE's (whose own job start opens one more).
        var segs = fake.Segments;
        var init = Merge(segs.Take(Math.Min(2, exitAt)));
        var jobSeg = Merge(segs.Skip(2).Take(Math.Max(0, exitAt - 2)));
        var exit = Merge(segs.Skip(exitAt));
        // An error before the job's own start is INITIALISIERUNG's (or the file's).
        bool jobStarted = exitAt > 2;
        // An error before it is the job's too: the job did not run to its end.
        return new Carried(plan, init, jobStarted ? null : runError, jobSeg, runError, exit, exitError, jobStatus);
    }

    /// The job's JOB_STATUS: the first value that is not OKAY in its result sets, else OKAY if one
    /// has it, else null.
    static string JobStatusOf(EdiabasNet ed)
    {
        var values = (ed.ResultSets ?? []).Skip(1)
            .Select(set => set.TryGetValue("JOB_STATUS", out var v) ? v.OpData?.ToString() ?? "" : null)
            .Where(v => v != null).ToList();
        return values.FirstOrDefault(v => v != "OKAY") ?? values.FirstOrDefault();
    }

    static Ds2Segment Merge(IEnumerable<Ds2Segment> parts)
    {
        var m = new Ds2Segment();
        foreach (var p in parts)
        {
            m.ParameterSets.AddRange(p.ParameterSets);
            m.AnswerLens.AddRange(p.AnswerLens);
            m.Sends.AddRange(p.Sends);
            m.Calls.AddRange(p.Calls);
            m.Reaching.AddRange(p.Reaching);
            m.Frequent |= p.Frequent;
        }
        return m;
    }

    /// "aborted" (either limit, or the clock's interrupt), the EDIABAS error's name, or
    /// "exception: TYPE".
    static string ErrorName(Exception ex, EdiabasNet ed, bool aborted)
    {
        if (aborted) return "aborted";
        for (var e = ex; e != null; e = e.InnerException)
            if (e is EdiabasNet.EdiabasNetException ene)
            {
                var code = ed != null && ed.ErrorCodeLast != EdiabasNet.ErrorCodes.EDIABAS_ERR_NONE ? ed.ErrorCodeLast : ene.ErrorCode;
                return code.ToString();
            }
        return "exception: " + ex.GetBaseException().GetType().Name;
    }

    // A row.

    static Ds2JobRow Row(string job, string cls, List<((byte Filler, int Length) Plan, Ds2Segment Seg, string Error, string JobStatus)> runs,
        Dictionary<string, HashSet<string>> listing, Meta meta, bool inherited)
    {
        HashSet<string> section = null;
        bool listed = !inherited && listing != null && listing.TryGetValue(job, out section);
        var declared = meta.DeclaredArgs.TryGetValue(job, out var n) ? n : 0;
        bool readsArgs = declared > 0 || (listed && section.Overlaps(ArgMnemonics));
        bool usesFrequent = !listed || section.Overlaps(FrequentMnemonics) || runs.Any(r => r.Seg.Frequent);
        var reaches = runs.SelectMany(r => r.Seg.Reaching).Distinct(StringComparer.Ordinal).ToList();
        if (listed) reaches.AddRange(section.Where(ReachMnemonics.Contains).OrderBy(m => m, StringComparer.Ordinal));

        var runRows = runs.Select(r => new Ds2Run(r.Plan.Filler, r.Plan.Length, r.Seg.Sends.ToArray(), r.Seg.Calls.ToArray(), r.Error, r.JobStatus)).ToArray();
        var errors = runs.Select(r => r.Error).Where(e => e != null).Distinct(StringComparer.Ordinal).ToList();
        bool anySent = runs.Any(r => r.Seg.Sends.Count > 0);
        bool differ = runs.Select(r => Signature(r.Seg.Sends)).Distinct(StringComparer.Ordinal).Count() > 1;
        bool notOkay = runs.Any(r => r.JobStatus != null && r.JobStatus != "OKAY");
        string status = StatusOf(readsArgs, reaches.Count > 0, listed, errors.Count > 0, anySent, differ, notOkay);

        var sets = runs.SelectMany(r => r.Seg.ParameterSets).ToList();
        var other = sets.Where(s => s.Length > 0 && s[0] != 6).Select(s => s[0]).Distinct().ToArray();
        var ds2Params = sets.Where(s => s is [6, ..]).DistinctBy(s => string.Join(",", s)).ToArray();
        var first = runs.Count > 0 ? runs[0].Seg : new Ds2Segment();
        return new Ds2JobRow(job, cls, status, first.Sends.ToArray(), first.AnswerLens.ToArray(), usesFrequent, readsArgs, other,
            errors.Count > 0 ? string.Join("; ", errors) : null, ds2Params, reaches.ToArray(), listed, runRows);
    }

    /// The status, in the order the plan sets (rulings P10-F2, F3, F4, F7, R4): only `constant` can
    /// make a job eligible, and each test before it is a doubt that keeps a job from it. notOkay:
    /// a run ended normally with a JOB_STATUS that is not OKAY, so later sends may be unseen.
    public static string StatusOf(bool readsArguments, bool reaches, bool listed, bool anyError, bool anySent, bool runsDiffer,
        bool notOkay = false) =>
        readsArguments ? "args"
        : reaches ? "reaches"
        : !listed ? "unlisted"
        : anyError ? (anySent ? "incomplete" : "error")
        : notOkay ? "not_okay"
        : !anySent ? "no_send"
        : runsDiffer ? "variable"
        : "constant";

    static string Signature(IEnumerable<Ds2Send> sends) =>
        string.Join("|", sends.Select(s => s.Kind + ":" + (s.Concept?.ToString(CultureInfo.InvariantCulture) ?? "-") + ":" + s.Hex));

    /// A send, cut by rule step D2 under concept 6: well formed when LEN >= 4 and either n == LEN
    /// and the XOR of all bytes is zero (the SGBD's own checksum) or n == LEN - 1 (the interface
    /// adds it); the data is bytes 2 to LEN - 2.
    public static Ds2Send MakeSend(string kind, uint? concept, byte[] data)
    {
        var hex = Hex(data);
        if (concept != 6) return new Ds2Send(hex, kind, concept, null, null, false);
        int n = data.Length;
        if (n >= 2)
        {
            int len = data[1];
            byte x = 0;
            foreach (var b in data) x ^= b;
            if (len >= 4 && ((n == len && x == 0) || n == len - 1))
                return new Ds2Send(hex, kind, concept, Hex(data.AsSpan(0, 1)), Hex(data.AsSpan(2, len - 3)), false);
        }
        return new Ds2Send(hex, kind, concept, null, null, true);
    }

    static string Hex(ReadOnlySpan<byte> b)
    {
        var sb = new StringBuilder(b.Length * 3);
        foreach (var x in b)
        {
            if (sb.Length > 0) sb.Append(' ');
            sb.Append(x.ToString("X2", CultureInfo.InvariantCulture));
        }
        return sb.ToString();
    }

    // Conflicts and the tally.

    /// The read side: constant rows of class read, init or exit. The other side: every run of
    /// every job outside the read class that is not such a row: class other, and an init or exit
    /// row that is not constant (spec evidence 3).
    public static IReadOnlyList<Ds2Conflict> Conflicts(IReadOnlyList<Ds2FileRow> files)
    {
        var reads = new Dictionary<(string, string), SortedSet<string>>();
        var others = new Dictionary<(string, string), SortedSet<string>>();
        static void Add(Dictionary<(string, string), SortedSet<string>> d, Ds2Send s, string who)
        {
            if (s.Address == null) return;
            if (!d.TryGetValue((s.Address, s.Data), out var set)) d[(s.Address, s.Data)] = set = new SortedSet<string>(StringComparer.Ordinal);
            set.Add(who);
        }
        foreach (var f in files)
            foreach (var j in f.Jobs)
            {
                var who = f.File + ":" + j.Job;
                if (j.Status == "constant" && j.Class != "other")
                    foreach (var s in j.Sends) Add(reads, s, who);
                if (OnTheOtherSide(j))
                    foreach (var s in j.Runs.SelectMany(r => r.Sends)) Add(others, s, who);
            }
        return reads.Keys.Where(others.ContainsKey)
            .OrderBy(k => k.Item1, StringComparer.Ordinal).ThenBy(k => k.Item2, StringComparer.Ordinal)
            .Select(k => new Ds2Conflict(k.Item1, k.Item2, reads[k].ToArray(), others[k].ToArray()))
            .ToList();
    }

    /// The read side of Conflicts against every send of every run of every job of class other that
    /// is not constant, compared on the address and the first data byte (P10-R3, P10-R8).
    public static IReadOnlyList<Ds2PossibleConflict> PossibleConflicts(IReadOnlyList<Ds2FileRow> files)
    {
        var reads = new Dictionary<(string, string), SortedSet<string>>();
        var writes = new Dictionary<(string, string), SortedSet<string>>();
        static void Add(Dictionary<(string, string), SortedSet<string>> d, Ds2Send s, string who)
        {
            if (s.Address == null || string.IsNullOrEmpty(s.Data)) return;
            var key = (s.Address, s.Data[..2]);
            if (!d.TryGetValue(key, out var set)) d[key] = set = new SortedSet<string>(StringComparer.Ordinal);
            set.Add(who);
        }
        foreach (var f in files)
            foreach (var j in f.Jobs)
            {
                var who = f.File + ":" + j.Job;
                if (j.Status == "constant" && j.Class != "other")
                    foreach (var s in j.Sends) Add(reads, s, who);
                if (j.Class == "other" && j.Status != "constant")
                    foreach (var s in j.Runs.SelectMany(r => r.Sends)) Add(writes, s, who);
            }
        return reads.Keys.Where(writes.ContainsKey)
            .OrderBy(k => k.Item1, StringComparer.Ordinal).ThenBy(k => k.Item2, StringComparer.Ordinal)
            .Select(k => new Ds2PossibleConflict(k.Item1, k.Item2, reads[k].ToArray(), writes[k].ToArray()))
            .ToList();
    }

    /// Outside the read class and not a G3 entry: class other, or a non-constant init or exit.
    static bool OnTheOtherSide(Ds2JobRow j) =>
        j.Class == "other" || (j.Class is "init" or "exit" && j.Status != "constant");

    /// The runs that ended in `error`, each once (final review M7): an INITIALISIERUNG that ends so
    /// ends the job's run too, so the init row's runs count only in a file with no other job (its
    /// carriers are then explicit INITIALISIERUNG runs). ENDE's part, a limit of its own, counts
    /// apart.
    static int Runs(Ds2Report r, string error) =>
        r.Files.Sum(f =>
        {
            bool alone = !f.Jobs.Any(j => j.Class is "read" or "other");
            return f.Jobs.Where(j => alone || j.Class != "init").Sum(j => j.Runs.Count(x => x.Error == error));
        });

    static bool ChecksumFlags(uint[] p) => p.Length >= 10 && ((p[9] & 1) == 0 || (p[9] & 2) != 0);

    /// The counts `census ds2` prints, in order: no file name, job name or telegram (P10-F9).
    public static IReadOnlyList<(string Name, int Count)> Tally(Ds2Report r)
    {
        var jobs = r.Files.SelectMany(f => f.Jobs).ToList();
        var t = new List<(string, int)> { ("files", r.Files.Count) };
        foreach (var g in r.LeftOut.GroupBy(l => l.Reason).OrderBy(g => g.Key, StringComparer.Ordinal))
            t.Add(("left out: " + g.Key, g.Count()));
        t.Add(("jobs", jobs.Count));
        foreach (var g in jobs.GroupBy(j => j.Class + " " + j.Status).OrderBy(g => g.Key, StringComparer.Ordinal))
            t.Add(("jobs " + g.Key, g.Count()));
        t.Add(("jobs unlisted", jobs.Count(j => !j.Listed)));
        t.Add(("jobs with a non-default answer length", jobs.Count(j => j.AnswerLens.Length > 0)));
        t.Add(("jobs with UsesFrequent", jobs.Count(j => j.UsesFrequent)));
        t.Add(("jobs that set another concept", jobs.Count(j => j.OtherConcepts.Length > 0)));
        t.Add(("files whose init job sends", r.Files.Count(f => f.Jobs.Any(j => j.Class == "init" && j.Runs.Any(x => x.Sends.Length > 0)))));
        t.Add(("files whose exit job sends", r.Files.Count(f => f.Jobs.Any(j => j.Class == "exit" && j.Runs.Any(x => x.Sends.Length > 0)))));
        t.Add(("jobs that ended not OKAY", jobs.Count(j => j.Status == "not_okay")));
        t.Add(("runs aborted at the limit", Runs(r, "aborted")));
        t.Add(("runs stopped at the record cap", Runs(r, "capped")));
        t.Add(("read constant telegrams whose data starts with F1",
            jobs.Where(j => j.Class == "read" && j.Status == "constant").Sum(j => j.Sends.Count(s => s.Data != null && s.Data.StartsWith("F1", StringComparison.Ordinal)))));
        t.Add(("files that set par[9] with bit 0 clear or bit 1 set", r.Files.Count(f => ChecksumFlags(f.Params))));
        t.Add(("jobs that set par[9] with bit 0 clear or bit 1 set", jobs.Count(j => j.Class != "init" && j.Ds2Params.Any(ChecksumFlags))));
        // G1 to G3 (final review I5), named by what the jobs are, not by their names.
        static bool IsIdent(Ds2JobRow j) => j.Class == "read" && j.Job == "IDENT";
        static bool IsFaultMemory(Ds2JobRow j) => j.Class == "read" && j.Job == "FS_LESEN";
        var idOrFm = jobs.Where(j => IsIdent(j) || IsFaultMemory(j)).ToList();
        t.Add(("listed jobs that use frequent mode", jobs.Count(j => j.Listed && j.UsesFrequent)));
        t.Add(("unlisted jobs (frequent mode unknown)", jobs.Count(j => !j.Listed)));
        t.Add(("identification or fault-memory jobs that use frequent mode, listed", idOrFm.Count(j => j.Listed && j.UsesFrequent)));
        t.Add(("identification or fault-memory jobs, unlisted (frequent mode unknown)", idOrFm.Count(j => !j.Listed)));
        t.Add(("files with an identification job", r.Files.Count(f => f.Jobs.Any(IsIdent))));
        t.Add(("files whose identification job is not constant", r.Files.Count(f => f.Jobs.Any(j => IsIdent(j) && j.Status != "constant"))));
        foreach (var g in jobs.Where(IsIdent).GroupBy(j => j.Status).OrderBy(g => g.Key, StringComparer.Ordinal))
            t.Add(("identification jobs " + g.Key, g.Count()));
        foreach (var g in jobs.Where(IsFaultMemory).GroupBy(j => j.Status).OrderBy(g => g.Key, StringComparer.Ordinal))
            t.Add(("fault-memory jobs " + g.Key, g.Count()));
        t.Add(("files whose init or exit job sends and is not constant", r.Files.Count(f =>
            f.Jobs.Any(j => j.Class is "init" or "exit" && j.Status != "constant" && j.Runs.Any(x => x.Sends.Length > 0)))));
        // A run over part of the folder: its conflicts are among the files run only (P10-R6).
        var among = r.Part ? ", among the files run only (--only)" : "";
        t.Add(("conflicts" + among, r.Conflicts.Count));
        t.Add(("possible conflicts with an other job that is not constant" + among, r.PossibleConflicts.Count));
        return t;
    }
}
