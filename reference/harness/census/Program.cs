// census: offline surveys of an SGBD folder. Nothing here opens a port or talks to a car.
//
//   census concepts <ecuPath> [--json <out>] [--rows FILE]
//                                              what each .prg's INITIALISIERUNG asks of the cable;
//                                              --rows: one JSON line per .prg, the row format
//                                              `ediabasd-run init-census` writes too
//   census opcodes  <ecuPath> [--json <out>]   opcode counts over every .prg/.grp, flagging the
//                                              ones EdiabasLib does not implement
//   census ds2      <ecuPath> [--json <out> [--resume]] [--only a.prg,b.prg] [--run-seconds N]
//                                              what each DS2 file's jobs send, run without arguments
//                                              against a fake module (the DS2 plan, task 1); counts
//                                              only on stdout and stderr, names and telegrams in
//                                              --json only
//   census listing FILE                        BESTDIS's listing of one SGBD to stdout, its bytes
//                                              unchanged (Windows-1252)
//   census listing-hashes DIR --out FILE       one line per .prg/.grp of DIR: the sha256 of its
//                                              listing, or "error  <name>"; see Listing.HashLines

using System.Globalization;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.Json;
using Coverage;

namespace Census;

public static class Program
{
    static readonly JsonSerializerOptions Json = new() { WriteIndented = true };
    static readonly JsonSerializerOptions Ds2Json = new() { PropertyNamingPolicy = JsonNamingPolicy.CamelCase };

    public static int Main(string[] args) => Run(args, Console.OpenStandardOutput);

    /// Main with stdout given, for the tests: `listing` writes its bytes to it.
    public static int Run(string[] args, Func<Stream> stdout)
    {
        if (args.Length > 0 && args[0] == "listing") return ListingCommand(args, stdout);
        if (args.Length > 0 && args[0] == "listing-hashes") return ListingHashes(args);
        if (args.Length < 2) return Usage();
        string json = null, rows = null, only = null;
        int? runSeconds = null;
        bool resume = false;
        var pos = new List<string>();
        for (int i = 0; i < args.Length; i++)
        {
            if (args[i] == "--json" && i + 1 < args.Length) { json = ExpandHome(args[++i]); continue; }
            if (args[i] == "--rows")
            {
                if (i + 1 >= args.Length || rows != null) return Usage();
                rows = ExpandHome(args[++i]);
                continue;
            }
            if (args[i] == "--run-seconds")
            {
                if (i + 1 >= args.Length || runSeconds != null
                    || !int.TryParse(args[++i], System.Globalization.NumberStyles.None, System.Globalization.CultureInfo.InvariantCulture, out var secs))
                    return Usage();
                runSeconds = secs;
                continue;
            }
            if (args[i] == "--resume")
            {
                if (resume) return Usage();
                resume = true;
                continue;
            }
            if (args[i] == "--only")
            {
                if (i + 1 >= args.Length || only != null) return Usage();
                only = args[++i];
                continue;
            }
            pos.Add(args[i]);
        }
        if (pos.Count != 2) return Usage();
        if (rows != null && pos[0] != "concepts") return Usage();
        if ((only != null || runSeconds != null || resume) && pos[0] != "ds2") return Usage();
        if (resume && json == null) return Usage();
        var ecuPath = Path.GetFullPath(ExpandHome(pos[1]));
        if (!Directory.Exists(ecuPath))
        {
            // ds2 prints no path or name of the owner's (ruling P10-F9).
            Console.Error.WriteLine(pos[0] == "ds2" ? "census: no such folder" : "census: no such folder: " + ecuPath);
            return 1;
        }
        switch (pos[0])
        {
            case "concepts": return Concepts(ecuPath, json, rows);
            case "ds2": return Ds2(ecuPath, json, only, runSeconds, resume);
            case "opcodes": return Opcodes(ecuPath, json);
            default: return Usage();
        }
    }

    static int Usage()
    {
        Console.Error.WriteLine("usage: census concepts <ecuPath> [--json <out>] [--rows FILE]");
        Console.Error.WriteLine("       census opcodes  <ecuPath> [--json <out>]");
        Console.Error.WriteLine("       census ds2      <ecuPath> [--json <out> [--resume]] [--only a.prg,b.prg] [--run-seconds N]");
        Console.Error.WriteLine("       census listing FILE");
        Console.Error.WriteLine("       census listing-hashes DIR --out FILE");
        Console.Error.WriteLine();
        Console.Error.WriteLine("listing: upstream BESTDIS's listing of one SGBD to stdout, its bytes unchanged (Windows-1252).");
        Console.Error.WriteLine("listing-hashes: one line per .prg/.grp of DIR (extension in any case), written to FILE,");
        Console.Error.WriteLine("  \"<sha256 of the listing, lower-case hex>  <file name>\\n\" or \"error  <file name>\\n\"");
        Console.Error.WriteLine("  for a file whose layout is refused or that BESTDIS throws on (the reason goes to stderr");
        Console.Error.WriteLine("  as \"<file name>: <reason>\", never into FILE). Lines are sorted by the file");
        Console.Error.WriteLine("  name as on disk (no folder, case as is), ordinal: by UTF-16 code unit, which for names");
        Console.Error.WriteLine("  without characters beyond U+FFFF is UTF-8 byte order. FILE must not be inside DIR; nothing");
        Console.Error.WriteLine("  is written into DIR (each listing is made in a fresh temporary folder).");
        Console.Error.WriteLine("concepts --rows FILE: one JSON line per .prg of the folder (extension in any case; a folder, a link,");
        Console.Error.WriteLine("  a FIFO or a device named so too, never opened: a row with status error), sorted by the bytes of the name, each the row");
        Console.Error.WriteLine("  {\"file\",\"status\",\"concept\",\"params\",\"calls\",\"error\",\"sets\"} that `ediabasd-run init-census`");
        Console.Error.WriteLine("  writes too: the status ok, no_xsetpar, job_error or error; error null, an EDIABAS error's name,");
        Console.Error.WriteLine("  \"stopped: MEMBER\" or \"failed\"; sets as `coverage run` writes them. The folder's real path is");
        Console.Error.WriteLine("  the engine's EcuPath, written \"<ECU>\". FILE must be outside the folder (real paths compared,");
        Console.Error.WriteLine("  links resolved, without ASCII case; exit 2 otherwise) and its folder must exist (exit 1); it is");
        Console.Error.WriteLine("  written whole to a new file beside its real path, then renamed over it (a link is replaced at");
        Console.Error.WriteLine("  its target), so nothing in the folder is written, renamed or deleted, through any link.");
        Console.Error.WriteLine("ds2: each .prg whose INITIALISIERUNG first sets concept 6 (DS2): every job run four times without");
        Console.Error.WriteLine("  arguments against a fake module that answers every request and opens nothing. stdout and");
        Console.Error.WriteLine("  stderr carry counts only, never a file name, job name or telegram; the rows go to --json, which");
        Console.Error.WriteLine("  must be outside the folder and outside any git work tree (exit 2), and is written whole beside");
        Console.Error.WriteLine("  its real path, then renamed over it. --only: the .prg names to read, comma-separated.");
        Console.Error.WriteLine("  --run-seconds: each run's clock limit (default 10; 0: none); a run also stops after a million");
        Console.Error.WriteLine("  opcodes; a run that sleeps in a wait is interrupted at the clock limit. With --json, each");
        Console.Error.WriteLine("  finished file's row is added to <out>.partial.jsonl as it finishes; --resume goes on from it");
        Console.Error.WriteLine("  (without --resume an existing one is refused); it is removed when <out> is written."); 
        return 2;
    }

    static int ListingCommand(string[] args, Func<Stream> stdout)
    {
        if (args.Length != 2) return Usage();
        var file = Path.GetFullPath(ExpandHome(args[1]));
        if (!File.Exists(file))
        {
            Console.Error.WriteLine("census: no such file: " + file);
            return 1;
        }
        byte[] listing;
        try { listing = Listing.Text(file); }
        catch (Exception ex)
        {
            Console.Error.WriteLine("census: " + Path.GetFileName(file) + ": " + Listing.Messages(ex));
            return 1;
        }
        var o = stdout();
        o.Write(listing);
        o.Flush();
        return 0;
    }

    static int ListingHashes(string[] args)
    {
        string dir = null, outFile = null;
        for (int i = 1; i < args.Length; i++)
        {
            if (args[i] == "--out")
            {
                if (i + 1 >= args.Length || outFile != null) return Usage();
                outFile = args[++i];
            }
            else if (dir == null) dir = args[i];
            else return Usage();
        }
        if (dir == null || outFile == null) return Usage();
        dir = Path.GetFullPath(ExpandHome(dir));
        outFile = Path.GetFullPath(ExpandHome(outFile));
        if (!Directory.Exists(dir))
        {
            Console.Error.WriteLine("census: no such folder: " + dir);
            return 1;
        }
        var rel = Path.GetRelativePath(dir, outFile);
        if (rel != ".." && !rel.StartsWith(".." + Path.DirectorySeparatorChar, StringComparison.Ordinal) && !Path.IsPathRooted(rel))
        {
            Console.Error.WriteLine("census: --out must not be inside the folder it reads: " + outFile);
            return 2;
        }
        int files = 0, errors = 0;
        var text = new StringBuilder();
        foreach (var line in Listing.HashLines(dir, Console.Error))
        {
            files++;
            if (line.StartsWith("error  ", StringComparison.Ordinal)) errors++;
            text.Append(line);
        }
        File.WriteAllText(outFile, text.ToString(), new UTF8Encoding(false));
        Console.WriteLine($"{files} files, {errors} errors: {outFile}");
        return 0;
    }

    static int Concepts(string ecuPath, string json, string rowsFile)
    {
        // The real path, as `ediabasd-run init-census` gives its engine: "<ECU>" stands for it.
        ecuPath = RealPaths.Of(ecuPath) ?? ecuPath;
        string rowsPath = null;
        if (rowsFile != null)
        {
            rowsPath = RealPaths.WouldBe(rowsFile);
            if (RealPaths.IsInside(ecuPath, rowsPath))
            {
                Console.Error.WriteLine("census: --rows must be outside the folder it reads: " + rowsPath);
                return Usage();
            }
            if (Directory.Exists(rowsPath))
            {
                Console.Error.WriteLine("census: cannot write " + rowsFile + ": it is a folder");
                return 1;
            }
            // Its folder is there before anything runs.
            if (!Directory.Exists(Path.GetDirectoryName(rowsPath) ?? "/"))
            {
                Console.Error.WriteLine("census: no folder for --rows: " + rowsFile);
                return 1;
            }
        }
        var both = ConceptCensus.Both(ecuPath);
        var rows = both.Select(b => b.Row).ToList();
        Console.WriteLine($"{"FILE",-24} {"STATUS",-10} {"CONCEPT",-8} {"BAUD",-7} PARAMS");
        foreach (var r in rows)
        {
            Console.WriteLine($"{r.File,-24} {r.Status,-10} {Hex(r.Concept),-8} {r.Baud?.ToString(CultureInfo.InvariantCulture) ?? "-",-7} {string.Join(",", r.Params)}");
            if (r.Error != null && r.Status != "ok" && r.Status != "no_xsetpar") Console.WriteLine("    " + r.Error);
        }
        Console.WriteLine();
        Console.WriteLine("TALLY");
        foreach (var g in rows.GroupBy(r => r.Status == "ok" ? Hex(r.Concept) : r.Status).OrderBy(g => g.Key, StringComparer.Ordinal))
        {
            var bauds = g.Where(r => r.Baud.HasValue).Select(r => r.Baud.Value).Distinct().OrderBy(b => b);
            var baudText = string.Join(",", bauds);
            Console.WriteLine($"{g.Key,-12} {g.Count(),5}" + (baudText.Length > 0 ? "  baud " + baudText : ""));
        }
        Console.WriteLine($"{"total",-12} {rows.Count,5}");
        if (json != null) File.WriteAllText(json, JsonSerializer.Serialize(rows, Json));
        if (rowsPath != null)
        {
            WriteBeside(rowsPath, ConceptCensus.RowsText(both.Select(b => b.Init)));
            Console.Error.WriteLine($"census: {rows.Count} rows written to {rowsFile}");
        }
        return 0;
    }

    /// `census ds2` (the DS2 plan, task 1; ruling P10-F9): the tally, counts only, on stdout; the
    /// report to --json, refused inside the Ecu folder and inside any git work tree.
    static int Ds2(string ecuPath, string json, string only, int? runSeconds, bool resume)
    {
        ecuPath = RealPaths.Of(ecuPath) ?? ecuPath;
        string jsonPath = null;
        if (json != null)
        {
            jsonPath = RealPaths.WouldBe(json);
            if (RealPaths.IsInside(ecuPath, jsonPath) || InGitWorkTree(jsonPath) || InGitWorkTree(Path.GetFullPath(json)))
            {
                Console.Error.WriteLine("census: --json must be outside the folder it reads and outside any git work tree");
                return 2;
            }
            // A link to nothing: writing it would replace the link, not make its target, which may
            // be anywhere (inside the folder too); refused, as coverage run refuses one.
            if (RealPaths.IsLink(jsonPath))
            {
                Console.Error.WriteLine("census: --json is a link to nothing");
                return 2;
            }
            if (Directory.Exists(jsonPath))
            {
                Console.Error.WriteLine("census: --json is a folder");
                return 1;
            }
            if (!Directory.Exists(Path.GetDirectoryName(jsonPath) ?? "/"))
            {
                Console.Error.WriteLine("census: no folder for --json");
                return 1;
            }
        }

        // The partial file (ruling P10-R6): beside --json's real path, so in the same folder and
        // under the same refusals; it must not be a link or a folder, and is used only with
        // --resume, never written over.
        string partialPath = jsonPath == null ? null : jsonPath + ".partial.jsonl";
        var resumed = new List<Ds2PartialLine>();
        long keep = 0;
        if (partialPath != null)
        {
            if (RealPaths.IsLink(partialPath) || Directory.Exists(partialPath))
            {
                Console.Error.WriteLine("census: the partial file beside --json is a link or a folder");
                return 2;
            }
            if (File.Exists(partialPath))
            {
                if (!resume)
                {
                    Console.Error.WriteLine("census: a partial file is beside --json: give --resume to go on from it, or remove it");
                    return 2;
                }
                if (!Ds2Census.ReadPartial(partialPath, out resumed, out keep))
                {
                    Console.Error.WriteLine("census: the partial file beside --json cannot be read; it is left as it is");
                    return 1;
                }
            }
        }

        var onlyList = only?.Split(',', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries);
        var clock = runSeconds == null ? Ds2Census.DefaultRunLimit
            : runSeconds == 0 ? Timeout.InfiniteTimeSpan : TimeSpan.FromSeconds(runSeconds.Value);
        var done = resumed.Select(l => l.File?.File ?? l.LeftOut.File).ToHashSet(StringComparer.Ordinal);

        // Ctrl-C (SIGINT) and SIGTERM stop the census between runs and interrupt a run that
        // sleeps: the partial file is kept, BESTDIS's temporary copy is removed as its listing
        // ends, and the exit code is 128 + the signal.
        using var stop = new CancellationTokenSource();
        int stopSignal = 0;
        void OnSignal(PosixSignalContext c)
        {
            c.Cancel = true;
            stopSignal = c.Signal == PosixSignal.SIGINT ? 2 : 15;
            stop.Cancel();
        }
        using var onInt = PosixSignalRegistration.Create(PosixSignal.SIGINT, OnSignal);
        using var onTerm = PosixSignalRegistration.Create(PosixSignal.SIGTERM, OnSignal);

        Ds2Report report;
        FileStream partial = null;
        try
        {
            if (partialPath != null)
            {
                partial = new FileStream(partialPath, FileMode.OpenOrCreate, FileAccess.Write, FileShare.Read);
                partial.SetLength(keep); // a cut last line is dropped; its file is run again
                partial.Seek(0, SeekOrigin.End);
            }
            // Progress on stderr, counts only, so a run that sits in a job's wait shows at the desk.
            var run = Ds2Census.Run(ecuPath, onlyList, clock,
                progress: (i, n) => Console.Error.WriteLine($"census: file {i} of {n}"),
                skip: done,
                onLine: partial == null ? null : line =>
                {
                    partial.Write(Encoding.UTF8.GetBytes(Ds2Census.PartialLine(line) + "\n"));
                    partial.Flush(flushToDisk: true);
                },
                cancel: stop.Token);
            // Conflicts and the tally over every row, resumed and new (P10-R6).
            report = Ds2Census.Report(
                resumed.Where(l => l.File != null).Select(l => l.File).Concat(run.Files),
                resumed.Where(l => l.LeftOut != null).Select(l => l.LeftOut).Concat(run.LeftOut),
                part: onlyList != null);
        }
        catch (OperationCanceledException)
        {
            Console.Error.WriteLine(partialPath != null
                ? "census: stopped; the files finished are kept beside --json: run again with --resume"
                : "census: stopped");
            return 128 + stopSignal;
        }
        catch (Exception ex)
        {
            // The type only: a message could name a file. The partial file is kept.
            Console.Error.WriteLine("census: the DS2 census failed: " + ex.GetType().Name);
            return 1;
        }
        finally
        {
            partial?.Dispose();
        }
        Console.WriteLine("DS2 CENSUS (counts only)");
        foreach (var (name, count) in Ds2Census.Tally(report))
            Console.WriteLine($"{count,7}  {name}");
        if (jsonPath != null)
        {
            // Streamed to the file, never built as one string (ruling P10-R7).
            WriteBeside(jsonPath, f => JsonSerializer.Serialize(f, report, Ds2Json));
            File.Delete(partialPath);
            Console.Error.WriteLine("census: the report is written to --json");
        }
        return 0;
    }

    /// Whether path's folder or any folder above it holds a `.git` entry (a folder, a file, or a
    /// link, as a work tree or a worktree has): no git process is started.
    static bool InGitWorkTree(string path)
    {
        for (var dir = Path.GetDirectoryName(path); !string.IsNullOrEmpty(dir); dir = Path.GetDirectoryName(dir))
        {
            var git = Path.Combine(dir, ".git");
            if (Path.Exists(git) || new FileInfo(git).LinkTarget != null) return true;
        }
        return false;
    }

    /// Writes text to a new file in path's folder, then renames it over path: an existing file at
    /// path (a hard link to a file elsewhere among them) is replaced, never written through. path
    /// is --rows' real path (RealPaths.WouldBe), the one checked: for a --rows that is a link,
    /// the link's target is replaced and the link stays; a link to nothing is replaced itself.
    static void WriteBeside(string path, string text) =>
        WriteBeside(path, f => f.Write(new UTF8Encoding(false).GetBytes(text)));

    /// The same, the bytes written by `write` to the new file's stream.
    static void WriteBeside(string path, Action<Stream> write)
    {
        var tmp = Path.Combine(Path.GetDirectoryName(path) ?? ".", "." + Path.GetFileName(path) + "." + Guid.NewGuid().ToString("N") + ".tmp");
        try
        {
            using (var f = new FileStream(tmp, FileMode.CreateNew, FileAccess.Write))
            {
                write(f);
            }
            File.Move(tmp, path, overwrite: true);
        }
        finally
        {
            if (File.Exists(tmp)) File.Delete(tmp);
        }
    }

    static int Opcodes(string ecuPath, string json)
    {
        var r = OpcodeCensus.Run(ecuPath);
        Console.WriteLine("MNEMONIC     COUNT");
        foreach (var kv in r.MnemonicCounts.OrderByDescending(kv => kv.Value).ThenBy(kv => kv.Key, StringComparer.Ordinal))
            Console.WriteLine($"{kv.Key,-10} {kv.Value,7}");
        Console.WriteLine();
        Console.WriteLine("UNIMPLEMENTED IN EDIABASLIB: " + (r.Unimplemented.Count == 0 ? "none" : r.Unimplemented.Count + " (file, mnemonic)"));
        foreach (var (file, mnemonic) in r.Unimplemented)
            Console.WriteLine($"  {file,-24} {mnemonic}");
        Console.WriteLine("ERRORS: " + (r.Errors.Count == 0 ? "none" : r.Errors.Count.ToString(CultureInfo.InvariantCulture)));
        foreach (var (file, error) in r.Errors)
            Console.WriteLine($"  {file,-24} {error}");
        if (json != null)
        {
            var doc = new
            {
                mnemonicCounts = r.MnemonicCounts,
                unimplemented = r.Unimplemented.Select(u => new { file = u.File, mnemonic = u.Mnemonic }),
                errors = r.Errors.Select(e => new { file = e.File, error = e.Error }),
            };
            File.WriteAllText(json, JsonSerializer.Serialize(doc, Json));
        }
        return 0;
    }

    static string Hex(uint? v) => v.HasValue ? "0x" + v.Value.ToString("X4", CultureInfo.InvariantCulture) : "-";

    static string ExpandHome(string p) =>
        p == "~" || p.StartsWith("~/", StringComparison.Ordinal)
            ? Environment.GetFolderPath(Environment.SpecialFolder.UserProfile) + p.Substring(1)
            : p;
}
