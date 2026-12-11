using EdiabasLib;
using EdiabasLib.Native;

namespace Ediabasd;

/// The live instance's interface and what libkline says about it.
public interface ILiveCable : IDisposable
{
    EdInterfaceBase Interface { get; }

    /// libkline's reason for the first failure since the cable was made or ClearReason last
    /// ran (once latched, what latched it, GateRefused or NotRecorded, whatever ran since).
    KlineReason Reason { get; }

    /// Forgets the first failure before the next job, so Reason is that job's own; a latch stays.
    void ClearReason();

    /// What libkline's gate refused first; null until the cable latches.
    KlineRefusal? Refusal { get; }

    /// Called once, at the first refusal, on the thread that met it (the job's worker or
    /// EdiabasLib's comm thread). An exception from it is swallowed; the cable stays latched.
    Action<KlineRefusal?>? OnRefused { get; set; }

    /// Makes a send or receive blocked on the cable return now.
    void Cancel();

    /// Every frame libkline logged as handed to the cable, for every session closed so far, in
    /// order (KlineTransport.Sent).
    IReadOnlyList<KlineSentFrame> Sent { get; }

    /// False when Sent does not hold every frame (KlineTransport.SentComplete).
    bool SentComplete { get; }

    /// How many sessions were opened on the cable (KlineTransport.Opens).
    int Opens { get; }
}

/// KlineInterface on the cable (or on a replayed recording, for tests and the coverage runner).
public sealed class LiveCable : ILiveCable
{
    readonly KlineInterface _iface;

    LiveCable(KlineTransport transport, string port)
    {
        _iface = new KlineInterface(transport) { ComPort = port };
    }

    public static LiveCable Device(string port, string? recordDir, int latencyMs = 1) => new(KlineTransport.Device(port, recordDir, latencyMs), port);

    public static LiveCable Replay(string recordingPath) => new(KlineTransport.Replay(recordingPath), "replay");

    public EdInterfaceBase Interface => _iface;

    public KlineReason Reason => _iface.Transport.LastReason;

    public void ClearReason() => _iface.Transport.ClearReason();

    public KlineRefusal? Refusal => _iface.Transport.Refusal;

    public Action<KlineRefusal?>? OnRefused
    {
        get => _iface.Transport.OnRefused;
        set => _iface.Transport.OnRefused = value;
    }

    public void Cancel() => _iface.Transport.Cancel();

    public IReadOnlyList<KlineSentFrame> Sent => _iface.Transport.Sent;

    public bool SentComplete => _iface.Transport.SentComplete;

    public int Opens => _iface.Transport.Opens;

    // The interface itself is disposed with its EdiabasNet (EdInterfaceClass), which also
    // closes the transport; this only makes sure the port is closed.
    public void Dispose() => _iface.Transport.Dispose();
}
