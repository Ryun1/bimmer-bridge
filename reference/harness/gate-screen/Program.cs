using System.Text;
using System.Text.Json;
using System.Text.Json.Serialization;
using Coverage;
using EdiabasAgent.Core;
using EdiabasLib;
using EdiabasLib.Native;

namespace GateScreen;

/// <summary>
/// <code>
/// gate-screen --ecu ~/ediabas-ecu/Ecu --out ~/m2/gate-screen.json [--rows FILE] [--refused tools/sessions/gate-refused.json] [--with-args SGBD:JOB]... SGBD...
/// </code>
/// M2 task 7b. For each SGBD: every job the policy allows (by name) that takes no argument is
/// run through EdiabasLib and KlineInterface on an empty libkline replay, so nothing reaches a
/// device. The first telegram the job sends meets libkline's frame gate: refused, or let
/// through (the empty replay then fails the job), or nothing was sent. EdiabasNet runs the
/// SGBD's INITIALISIERUNG before the first job; when that sends, every job's first telegram is
/// INITIALISIERUNG's and the SGBD is reported as not screened past it. A group name is
/// screened by its identification only. Output: a JSON report, and optionally the refused
/// (ECU, job) pairs for tools/sessions/gate-refused.json. Names and service bytes only, no SGBD content.
///
/// <c>--rows FILE</c> (plan 4, task 10): one JSON line per probe, the format `ediabasd-run
/// gate-screen` writes for the Zig engine, so the two can be compared with diff. The first line
/// is <c>{"policyVersion":N}</c>; then a row per probe, sorted by the SGBD's UTF-8 bytes, then the
/// job's: <c>{"sgbd","job","outcome","frame","service","refusal","error"}</c>. A group's (or an
/// unreadable SGBD's) identification is job <c>&lt;ident&gt;</c>, an INITIALISIERUNG probe
/// <c>&lt;init&gt;</c>. <c>refusal</c> is the gate's reason for a refused probe; <c>error</c> is
/// null when the job ran without an exception, else ErrorCodeLast's name when one is set, else the
/// EDIABAS exception's code name, else "failed": never an exception's text.
/// </summary>
public static class Program
{
    /// <param name="ErrorName">The row's error (see --rows); not in the report.</param>
    /// <param name="Refusal">The gate's reason when refused; not in the report.</param>
    sealed record Probe(
        string Outcome,
        string? Frame,
        string? Error,
        [property: JsonIgnore] string? ErrorName = null,
        [property: JsonIgnore] string? Refusal = null);

    sealed record JobRow(
        string Job,
        string Outcome,
        string? Frame,
        string? Service,
        [property: JsonIgnore] string? ErrorName = null,
        [property: JsonIgnore] string? Refusal = null);

    sealed record SgbdReport(
        string Sgbd,
        int Jobs,
        int Allowed,
        int WithArguments,
        Probe? Init,
        bool InitSends,
        string? Error,
        List<JobRow> Screened);

    public static int Main(string[] args)
    {
        string? ecu = null, outPath = null, refusedPath = null, rowsPath = null;
        var sgbds = new List<string>();
        var extra = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        for (var i = 0; i < args.Length; i++)
        {
            switch (args[i])
            {
                case "--ecu": ecu = Expand(args[++i]); break;
                case "--out": outPath = Expand(args[++i]); break;
                case "--refused": refusedPath = args[++i]; break;
                case "--rows": rowsPath = Expand(args[++i]); break;
                case "--with-args": extra.Add(args[++i]); break;
                default: sgbds.Add(args[i]); break;
            }
        }

        if (ecu == null || outPath == null || sgbds.Count == 0)
        {
            Console.Error.WriteLine("usage: gate-screen --ecu DIR --out FILE.json [--rows FILE] [--refused FILE.json] [--with-args SGBD:JOB]... SGBD...");
            return 2;
        }

        // As ediabasd-run gate-screen and coverage run (R-outreal, P4-R15): no output in the Ecu
        // folder, by the real path each has or will have (links resolved, ASCII case folded),
        // checked before anything is written. A mistyped path there would truncate an SGBD.
        var ecuReal = RealPaths.Of(ecu) ?? ecu;
        foreach (var (flag, path) in new[] { ("--out", outPath), ("--rows", rowsPath), ("--refused", refusedPath) })
        {
            if (path != null && RealPaths.IsInside(ecuReal, RealPaths.WouldBe(path)))
            {
                Console.Error.WriteLine($"gate-screen: {flag} must be outside the Ecu folder it reads: {RealPaths.WouldBe(path)}");
                return 2;
            }
        }

        var empty = Path.Combine(Path.GetTempPath(), $"gate-screen-empty-{Environment.ProcessId}.jsonl");
        File.WriteAllText(empty, "");
        try
        {
            var policy = JobPolicy.Embedded;
            var reports = sgbds.Select(s => Screen(ecu, s, policy, empty, extra)).ToList();
            var json = new JsonSerializerOptions { WriteIndented = true, PropertyNamingPolicy = JsonNamingPolicy.CamelCase };
            File.WriteAllText(outPath, JsonSerializer.Serialize(new { ecuPath = ecu, policyVersion = policy.Version, sgbds = reports }, json));
            foreach (var r in reports)
            {
                var refused = r.Screened.Count(j => j.Outcome == "refused");
                Console.WriteLine($"{r.Sgbd}: {r.Jobs} jobs, {r.Allowed} allowed, {r.WithArguments} with arguments, {r.Screened.Count} run, {refused} refused" +
                    (r.Error != null ? $"; {r.Error}" : r.InitSends ? $"; INITIALISIERUNG sends first ({r.Init?.Outcome})" : ""));
            }

            if (rowsPath != null)
            {
                File.WriteAllText(rowsPath, Rows(policy.Version ?? 0, reports), new UTF8Encoding(false));
            }

            if (refusedPath != null)
            {
                var refused = reports
                    .Where(r => !r.InitSends)
                    .SelectMany(r => r.Screened.Where(j => j.Outcome == "refused").Select(j => new { ecu = r.Sgbd, job = j.Job, service = j.Service }))
                    .ToList();
                var unscreened = reports
                    .Where(r => r.InitSends || r.Error != null)
                    .Select(r => new { ecu = r.Sgbd, reason = r.Error ?? $"INITIALISIERUNG sends first (gate: {r.Init?.Outcome}, frame {r.Init?.Frame})" })
                    .ToList();
                File.WriteAllText(refusedPath, JsonSerializer.Serialize(new { policyVersion = policy.Version, refused, unscreened }, json) + "\n");
            }

            return 0;
        }
        finally
        {
            File.Delete(empty);
        }
    }

    /// The --rows text: the policy's version, then one line per probe, sorted.
    static string Rows(int policyVersion, List<SgbdReport> reports)
    {
        var rows = new List<(string Sgbd, string Job, string Outcome, string? Frame, string? Service, string? Refusal, string? Error)>();
        foreach (var r in reports)
        {
            if (r.Error != null)
            {
                rows.Add((r.Sgbd, "<ident>", r.Init!.Outcome, r.Init.Frame, ServiceOf(r.Init.Frame), r.Init.Refusal, r.Init.ErrorName));
                continue;
            }

            if (r.Init != null) rows.Add((r.Sgbd, "<init>", r.Init.Outcome, r.Init.Frame, ServiceOf(r.Init.Frame), r.Init.Refusal, r.Init.ErrorName));
            rows.AddRange(r.Screened.Select(j => (r.Sgbd, j.Job, j.Outcome, j.Frame, j.Service, j.Refusal, j.ErrorName)));
        }

        var text = new StringBuilder();
        text.Append("{\"policyVersion\":").Append(policyVersion).Append("}\n");
        foreach (var row in rows.OrderBy(x => x.Sgbd, Utf8Order.Instance).ThenBy(x => x.Job, Utf8Order.Instance))
        {
            text.Append("{\"sgbd\":").Append(JsonString(row.Sgbd))
                .Append(",\"job\":").Append(JsonString(row.Job))
                .Append(",\"outcome\":").Append(JsonString(row.Outcome))
                .Append(",\"frame\":").Append(JsonString(row.Frame))
                .Append(",\"service\":").Append(JsonString(row.Service))
                .Append(",\"refusal\":").Append(JsonString(row.Refusal))
                .Append(",\"error\":").Append(JsonString(row.Error))
                .Append("}\n");
        }

        return text.ToString();
    }

    /// A JSON string as ediabasd-run's gate-screen writes it: " and \ escaped, a control
    /// character as \uXXXX (upper-case hex), every other character as it is. Null as null.
    static string JsonString(string? s)
    {
        if (s == null) return "null";
        var b = new StringBuilder("\"");
        foreach (var c in s)
        {
            if (c == '"') b.Append("\\\"");
            else if (c == '\\') b.Append("\\\\");
            else if (c < 0x20) b.Append("\\u").Append(((int)c).ToString("X4"));
            else b.Append(c);
        }

        return b.Append('"').ToString();
    }

    /// Strings ordered by their UTF-8 bytes.
    sealed class Utf8Order : IComparer<string>
    {
        public static readonly Utf8Order Instance = new();

        public int Compare(string? x, string? y) =>
            ((ReadOnlySpan<byte>)Encoding.UTF8.GetBytes(x ?? "")).SequenceCompareTo(Encoding.UTF8.GetBytes(y ?? ""));
    }

    static string Expand(string p) => p.StartsWith("~/", StringComparison.Ordinal)
        ? Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), p[2..])
        : p;

    /// <param name="extra">SGBD:JOB pairs to run with no arguments even though they declare some
    /// (optional arguments, as the E60 functional jobs have).</param>
    static SgbdReport Screen(string ecuPath, string sgbd, JobPolicy policy, string empty, ISet<string> extra)
    {
        List<string> jobs;
        try
        {
            jobs = VirtualList(ecuPath, sgbd, "_JOBS", null, "JOBNAME", empty);
        }
        catch (Exception ex)
        {
            // A group file's _JOBS needs its variant, which needs the module: screen its identification.
            var ident = Run(ecuPath, sgbd, null, empty);
            return new SgbdReport(sgbd, 0, 0, 0, ident, ident.Outcome != "nothing_sent", $"group or unreadable: _JOBS failed ({Short(ex)}); its identification telegram: {ident.Outcome}", []);
        }

        var hasInit = jobs.Any(j => j.Equals("INITIALISIERUNG", StringComparison.OrdinalIgnoreCase));
        var init = hasInit ? Run(ecuPath, sgbd, "INITIALISIERUNG", empty) : null;
        var initSends = init != null && init.Outcome != "nothing_sent";
        int allowed = 0, withArgs = 0;
        var rows = new List<JobRow>();
        foreach (var job in jobs)
        {
            if (job.StartsWith('_') || job.Equals("INITIALISIERUNG", StringComparison.OrdinalIgnoreCase)) continue;
            if (!policy.Evaluate(sgbd, job).Allowed) continue;
            allowed++;
            List<string> argNames;
            try
            {
                argNames = VirtualList(ecuPath, sgbd, "_ARGUMENTS", job, "ARG", empty);
            }
            catch
            {
                argNames = ["(unknown)"];
            }

            if (argNames.Count > 0 && !extra.Contains($"{sgbd}:{job}"))
            {
                withArgs++;
                continue;
            }

            if (initSends) continue;
            var p = Run(ecuPath, sgbd, job, empty);
            rows.Add(new JobRow(job, p.Outcome, p.Frame, ServiceOf(p.Frame), p.ErrorName, p.Refusal));
        }

        return new SgbdReport(sgbd, jobs.Count(j => !j.StartsWith('_')), allowed, withArgs, init, initSends, null, rows);
    }

    /// A virtual job's result column, one value per set (set 0 is the system set).
    static List<string> VirtualList(string ecuPath, string sgbd, string vjob, string? arg, string column, string empty)
    {
        using var t = new Capture(empty);
        using var ed = EdiabasFactory.Create(ecuPath, t.Iface, noInitForVJobs: true);
        EdiabasFactory.Activate(ed);
        ed.ArgBinary = null;
        ed.ArgBinaryStd = null;
        if (arg != null) ed.ArgString = arg;
        ed.ResolveSgbdFile(sgbd);
        ed.ExecuteJob(vjob);
        if (t.FirstFrame != null) throw new InvalidOperationException($"{vjob} sent a telegram");
        return ed.ResultSets.Skip(1)
            .Select(set => set.TryGetValue(column, out var rd) ? rd.OpData as string : null)
            .Where(v => !string.IsNullOrEmpty(v))
            .Select(v => v!)
            .ToList();
    }

    /// One job (or, with job null, only the SGBD's resolution) on a fresh instance.
    static Probe Run(string ecuPath, string sgbd, string? job, string empty)
    {
        var t = new Capture(empty);
        string? error = null, errorName = null;
        using (var ed = EdiabasFactory.Create(ecuPath, t.Iface, noInitForVJobs: true))
        {
            try
            {
                EdiabasFactory.Activate(ed);
                ed.ArgBinary = null;
                ed.ArgBinaryStd = null;
                ed.ResolveSgbdFile(sgbd);
                if (job != null) ed.ExecuteJob(job);
            }
            catch (Exception ex)
            {
                error = Short(ex);
                errorName = ed.ErrorCodeLast != EdiabasNet.ErrorCodes.EDIABAS_ERR_NONE
                    ? ed.ErrorCodeLast.ToString()
                    : ex is EdiabasNet.EdiabasNetException ene ? ene.ErrorCode.ToString() : "failed";
            }

            var reason = t.Iface.Transport.LastReason;
            var outcome = reason == KlineReason.GateRefused ? "refused"
                : t.FirstFrame != null ? "let_through"
                : "nothing_sent";
            var refusal = outcome == "refused" ? t.Iface.Transport.Refusal?.Reason : null;
            return new Probe(outcome, t.FirstFrame == null ? null : Convert.ToHexString(t.FirstFrame), error, errorName, refusal);
        }
    }

    /// The service byte of a KWP2000-style frame (format byte, target, source, [length], service).
    static string? ServiceOf(string? frameHex)
    {
        if (frameHex == null) return null;
        var b = Convert.FromHexString(frameHex);
        if (b.Length < 4 || (b[0] & 0x80) == 0) return null;
        var i = (b[0] & 0x3F) == 0 ? 4 : 3;
        return i < b.Length ? b[i].ToString("X2") : null;
    }

    static string Short(Exception ex) => ex.Message.Split('\n')[0];

    /// KlineInterface on an empty replay, keeping the first telegram EdiabasLib hands to libkline.
    sealed class Capture : IDisposable
    {
        public Capture(string empty)
        {
            Iface = new KlineInterface(KlineTransport.Replay(empty)) { ComPort = "replay" };
            var send = Iface.InterfaceSendDataFunc;
            Iface.InterfaceSendDataFunc = (data, length, setDtr, corr) =>
            {
                FirstFrame ??= data.Take(length).ToArray();
                return send(data, length, setDtr, corr);
            };
        }

        public KlineInterface Iface { get; }

        public byte[]? FirstFrame { get; private set; }

        // The interface is disposed with its EdiabasNet; this only closes the transport.
        public void Dispose() => Iface.Transport.Dispose();
    }
}
