// The job list, job strings, the JSONL record and the comparator of the M1 coverage comparison.
// It was shared by the Mac runner (reference/harness/coverage) and the VM runner (dev/coverage-vm, removed after
// release 0.15.0), so it depends on nothing but the BCL.

using System.Globalization;
using System.Text;
using System.Text.Encodings.Web;
using System.Text.Json;
using System.Text.Json.Serialization;

namespace Coverage;

/// One job string as upstream's EdiabasTest and EdiabasCall read it (EdiabasTest/Program.cs:214-251):
/// <c>job#args#results#stdargs#sgbd</c>; an argument starting with <c>|</c> is hex binary.
public sealed record JobSpec(string Job, string? Args, byte[]? ArgsBinary, string Results, string? StdArgs, byte[]? StdArgsBinary, string? Sgbd);

public static class JobString
{
    public static JobSpec Parse(string s)
    {
        var parts = s.Split('#');
        if (parts[0].Length == 0)
        {
            throw new FormatException($"empty job name in \"{s}\"");
        }

        string? args = null, stdArgs = null, sgbd = null;
        byte[]? argsBin = null, stdBin = null;
        var results = "";
        if (parts.Length >= 2) Arg(parts[1], out args, out argsBin);
        if (parts.Length >= 3) results = parts[2];
        if (parts.Length >= 4) Arg(parts[3], out stdArgs, out stdBin);
        if (parts.Length >= 5) sgbd = Path.GetFileNameWithoutExtension(parts[4]);
        return new JobSpec(parts[0], args, argsBin, results, stdArgs, stdBin, sgbd);
    }

    static void Arg(string text, out string? s, out byte[]? bin)
    {
        if (text.Length > 0 && text[0] == '|')
        {
            s = null;
            bin = Convert.FromHexString(text[1..]);
        }
        else
        {
            s = text;
            bin = null;
        }
    }
}

/// Only upstream's own test SGBDs, never the BMW-derived files beside them.
public static class Sgbds
{
    public static readonly string[] Allowed = ["cmd_test1", "cmd_test2", "base1", "base2", "cmd_ident"];

    public static bool IsAllowed(string name)
    {
        if (name.IndexOfAny(['/', '\\']) >= 0)
        {
            return false;
        }

        var ext = Path.GetExtension(name);
        var bare = ext.Equals(".prg", StringComparison.OrdinalIgnoreCase) || ext.Equals(".grp", StringComparison.OrdinalIgnoreCase)
            ? Path.GetFileNameWithoutExtension(name)
            : name;
        return Allowed.Contains(bare, StringComparer.OrdinalIgnoreCase);
    }

    /// Throws when a run would load anything else.
    public static void Check(CoverageRun run)
    {
        if (!IsAllowed(run.Sgbd))
        {
            throw new InvalidOperationException($"{run.Run}: {run.Sgbd} is not one of upstream's test SGBDs ({string.Join(", ", Allowed)})");
        }

        foreach (var j in run.Jobs)
        {
            var sgbd = JobString.Parse(j).Sgbd;
            if (sgbd != null && !IsAllowed(sgbd))
            {
                throw new InvalidOperationException($"{run.Run}: {j} names {sgbd}, which is not one of upstream's test SGBDs");
            }
        }
    }
}

/// Volatile: results whose value depends on the clock or the machine, written as
/// <see cref="Stable.VolatileMark"/>; the run's note says why. Trace false: the run is executed
/// and recorded, but `coverage run --trace` does not trace it, so it is in no steps file (a run
/// whose steps would hold the clock).
public sealed record CoverageRun(
    string Run,
    string Sgbd,
    List<string> Jobs,
    List<string>? Formats = null,
    Dictionary<string, string>? Config = null,
    string? Note = null,
    List<string>? Volatile = null,
    bool Trace = true);

/// What makes a run's output the same on every machine and at every time.
public static class Stable
{
    public const string VolatileMark = "<volatile>";

    /// value with every occurrence of ecuPath, with or without a trailing separator, as "<ECU>".
    public static string Text(string value, string ecuPath)
    {
        var bare = ecuPath.TrimEnd('/', '\\');
        return bare.Length == 0 ? value : value.Replace(bare, "<ECU>", StringComparison.Ordinal);
    }
}

/// The verdict on a strict replay once its run is over.
public static class StrictReplay
{
    /// null when the replay went as recorded, else the message for exit code 3. opens is how many
    /// times the recording was opened (KlineTransport.ReplayOpens); firstUnused, FirstUnused's
    /// answer for the events left over.
    public static string? Problem(string run, bool wasOpened, string? mismatch, int remaining, int opens = 1, string? firstUnused = null)
    {
        if (!wasOpened)
        {
            return $"{run}: the strict replay was never opened: no job connected, or libkline refused the recording. "
                   + "If the recording's receives have no \"want\" (it was made before 2026-12-04), a strict replay refuses it: "
                   + "re-record it through a replay (coverage run --replay OLD --record DIR) and use the recording that writes.";
        }

        if (mismatch != null)
        {
            return $"{run}: the strict replay did not go as recorded: {mismatch}";
        }

        if (opens > 1)
        {
            return $"{run}: the strict replay opened the recording {opens} times: a strict replay is one session, and each open "
                   + "starts the recording again from its first event, so every session after the first was compared with the first one's events. "
                   + "A recording that holds several sessions (several \"open\" events) must be split into one file per session first.";
        }

        if (remaining > 0)
        {
            var first = firstUnused == null ? "" : $", the first unused is {firstUnused}";
            return $"{run}: the strict replay has {remaining} {(remaining == 1 ? "event" : "events")} left over{first}: the engine stopped before the recording did";
        }

        return null;
    }

    static readonly HashSet<string> Ops = ["open", "line", "dtr", "rts", "break", "concept", "interbyte", "send", "recv", "purge", "refused", "close", "dsr", "sendfail"];

    /// The first event a strict replay left unused, as "event 7 (send)", numbered as libkline
    /// numbers a mismatch (kline/README.md, replay rules 4 and 6): the event's 1-based position
    /// among the file's events, where a line is trimmed of spaces, tabs and \r and a blank line is
    /// no event. remaining is the replay's ReplayRemaining, which counts the events after the
    /// cursor other than open, close, refused and sendfail (format 3: written, reason); so the
    /// first unused is the remaining-th such event from the end. Null when nothing is left, when
    /// the text holds fewer such events, or when a line is not an event with a known op (libkline
    /// refuses that recording whole).
    public static string? FirstUnused(string recordingText, int remaining)
    {
        if (remaining <= 0) return null;
        var counted = new List<(int Index, string Op)>();
        var index = 0;
        foreach (var raw in recordingText.Split('\n'))
        {
            var line = raw.Trim(' ', '\r', '\t');
            if (line.Length == 0) continue;
            index++;
            string? op;
            try
            {
                using var doc = JsonDocument.Parse(line);
                if (doc.RootElement.ValueKind != JsonValueKind.Object
                    || !doc.RootElement.TryGetProperty("op", out var o)
                    || o.ValueKind != JsonValueKind.String) return null;
                op = o.GetString();
            }
            catch (JsonException)
            {
                return null;
            }

            if (op == null || !Ops.Contains(op)) return null;
            if (op is not ("open" or "close" or "refused" or "sendfail")) counted.Add((index, op));
        }

        if (remaining > counted.Count) return null;
        var (i, first) = counted[counted.Count - remaining];
        return $"event {i} ({first})";
    }
}

public static class JobList
{
    sealed record Doc(List<CoverageRun>? Runs);

    static readonly JsonSerializerOptions Options = new() { PropertyNamingPolicy = JsonNamingPolicy.CamelCase };

    /// reference/harness/coverage/jobs.json, found by walking up from the binary.
    public static string DefaultPath()
    {
        for (var dir = new DirectoryInfo(AppContext.BaseDirectory); dir != null; dir = dir.Parent)
        {
            var p = Path.Combine(dir.FullName, "reference", "harness", "coverage", "jobs.json");
            if (File.Exists(p)) return p;
        }

        throw new FileNotFoundException("reference/harness/coverage/jobs.json not found above " + AppContext.BaseDirectory);
    }

    /// checkSgbds: refuse any SGBD but upstream's test SGBDs (on for upstream's Ecu folder).
    public static IReadOnlyList<CoverageRun> Load(string path, bool checkSgbds = true)
    {
        var doc = JsonSerializer.Deserialize<Doc>(File.ReadAllText(path), Options)
                  ?? throw new InvalidOperationException($"{path}: not a job list");
        var runs = doc.Runs ?? throw new InvalidOperationException($"{path}: no \"runs\"");
        if (checkSgbds)
        {
            foreach (var r in runs)
            {
                Sgbds.Check(r);
            }
        }

        return runs;
    }
}

public sealed record ErrorInfo(int Code, string Text);

/// One result. Type is the API format name (char, byte, integer, word, long, dword, real, text,
/// binary); Value a JSON number, string, or upper-case hex for binary; Formatted maps each
/// format asked for this result to its text (null when formatting failed).
public sealed record ResultValue(string Name, string Type, JsonElement Value, Dictionary<string, string?> Formatted);

/// One job of one run. Index is the job's position in its run (job strings repeat).
public sealed record JobRecord(string Run, int Index, string Sgbd, string Job, bool Ok, ErrorInfo? Error, List<List<ResultValue>> Sets);

public static class Jsonl
{
    /// The records' serializer settings; `census concepts --rows` writes its rows with them too.
    internal static readonly JsonSerializerOptions Options = new()
    {
        PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
        DefaultIgnoreCondition = JsonIgnoreCondition.Never,
        WriteIndented = false,
        // "<ECU>" and "<volatile>" as written, not \u003C...\u003E: the files are read by people and grep.
        Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping,
    };

    public static string Write(JobRecord r) => JsonSerializer.Serialize(r, Options);

    public static JobRecord Read(string line) =>
        JsonSerializer.Deserialize<JobRecord>(line, Options) ?? throw new FormatException("not a coverage record");

    public static IEnumerable<JobRecord> ReadFile(string path) =>
        File.ReadLines(path).Where(l => l.Trim().Length > 0).Select(Read);

    /// The formats a run asks for, by result name (upper-case): "ERGB=6.4W" gives ERGB → 6.4W.
    public static Dictionary<string, List<string>> FormatsByName(IEnumerable<string>? formats)
    {
        var map = new Dictionary<string, List<string>>(StringComparer.OrdinalIgnoreCase);
        foreach (var f in formats ?? [])
        {
            var eq = f.IndexOf('=');
            if (eq <= 0) continue;
            var name = f[..eq];
            if (!map.TryGetValue(name, out var list)) map[name] = list = [];
            list.Add(f[(eq + 1)..]);
        }

        return map;
    }
}

public sealed record ComparisonReport(int Matched, int Total, List<string> Differences);

/// Compares two sides' records job by job (run and index): ok, error code, and every set's
/// results by name (order inside a set and the case of names ignored): type, value and each
/// formatted text. A real is compared as a number (1E+20 equals 1e20); a non-finite real, written
/// as text, as text. Exact also compares the error text (EDIABAS and EdiabasLib word it
/// differently) and each set's names in order and as spelled.
public static class Comparison
{
    public static ComparisonReport Run(IEnumerable<JobRecord> a, IEnumerable<JobRecord> b, string labelA = "vm", string labelB = "mac", bool exact = false)
    {
        var x = a.ToDictionary(Key);
        var y = b.ToDictionary(Key);
        var keys = x.Keys.Union(y.Keys).OrderBy(k => k, StringComparer.Ordinal).ToList();
        var diffs = new List<string>();
        var matched = 0;
        foreach (var key in keys)
        {
            if (!x.TryGetValue(key, out var rx))
            {
                diffs.Add($"{key}: missing on the {labelA} side");
                continue;
            }

            if (!y.TryGetValue(key, out var ry))
            {
                diffs.Add($"{key}: missing on the {labelB} side");
                continue;
            }

            var d = Diff(rx, ry, labelA, labelB, exact);
            if (d.Count == 0) matched++;
            diffs.AddRange(d.Select(s => $"{key} {rx.Job}: {s}"));
        }

        return new ComparisonReport(matched, keys.Count, diffs);
    }

    static string Key(JobRecord r) => $"{r.Run}#{r.Index.ToString(CultureInfo.InvariantCulture)}";

    static List<string> Diff(JobRecord x, JobRecord y, string la, string lb, bool exact)
    {
        var d = new List<string>();
        if (x.Ok != y.Ok) d.Add($"ok {la}={x.Ok} {lb}={y.Ok}");
        if ((x.Error?.Code) != (y.Error?.Code)) d.Add($"error {la}={Show(x.Error)} {lb}={Show(y.Error)}");
        else if (exact && x.Error?.Text != y.Error?.Text) d.Add($"error text {la}={Quote(x.Error?.Text)} {lb}={Quote(y.Error?.Text)}");
        if (x.Sets.Count != y.Sets.Count) d.Add($"sets {la}={x.Sets.Count} {lb}={y.Sets.Count}");
        for (var s = 0; s < Math.Min(x.Sets.Count, y.Sets.Count); s++)
        {
            if (exact)
            {
                var nx = x.Sets[s].Select(v => v.Name).ToList();
                var ny = y.Sets[s].Select(v => v.Name).ToList();
                if (!nx.SequenceEqual(ny, StringComparer.Ordinal)) d.Add($"set {s} names {la}=[{string.Join(", ", nx)}] {lb}=[{string.Join(", ", ny)}]");
            }

            var sx = x.Sets[s].ToDictionary(v => v.Name, StringComparer.OrdinalIgnoreCase);
            var sy = y.Sets[s].ToDictionary(v => v.Name, StringComparer.OrdinalIgnoreCase);
            foreach (var name in sx.Keys.Union(sy.Keys, StringComparer.OrdinalIgnoreCase).OrderBy(n => n, StringComparer.Ordinal))
            {
                if (!sx.TryGetValue(name, out var vx)) { d.Add($"set {s} {name}: only on the {lb} side"); continue; }
                if (!sy.TryGetValue(name, out var vy)) { d.Add($"set {s} {name}: only on the {la} side"); continue; }
                if (vx.Type != vy.Type) d.Add($"set {s} {name}: type {la}={vx.Type} {lb}={vy.Type}");
                if (!SameValue(vx, vy)) d.Add($"set {s} {name}: value {la}={vx.Value.GetRawText()} {lb}={vy.Value.GetRawText()}");
                foreach (var f in vx.Formatted.Keys.Union(vy.Formatted.Keys).OrderBy(k => k, StringComparer.Ordinal))
                {
                    vx.Formatted.TryGetValue(f, out var fx);
                    vy.Formatted.TryGetValue(f, out var fy);
                    if (fx != fy) d.Add($"set {s} {name} format {f}: {la}={Quote(fx)} {lb}={Quote(fy)}");
                }
            }
        }

        return d;
    }

    /// Reals as doubles, strings as their text (however escaped), anything else as written.
    static bool SameValue(ResultValue x, ResultValue y)
    {
        var (a, b) = (x.Value, y.Value);
        if (x.Type == "real" && y.Type == "real" && a.ValueKind == JsonValueKind.Number && b.ValueKind == JsonValueKind.Number
            && a.TryGetDouble(out var da) && b.TryGetDouble(out var db))
        {
            return da.Equals(db);
        }

        if (a.ValueKind == JsonValueKind.String && b.ValueKind == JsonValueKind.String)
        {
            return string.Equals(a.GetString(), b.GetString(), StringComparison.Ordinal);
        }

        return a.GetRawText() == b.GetRawText();
    }

    static string Show(ErrorInfo? e) => e == null ? "none" : $"{e.Code} ({e.Text})";

    static string Quote(string? s) => s == null ? "null" : "'" + s + "'";
}

/// Hex for binary values, as the VM agent writes them.
public static class Hex
{
    public static string Of(byte[] b) => Convert.ToHexString(b);

    public static byte[] Win1252(string s)
    {
        Encoding.RegisterProvider(CodePagesEncodingProvider.Instance);
        return Encoding.GetEncoding(1252).GetBytes(s);
    }
}
