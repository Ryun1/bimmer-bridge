namespace EdiabasAgent.Core;

/// <summary>
/// The last <c>CHECK</c> line the telegram check read in XGate32.dll's log: the mode, rule
/// version and list the loaded gate reported, for /health. Shared between the EDIABAS runner
/// (which sets it) and /health (which shows it); null until a request went through the gate.
/// Thread-safe.
/// </summary>
public sealed class GateState
{
    private GateLog.Check? _last;

    public GateLog.Check? Last => Volatile.Read(ref _last);

    public void Seen(GateLog.Check check) => Volatile.Write(ref _last, check);
}
