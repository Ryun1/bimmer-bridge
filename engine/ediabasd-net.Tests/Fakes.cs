using EdiabasAgent.Core;
using EdiabasLib;
using EdiabasLib.Native;
using Ediabasd;

namespace Ediabasd.Tests;

/// An interface that opens nothing. TransmitData either blocks until the cable is cancelled
/// (then fails) or fails at once; everything else answers harmlessly.
public sealed class FakeInterface : EdInterfaceBase
{
    public ManualResetEventSlim Cancelled { get; } = new(false);
    public bool BlockOnTransmit { get; set; }

    /// Runs on the job's worker thread as TransmitData starts, before it blocks.
    public Action? Transmitting { get; set; }

    /// Runs when the interface is disposed (its EdiabasNet closing, after the SGBD's ENDE).
    public Action? Disposing { get; set; }

    bool _connected;

    protected override void Dispose(bool disposing)
    {
        Disposing?.Invoke();
        Disposing = null;
        base.Dispose(disposing);
    }

    public override bool IsValidInterfaceName(string name) => name == "FAKE";
    public override bool InterfaceConnect() { _connected = true; return true; }
    public override bool InterfaceDisconnect() { _connected = false; return true; }
    public override bool IsSimulationMode() => false;
    public override bool LoadInterfaceSimFile() => false;
    public override bool LoadSgbdSimFile(string fileName) => false;
    public override bool InterfaceReset() => true;
    public override bool InterfaceBoot() => true;

    public override bool TransmitData(byte[] sendData, out byte[] receiveData)
    {
        receiveData = Array.Empty<byte>();
        Transmitting?.Invoke();
        if (BlockOnTransmit) Cancelled.Wait(TimeSpan.FromSeconds(30));
        Ediabas.SetError(EdiabasNet.ErrorCodes.EDIABAS_IFH_0003);
        return false;
    }

    public override bool TransmitFrequent(byte[] sendData) => false;
    public override bool ReceiveFrequent(out byte[] receiveData) { receiveData = Array.Empty<byte>(); return false; }
    public override bool StopFrequent() => true;
    public override bool RawData(byte[] sendData, out byte[] receiveData) { receiveData = Array.Empty<byte>(); return false; }
    public override bool TransmitCancel(bool cancel) => true;
    public override bool BmwFastProtocol => false;
    public override string InterfaceType => "FAKE";
    public override uint InterfaceVersion => 0;
    public override string InterfaceName => "FAKE";
    public override string InterfaceVerName => "fake";
    public override byte[] KeyBytes => Array.Empty<byte>();
    public override byte[] State => Array.Empty<byte>();
    public override uint LoopTest => 0;
    public override long BatteryVoltage => 12000;
    public override long IgnitionVoltage => 12000;
    public override int? AdapterVersion => null;
    public override byte[]? AdapterSerial => null;
    public override double? AdapterVoltage => null;
    public override long GetPort(uint index) => 0;
    public override void SetPort(uint index, uint value) { }
    public override void SetProgramVoltage(uint voltage) { }
    public override void SwitchSiRelais(uint time) { }
    public override bool Connected => _connected;
    public override bool IsEcuConnected => false;
}

public sealed class FakeCable : ILiveCable
{
    public FakeCable(EdInterfaceBase iface) => Interface = iface;
    public EdInterfaceBase Interface { get; }
    public KlineReason Reason { get; set; }
    public KlineRefusal? Refusal { get; set; }
    public Action<KlineRefusal?>? OnRefused { get; set; }
    public int CancelCount { get; private set; }
    public bool Disposed { get; private set; }
    public IReadOnlyList<KlineSentFrame> Sent { get; set; } = [];
    public bool SentComplete { get; set; } = true;
    public int Opens { get; set; }

    /// What KlineTransport does at its first refusal (a gate refusal, or a send libkline could
    /// not log or record): latch, then call OnRefused.
    public void Refuse(KlineRefusal? refusal, KlineReason reason = KlineReason.GateRefused)
    {
        Reason = reason;
        Refusal = refusal;
        OnRefused?.Invoke(refusal);
    }

    /// What KlineTransport.ClearReason does: forgets the reason unless latched.
    public void ClearReason()
    {
        if (!KlineTransport.Latches(Reason)) Reason = KlineReason.Ok;
    }

    public void Cancel()
    {
        CancelCount++;
        (Interface as FakeInterface)?.Cancelled.Set();
    }

    /// Makes Dispose throw (after marking the cable disposed).
    public bool ThrowOnDispose { get; set; }

    public void Dispose()
    {
        Disposed = true;
        if (ThrowOnDispose) throw new IOException("the cable could not be closed");
    }
}

/// Hosts for tests that never depend on what is plugged into the machine: no other process
/// holds the cable, and libkline's gate is taken to be this engine's own (one HostTests test
/// asks the real library). HostTests.Config names a port that does not exist.
public static class TestHost
{
    public const string NoPort = "/dev/does-not-exist-ediabasd";

    public static (uint Version, string List) OwnGate() =>
        ((uint)TelegramRule.Embedded.Version!.Value, TelegramRule.Embedded.Sha256![..12]);

    public static IReadOnlyList<CableHolder> NoHolders(string port) => [];

    public static EdiabasdHost Create(NativeConfig config, Func<ILiveCable>? liveCable = null, IRefusalLatch? latch = null) =>
        new(config, liveCable, latch, OwnGate, NoHolders);
}

/// Counts how often the live cable is created, so tests can show describe never creates it.
public sealed class CableFactory
{
    readonly Func<ILiveCable> _make;
    public CableFactory(Func<ILiveCable> make) => _make = make;
    public int Calls { get; private set; }
    public ILiveCable? Last { get; private set; }

    public ILiveCable Make()
    {
        Calls++;
        Last = _make();
        return Last;
    }
}
