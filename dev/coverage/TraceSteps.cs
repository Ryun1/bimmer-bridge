using System.Globalization;
using System.Text;
using System.Text.RegularExpressions;

namespace Coverage;

/// <summary>
/// A level-3 EdiabasLib trace (IfhTrace=3) as a steps file: what the .NET engine ran, job by job,
/// for the Zig interpreter to be held to step by step. For one run:
/// <code>
/// run NAME
/// job FILE NAME KIND ARGS     (one per job that ran an instruction, in the order of its first one)
/// &gt;… &lt;… SetError: …          (that job's lines, unchanged but for the Ecu folder)
/// end ok | end error NAME | end failed     (none when the trace stops inside the job)
/// </code>
/// KIND is <c>own</c> (the job ExecuteJob was asked for), <c>init</c> (INITIALISIERUNG, run by
/// ExecuteInitJob inside a job), <c>exit</c> (ENDE, run by ExecuteExitJob when the SGBD is closed:
/// inside the next job when the SGBD changed, or at dispose) or <c>ident</c> (IDENTIFIKATION, run
/// by ExecuteIdentJob while ResolveSgbdFile resolves a group file). FILE is the file whose code the
/// job runs; for <c>exit</c> that is the file being closed, which upstream's log does not name on
/// the ENDE line (it names SgbdFileName, already the new file when the SGBD changed): it is the
/// file the last job before it opened. ARGS is the upper-case hex of
/// what GetActiveArgBinary returns while the job runs (the job's arguments for <c>own</c>, the
/// standard arguments for the others), <c>-</c> when empty. The Ecu folder in a step, as text or
/// as a string register's bytes (<c>$2F.B,…</c>), is written <c>&lt;ECU&gt;</c>.
/// </summary>
public static class TraceSteps
{
    /// EdiabasNet.Encoding: what ArgString and ArgStringStd turn text into.
    static readonly Encoding Win1252 = CodePage1252();

    static Encoding CodePage1252()
    {
        Encoding.RegisterProvider(CodePagesEncodingProvider.Instance);
        return Encoding.GetEncoding(1252);
    }

    static readonly Regex Open = new(@"^executeJob\('([^']*)'\): '([^']*)'", RegexOptions.CultureInvariant);
    static readonly Regex Raised = new(@"^executeJob Exception: Error occurred: (\S+)$", RegexOptions.CultureInvariant);

    const string JobInit = "INITIALISIERUNG";
    const string JobExit = "ENDE";
    const string JobIdent = "IDENTIFIKATION";

    sealed class Frame(string file, string name, string kind, byte[] args)
    {
        public readonly string File = file, Name = name, Kind = kind;
        public readonly byte[] Args = args;
        public bool Started;
    }

    /// One run's level-3 trace text as that run's part of a steps file ("run NAME\n" then its
    /// jobs). ecuPath, when given, is the Ecu folder the run used: written "&lt;ECU&gt;" in steps.
    /// A job still running where the trace stops has no end line. Throws FormatException when a
    /// job that ran an instruction never ends before the next job or setter.
    public static string FromTrace(string runName, string traceText, string? ecuPath = null)
    {
        var ecu = EcuForms(ecuPath);
        var sb = new StringBuilder();
        sb.Append("run ").Append(runName).Append('\n');

        var stack = new Stack<Frame>();
        byte[] args = [], argsStd = [];
        var ownPending = false;  // ResolveSgbdFile resolved: the next job ExecuteJob opens is the own one
        var lastWasOpen = false;
        // The file ExecuteJobPrivate has open (OpenSgbdFs follows each executeJob line but an
        // exit's), and the one it had open before the last executeJob line: the file an ENDE
        // nested in that job closes.
        string? openFile = null, openFileBefore = null;

        // Jobs that never logged their end: an exception thrown before their loop (a missing job,
        // INITIALISIERUNG failing, a version too new) leaves no line. They ran no step. As
        // ExecuteJob's finally does, the end of an own job clears both argument sets.
        void Abandon()
        {
            while (stack.Count > 0)
            {
                var f = stack.Pop();
                if (f.Started) throw new FormatException($"{runName}: {f.Name} ran instructions and never ended");
                if (f.Kind == "own") args = argsStd = [];
            }
        }

        void Close(string end)
        {
            if (stack.Count == 0) throw new FormatException($"{runName}: a job ended that never started");
            var f = stack.Pop();
            if (f.Started) sb.Append(end).Append('\n');
            if (f.Kind == "own") args = argsStd = [];
        }

        foreach (var raw in traceText.Split('\n'))
        {
            var line = raw.TrimEnd('\r').TrimStart('﻿');
            var wasOpen = lastWasOpen;
            lastWasOpen = false;

            if (line.StartsWith('>') || line.StartsWith('<'))
            {
                if (stack.Count == 0) throw new FormatException($"{runName}: a step outside any job: {line}");
                var f = stack.Peek();
                if (!f.Started)
                {
                    f.Started = true;
                    sb.Append("job ").Append(f.File).Append(' ').Append(f.Name).Append(' ').Append(f.Kind).Append(' ')
                        .Append(f.Args.Length == 0 ? "-" : Convert.ToHexString(f.Args)).Append('\n');
                }

                sb.Append(Stable(line, ecu)).Append('\n');
            }
            else if (line.StartsWith("SetError: ", StringComparison.Ordinal))
            {
                if (stack.Count > 0 && stack.Peek().Started) sb.Append(line).Append('\n');
            }
            else if (Open.Match(line) is { Success: true } open)
            {
                var name = open.Groups[2].Value;
                var kind = ownPending ? "own" : name switch
                {
                    JobInit => "init",
                    JobExit => "exit",
                    JobIdent => "ident",
                    _ => "own",
                };
                ownPending = false;
                // INITIALISIERUNG runs inside the job that asked for it; an ENDE on the line right
                // after a job opened is that job closing the SGBD it replaces. Anything else opens
                // when no job is running.
                if (!(kind == "init" || (kind == "exit" && wasOpen))) Abandon();
                var file = open.Groups[1].Value;
                if (kind == "exit")
                {
                    // CloseSgbdFs runs ENDE of the file open before the job this exit is nested
                    // in (EdiabasNet.cs:5637), or at dispose of the file open now.
                    file = (wasOpen ? openFileBefore : openFile) ?? file;
                }
                else
                {
                    openFileBefore = openFile;
                    openFile = file;
                }

                stack.Push(new Frame(file, name, kind, kind == "own" ? args : argsStd));
                lastWasOpen = true;
            }
            else if (line == "executeJob successfull")
            {
                Close("end ok");
            }
            else if (line.StartsWith("executeJob Exception: ", StringComparison.Ordinal))
            {
                Close(Raised.Match(line) is { Success: true } raised ? "end error " + raised.Groups[1].Value : "end failed");
            }
            else if (line.StartsWith("ResolveSgbdFile: ", StringComparison.Ordinal))
            {
                Abandon();
            }
            else if (line.StartsWith("ResolveSgbdFile resolved: ", StringComparison.Ordinal))
            {
                ownPending = true;
            }
            // The setters throw while a job runs: no job is running when they log.
            else if (line.StartsWith("ArgString: ", StringComparison.Ordinal))
            {
                Abandon();
                args = Text(line["ArgString: ".Length..]);
            }
            else if (line.StartsWith("ArgStringStd: ", StringComparison.Ordinal))
            {
                Abandon();
                argsStd = Text(line["ArgStringStd: ".Length..]);
            }
            else if (line.StartsWith(" (ArgBinary): ", StringComparison.Ordinal))
            {
                Abandon();
                args = Hex(line[" (ArgBinary): ".Length..]);
            }
            else if (line.StartsWith(" (ArgBinaryStd): ", StringComparison.Ordinal))
            {
                Abandon();
                argsStd = Hex(line[" (ArgBinaryStd): ".Length..]);
            }
        }

        // A trace that stops inside a job (the SGBD set IfhTrace or TracePath, which closes the
        // trace: cmd_test2's TEST_CFG_FLAGS does) leaves that job's steps without an end line.
        return sb.ToString();
    }

    /// The steps file of a job list's runs, from the folder `coverage run --trace DIR` wrote
    /// (DIR/RUN.trc per run), in list order. A run with Trace false is left out: it was not
    /// traced. Throws FileNotFoundException when a traced run has no trace file.
    public static string FromRuns(IEnumerable<CoverageRun> runs, string traceDir, string? ecuPath = null)
    {
        var sb = new StringBuilder();
        foreach (var run in runs.Where(r => r.Trace))
        {
            var file = Path.Combine(traceDir, run.Run + ".trc");
            if (!File.Exists(file)) throw new FileNotFoundException(file + " was not written", file);
            sb.Append(FromTrace(run.Run, File.ReadAllText(file), ecuPath));
        }

        return sb.ToString();
    }

    /// LogFormat writes a string argument between single quotes.
    static byte[] Text(string quoted)
    {
        var s = quoted.Length >= 2 && quoted[0] == '\'' && quoted[^1] == '\'' ? quoted[1..^1] : quoted;
        return Win1252.GetBytes(s);
    }

    /// LogData: each byte as two hex digits and a space.
    static byte[] Hex(string text) =>
        text.Split(' ', StringSplitOptions.RemoveEmptyEntries).Select(h => byte.Parse(h, NumberStyles.HexNumber, CultureInfo.InvariantCulture)).ToArray();

    /// The Ecu folder as GetOpText shows it: as text, and as a string register's bytes
    /// (GetStringText: "$2F.B," per byte, when the register is not printable text ending in 0).
    static (string Text, string Bytes)? EcuForms(string? ecuPath)
    {
        var bare = ecuPath?.TrimEnd('/', '\\');
        if (string.IsNullOrEmpty(bare)) return null;
        var bytes = string.Join(",", Win1252.GetBytes(bare).Select(b => "$" + b.ToString("X", CultureInfo.InvariantCulture) + ".B"));
        return (bare, bytes);
    }

    static string Stable(string line, (string Text, string Bytes)? ecu) => ecu is var (text, bytes)
        ? line.Replace(bytes, "<ECU>", StringComparison.Ordinal).Replace(text, "<ECU>", StringComparison.Ordinal)
        : line;
}
