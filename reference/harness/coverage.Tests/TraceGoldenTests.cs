using System.Text;
using System.Text.RegularExpressions;
using Coverage;

namespace Coverage.Tests;

/// policy/cases/golden/trace-*.txt.gz: the .NET engine's level-3 trace of corpus a, the tail jobs and the
/// fixture SGBDs, on each interface, as steps files (TraceSteps), the reference the Zig
/// interpreter's follower is held to step by step.
public sealed class TraceGoldenTests : IDisposable
{
    readonly string _dir = Directory.CreateTempSubdirectory("coverage-trace-golden-").FullName;

    public void Dispose()
    {
        try { Directory.Delete(_dir, recursive: true); } catch (IOException) { }
    }

    /// The steps text of every traced run of the job list, in list order, from `coverage run --trace`
    /// on this interface (offline unless named) with this Ecu folder.
    string Steps(string name, string ecu, string jobs, string iface = "offline")
    {
        var trace = Path.Combine(_dir, name);
        Golden.Cli(_dir, name + ".jsonl", "run", "--interface", iface, "--ecu", ecu, "--jobs", jobs, "--trace", trace);
        var fullEcu = Path.GetFullPath(ecu).TrimEnd('/', '\\');
        return TraceSteps.FromRuns(JobList.Load(jobs, checkSgbds: false), trace, fullEcu);
    }

    static string Lines(params string[] lines) => string.Join("\n", lines) + "\n";

    [Fact]
    public void Steps_of_a_trace_are_its_jobs_in_run_order()
    {
        var trace = "\uFEFF" + Lines(
            "Date: 2026-12-05 02:05:41",
            "64 bit process: True",
            "ArgString: '3'",
            "ResolveSgbdFile: 'cmd_test1'",
            "ResolveSgbdFile resolved: 'cmd_test1.prg'",
            "executeJob('cmd_test1.prg'): 'TEST_RAISE_ERROR' '3'",
            "Version BIP=00070100, EDIABAS=00070100",
            "executeJob('cmd_test1.prg'): 'INITIALISIERUNG' ''",
            "Version BIP=00070100, EDIABAS=00070100",
            ">000000A0: ergi #\"DONE\", #$1.I",
            "<000000AB: ergi #\"DONE\", #$1.I",
            ">000000AB: eoj",
            "<000000AD: eoj",
            "executeJob successfull",
            "executeInitJob ok",
            ">00001C08: clrt",
            "<00001C0A: clrt",
            "SetError: EDIABAS_BIP_0010",
            ">00001C1E: eerr",
            "executeJob Exception: Error occurred: EDIABAS_BIP_0000",
            "   at EdiabasLib.EdiabasNet.RaiseError(ErrorCodes error) in /x/EdiabasNet.cs:line 4185",
            "   at EdiabasLib.EdiabasNet.OpEerr(EdiabasNet ediabas, OpCode oc, Operand arg0, Operand arg1) in /x/EdOperations.cs:line 537",
            "   at EdiabasLib.EdiabasNet.ExecuteJobPrivate(Stream fs, JobInfo jobInfo, Boolean recursive) in /x/EdiabasNet.cs:line 5845",
            "ResolveSgbdFile: 'cmd_test1'",
            "ResolveSgbdFile resolved: 'cmd_test1.prg'",
            "executeJob('cmd_test1.prg'): '_JOBS' ''",
            "Version BIP=00070100, EDIABAS=00070100",
            "executeJob successfull",
            "executeJob('cmd_test1.prg'): 'ENDE' ''",
            "Version BIP=00070100, EDIABAS=00070100",
            ">000000AF: shmset #\"ID\", #\"CMD_TEST1_EXIT\"",
            "<000000C7: shmset #\"ID\", #\"CMD_TEST1_EXIT\"",
            ">000000C7: eoj",
            "<000000C9: eoj",
            "executeJob successfull");

        Assert.Equal(Lines(
            "run raise_error_3",
            "job cmd_test1.prg INITIALISIERUNG init -",
            ">000000A0: ergi #\"DONE\", #$1.I",
            "<000000AB: ergi #\"DONE\", #$1.I",
            ">000000AB: eoj",
            "<000000AD: eoj",
            "end ok",
            "job cmd_test1.prg TEST_RAISE_ERROR own 33",
            ">00001C08: clrt",
            "<00001C0A: clrt",
            "SetError: EDIABAS_BIP_0010",
            ">00001C1E: eerr",
            "end error EDIABAS_BIP_0000",
            "job cmd_test1.prg ENDE exit -",
            ">000000AF: shmset #\"ID\", #\"CMD_TEST1_EXIT\"",
            "<000000C7: shmset #\"ID\", #\"CMD_TEST1_EXIT\"",
            ">000000C7: eoj",
            "<000000C9: eoj",
            "end ok"), TraceSteps.FromTrace("raise_error_3", trace));
    }

    [Fact]
    public void Arguments_are_the_active_bytes()
    {
        var trace = Lines(
            "ArgString: ' -5'",
            "ArgStringStd: 'STDARGS'",
            "ResolveSgbdFile: 'cmd_test1'",
            "ResolveSgbdFile resolved: 'cmd_test1.prg'",
            "executeJob('cmd_test1.prg'): 'TEST_PARL' ' -5'",
            "executeJob('cmd_test1.prg'): 'INITIALISIERUNG' 'STDARGS'",
            ">000000A0: eoj",
            "<000000A2: eoj",
            "executeJob successfull",
            "executeInitJob ok",
            ">00000100: eoj",
            "<00000102: eoj",
            "executeJob successfull",
            " (ArgBinary): 12 13 A1 ",
            "ResolveSgbdFile: 'cmd_test1'",
            "ResolveSgbdFile resolved: 'cmd_test1.prg'",
            "executeJob('cmd_test1.prg'): 'TEST_PARY' [12 13 A1 ]",
            ">00000200: eoj",
            "<00000202: eoj",
            "executeJob successfull",
            "ResolveSgbdFile: 'cmd_test1'",
            "ResolveSgbdFile resolved: 'cmd_test1.prg'",
            "executeJob('cmd_test1.prg'): 'TEST_PARY' ''",
            ">00000200: eoj",
            "<00000202: eoj",
            "executeJob successfull",
            "executeJob('cmd_test1.prg'): 'ENDE' ''",
            ">00000300: eoj",
            "<00000302: eoj",
            "executeJob successfull");

        Assert.Equal(Lines(
            "run args",
            "job cmd_test1.prg INITIALISIERUNG init 53544441524753",
            ">000000A0: eoj",
            "<000000A2: eoj",
            "end ok",
            "job cmd_test1.prg TEST_PARL own 202D35",
            ">00000100: eoj",
            "<00000102: eoj",
            "end ok",
            "job cmd_test1.prg TEST_PARY own 1213A1",
            ">00000200: eoj",
            "<00000202: eoj",
            "end ok",
            "job cmd_test1.prg TEST_PARY own -",
            ">00000200: eoj",
            "<00000202: eoj",
            "end ok",
            "job cmd_test1.prg ENDE exit -",
            ">00000300: eoj",
            "<00000302: eoj",
            "end ok"), TraceSteps.FromTrace("args", trace));
    }

    /// ArgStringStd and (ArgBinaryStd) set the standard arguments; text is Windows-1252.
    [Fact]
    public void Standard_arguments_and_text_are_windows_1252()
    {
        var trace = Lines(
            "ArgString: 'ä'",
            " (ArgBinaryStd): 00 FF ",
            "ResolveSgbdFile: 'cmd_test1'",
            "ResolveSgbdFile resolved: 'cmd_test1.prg'",
            "executeJob('cmd_test1.prg'): 'J' 'ä'",
            "executeJob('cmd_test1.prg'): 'INITIALISIERUNG' [00 FF ]",
            ">000000A0: eoj",
            "executeJob successfull",
            ">00000100: eoj",
            "executeJob successfull");

        Assert.Equal(Lines(
            "run std",
            "job cmd_test1.prg INITIALISIERUNG init 00FF",
            ">000000A0: eoj",
            "end ok",
            "job cmd_test1.prg J own E4",
            ">00000100: eoj",
            "end ok"), TraceSteps.FromTrace("std", trace));
    }

    /// IDENTIFIKATION, run by ExecuteIdentJob while ResolveSgbdFile resolves a group file, is
    /// "ident" and reads the standard arguments; the standard arguments are not cleared when it
    /// ends (only ExecuteJob clears them), so the job's own INITIALISIERUNG reads them too.
    [Fact]
    public void Identification_is_ident_with_the_standard_arguments()
    {
        var trace = Lines(
            "ArgString: 'ARGS'",
            "ArgStringStd: 'S'",
            "ResolveSgbdFile: 'cmd_ident'",
            "executeJob('cmd_ident.grp'): 'IDENTIFIKATION' 'S'",
            "Version BIP=00050500, EDIABAS=00050500",
            "executeJob('cmd_ident.grp'): 'INITIALISIERUNG' 'S'",
            ">000000A0: eoj",
            "executeJob successfull",
            "executeInitJob ok",
            ">000000DA: eoj",
            "executeJob successfull",
            "executeIdentJob ok: cmd_test1",
            "ResolveSgbdFile resolved: 'cmd_test1.prg'",
            "executeJob('cmd_test1.prg'): 'TEST_SHMID' 'ARGS'",
            "executeJob('cmd_test1.prg'): 'INITIALISIERUNG' 'S'",
            ">000000A0: eoj",
            "executeJob successfull",
            "executeInitJob ok",
            ">000000DB: eoj",
            "executeJob successfull");

        Assert.Equal(Lines(
            "run ident",
            "job cmd_ident.grp INITIALISIERUNG init 53",
            ">000000A0: eoj",
            "end ok",
            "job cmd_ident.grp IDENTIFIKATION ident 53",
            ">000000DA: eoj",
            "end ok",
            "job cmd_test1.prg INITIALISIERUNG init 53",
            ">000000A0: eoj",
            "end ok",
            "job cmd_test1.prg TEST_SHMID own 41524753",
            ">000000DB: eoj",
            "end ok"), TraceSteps.FromTrace("ident", trace));
    }

    /// A change of SGBD makes the next job's ExecuteJobPrivate close the old one first: its ENDE
    /// opens on the line right after that job's executeJob line, nested inside it. The trace names
    /// it with the new file (SgbdFileName has already changed); the steps file names the file it
    /// closes, the one the job before opened. An ENDE at dispose closes the file open then.
    [Fact]
    public void An_exit_on_a_change_of_sgbd_runs_inside_the_next_job()
    {
        var trace = Lines(
            "ArgStringStd: 'X'",
            "ResolveSgbdFile: 'cmd_test2'",
            "ResolveSgbdFile resolved: 'cmd_test2.prg'",
            "executeJob('cmd_test2.prg'): 'TEST_SHMID' ''",
            "Version BIP=00070100, EDIABAS=00070100",
            "executeJob('cmd_test2.prg'): 'INITIALISIERUNG' 'X'",
            ">000000A0: eoj",
            "executeJob successfull",
            "executeInitJob ok",
            ">000000DB: eoj",
            "executeJob successfull",
            "ArgStringStd: 'X'",
            "ResolveSgbdFile: 'cmd_test1'",
            "ResolveSgbdFile resolved: 'cmd_test1.prg'",
            "executeJob('cmd_test1.prg'): 'TEST_SHMID' ''",
            "executeJob('cmd_test1.prg'): 'ENDE' 'X'",
            "Version BIP=00070100, EDIABAS=00070100",
            ">000000AF: eoj",
            "executeJob successfull",
            "Version BIP=00070100, EDIABAS=00070100",
            "executeJob('cmd_test1.prg'): 'INITIALISIERUNG' ''",
            ">000000A0: eoj",
            "executeJob successfull",
            "executeInitJob ok",
            ">000000DB: eoj",
            "executeJob successfull",
            "executeJob('cmd_test1.prg'): 'ENDE' ''",
            ">000000AF: eoj",
            "executeJob successfull");

        Assert.Equal(Lines(
            "run change",
            "job cmd_test2.prg INITIALISIERUNG init 58",
            ">000000A0: eoj",
            "end ok",
            "job cmd_test2.prg TEST_SHMID own -",
            ">000000DB: eoj",
            "end ok",
            "job cmd_test2.prg ENDE exit 58",
            ">000000AF: eoj",
            "end ok",
            "job cmd_test1.prg INITIALISIERUNG init 58",
            ">000000A0: eoj",
            "end ok",
            "job cmd_test1.prg TEST_SHMID own -",
            ">000000DB: eoj",
            "end ok",
            "job cmd_test1.prg ENDE exit -",
            ">000000AF: eoj",
            "end ok"), TraceSteps.FromTrace("change", trace));
    }

    /// A job that fails before its first step (a missing job, an INITIALISIERUNG that throws, a
    /// version too new) leaves no close line: the setters and ResolveSgbdFile that follow, which
    /// cannot run while a job is running, end it, and as ExecuteJob does, its end clears the
    /// arguments. A job that ran no instruction has no job line; a SetError before a job's first
    /// step is not written.
    [Fact]
    public void A_job_that_failed_before_its_first_step_leaves_no_line()
    {
        var trace = Lines(
            "ArgString: 'A'",
            "ArgStringStd: 'B'",
            "ResolveSgbdFile: 'cmd_test2'",
            "ResolveSgbdFile resolved: 'cmd_test2.prg'",
            "executeJob('cmd_test2.prg'): 'TEST_SHMID' 'A'",
            "Version BIP=00070100, EDIABAS=00070100",
            "executeJob('cmd_test2.prg'): 'INITIALISIERUNG' 'B'",
            "Version BIP=00070100, EDIABAS=00070100",
            ">000000A0: eerr",
            "executeJob Exception: Error occurred: EDIABAS_BIP_0002",
            "   at X",
            "executeInitJob Exception: Error occurred: EDIABAS_BIP_0002",
            "executeJob base job exception: Error occurred: EDIABAS_BIP_0002",
            "ExecuteJobPrivate file not found: /x/base1.prg",
            "ResolveSgbdFile: 'cmd_test1'",
            "ResolveSgbdFile resolved: 'cmd_test1.prg'",
            "executeJob('cmd_test1.prg'): 'MISSING' ''",
            "Version BIP=00070100, EDIABAS=00070100",
            "SetError: EDIABAS_SYS_0008",
            "ResolveSgbdFile: 'cmd_test1'",
            "ResolveSgbdFile resolved: 'cmd_test1.prg'",
            "executeJob('cmd_test1.prg'): 'TEST_SHMID' ''",
            "Version BIP=00070100, EDIABAS=00070100",
            "executeJob('cmd_test1.prg'): 'INITIALISIERUNG' ''",
            ">000000A0: eoj",
            "executeJob successfull",
            "executeInitJob ok",
            ">000000DB: eoj",
            "executeJob successfull");

        Assert.Equal(Lines(
            "run dangling",
            "job cmd_test2.prg INITIALISIERUNG init 42",
            ">000000A0: eerr",
            "end error EDIABAS_BIP_0002",
            "job cmd_test1.prg INITIALISIERUNG init -",
            ">000000A0: eoj",
            "end ok",
            "job cmd_test1.prg TEST_SHMID own -",
            ">000000DB: eoj",
            "end ok"), TraceSteps.FromTrace("dangling", trace));
    }

    /// An exception that is not an EDIABAS error (an unimplemented opcode, a stream at its end)
    /// ends the job "failed"; Windows line ends are read as line ends.
    [Fact]
    public void Another_exception_ends_failed()
    {
        var trace = string.Join("\r\n",
            "ResolveSgbdFile: 'cmd_test1'",
            "ResolveSgbdFile resolved: 'cmd_test1.prg'",
            "executeJob('cmd_test1.prg'): 'J' ''",
            ">00000100: jtsr #$0.L",
            "executeJob Exception: executeJob: Function not implemented (Parameter 'jtsr')",
            "   at X") + "\r\n";

        Assert.Equal(Lines(
            "run failed",
            "job cmd_test1.prg J own -",
            ">00000100: jtsr #$0.L",
            "end failed"), TraceSteps.FromTrace("failed", trace));
    }

    /// The Ecu folder in a step, as text or as the bytes of a string register, is written
    /// "&lt;ECU&gt;": a golden file holds no path.
    [Fact]
    public void The_ecu_folder_is_written_ECU()
    {
        const string ecu = "/e/Ecu";
        var bytes = "$2F.B,$65.B,$2F.B,$45.B,$63.B,$75.B";
        var trace = Lines(
            "ResolveSgbdFile: 'cmd_test1'",
            "ResolveSgbdFile resolved: 'cmd_test1.prg'",
            "executeJob('cmd_test1.prg'): 'J' ''",
            ">00000100: cfgsg S0: { }, #\"EcuPath\"",
            "<00000110: cfgsg S0: {" + bytes + "}, #\"EcuPath\"",
            "<00000120: strcat S0: \"/e/Ecu\\f.txt\", #\"\\f.txt\"",
            "<00000130: move S0: {" + bytes + ",$5C.B,$0.B}, S1: {$5C.B}",
            "executeJob successfull");

        Assert.Equal(Lines(
            "run ecu",
            "job cmd_test1.prg J own -",
            ">00000100: cfgsg S0: { }, #\"EcuPath\"",
            "<00000110: cfgsg S0: {<ECU>}, #\"EcuPath\"",
            "<00000120: strcat S0: \"<ECU>\\f.txt\", #\"\\f.txt\"",
            "<00000130: move S0: {<ECU>,$5C.B,$0.B}, S1: {$5C.B}",
            "end ok"), TraceSteps.FromTrace("ecu", trace, ecu));
    }

    /// A job that ran instructions always logs its end: one that did not before the next job
    /// starts means the trace is not what this reader knows.
    [Fact]
    public void A_job_that_ran_steps_and_never_ended_is_refused()
    {
        var trace = Lines(
            "ResolveSgbdFile: 'cmd_test1'",
            "ResolveSgbdFile resolved: 'cmd_test1.prg'",
            "executeJob('cmd_test1.prg'): 'J' ''",
            ">00000100: eoj",
            "ResolveSgbdFile: 'cmd_test1'");

        Assert.Throws<FormatException>(() => TraceSteps.FromTrace("open", trace));
    }

    /// An SGBD that sets IfhTrace closes the trace (EdiabasNet.SetConfigProperty): cmd_test2's
    /// TEST_CFG_FLAGS does with `cfgis "IfhTrace", 5`, and results11's trace stops there, inside
    /// the job. Its steps are written up to that point, without an end line.
    [Fact]
    public void A_trace_that_stops_inside_a_job_leaves_it_without_an_end()
    {
        var trace = Lines(
            "ResolveSgbdFile: 'cmd_test2'",
            "ResolveSgbdFile resolved: 'cmd_test2.prg'",
            "executeJob('cmd_test2.prg'): 'TEST_CFG_FLAGS' ''",
            ">000323C8: setc",
            "<000323CA: setc",
            ">000323CA: cfgis #\"IfhTrace\", #$5.I");

        Assert.Equal(Lines(
            "run results11",
            "job cmd_test2.prg TEST_CFG_FLAGS own -",
            ">000323C8: setc",
            "<000323CA: setc",
            ">000323CA: cfgis #\"IfhTrace\", #$5.I"), TraceSteps.FromTrace("results11", trace));
    }

    [Fact]
    public void Trace_offline_is_what_the_engine_gives()
    {
        var fromSubmodule = Steps("offline", Golden.UpstreamTestEcu(), JobList.DefaultPath());

        // The same text from another folder: nothing in it depends on where the Ecu folder is.
        var copy = Golden.CopyEcu(_dir, Golden.UpstreamTestEcu(), Golden.CorpusFiles);
        Assert.Equal(fromSubmodule, Steps("offline-copy", copy, JobList.DefaultPath()));

        Golden.CheckGz("trace-offline.txt.gz", fromSubmodule);
    }

    [Fact]
    public void Trace_fixtures_is_what_the_engine_gives()
    {
        var fromBuild = Steps("fixtures", Golden.FixtureEcu(), Golden.FixtureJobs());

        var copy = Golden.CopyEcu(_dir, Golden.FixtureEcu(), Golden.FixtureFiles);
        Assert.Equal(fromBuild, Steps("fixtures-copy", copy, Golden.FixtureJobs()));

        Golden.CheckGz("trace-fixtures.txt.gz", fromBuild);
    }

    [Fact]
    public void Trace_fixtures_capture_is_what_the_engine_gives()
    {
        var fromBuild = Steps("fixtures-capture", Golden.FixtureEcu(), Golden.FixtureJobs(), "capture");

        var copy = Golden.CopyEcu(_dir, Golden.FixtureEcu(), Golden.FixtureFiles);
        Assert.Equal(fromBuild, Steps("fixtures-capture-copy", copy, Golden.FixtureJobs(), "capture"));

        Golden.CheckGz("trace-fixtures-capture.txt.gz", fromBuild);
    }

    [Fact]
    public void Trace_tail_offline_is_what_the_engine_gives()
    {
        var fromSubmodule = Steps("tail-offline", Golden.UpstreamTestEcu(), Golden.TailJobs());

        var copy = Golden.CopyEcu(_dir, Golden.UpstreamTestEcu(), Golden.CorpusFiles);
        Assert.Equal(fromSubmodule, Steps("tail-offline-copy", copy, Golden.TailJobs()));

        Golden.CheckGz("trace-tail-offline.txt.gz", fromSubmodule);
    }

    [Fact]
    public void Trace_tail_capture_is_what_the_engine_gives()
    {
        var fromSubmodule = Steps("tail-capture", Golden.UpstreamTestEcu(), Golden.TailJobs(), "capture");

        var copy = Golden.CopyEcu(_dir, Golden.UpstreamTestEcu(), Golden.CorpusFiles);
        Assert.Equal(fromSubmodule, Steps("tail-capture-copy", copy, Golden.TailJobs(), "capture"));

        Golden.CheckGz("trace-tail-capture.txt.gz", fromSubmodule);
    }

    [Fact]
    public void Trace_tail_replay_is_what_the_engine_gives()
    {
        var fromSubmodule = Steps("tail-replay", Golden.UpstreamTestEcu(), Golden.TailJobs(), "replay");

        var copy = Golden.CopyEcu(_dir, Golden.UpstreamTestEcu(), Golden.CorpusFiles);
        Assert.Equal(fromSubmodule, Steps("tail-replay-copy", copy, Golden.TailJobs(), "replay"));

        Golden.CheckGz("trace-tail-replay.txt.gz", fromSubmodule);
    }

    [Fact]
    public void Trace_fixtures_replay_is_what_the_engine_gives()
    {
        var fromBuild = Steps("fixtures-replay", Golden.FixtureEcu(), Golden.FixtureJobsReplay(), "replay");

        var copy = Golden.CopyEcu(_dir, Golden.FixtureEcu(), Golden.FixtureFiles);
        Assert.Equal(fromBuild, Steps("fixtures-replay-copy", copy, Golden.FixtureJobsReplay(), "replay"));

        Golden.CheckGz("trace-fixtures-replay.txt.gz", fromBuild);
    }

    /// The counts of a steps file: runs, job lines by kind, ends, steps and SetError lines.
    sealed record StepCounts(int Runs, int Init, int Own, int Exit, int Ident, int EndOk, int EndError, int EndFailed, int Steps, int SetErrors);

    static StepCounts Count(string name)
    {
        var lines = Golden.ReadGz(name).Split('\n');
        int Jobs(string kind) => lines.Count(l => l.StartsWith("job ", StringComparison.Ordinal) && l.Split(' ')[3] == kind);
        return new StepCounts(
            lines.Count(l => l.StartsWith("run ", StringComparison.Ordinal)),
            Jobs("init"), Jobs("own"), Jobs("exit"), Jobs("ident"),
            lines.Count(l => l == "end ok"),
            lines.Count(l => l.StartsWith("end error ", StringComparison.Ordinal)),
            lines.Count(l => l == "end failed"),
            lines.Count(l => l.StartsWith('>')),
            lines.Count(l => l.StartsWith("SetError: ", StringComparison.Ordinal)));
    }

    /// results11_tail (21 jobs; INITIALISIERUNG 4 times: first, then in the job after each
    /// TEST_ERGSYI_FLAGS that asks for it again, ";1", ";1" and ";2"; ENDE at dispose) and group_twice (the
    /// group's INITIALISIERUNG and IDENTIFIKATION, then cmd_test1, cmd_test2 and cmd_test1 again,
    /// each with its INITIALISIERUNG; each change of SGBD and the dispose run ENDE of the file
    /// closed). Only TEST_IFACE_FLAGS fails: offline's own exception at xbatt, after xtype and
    /// xvers set IFH-0056 on the unconnected interface.
    [Fact]
    public void The_tail_offline_trace_holds_10991_steps_in_2_runs()
    {
        Assert.Equal(new StepCounts(Runs: 2, Init: 8, Own: 24, Exit: 4, Ident: 1, EndOk: 36, EndError: 0, EndFailed: 1, Steps: 10991, SetErrors: 2),
            Count("trace-tail-offline.txt.gz"));
    }

    /// The same jobs on the capture interface: TEST_IFACE_FLAGS connects, sets its parameters and
    /// runs on (9,399 steps more) to its first xsend, where the capture interface stops it.
    [Fact]
    public void The_tail_capture_trace_holds_20390_steps_in_2_runs()
    {
        Assert.Equal(new StepCounts(Runs: 2, Init: 8, Own: 24, Exit: 4, Ident: 1, EndOk: 36, EndError: 0, EndFailed: 1, Steps: 20390, SetErrors: 0),
            Count("trace-tail-capture.txt.gz"));
    }

    /// fix_core (12 jobs, 1,289 `>` lines), fix_files (4 jobs, 46), fix_host (7 jobs, 245) and
    /// fix_iface (27 jobs, 250), each with its INITIALISIERUNG; fix_clock is not traced. The ends:
    /// fix_core's three errors and CORE_FLOATS_ERR's failure, and on offline the 11 fix_iface
    /// jobs whose opcode reaches the offline interface, which throws.
    [Fact]
    public void The_fixtures_trace_holds_1830_steps_in_4_runs()
    {
        var lines = Golden.ReadGz("trace-fixtures.txt.gz").Split('\n');
        Assert.Equal(["run fix_core", "run fix_files", "run fix_host", "run fix_iface"], lines.Where(l => l.StartsWith("run ", StringComparison.Ordinal)));
        Assert.Equal(new StepCounts(Runs: 4, Init: 4, Own: 50, Exit: 0, Ident: 0, EndOk: 39, EndError: 3, EndFailed: 12, Steps: 1830, SetErrors: 43),
            Count("trace-fixtures.txt.gz"));
    }

    /// The same on the capture interface: fix_iface runs 263 steps. Its xkeyb, xstate, xbatt and
    /// xignit jobs end ok there; the odd xawlen, the four transmits and the seven other jobs whose
    /// interface member stops the job end failed; nothing sets IFH-0056 but the xtype after xhangup.
    [Fact]
    public void The_fixtures_capture_trace_holds_1843_steps_in_4_runs()
    {
        Assert.Equal(new StepCounts(Runs: 4, Init: 4, Own: 50, Exit: 0, Ident: 0, EndOk: 38, EndError: 3, EndFailed: 13, Steps: 1843, SetErrors: 24),
            Count("trace-fixtures-capture.txt.gz"));
    }

    /// The same jobs on an empty libkline replay: TEST_IFACE_FLAGS connects, sets BMW-FAST
    /// parameters and runs to its end (19,822 steps), every interface call reaching EdInterfaceObd
    /// over libkline. Its two xsends set IFH-0003 (the recording holds no send to match), and after
    /// its xhangup seven calls set IFH-0056; its trap mask lets both pass, so it ends ok.
    [Fact]
    public void The_tail_replay_trace_holds_30179_steps_in_2_runs()
    {
        Assert.Equal(new StepCounts(Runs: 2, Init: 8, Own: 24, Exit: 4, Ident: 1, EndOk: 37, EndError: 0, EndFailed: 0, Steps: 30179, SetErrors: 9),
            Count("trace-tail-replay.txt.gz"));
    }

    /// The same on an empty libkline replay, from the replay job list (fixture-jobs-replay.json):
    /// fix_iface runs 315 steps in 29 jobs. The ends beyond fix_core's: on fix_iface the odd
    /// xawlen (EdOperations' own length check) and the 7-value KWP2000* xsetpar
    /// (IndexOutOfRangeException at EdInterfaceObd.cs:795, which no trap mask holds) end failed, and
    /// the two xsends, the xsendf and the xrequf end in IFH-0006 (no parameters, no cable call).
    [Fact]
    public void The_fixtures_replay_trace_holds_1895_steps_in_4_runs()
    {
        Assert.Equal(new StepCounts(Runs: 4, Init: 4, Own: 52, Exit: 0, Ident: 0, EndOk: 46, EndError: 7, EndFailed: 3, Steps: 1895, SetErrors: 38),
            Count("trace-fixtures-replay.txt.gz"));
    }

    /// In the replay fixtures trace every one of the 23 interface opcodes has a `&gt;` line on a
    /// connected interface (no IFH-0056 after it) before the first block the gate refuses (DS1,
    /// 05FF0A); after it the transport stays latched, and each of the two jobs that connect again
    /// gets IFH-0018: the refusal outlives the session.
    [Fact]
    public void The_fixtures_replay_trace_runs_each_interface_opcode_connected_then_latches()
    {
        var lines = Golden.ReadGz("trace-fixtures-replay.txt.gz").Split('\n');
        var start = Array.IndexOf(lines, "run fix_iface");
        var latch = Array.IndexOf(lines, "job fix_iface.prg IFACE_SETPAR own 05FF0A");
        Assert.True(start >= 0 && latch > start);
        var end = Array.FindIndex(lines, latch, l => l.StartsWith("run ", StringComparison.Ordinal));
        if (end < 0) end = lines.Length;

        var connected = new HashSet<string>(StringComparer.Ordinal);
        string? last = null;
        for (var i = start; i < latch; i++)
        {
            if (Regex.Match(lines[i], "^>[0-9A-F]{8}: (x[a-z]+)") is { Success: true } m)
            {
                if (last != null) connected.Add(last);
                last = InterfaceOps.Contains(m.Groups[1].Value) ? m.Groups[1].Value : null;
            }
            else if (lines[i].StartsWith('>') || lines[i].StartsWith("job ", StringComparison.Ordinal))
            {
                if (last != null) connected.Add(last);
                last = null;
            }
            else if (lines[i] == "SetError: EDIABAS_IFH_0056" || lines[i] == "SetError: EDIABAS_IFH_0018")
            {
                last = null;
            }
        }

        Assert.Equal([], InterfaceOps.Except(connected));
        Assert.DoesNotContain("SetError: EDIABAS_IFH_0018", lines[start..latch]);
        Assert.Equal(2, lines[latch..end].Count(l => l == "SetError: EDIABAS_IFH_0018"));
    }

    /// The mnemonics of the `&gt;` lines of a steps file's run.
    static HashSet<string> RunMnemonics(string name, string run)
    {
        var ran = new HashSet<string>(StringComparer.Ordinal);
        string? current = null;
        foreach (var line in Golden.ReadGz(name).Split('\n'))
        {
            if (line.StartsWith("run ", StringComparison.Ordinal)) current = line[4..];
            else if (current == run && Regex.Match(line, "^>[0-9A-F]{8}: (\\S+)") is { Success: true } m) ran.Add(m.Groups[1].Value);
        }

        return ran;
    }

    static readonly string[] InterfaceOps =
    [
        "xconnect", "xhangup", "xsetpar", "xawlen", "xsend", "xsendf", "xrequf", "xstopf", "xkeyb", "xstate", "xboot", "xreset",
        "xtype", "xvers", "xreps", "xbatt", "xgetport", "xignit", "xloopt", "xprog", "xraw", "xsetport", "xsireset",
    ];

    /// Every one of the 23 interface opcodes has a `&gt;` line in fix_iface's run on offline, on
    /// capture and on an empty replay; the 9 plugin opcodes, wait, etag and ergsysi in fix_host's;
    /// fix_clock is in none.
    [Fact]
    public void The_fixture_traces_hold_a_step_of_each_host_opcode_corpus_a_lacks()
    {
        Assert.Equal(23, InterfaceOps.Length);
        foreach (var file in new[] { "trace-fixtures.txt.gz", "trace-fixtures-capture.txt.gz", "trace-fixtures-replay.txt.gz" })
        {
            Assert.Equal([], InterfaceOps.Except(RunMnemonics(file, "fix_iface")));
            Assert.Equal([], new[] { "plink", "plinkv", "ppush", "ppop", "ppushflt", "ppopflt", "ppushy", "ppopy", "pjtsr", "wait", "etag", "ergsysi" }
                .Except(RunMnemonics(file, "fix_host")));
            Assert.Empty(RunMnemonics(file, "fix_clock"));
            Assert.DoesNotContain("run fix_clock", Golden.ReadGz(file).Split('\n'));
        }
    }

    [Fact]
    public void The_offline_trace_holds_58920_steps_in_125_runs()
    {
        var lines = Golden.ReadGz("trace-offline.txt.gz").Split('\n');
        Assert.Equal(125, lines.Count(l => l.StartsWith("run ", StringComparison.Ordinal)));
        Assert.Equal(58920, lines.Count(l => l.StartsWith('>')));
    }
}
