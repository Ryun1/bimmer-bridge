using System.Reflection;
using System.Security.Cryptography;
using System.Text;

namespace Census;

/// Upstream BESTDIS's listing of an SGBD (linked unmodified, called by reflection), the reference
/// the Zig disassembler is held to, and one hash line per file of a folder.
public static class Listing
{
    static readonly Type Bestdis = typeof(BESTDIS.Program);

    /// BESTDIS keeps its output writer and its job comments in static fields: one listing at a time.
    static readonly object Gate = new();

    /// BESTDIS's listing of one SGBD, its bytes as BESTDIS wrote them (Windows-1252). The input is
    /// copied into a fresh temporary folder first, because BESTDIS writes &lt;name&gt;.b1v (or .b1g)
    /// beside its input: nothing is ever written into the SGBD's folder. Throws InvalidDataException
    /// for a file CheckLayout refuses, or whatever BESTDIS throws.
    public static byte[] Text(string sgbdPath)
    {
        CheckLayout(sgbdPath);
        Encoding.RegisterProvider(CodePagesEncodingProvider.Instance);
        lock (Gate)
        {
            var tmp = Path.Combine(Path.GetTempPath(), "census-bestdis-" + Guid.NewGuid().ToString("N"));
            Directory.CreateDirectory(tmp);
            try
            {
                var input = Path.Combine(tmp, Path.GetFileName(sgbdPath));
                File.Copy(sgbdPath, input);
                var main = Bestdis.GetMethod("Main", BindingFlags.NonPublic | BindingFlags.Static)!;
                int rc;
                try { rc = (int)main.Invoke(null, new object[] { new[] { input } })!; }
                catch (TargetInvocationException tie) when (tie.InnerException != null) { throw tie.InnerException; }
                finally { CloseOutput(); }
                if (rc != 0) throw new InvalidOperationException("BESTDIS returned " + rc);
                var ext = Path.GetExtension(input).Equals(".grp", StringComparison.OrdinalIgnoreCase) ? ".b1g" : ".b1v";
                return File.ReadAllBytes(Path.Combine(tmp, Path.GetFileNameWithoutExtension(input) + ext));
            }
            finally
            {
                try { Directory.Delete(tmp, recursive: true); } catch (IOException) { } catch (UnauthorizedAccessException) { }
            }
        }
    }

    /// One line per .prg/.grp of dir (SgbdFiles.Find, as `census opcodes` reads them), sorted by
    /// the file name as on disk (Path.GetFileName, case as is) with ordinal comparison:
    /// "&lt;sha256 of the listing, lower-case hex&gt;  &lt;file name&gt;\n", or "error  &lt;file name&gt;\n"
    /// for a file CheckLayout refuses or BESTDIS throws on. The line holds no reason (.NET's
    /// exception text cannot be reproduced elsewhere and may name a temporary folder); the reason
    /// goes to errors, if given, as "&lt;file name&gt;: &lt;reason&gt;".
    public static IEnumerable<string> HashLines(string dir, TextWriter errors = null)
    {
        var files = SgbdFiles.Find(dir, ".prg", ".grp").OrderBy(Path.GetFileName, StringComparer.Ordinal);
        foreach (var path in files)
        {
            var name = Path.GetFileName(path);
            string line;
            try { line = Convert.ToHexStringLower(SHA256.HashData(Text(path))) + "  " + name + "\n"; }
            catch (Exception ex)
            {
                line = "error  " + name + "\n";
                errors?.WriteLine(name + ": " + Messages(ex));
            }
            yield return line;
        }
    }

    /// BESTDIS reads with FileStream.Read and ignores short reads, so a truncated file
    /// "disassembles" from stale buffers without an error. Check first that the header is
    /// whole, that every section pointer (0x78-0x98, -1 for absent) lies inside the file, and
    /// that the job table fits. A file cut off inside one job's code can still pass this.
    internal static void CheckLayout(string sgbd)
    {
        var b = File.ReadAllBytes(sgbd);
        const int header = 0x9C;
        if (b.Length < header)
            throw new InvalidDataException($"truncated: {b.Length} bytes, shorter than the 0x{header:X} byte header");
        for (int at = 0x78; at < header; at += 4)
        {
            int ptr = BitConverter.ToInt32(b, at);
            if (ptr != -1 && (ptr < 0 || ptr >= b.Length))
                throw new InvalidDataException($"truncated or corrupt: pointer at 0x{at:X2} is 0x{ptr:X}, file is 0x{b.Length:X} bytes");
        }
        int jobList = BitConverter.ToInt32(b, 0x88);
        if (jobList == -1 || jobList + 4 > b.Length)
            throw new InvalidDataException("corrupt: no job table");
        long jobsEnd = jobList + 4L + (long)BitConverter.ToInt32(b, jobList) * 0x44;
        if (BitConverter.ToInt32(b, jobList) < 0 || jobsEnd > b.Length)
            throw new InvalidDataException($"truncated or corrupt: job table ends at 0x{jobsEnd:X}, file is 0x{b.Length:X} bytes");
    }

    /// After an exception BESTDIS leaves its static output writer open; close it so the
    /// temporary folder can go and the next file starts with none. (Its other static state,
    /// the job comments, is cleared by BESTDIS's Main itself before each file.)
    static void CloseOutput()
    {
        var f = Bestdis.GetField("output", BindingFlags.NonPublic | BindingFlags.Static)!;
        (f.GetValue(null) as IDisposable)?.Dispose();
        f.SetValue(null, null);
    }

    /// What went wrong, with every inner exception: "Type: message <- Type: message".
    internal static string Messages(Exception ex)
    {
        var parts = new List<string>();
        for (var e = ex; e != null; e = e.InnerException)
            parts.Add(e.GetType().Name + ": " + e.Message);
        return string.Join(" <- ", parts);
    }

}
