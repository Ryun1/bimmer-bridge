using System.Runtime.CompilerServices;
using EdiabasLib.Native;

namespace EdiabasLib.Native.Tests;

/// A KlineInterface that nobody disposes is finalized on the finalizer thread. EdInterfaceObd's
/// comm thread is static (EdInterfaceObd.cs:125), shared by every instance in the process, so a
/// finalizer that stops it acts on whichever interface is live at that moment. CI run
/// 48273448095 caught one between StartCommThread's `new Thread` and its Start: Join threw
/// ThreadStateException on the finalizer thread and the test host died.
public class KlineInterfaceFinalizerTests : IDisposable
{
    readonly Recordings _rec = new();
    readonly Thread _commThreadBefore = CommThreadProbe.Current;

    public void Dispose()
    {
        CommThreadProbe.Current = _commThreadBefore;
        _rec.Dispose();
    }

    /// Reaches EdInterfaceObd's protected static comm thread.
    sealed class CommThreadProbe : EdInterfaceObd
    {
        public static Thread Current
        {
            get => CommThread;
            set => CommThread = value;
        }
    }

    [MethodImpl(MethodImplOptions.NoInlining)]
    static (KlineTransport Transport, WeakReference Iface) Abandon(string recording, bool connect)
    {
        var transport = KlineTransport.Replay(recording);
        var iface = new KlineInterface(transport) { ComPort = "replay" };
        if (connect) Assert.True(iface.InterfaceConnectFunc("replay", null));
        return (transport, new WeakReference(iface, trackResurrection: true));
    }

    static void RunFinalizers()
    {
        GC.Collect();
        GC.WaitForPendingFinalizers();
        GC.Collect();
    }

    [Fact]
    public void AnAbandonedInterface_LeavesTheSharedCommThreadAlone()
    {
        // Another interface is between `new Thread` and Start, as in the CI crash.
        var unstarted = new Thread(() => { });
        CommThreadProbe.Current = unstarted;

        var (_, iface) = Abandon(_rec.Empty(), connect: false);
        RunFinalizers();

        // The finalizer ran (a weak reference tracking resurrection is cleared only after it),
        // and the shared slot still holds the other interface's thread.
        Assert.False(iface.IsAlive);
        Assert.Same(unstarted, CommThreadProbe.Current);
    }

    [Fact]
    public void AnAbandonedConnectedInterface_StillClosesItsPort()
    {
        var (transport, _) = Abandon(_rec.BmwFastExchange([0x82, 0x12, 0xF1, 0x1A, 0x80], [0x82, 0xF1, 0x12, 0x5A, 0x80]), connect: true);
        Assert.True(transport.WasOpened);
        Assert.True(transport.IsOpen);

        RunFinalizers();

        Assert.False(transport.IsOpen);
    }
}
