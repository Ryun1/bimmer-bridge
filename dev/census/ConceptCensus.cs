using System.Runtime.InteropServices;
using System.Text;
using Coverage;
using EdiabasLib;
using EdiabasLib.Native;

namespace Census;

/// One row per SGBD. Status is "ok" (INITIALISIERUNG set communication parameters),
/// "no_xsetpar" (it ran, or stopped at the interface, without setting any), "job_error" (an
/// EDIABAS error ended it before it set any, so its concept is unknown) or "error" (the file
/// could not be resolved or parsed).
public sealed record CensusRow(string File, string Status, uint? Concept, uint? Baud, uint[] Params, string[] Calls, string Error);

/// One line of `census concepts --rows`, the row format both engines write (the Zig engine's
/// `ediabasd-run init-census`): no .NET exception text. Status is the census's (CensusRow);
/// Concept the first parameter of the last xsetpar (null when none), Params that whole array
/// ([] when none), Calls the capture interface's calls (the ENDE run as the engine is disposed
/// included); Error null, the EDIABAS error's name (ErrorCodes.ToString(): ErrorCodeLast when one
/// is set, else the raised one's), "stopped: MEMBER" when the capture interface stopped the job at
/// MEMBER (CaptureStopException anywhere in the exception's chain), or "failed" (any other
/// exception); Sets the job's result sets as `coverage run` writes them (set 0 first; [] when the
/// job failed), the Ecu folder as "&lt;ECU&gt;".
public sealed record InitRow(string File, string Status, uint? Concept, uint[] Params, string[] Calls, string Error, List<List<ResultValue>> Sets);

public static class ConceptCensus
{
    /// Runs every .prg's INITIALISIERUNG (any case of extension) against a CaptureInterface,
    /// in file-name order (InitEntries), one EdiabasNet at a time. Never opens a port.
    /// jobName is for tests; the census always runs INITIALISIERUNG.
    public static IReadOnlyList<CensusRow> Run(string ecuPath, string jobName = "INITIALISIERUNG") =>
        Both(ecuPath, jobName).Select(b => b.Row).ToList();

    /// The same run's rows in the format both engines write.
    public static IReadOnlyList<InitRow> Rows(string ecuPath, string jobName = "INITIALISIERUNG") =>
        Both(ecuPath, jobName).Select(b => b.Init).ToList();

    /// Each .prg's CensusRow and InitRow, from one run of its job.
    public static IReadOnlyList<(CensusRow Row, InitRow Init)> Both(string ecuPath, string jobName = "INITIALISIERUNG")
    {
        var rows = new List<(CensusRow, InitRow)>();
        foreach (var name in InitEntries.Find(ecuPath))
            rows.Add(InitEntries.IsNonEmptyFile(Path.Combine(ecuPath, name))
                ? RunOne(ecuPath, name, jobName)
                : NotAFile(name));
        return rows;
    }

    /// An entry that is not a regular file of at least one byte (a folder, a FIFO, a device, an
    /// empty file) or is a symbolic link, wherever it points: never opened (a FIFO's or a
    /// device's open could block, or reach a device; a link can lead out of the folder, and the
    /// Zig engine loads none, README D31). EdiabasLib cannot read an empty file either:
    /// GetFileType's read of the file type fails. For a link, MemoryStreamReader takes the link's
    /// own length (FileInfo.Length), not the file's; for a short link to a file in the folder (the
    /// one case the tests cover) that is an ArgumentOutOfRangeException, no EDIABAS error. So the
    /// row is the one the reference gives where it is shown to fail.
    static (CensusRow, InitRow) NotAFile(string file) =>
        (new CensusRow(file, "error", null, null, Array.Empty<uint>(), Array.Empty<string>(), "not a regular file of at least one byte"),
         new InitRow(file, "error", null, Array.Empty<uint>(), Array.Empty<string>(), "failed", []));

    static (CensusRow, InitRow) RunOne(string ecuPath, string file, string jobName)
    {
        var cap = new CaptureInterface();
        Exception failure = null;
        string errorName = null;
        bool parsed = false;
        List<List<ResultValue>> sets = [];
        try
        {
            using var ed = EdiabasFactory.Create(ecuPath, cap, noInitForVJobs: true);
            try
            {
                ed.ResolveSgbdFile(Path.GetFileNameWithoutExtension(file));
                parsed = true;
                ed.ExecuteJob(jobName);
                sets = ResultSets(ed, ecuPath);
            }
            catch (Exception ex)
            {
                failure = ex;
                errorName = ErrorName(ex, ed, cap);
                // An exception from the interpreter itself, before the SGBD reached the
                // interface or raised an EDIABAS error, means the file did not parse.
                if (parsed && !IsJobLevel(ex) && cap.Calls.Count == 0 && cap.ParameterSets == 0)
                    parsed = false;
            }
        }
        catch (Exception ex)
        {
            failure = ex;
            errorName = "failed";
            parsed = false;
        }

        var error = failure == null ? null : Messages(failure);
        var p = cap.LastCommParameter;
        string status =
            !parsed ? "error"
            : cap.ParameterSets > 0 ? "ok"
            : error != null && !StoppedAtInterface(error) ? "job_error"
            : "no_xsetpar";
        var calls = cap.Calls.ToArray();
        var row = new CensusRow(
            file,
            status,
            p is { Length: > 0 } ? p[0] : null,
            p is { Length: > 1 } ? p[1] : null,
            p ?? Array.Empty<uint>(),
            calls,
            error);
        var init = new InitRow(file, status, p is { Length: > 0 } ? p[0] : null, p ?? Array.Empty<uint>(), calls, errorName, failure == null ? sets : []);
        return (row, init);
    }

    /// ResultSets as `coverage run` writes them (no formats, no volatile names), read before the
    /// engine is disposed (its ENDE replaces them).
    static List<List<ResultValue>> ResultSets(EdiabasNet ed, string ecuPath) =>
        ed.ResultSets.Select(set => set.Values.Select(rd => Coverage.Program.Value(rd, NoFormats, ecuPath, NoVolatile)).ToList()).ToList();

    static readonly Dictionary<string, List<string>> NoFormats = new(StringComparer.OrdinalIgnoreCase);
    static readonly HashSet<string> NoVolatile = new(StringComparer.OrdinalIgnoreCase);

    /// The row's error: "stopped: MEMBER" (the capture interface's last call, the member it
    /// stopped at: Stop records it, then throws), the EDIABAS error's name, or "failed".
    static string ErrorName(Exception ex, EdiabasNet ed, CaptureInterface cap)
    {
        for (var e = ex; e != null; e = e.InnerException)
            if (e is CaptureStopException && cap.Calls.Count > 0)
                return "stopped: " + cap.Calls[cap.Calls.Count - 1];
        for (var e = ex; e != null; e = e.InnerException)
            if (e is EdiabasNet.EdiabasNetException ene)
            {
                var code = ed.ErrorCodeLast != EdiabasNet.ErrorCodes.EDIABAS_ERR_NONE ? ed.ErrorCodeLast : ene.ErrorCode;
                return code.ToString();
            }
        return "failed";
    }

    static bool StoppedAtInterface(string error) => error.Contains(nameof(CaptureStopException), StringComparison.Ordinal);

    static bool IsJobLevel(Exception ex)
    {
        for (var e = ex; e != null; e = e.InnerException)
            if (e is CaptureStopException || e is EdiabasNet.EdiabasNetException)
                return true;
        return false;
    }

    static string Messages(Exception ex)
    {
        var parts = new List<string>();
        for (var e = ex; e != null; e = e.InnerException)
        {
            var desc = e is EdiabasNet.EdiabasNetException ene ? EdiabasNet.GetErrorDescription(ene.ErrorCode) : "";
            parts.Add(e.GetType().Name + ": " + (desc.Length > 0 ? desc + " (" + e.Message + ")" : e.Message));
        }
        return string.Join(" <- ", parts);
    }

    /// The rows as `census concepts --rows` writes them: one JSON line each, with the records'
    /// serializer settings (`coverage run`'s Jsonl: camel case, the relaxed encoder).
    public static string RowsText(IEnumerable<InitRow> rows)
    {
        var text = new StringBuilder();
        foreach (var r in rows)
            text.Append(System.Text.Json.JsonSerializer.Serialize(r, Jsonl.Options)).Append('\n');
        return text.ToString();
    }
}

/// The entries the concept census reads.
public static class InitEntries
{
    /// The names of dir's entries (any kind: a folder, a link or a FIFO named x.prg too) whose
    /// extension is .prg in any case, sorted by the bytes of their UTF-8 form (ordinal by UTF-8;
    /// .NET decodes a name that is not UTF-8 with U+FFFD, and so does the Zig tool). Two names
    /// that are not UTF-8 and decode to one text (Linux only) keep the folder listing's order here
    /// (OrderBy is stable, and the bytes are gone once decoded); the Zig tool orders them by
    /// their bytes on disk. Neither row can match then anyway: .NET opens the decoded text, which
    /// is not the file's name.
    public static IReadOnlyList<string> Find(string dir) =>
        Directory.EnumerateFileSystemEntries(dir)
            .Select(Path.GetFileName)
            .Where(n => Path.GetExtension(n).Equals(".prg", StringComparison.OrdinalIgnoreCase))
            .OrderBy(n => n, Utf8Order.Instance)
            .ToList();

    /// A regular file of at least one byte, and not a symbolic link (README D31: never followed,
    /// wherever it points). FileInfo describes the entry itself; a FIFO or a device has length 0.
    public static bool IsNonEmptyFile(string path)
    {
        try
        {
            var f = new FileInfo(path);
            if (!f.Exists || f.LinkTarget != null) return false;
            if ((f.Attributes & (FileAttributes.Directory | FileAttributes.ReparsePoint)) != 0) return false;
            return f.Length > 0;
        }
        catch (IOException) { return false; }
        catch (UnauthorizedAccessException) { return false; }
    }

    sealed class Utf8Order : IComparer<string>
    {
        public static readonly Utf8Order Instance = new();

        public int Compare(string a, string b) =>
            Encoding.UTF8.GetBytes(a ?? "").AsSpan().SequenceCompareTo(Encoding.UTF8.GetBytes(b ?? ""));
    }
}

/// Paths as the file system resolves them, for "FILE must be outside DIR".
public static class RealPaths
{
    [DllImport("libc", EntryPoint = "realpath", SetLastError = true)]
    static extern IntPtr RealPathNative([MarshalAs(UnmanagedType.LPUTF8Str)] string path, IntPtr resolved);

    [DllImport("libc", EntryPoint = "free")]
    static extern void Free(IntPtr p);

    /// realpath(3) of path, or null when it does not resolve (it does not exist).
    public static string Of(string path)
    {
        var p = RealPathNative(path, IntPtr.Zero);
        if (p == IntPtr.Zero) return null;
        try { return Marshal.PtrToStringUTF8(p); }
        finally { Free(p); }
    }

    /// The path `path` would have once made: its real path when it resolves, else the real
    /// path of its folder (found the same way) and its name; "." is that folder, ".." its parent.
    public static string WouldBe(string path)
    {
        var full = Path.GetFullPath(path);
        var real = Of(full);
        if (real != null) return real;
        var trimmed = full.TrimEnd('/');
        var parent = Path.GetDirectoryName(trimmed);
        if (string.IsNullOrEmpty(parent)) return full;
        var name = Path.GetFileName(trimmed);
        var p = WouldBe(parent);
        return name switch
        {
            "." => p,
            ".." => Path.GetDirectoryName(p) ?? p,
            _ => Path.Combine(p, name),
        };
    }

    /// Whether `path` is `dir` or inside it, both real paths, compared without ASCII case only,
    /// as the Zig tool compares them (a Mac's default volume ignores case; on Linux this refuses
    /// more, never less).
    public static bool IsInside(string dir, string path)
    {
        if (path.Length < dir.Length) return false;
        for (var i = 0; i < dir.Length; i++)
            if (AsciiLower(path[i]) != AsciiLower(dir[i])) return false;
        if (path.Length == dir.Length || dir.EndsWith('/')) return true;
        return path[dir.Length] == '/';
    }

    static char AsciiLower(char c) => c is >= 'A' and <= 'Z' ? (char)(c + 32) : c;
}

static class SgbdFiles
{
    /// Regular files in dir whose extension matches one of exts, case-insensitively, sorted
    /// by name (ordinal, case-insensitive) so the order does not depend on the file system.
    public static IReadOnlyList<string> Find(string dir, params string[] exts) =>
        Directory.EnumerateFiles(dir)
            .Where(f => exts.Any(x => Path.GetExtension(f).Equals(x, StringComparison.OrdinalIgnoreCase)))
            .OrderBy(f => Path.GetFileName(f), StringComparer.OrdinalIgnoreCase)
            .ToList();
}
