using System.Text;
using EdiabasAgent.Core;
using EdiabasLib;
using EdiabasLib.Native;

namespace Ediabasd;

/// Whether the current request may reach the car (job, jobs) or must not (ecus,
/// describe). Only a live request may resolve a group file at the car.
public enum RequestMode
{
    Offline,
    Live,
}

/// <summary>
/// IEdiabasApi over two EdiabasNet instances (M1 plan, decisions 1-5):
/// <list type="bullet">
/// <item>jobs whose name starts with <c>_</c> run on the <b>offline</b> instance, whose interface
/// opens nothing and which never runs INITIALISIERUNG for them (<c>NoInitForVJobs = true</c>);</item>
/// <item>every other job runs on the <b>live</b> instance on libkline, created fresh for each
/// request, so EdiabasNet runs the SGBD's INITIALISIERUNG before the first job, as real
/// EDIABAS does. The port opens only when the SGBD's own xconnect asks for it.</item>
/// </list>
/// One job at a time, on its own worker thread; <see cref="EdiabasFactory.Activate"/> binds
/// EdiabasNet's static register table to the instance about to run.
/// libkline's reasons replace EDIABAS's error codes with <see cref="NativeErrorCodes"/>.
/// A frame-gate refusal sets the refusal latch at the moment the cable meets it (and again,
/// as a backstop, after the job, after ENDE and at a stuck exit; the first one is kept); while
/// it is set no live instance is created.
/// Before a request creates its live instance, cableBusy says whether another of this user's
/// processes has the cable open (or that it could not be checked); then the job fails and
/// nothing is opened.
/// </summary>
public sealed class NativeEdiabasApi : IEdiabasApi, IDisposable
{
    static readonly Encoding Win1252 = CreateWin1252();

    readonly string _ecuPath;
    readonly Func<ILiveCable> _liveCable;
    readonly IVariantCache _variants;
    readonly string? _traceDir;
    readonly IRefusalLatch _latch;
    readonly Func<string?> _cableBusy;

    EdiabasNet? _offline;
    EdiabasNet? _live;
    ILiveCable? _cable;

    // The request's ECU and job that last used the live instance (ENDE while it closes), for
    // the latch. Read by the cable's refusal callback on the worker or comm thread.
    volatile string? _liveEcu;
    volatile string? _liveJob;

    // Per request: the variant each group's offline jobs (the screen) ran on, so that a live
    // job on that group never runs on another. Cleared by Init.
    readonly Dictionary<string, string> _screened = new(StringComparer.OrdinalIgnoreCase);

    // Job state, written by the worker and read by the caller's thread.
    volatile int _state = ApiState.Ready;
    volatile bool _abort;
    Thread? _worker;

    /// Tests only: runs on the worker thread after the job has set its final state, to hold the
    /// thread open in the window between that and the thread's return.
    internal Action? AfterJobForTests;
    List<Dictionary<string, EdiabasNet.ResultData>>? _results;

    // What this request sent (S5): every closed cable's frames, gathered by DisposeLive; Init
    // starts the request, End ends it. A request whose End never finished (its job did not
    // stop) has no record that can be read.
    readonly List<KlineSentFrame> _requestSent = [];
    bool _requestLive;
    bool _requestComplete = true;
    bool _sentBegun;
    bool _sentEnded;
    SentRecord _lastSent = SentRecord.None;
    int _errorCode;
    string _errorText = "";

    public NativeEdiabasApi(string ecuPath, Func<ILiveCable> liveCable, IVariantCache variants, string? traceDir, IRefusalLatch latch, Func<string?> cableBusy)
    {
        _ecuPath = ecuPath;
        _liveCable = liveCable;
        _variants = variants;
        _traceDir = traceDir;
        _latch = latch;
        _cableBusy = cableBusy;
    }

    /// Set by the front for each request; see <see cref="RequestMode"/>.
    public RequestMode Mode { get; set; } = RequestMode.Offline;

    internal bool LiveNoInitForVJobs => _live?.NoInitForVJobs ?? false;

    internal bool OfflineNoInitForVJobs => _offline?.NoInitForVJobs ?? true;

    // ------------------------------------------------------------ lifecycle

    public bool TryLoad(out string? reason)
    {
        try
        {
            KlineLibrary.Version();
            EdiabasFactory.CheckActivateSupported();
            reason = null;
            return true;
        }
        catch (Exception ex) when (ex is DllNotFoundException or EntryPointNotFoundException or BadImageFormatException or InvalidOperationException)
        {
            reason = "libkline could not be loaded: " + ex.Message;
            return false;
        }
    }

    /// Nothing to unload: libkline stays loaded for the life of the process.
    public void Unload()
    {
    }

    /// Starts a request. The live instance is created at the request's first live job, so a
    /// describe never creates it. There is no EDIABAS interface handler to choose natively
    /// (libkline's frame gate enforces the telegram rule in its place), so a named interface,
    /// which only the VM agent's <c>ediabasInterface</c> setting gives, is refused.
    public bool Init(string? interfaceName = null)
    {
        if (interfaceName is not null) return false;
        EnsureIdle();
        DisposeLive();
        _screened.Clear();
        _requestSent.Clear();
        _requestLive = false;
        _requestComplete = true;
        _lastSent = SentRecord.None;
        _sentBegun = true;
        _sentEnded = false;
        return true;
    }

    /// Ends a request: the live instance and its port are closed (a refusal while the SGBD's
    /// ENDE ran is latched), and what the request sent is kept for <see cref="LastSent"/>.
    public void End()
    {
        EnsureIdle();
        try
        {
            DisposeLive();
        }
        finally
        {
            _lastSent = SentRecord.Of(_requestLive, _requestComplete, _requestSent);
            _sentEnded = true;
        }
    }

    /// Forgets the last request's record, before the next request reaches the job service:
    /// a request the service refuses before Init sent nothing.
    public void ForgetSent()
    {
        _sentBegun = false;
        _sentEnded = false;
        _lastSent = SentRecord.None;
    }

    /// What the request sent (S5): nothing when Init was not called since ForgetSent; not
    /// complete when its End never finished (a job that did not stop still owns the session);
    /// else every frame of every session of the request, ENDE's included.
    public SentRecord LastSent => !_sentBegun ? SentRecord.None : !_sentEnded ? SentRecord.Unknown : _lastSent;

    public void Dispose()
    {
        if (_state == ApiState.Busy)
        {
            // A job that never stopped: leave its instance alone (the host exits).
            return;
        }

        // The worker's last statement sets _state, so a job that is no longer Busy has finished
        // and its thread is only returning. Testing IsAlive here instead raced that return: a
        // Dispose right after the job ended could skip ENDE, the latch and closing the cable.
        _worker?.Join();
        DisposeLive();
        _offline?.Dispose();
        _offline = null;
    }

    /// Disposing the live instance runs the SGBD's ENDE job, which may send: the cable's reason
    /// is read after that and before the cable is closed.
    /// If disposing the instance throws, the refusal is still latched and the cable still closed.
    void DisposeLive()
    {
        try
        {
            if (_live != null)
            {
                _liveJob = "ENDE";
            }

            _live?.Dispose();
        }
        finally
        {
            _live = null;
            if (_cable != null)
            {
                try
                {
                    LatchIfRefused(_cable, _liveEcu, "ENDE");
                }
                finally
                {
                    // The cable's frames are kept whatever its Dispose does; a Dispose that
                    // throws may have left a session's frames uncopied, so the record is then
                    // not complete (fail closed, as a stuck request).
                    var disposed = false;
                    try
                    {
                        _cable.Dispose();
                        disposed = true;
                    }
                    finally
                    {
                        if (!disposed) _requestComplete = false;
                        KeepSent(_cable);
                        _cable = null;
                    }
                }
            }
        }
    }

    /// The closed cable's frames, added to the request's (at most SentRecord.MaxFrames). Never
    /// throws: frames that cannot be read make the record not complete.
    void KeepSent(ILiveCable cable)
    {
        try
        {
            _requestLive |= cable.Opens > 0;
            if (!cable.SentComplete) _requestComplete = false;
            foreach (var frame in cable.Sent)
            {
                if (_requestSent.Count >= SentRecord.MaxFrames)
                {
                    _requestComplete = false;
                    break;
                }

                _requestSent.Add(frame);
            }
        }
        catch (Exception)
        {
            _requestLive = true;
            _requestComplete = false;
        }
    }

    /// Sets the latch from the live cable when its gate refused a frame. For a job that never
    /// ended (the host exits stuck), which therefore never set it itself.
    public void LatchIfRefused()
    {
        if (_cable is { } cable)
        {
            LatchIfRefused(cable, _liveEcu, _liveJob);
        }
    }

    void LatchIfRefused(ILiveCable cable, string? ecu, string? job)
    {
        if (KlineTransport.Latches(cable.Reason))
        {
            _latch.Set(LatchInfo.From(cable.Refusal, ecu, job));
        }
    }

    void EnsureIdle()
    {
        if (_state == ApiState.Busy)
        {
            throw new InvalidOperationException("an EDIABAS job is still running");
        }
    }

    EdiabasNet Offline()
    {
        if (_offline == null)
        {
            _offline = EdiabasFactory.Create(_ecuPath, new OfflineInterface(), noInitForVJobs: true);
            _offline.AbortJobFunc = () => _abort;
        }

        return _offline;
    }

    EdiabasNet Live()
    {
        if (_live == null)
        {
            _cable = _liveCable();
            // Latch at the refusal itself, so a kill before the job ends still leaves the file.
            _cable.OnRefused = r => _latch.Set(LatchInfo.From(r, _liveEcu, _liveJob));
            _live = EdiabasFactory.Create(_ecuPath, _cable.Interface, noInitForVJobs: false);
            _live.AbortJobFunc = () => _abort;
            if (_traceDir != null)
            {
                _live.SetConfigProperty("TracePath", _traceDir);
                _live.SetConfigProperty("IfhTrace", "3");
                _live.SetConfigProperty("ApiTrace", "1");
            }
        }

        return _live;
    }

    // ------------------------------------------------------------ jobs

    public void Job(string ecu, string job, string parameters, string results)
    {
        EnsureIdle();
        var offline = job.StartsWith('_');
        _results = null;
        _errorCode = 0;
        _errorText = "";
        _abort = false;

        var group = GroupFile(ecu);
        string? variant = null;
        string? groupHash = null;
        if (group != null)
        {
            groupHash = Sha256(group);
            if (offline)
            {
                variant = _variants.Lookup(ecu, groupHash);
                if (variant == null && Mode != RequestMode.Live)
                {
                    // Which variant a group means is found only at the car (IDENTIFIKATION).
                    SetError(NativeErrorCodes.NeedsCar, $"{ecu} is a group file and its variant is not known yet (needs the car)");
                    _state = ApiState.Error;
                    return;
                }

                if (variant != null)
                {
                    _screened[ecu] = variant;
                }
            }
        }

        // A live resolution of the group (live job, or offline job in a live request with no
        // cached variant) needs the live instance; everything else on the offline one.
        var resolveLive = group != null && (!offline || variant == null);
        if ((!offline || resolveLive) && _latch.Current is { } latched)
        {
            // An earlier refusal is latched: the cable is not used again until the owner clears it.
            SetError(NativeErrorCodes.GateRefused, latched.Failure().Error.Message);
            _state = ApiState.Error;
            return;
        }

        if ((!offline || resolveLive) && _live == null && _cableBusy() is { } busy)
        {
            // Another of this user's processes has the cable open, or that could not be checked.
            SetError(NativeErrorCodes.Locked, busy);
            _state = ApiState.Error;
            return;
        }

        var live = !offline || resolveLive ? Live() : null;
        if (live != null)
        {
            _liveEcu = ecu;
            _liveJob = job;
        }

        var ed = offline ? Offline() : live!;
        var cable = live != null ? _cable : null;
        // The cable serves every job of the request: its reason is this job's own from here.
        cable?.ClearReason();
        var screened = group != null && !offline ? _screened.GetValueOrDefault(ecu) : null;

        _state = ApiState.Busy;
        _worker = new Thread(() =>
        {
            Run(ed, live, cable, ecu, variant, groupHash, screened, job, parameters, results);
            AfterJobForTests?.Invoke();
        })
        {
            IsBackground = true,
            Name = "ediabasd job",
        };
        _worker.Start();
    }

    /// The .grp file for name when name is a group (a .grp and no .prg of that name), else null.
    string? GroupFile(string name)
    {
        if (string.IsNullOrEmpty(name) || name.IndexOfAny(['/', '\\', '*', '?']) >= 0 || !Directory.Exists(_ecuPath))
        {
            return null;
        }

        var opts = new EnumerationOptions { MatchCasing = MatchCasing.CaseInsensitive, RecurseSubdirectories = false };
        if (Directory.EnumerateFiles(_ecuPath, name + ".prg", opts).Any())
        {
            return null;
        }

        return Directory.EnumerateFiles(_ecuPath, name + ".grp", opts).FirstOrDefault();
    }

    /// Whether name.prg is in the Ecu folder (letter case ignored, as GroupFile and the
    /// folder's own lookup ignore it): what upstream opens for a group's variant.
    bool PrgExists(string name)
    {
        if (string.IsNullOrEmpty(name) || !Directory.Exists(_ecuPath))
        {
            return false;
        }

        if (File.Exists(Path.Combine(_ecuPath, name + ".prg")))
        {
            return true;
        }

        if (name.IndexOfAny(['/', '\\', '*', '?']) >= 0)
        {
            return false;
        }

        var opts = new EnumerationOptions { MatchCasing = MatchCasing.CaseInsensitive, RecurseSubdirectories = false };
        return Directory.EnumerateFiles(_ecuPath, name + ".prg", opts).Any();
    }

    static string Sha256(string file) =>
        Convert.ToHexString(System.Security.Cryptography.SHA256.HashData(File.ReadAllBytes(file))).ToLowerInvariant();

    /// screened is the variant this request's offline jobs on the group ran on, for a live job:
    /// when the car names another, the job is not run (the new variant is stored).
    void Run(EdiabasNet ed, EdiabasNet? live, ILiveCable? cable, string ecu, string? variant, string? groupHash, string? screened, string job, string parameters, string results)
    {
        var state = ApiState.Ready;
        var current = ed;
        try
        {
            var sgbd = variant ?? ecu;
            // The group's variant this job opens: the cached one, or the one the car just named.
            var groupVariant = variant;
            if (groupHash != null && variant == null && live != null && !ReferenceEquals(live, ed))
            {
                // Offline job on a group in a live request: resolve it at the car first.
                current = live;
                EdiabasFactory.Activate(live);
                live.ResolveSgbdFile(ecu);
                sgbd = StoreVariant(ecu, groupHash, live);
                groupVariant = sgbd;
                _screened[ecu] = sgbd;
                current = ed;
            }

            if (groupVariant != null && !PrgExists(groupVariant))
            {
                // A group's variant is the name IDENTIFIKATION gave, and upstream never resolves
                // that name again: it opens <variant>.prg (EdiabasNet.cs:5378), and the job fails
                // with SYS-0000 when there is none (ExecuteJobPrivate's "Open SGBD failed",
                // :5642). Resolving it would read a .grp of that name as a group and run its
                // identification offline. Set here, so no earlier job's ErrorCodeLast is answered.
                state = ApiState.Error;
                SetError((int)EdiabasNet.ErrorCodes.EDIABAS_SYS_0000, EdiabasNet.GetErrorDescription(EdiabasNet.ErrorCodes.EDIABAS_SYS_0000));
            }
            else
            {
                EdiabasFactory.Activate(ed);
                ed.ArgBinary = Win1252.GetBytes(parameters ?? "");
                ed.ArgBinaryStd = null;
                ed.ResultsRequests = results ?? "";
                // A group's variant is opened as <variant>.prg: with the extension given,
                // ResolveSgbdFile takes the name whole (GetFileNameWithoutExtension strips only
                // .prg) and finds that .prg, as upstream's open does.
                ed.ResolveSgbdFile(groupVariant != null ? groupVariant + ".prg" : sgbd);
                string? resolved = null;
                if (groupHash != null && ReferenceEquals(ed, live))
                {
                    resolved = StoreVariant(ecu, groupHash, ed);
                }

                if (screened != null && resolved != null && !string.Equals(screened, resolved, StringComparison.OrdinalIgnoreCase))
                {
                    // The job's description was checked against another variant: it is not run.
                    // The group is now the car's variant for the rest of this request too, so a later
                    // live job on it is not refused against the stale one.
                    _screened[ecu] = resolved;
                    state = ApiState.Error;
                    SetError(NativeErrorCodes.VariantChanged,
                        $"{ecu} is {resolved} on this car, but its job was checked against {screened} (remembered from an earlier session). The job was not run. {resolved} is remembered now: run the same call once more.");
                }
                else
                {
                    if (job.StartsWith('_'))
                    {
                        // _JOBCOMMENTS, _ARGUMENTS, _RESULTS: find descriptions written in any case.
                        JobDescriptions.IgnoreCase(ed);
                    }

                    ed.ExecuteJob(job);
                    _results = ed.ResultSets;
                }
            }
        }
        catch (Exception ex)
        {
            if (_abort)
            {
                state = ApiState.Break;
            }
            else
            {
                state = ApiState.Error;
                var code = current.ErrorCodeLast != EdiabasNet.ErrorCodes.EDIABAS_ERR_NONE
                    ? current.ErrorCodeLast
                    : ex is EdiabasNet.EdiabasNetException ene ? ene.ErrorCode : EdiabasNet.ErrorCodes.EDIABAS_SYS_0000;
                // GetErrorDescription gives "" for a code it has no text for.
                var description = EdiabasNet.GetErrorDescription(code);
                SetError((int)code, string.IsNullOrEmpty(description) ? ex.Message : description);
            }
        }

        if (cable != null)
        {
            // A refusal latches whatever became of the job (even one the caller gave up on).
            LatchIfRefused(cable, ecu, job);
            state = ApplyCableReason(state, cable.Reason);
        }

        _state = state;
    }

    int ApplyCableReason(int state, KlineReason reason)
    {
        var m = MapCableReason(state, _errorCode, _errorText, reason);
        if (m.State == ApiState.Error && state != ApiState.Error)
        {
            _results = null;
        }

        SetError(m.Code, m.Text);
        return m.State;
    }

    string StoreVariant(string group, string groupHash, EdiabasNet resolved)
    {
        var variant = Path.GetFileNameWithoutExtension(resolved.SgbdFileName);
        _variants.Store(group, groupHash, variant);
        return variant;
    }

    /// libkline's reason decides the error whenever it names one: a gate refusal fails the
    /// job whatever the SGBD made of it (its trap mask can swallow the send error); a connect
    /// reason replaces EDIABAS's IFH-0018; IFH-0003 with no reason is an echo mismatch: no valid
    /// echo came back in time. Its cause is not stated (PR #105): the cable's switch not on K-line,
    /// the ignition off or the cable not seated can give it, and so can the first read after the
    /// cable is plugged in, with everything in order.
    internal static (int State, int Code, string Text) MapCableReason(int state, int code, string text, KlineReason reason)
    {
        // A send libkline could not log or record wrote nothing and latched the cable: answered
        // as a gate refusal is, with its own word (ediabasd/README.md D73).
        if (KlineTransport.Latches(reason))
        {
            return (ApiState.Error, NativeErrorCodes.GateRefused, WithReason(text, reason));
        }

        if (state != ApiState.Error)
        {
            return (state, code, text);
        }

        var native = reason switch
        {
            KlineReason.NoDevice => NativeErrorCodes.NoDevice,
            KlineReason.Locked => NativeErrorCodes.Locked,
            KlineReason.NotFtdi => NativeErrorCodes.NotFtdi,
            KlineReason.Permission => NativeErrorCodes.Permission,
            _ => 0,
        };
        if (native != 0)
        {
            return (state, native, WithReason(text, reason));
        }

        if (code == (int)EdiabasNet.ErrorCodes.EDIABAS_IFH_0003 && reason == KlineReason.Ok)
        {
            return (state, NativeErrorCodes.EchoMismatch, text);
        }

        return (state, code, text);
    }

    static string WithReason(string text, KlineReason reason) =>
        (text.Length > 0 ? text + " " : "") + "(libkline: " + Snake(reason) + ")";

    static string Snake(KlineReason r) => r switch
    {
        KlineReason.NoDevice => "no_device",
        KlineReason.NotFtdi => "not_ftdi",
        KlineReason.GateRefused => "gate_refused",
        KlineReason.NotRecorded => "not_recorded",
        KlineReason.ReplayMismatch => "replay_mismatch",
        _ => r.ToString().ToLowerInvariant(),
    };

    void SetError(int code, string text)
    {
        _errorCode = code;
        _errorText = text;
    }

    public int State() => _state;

    /// Stops the running job: EdiabasNet's abort (checked between opcodes) and libkline's
    /// transmit cancel (which ends a send or receive blocked on the cable).
    public void Break()
    {
        if (_state != ApiState.Busy)
        {
            return;
        }

        _abort = true;
        _cable?.Cancel();
    }

    public int ErrorCode() => _errorCode;

    public string ErrorText() => _errorText;

    // ------------------------------------------------------------ results

    public bool ResultSets(out int sets)
    {
        sets = 0;
        if (_state != ApiState.Ready || _results is not { Count: >= 1 })
        {
            return false;
        }

        sets = _results.Count - 1;
        return true;
    }

    public bool ResultNumber(int set, out int count)
    {
        count = 0;
        var dict = Set(set);
        if (dict == null)
        {
            return false;
        }

        count = dict.Count;
        return true;
    }

    public bool ResultName(int index, int set, out string name)
    {
        name = "";
        var dict = Set(set);
        if (dict == null || index < 1 || index > dict.Count)
        {
            return false;
        }

        name = dict.Values.ElementAt(index - 1).Name;
        return true;
    }

    public bool ResultFormat(string name, int set, out int format)
    {
        format = 0;
        var rd = Data(name, set);
        if (rd == null)
        {
            return false;
        }

        switch (rd.ResType)
        {
            case EdiabasNet.ResultType.TypeB: format = ApiResultFormat.Byte; return true;
            case EdiabasNet.ResultType.TypeW: format = ApiResultFormat.Word; return true;
            case EdiabasNet.ResultType.TypeD: format = ApiResultFormat.DWord; return true;
            case EdiabasNet.ResultType.TypeC: format = ApiResultFormat.Char; return true;
            case EdiabasNet.ResultType.TypeI: format = ApiResultFormat.Integer; return true;
            case EdiabasNet.ResultType.TypeL: format = ApiResultFormat.Long; return true;
            case EdiabasNet.ResultType.TypeR: format = ApiResultFormat.Real; return true;
            case EdiabasNet.ResultType.TypeS: format = ApiResultFormat.Text; return true;
            case EdiabasNet.ResultType.TypeY: format = ApiResultFormat.Binary; return true;
            default: return false; // 64-bit types: EDIABAS 7.3's API has no format for them.
        }
    }

    public bool ResultChar(string name, int set, out sbyte value)
    {
        var ok = Int64(name, set, out var v);
        value = (sbyte)v;
        return ok;
    }

    public bool ResultByte(string name, int set, out byte value)
    {
        var ok = Int64(name, set, out var v);
        value = (byte)v;
        return ok;
    }

    public bool ResultInt(string name, int set, out short value)
    {
        var ok = Int64(name, set, out var v);
        value = (short)v;
        return ok;
    }

    public bool ResultWord(string name, int set, out ushort value)
    {
        var ok = Int64(name, set, out var v);
        value = (ushort)v;
        return ok;
    }

    public bool ResultLong(string name, int set, out int value)
    {
        var ok = Int64(name, set, out var v);
        value = (int)v;
        return ok;
    }

    public bool ResultDWord(string name, int set, out uint value)
    {
        var ok = Int64(name, set, out var v);
        value = (uint)v;
        return ok;
    }

    public bool ResultReal(string name, int set, out double value)
    {
        value = 0;
        var rd = Data(name, set);
        switch (rd?.OpData)
        {
            case long l: value = l; return true;
            case double d: value = d; return true;
            case string s: value = EdiabasNet.StringToFloat(s); return true;
            default: return false;
        }
    }

    public bool ResultText(string name, int set, out string value)
    {
        value = "";
        var rd = Data(name, set);
        if (rd == null)
        {
            return false;
        }

        var text = rd.OpData as string ?? EdiabasNet.FormatResult(rd, "");
        if (text == null)
        {
            return false;
        }

        value = text;
        return true;
    }

    public bool ResultBinary(string name, int set, out byte[] value)
    {
        value = [];
        var rd = Data(name, set);
        if (rd is not { ResType: EdiabasNet.ResultType.TypeY, OpData: byte[] bytes })
        {
            return false;
        }

        value = (byte[])bytes.Clone();
        return true;
    }

    Dictionary<string, EdiabasNet.ResultData>? Set(int set) =>
        _state == ApiState.Ready && _results != null && set >= 0 && set < _results.Count ? _results[set] : null;

    EdiabasNet.ResultData? Data(string name, int set)
    {
        var dict = Set(set);
        return dict != null && dict.TryGetValue(name.ToUpperInvariant(), out var rd) ? rd : null;
    }

    /// As upstream's ApiInternal getResultInt64: integers, reals truncated, text parsed.
    bool Int64(string name, int set, out long value)
    {
        value = 0;
        switch (Data(name, set)?.OpData)
        {
            case long l: value = l; return true;
            case double d: value = (long)d; return true;
            case string s: value = EdiabasNet.StringToValue(s); return true;
            default: return false;
        }
    }

    static Encoding CreateWin1252()
    {
        Encoding.RegisterProvider(CodePagesEncodingProvider.Instance);
        return Encoding.GetEncoding(1252);
    }
}
