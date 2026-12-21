using EdiabasLib;

namespace Census;

/// One part of a census run: INITIALISIERUNG's (the engine runs it before the job), the job's, or
/// ENDE's (the engine runs it as it is disposed). What the SGBD asked of the interface in it.
public sealed class Ds2Segment
{
    public List<uint[]> ParameterSets { get; } = [];
    public List<short[]> AnswerLens { get; } = [];
    public List<Ds2Send> Sends { get; } = [];
    /// Every interface call, in order, by member name.
    public List<string> Calls { get; } = [];
    /// The calls that would reach the car past a telegram (Ds2FakeModule.Reaching).
    public List<string> Reaching { get; } = [];
    public bool Frequent { get; set; }
}

/// A fake DS2 module for the DS2 census (the DS2 plan, task 1). It opens nothing and reaches no
/// car: it answers every request itself, records everything the SGBD asks of it, and never stops
/// a job, so a job's every send is seen (ruling P10-F4). Not upstream code.
///
/// The answer to a request to address A is `A LEN A0 f … CS` ("The fixtures' telegrams" in the
/// plan): LEN the fixed answer length when the SGBD set one (`xawlen` with a positive first
/// value), else the default this fake was built with; f the filler it was built with; CS the XOR
/// of the bytes before it. A fixed length below 4 gives that many bytes of `A LEN A0 CS` (P10-F14).
/// Each `xsetpar` returns the answer length to its default, as EdInterfaceObd's setter does.
/// Frequent mode answers ReceiveFrequent so for the last TransmitFrequent request.
///
/// What a job can ask of the interface itself it answers as the cable's interface,
/// EdInterfaceObd (K+DCAN), does with a battery on the cable (pinned 5e9efc532,
/// EdiabasLib/EdiabasLib/EdInterfaceObd.cs): xtype "OBD" (:981-987), xvers 209 (:989-995), the
/// interface name "STD:OBD" (:997-1003), xstate two bytes 00 00 (:1082-1094: byte 1 is 00 when
/// DSR is set, as it is with the cable on a battery), and IFH-0056 for the state when not
/// connected. So a job that branches on them takes the car's path. Each is recorded as a call. Raw data is
/// answered the same way and recorded as a send of kind `raw`.
///
/// A run is cut into segments (ruling P10-F5): a new one starts at each TransmitCancel(false),
/// which EdiabasNet calls at the start of every job it runs (EdiabasNet.cs:5760, INITIALISIERUNG's
/// included), and at MarkExit, which the census calls after ExecuteJob returns and before it
/// disposes the engine (whose ENDE then runs in that last segment).
public sealed class Ds2FakeModule : EdInterfaceBase
{
    /// The CaptureInterface members that stop a job because they would reach the vehicle, other
    /// than the telegram ones (TransmitData, TransmitFrequent, ReceiveFrequent), which are sends.
    public static readonly string[] Reaching =
        ["RawData", "InterfaceReset", "InterfaceBoot", "LoopTest", "GetPort", "SetPort", "SetProgramVoltage", "SwitchSiRelais"];

    public const long VoltageMillivolts = 12000;

    /// The most sends, and the most calls, one run records before ENDE, and again in ENDE (ruling
    /// P10-R7): past it nothing more is recorded and Capped is set, which the census's abort reads
    /// at the next opcode. A job that loops sending is then `incomplete`, never `constant`.
    public const int RecordCap = 4096;

    int _sendCount, _callCount;

    /// The run reached RecordCap; reset when ENDE's part starts (MarkExit).
    public bool Capped { get; private set; }

    readonly byte _filler;
    readonly int _defaultLength;
    readonly List<Ds2Segment> _segments = [new Ds2Segment()];
    bool _connected;
    uint[] _commParameter;
    short _fixedLength;
    byte[] _frequentRequest;

    public Ds2FakeModule(byte filler, int defaultAnswerLength)
    {
        _filler = filler;
        _defaultLength = defaultAnswerLength;
    }

    /// Segment 0 holds what came before the first job start (nothing, as EdiabasNet runs); each
    /// TransmitCancel(false) and MarkExit open the next.
    public IReadOnlyList<Ds2Segment> Segments => _segments;

    /// The segment ENDE's calls go to: called after ExecuteJob returns, before Dispose.
    public Ds2Segment MarkExit()
    {
        _sendCount = _callCount = 0;
        Capped = false;
        _segments.Add(new Ds2Segment());
        return Current;
    }

    Ds2Segment Current => _segments[^1];

    uint? Concept => _commParameter is { Length: > 0 } p ? p[0] : null;

    void Record(string what)
    {
        if (_callCount >= RecordCap) { Capped = true; return; }
        _callCount++;
        Current.Calls.Add(what);
        if (Array.IndexOf(Reaching, what) >= 0) Current.Reaching.Add(what);
    }

    void Send(string kind, byte[] data)
    {
        if (_sendCount >= RecordCap) { Capped = true; return; }
        _sendCount++;
        Current.Sends.Add(Ds2Census.MakeSend(kind, Concept, data ?? []));
    }

    /// `A LEN A0 f … CS`, `length` bytes (see the class comment).
    public static byte[] Answer(byte address, byte filler, int length)
    {
        if (length <= 0) return [];
        var full = new byte[Math.Max(length, 4)];
        full[0] = address;
        full[1] = unchecked((byte)length);
        full[2] = 0xA0;
        for (int i = 3; i < full.Length - 1; i++) full[i] = filler;
        byte cs = 0;
        for (int i = 0; i < full.Length - 1; i++) cs ^= full[i];
        full[^1] = cs;
        return full.AsSpan(0, length).ToArray();
    }

    byte[] AnswerTo(byte[] request) =>
        Answer(request is { Length: > 0 } ? request[0] : _filler, _filler, _fixedLength > 0 ? _fixedLength : _defaultLength);

    public override uint[] CommParameter
    {
        get => _commParameter;
        set
        {
            Record("CommParameter");
            _commParameter = value;
            _fixedLength = 0;
            Current.ParameterSets.Add(value == null ? [] : (uint[])value.Clone());
        }
    }

    public override short[] CommAnswerLen
    {
        get => base.CommAnswerLen;
        set
        {
            Record("CommAnswerLen");
            Current.AnswerLens.Add(value == null ? [] : (short[])value.Clone());
            _fixedLength = value is { Length: > 0 } && value[0] > 0 ? value[0] : (short)0;
            base.CommAnswerLen = value;
        }
    }

    public override bool IsValidInterfaceName(string name) =>
        string.Equals(name, "STD:OBD", StringComparison.OrdinalIgnoreCase);

    // The base implementations load simulation files; this class touches no file.
    public override bool InterfaceConnect() { Record("InterfaceConnect"); _connected = true; return true; }
    public override bool InterfaceDisconnect() { Record("InterfaceDisconnect"); _connected = false; return true; }
    public override bool IsSimulationMode() => false;
    public override bool LoadInterfaceSimFile() => false;
    public override bool LoadSgbdSimFile(string fileName) => false;

    public override bool TransmitData(byte[] sendData, out byte[] receiveData)
    {
        Record("TransmitData");
        Send("transmit", sendData);
        receiveData = AnswerTo(sendData);
        return true;
    }

    public override bool TransmitFrequent(byte[] sendData)
    {
        Record("TransmitFrequent");
        Current.Frequent = true;
        Send("frequent", sendData);
        _frequentRequest = sendData;
        return true;
    }

    public override bool ReceiveFrequent(out byte[] receiveData)
    {
        Record("ReceiveFrequent");
        Current.Frequent = true;
        receiveData = AnswerTo(_frequentRequest);
        return true;
    }

    // On K+DCAN it only stops EdiabasLib's own comm thread and sends nothing.
    public override bool StopFrequent() { Record("StopFrequent"); return true; }

    public override bool RawData(byte[] sendData, out byte[] receiveData)
    {
        Record("RawData");
        Send("raw", sendData);
        receiveData = AnswerTo(sendData);
        return true;
    }

    public override bool InterfaceReset() { Record("InterfaceReset"); return true; }
    public override bool InterfaceBoot() { Record("InterfaceBoot"); return true; }

    // EdiabasNet calls TransmitCancel(false) at the start of every job, and (true) on abort.
    public override bool TransmitCancel(bool cancel)
    {
        if (!cancel) _segments.Add(new Ds2Segment());
        else Record("TransmitCancel");
        return true;
    }

    public override bool BmwFastProtocol => false;
    public override string InterfaceType { get { Record("InterfaceType"); return "OBD"; } }
    public override uint InterfaceVersion { get { Record("InterfaceVersion"); return 209; } }
    public override string InterfaceName => "STD:OBD";

    public override byte[] KeyBytes { get { Record("KeyBytes"); return []; } }
    public override byte[] State
    {
        get
        {
            Record("State");
            if (!_connected)
            {
                EdiabasProtected?.SetError(EdiabasNet.ErrorCodes.EDIABAS_IFH_0056);
                return null;
            }
            return [0x00, 0x00];
        }
    }
    public override uint LoopTest { get { Record("LoopTest"); return 0; } }
    public override long BatteryVoltage { get { Record("BatteryVoltage"); return VoltageMillivolts; } }
    public override long IgnitionVoltage { get { Record("IgnitionVoltage"); return VoltageMillivolts; } }
    public override int? AdapterVersion => null;
    public override byte[] AdapterSerial => null;
    public override double? AdapterVoltage => null;

    public override long GetPort(uint index) { Record("GetPort"); return 0; }
    public override void SetPort(uint index, uint value) => Record("SetPort");
    public override void SetProgramVoltage(uint voltage) => Record("SetProgramVoltage");
    public override void SwitchSiRelais(uint time) => Record("SwitchSiRelais");

    public override bool Connected => _connected;
    public override bool IsEcuConnected => false;
}
