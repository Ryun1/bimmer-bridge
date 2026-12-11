using EdiabasLib.Native;

namespace EdiabasLib.Native.Tests;

/// EdInterfaceObd driven through its public transport setters, bound to libkline. Every test
/// uses a replay recording or a device path that does not exist: nothing opens a real cable.
public class KlineInterfaceTests : IDisposable
{
    static readonly byte[] Ident = [0x82, 0x12, 0xF1, 0x1A, 0x80];
    static readonly byte[] IdentResponse = [0x82, 0xF1, 0x12, 0x5A, 0x80];
    static readonly byte[] Second = [0x82, 0xF1, 0x12, 0x5A, 0x81];
    static readonly byte[] ClearFaults = [0x83, 0x12, 0xF1, 0x14, 0xFF, 0xFF];

    readonly Recordings _rec = new();

    public void Dispose() => _rec.Dispose();

    static (EdiabasNet Ed, KlineInterface Iface) Create(KlineTransport transport, string port = "replay")
    {
        var iface = new KlineInterface(transport) { ComPort = port };
        var ed = EdiabasFactory.Create(TestPaths.UpstreamTestEcu, iface, noInitForVJobs: true);
        return (ed, iface);
    }

    /// TransmitData as BEST's xsend calls it: room for the checksum, which EdiabasLib fills in.
    static bool Transmit(KlineInterface iface, byte[] request, out byte[] response)
    {
        var buf = new byte[request.Length + 1];
        request.CopyTo(buf, 0);
        try
        {
            return iface.TransmitData(buf, out response);
        }
        catch (EdiabasNet.EdiabasNetException)
        {
            response = null;
            return false;
        }
    }

    [Fact]
    public void TransmitData_BmwFastIdent_ReturnsResponse()
    {
        var (ed, iface) = Create(KlineTransport.Replay(_rec.BmwFastExchange(Ident, IdentResponse)));
        using (ed)
        {
            Assert.True(iface.InterfaceConnect());
            iface.CommParameter = (uint[])EdInterfaceBase.CommParameterBmwFast.Clone();
            Assert.True(Transmit(iface, Ident, out var response), "TransmitData failed: " + iface.Transport.LastReason);
            Assert.Equal(Recordings.WithChecksum(IdentResponse), response.Take(IdentResponse.Length + 1).ToArray());
            Assert.Equal(KlineReason.Ok, iface.Transport.LastReason);
        }
    }

    [Fact]
    public void TransmitData_ClearFaults_RefusedAndLatched()
    {
        var (ed, iface) = Create(KlineTransport.Replay(_rec.BmwFastExchange(Ident, IdentResponse)));
        using (ed)
        {
            Assert.True(iface.InterfaceConnect());
            iface.CommParameter = (uint[])EdInterfaceBase.CommParameterBmwFast.Clone();
            Assert.False(Transmit(iface, ClearFaults, out _));
            Assert.Equal(KlineReason.GateRefused, iface.Transport.LastReason);
            Assert.False(Transmit(iface, Ident, out _));
            Assert.Equal(KlineReason.GateRefused, iface.Transport.LastReason);
        }
    }

    [Fact]
    public void TransmitData_NoConcept_Refused()
    {
        // A plain EdInterfaceObd bound to the transport never forwards the SGBD's concept, so
        // libkline has none declared: the setter's line is refused and latches (no_concept), and
        // the send after it is refused too, whatever EdiabasLib was told.
        var transport = KlineTransport.Replay(_rec.BmwFastExchange(Ident, IdentResponse));
        var iface = new EdInterfaceObd { ComPort = "replay" };
        transport.Bind(iface);
        using var ed = EdiabasFactory.Create(TestPaths.UpstreamTestEcu, iface, noInitForVJobs: true);
        Assert.True(iface.InterfaceConnect());
        // EdiabasLib reports the refused line setting itself (IFH-0041).
        try { iface.CommParameter = (uint[])EdInterfaceBase.CommParameterBmwFast.Clone(); }
        catch (EdiabasNet.EdiabasNetException) { }
        Assert.Equal("line", transport.Refusal.What);
        Assert.Equal("no_concept", transport.Refusal.Reason);
        var buf = new byte[Ident.Length + 1];
        Ident.CopyTo(buf, 0);
        bool ok;
        try { ok = iface.TransmitData(buf, out _); }
        catch (EdiabasNet.EdiabasNetException) { ok = false; }
        Assert.False(ok);
        Assert.Equal(KlineReason.GateRefused, transport.LastReason);
    }

    [Fact]
    public void LastOpenLatency_IsNullBeforeAnyOpen()
    {
        KlineTransport.ResetLastOpenLatency();
        Assert.Null(KlineTransport.LastOpenLatency);
        var (ed, iface) = Create(KlineTransport.Device("/dev/does-not-exist", null, 16), "/dev/does-not-exist");
        using (ed)
        {
            try { iface.InterfaceConnect(); }
            catch (EdiabasNet.EdiabasNetException) { }
            Assert.Null(KlineTransport.LastOpenLatency);
        }
    }

    [Fact]
    public void Connect_LatencyOtherThan1Or16_ReasonUnsupported()
    {
        var (ed, iface) = Create(KlineTransport.Device("/dev/does-not-exist", null, 5), "/dev/does-not-exist");
        using (ed)
        {
            bool connected;
            try { connected = iface.InterfaceConnect(); }
            catch (EdiabasNet.EdiabasNetException) { connected = false; }
            Assert.False(connected);
            Assert.Equal(KlineReason.Unsupported, iface.Transport.LastReason);
        }
    }

    [Fact]
    public void Connect_MissingDevice_ReasonNoDevice()
    {
        var (ed, iface) = Create(KlineTransport.Device("/dev/does-not-exist", null), "/dev/does-not-exist");
        using (ed)
        {
            bool connected;
            try { connected = iface.InterfaceConnect(); }
            catch (EdiabasNet.EdiabasNetException) { connected = false; }
            Assert.False(connected);
            Assert.Equal(KlineReason.NoDevice, iface.Transport.LastReason);
        }
    }

    [Fact]
    public void Cancel_FailsTheSend()
    {
        var (ed, iface) = Create(KlineTransport.Replay(_rec.BmwFastExchange(Ident, null)));
        using (ed)
        {
            Assert.True(iface.InterfaceConnect());
            iface.CommParameter = (uint[])EdInterfaceBase.CommParameterBmwFast.Clone();
            iface.Transport.Cancel();
            var start = DateTime.UtcNow;
            Assert.False(Transmit(iface, Ident, out _));
            Assert.True(DateTime.UtcNow - start < TimeSpan.FromSeconds(1));
            Assert.Equal(KlineReason.Cancelled, iface.Transport.LastReason);
        }
    }

    [Fact]
    public void ClearReason_ForgetsTheFirstFailure()
    {
        // One transport spans every job of a request: a failure in one must not name the next's.
        var (ed, iface) = Create(KlineTransport.Device("/dev/does-not-exist", null), "/dev/does-not-exist");
        using (ed)
        {
            try { iface.InterfaceConnect(); }
            catch (EdiabasNet.EdiabasNetException) { }
            Assert.Equal(KlineReason.NoDevice, iface.Transport.LastReason);
            iface.Transport.ClearReason();
            Assert.Equal(KlineReason.Ok, iface.Transport.LastReason);
        }
    }

    [Fact]
    public void ClearReason_LeavesTheLatch()
    {
        var (ed, iface) = Create(KlineTransport.Replay(_rec.BmwFastExchange(Ident, IdentResponse)));
        using (ed)
        {
            Assert.True(iface.InterfaceConnect());
            iface.CommParameter = (uint[])EdInterfaceBase.CommParameterBmwFast.Clone();
            Assert.False(Transmit(iface, ClearFaults, out _));
            iface.Transport.ClearReason();
            Assert.Equal(KlineReason.GateRefused, iface.Transport.LastReason);
            Assert.Equal("send", iface.Transport.Refusal.What);
            Assert.False(Transmit(iface, Ident, out _));
            Assert.Equal(KlineReason.GateRefused, iface.Transport.LastReason);
        }
    }

    [Fact]
    public void Latch_SurvivesAnotherConnect()
    {
        // The next SGBD's INIT runs xconnect again: the refusal must still hold.
        var (ed, iface) = Create(KlineTransport.Replay(_rec.BmwFastExchange(Ident, IdentResponse)));
        using (ed)
        {
            Assert.True(iface.InterfaceConnect());
            iface.CommParameter = (uint[])EdInterfaceBase.CommParameterBmwFast.Clone();
            Assert.False(Transmit(iface, ClearFaults, out _));
            bool connected;
            try { connected = iface.InterfaceConnect(); }
            catch (EdiabasNet.EdiabasNetException) { connected = false; }
            Assert.False(connected);
            Assert.Equal(KlineReason.GateRefused, iface.Transport.LastReason);
            Assert.False(Transmit(iface, Ident, out _));
            Assert.Equal(KlineReason.GateRefused, iface.Transport.LastReason);
        }
    }

    [Fact]
    public void Latch_SurvivesDisconnectAndConnect()
    {
        var (ed, iface) = Create(KlineTransport.Replay(_rec.BmwFastExchange(Ident, IdentResponse)));
        using (ed)
        {
            Assert.True(iface.InterfaceConnect());
            iface.CommParameter = (uint[])EdInterfaceBase.CommParameterBmwFast.Clone();
            Assert.False(Transmit(iface, ClearFaults, out _));
            Assert.True(iface.InterfaceDisconnect());
            // Opening the port again would set the line and could raise DTR or RTS: nothing is opened.
            bool connected;
            try { connected = iface.InterfaceConnect(); }
            catch (EdiabasNet.EdiabasNetException) { connected = false; }
            Assert.False(connected);
            Assert.False(iface.Transport.IsOpen);
            Assert.Equal(KlineReason.GateRefused, iface.Transport.LastReason);
            Assert.Equal(EdInterfaceObd.InterfaceErrorResult.ConfigError,
                iface.InterfaceSetConfigFunc(EdInterfaceObd.Protocol.Uart, 10400, 8, EdInterfaceObd.SerialParity.None, false));
            Assert.False(iface.InterfaceSetDtrFunc(true));
            Assert.False(iface.InterfaceSetRtsFunc(true));
            Assert.False(iface.InterfaceSetBreakFunc(true));
            Assert.False(Transmit(iface, Ident, out _));
            Assert.Equal(KlineReason.GateRefused, iface.Transport.LastReason);
            // What was refused is still the clear-faults send, not anything after the reconnect.
            Assert.Equal("send", iface.Transport.Refusal.What);
        }
    }

    [Fact]
    public void OnRefused_IsCalledOnce_AtTheFirstRefusal_WithItsDetails()
    {
        var (ed, iface) = Create(KlineTransport.Replay(_rec.BmwFastExchange(Ident, IdentResponse)));
        using (ed)
        {
            var seen = new List<KlineRefusal>();
            iface.Transport.OnRefused = r => seen.Add(r);
            Assert.True(iface.InterfaceConnect());
            iface.CommParameter = (uint[])EdInterfaceBase.CommParameterBmwFast.Clone();
            Assert.Empty(seen);
            Assert.False(Transmit(iface, ClearFaults, out _));
            Assert.Equal([new KlineRefusal("send", "service", 0x010Fu, "83 12 F1 14 FF FF 98", 7)], seen);
            // Later refusals (another send, a line signal) do not call it again.
            Assert.False(Transmit(iface, Ident, out _));
            Assert.False(iface.InterfaceSetDtrFunc(true));
            Assert.Single(seen);
        }
    }

    [Fact]
    public void OnRefused_ThatThrows_LeavesTheTransportLatched()
    {
        var (ed, iface) = Create(KlineTransport.Replay(_rec.BmwFastExchange(Ident, IdentResponse)));
        using (ed)
        {
            iface.Transport.OnRefused = _ => throw new IOException("the latch file could not be written");
            Assert.True(iface.InterfaceConnect());
            iface.CommParameter = (uint[])EdInterfaceBase.CommParameterBmwFast.Clone();
            Assert.False(Transmit(iface, ClearFaults, out _));
            Assert.Equal(KlineReason.GateRefused, iface.Transport.LastReason);
            Assert.Equal("send", iface.Transport.Refusal.What);
            Assert.False(Transmit(iface, Ident, out _));
            Assert.Equal(KlineReason.GateRefused, iface.Transport.LastReason);
        }
    }

    [Fact]
    public void SendPastTheSentLogsCap_IsNotRecorded_AndNothingIsSent()
    {
        // libkline logs at most 4096 frames a handle (kline.h, kline_send); the 4097th send is
        // refused before the replay sees it.
        // The transport latches on it as on a gate refusal (ediabasd/README.md D73): OnRefused
        // once, LastReason not_recorded whatever follows, and nothing more reaches libkline.
        var exchange = File.ReadAllText(_rec.BmwFastExchange(Ident, IdentResponse));
        var transport = KlineTransport.Replay(_rec.Write(string.Concat(Enumerable.Repeat(exchange, 4097))));
        var seen = new List<KlineRefusal>();
        transport.OnRefused = seen.Add;
        var (ed, iface) = Create(transport);
        using (ed)
        {
            Assert.True(iface.InterfaceConnect());
            iface.CommParameter = (uint[])EdInterfaceBase.CommParameterBmwFast.Clone();
            for (var i = 0; i < 4096; i++)
                Assert.True(Transmit(iface, Ident, out _), $"send {i + 1}: {transport.LastReason}");
            var remaining = transport.ReplayRemaining;
            Assert.False(Transmit(iface, Ident, out _));
            Assert.Equal(KlineReason.NotRecorded, transport.LastReason);
            // Latched with its own word and no frame, as the Zig engine's latch says.
            var latched = new KlineRefusal("send", "not_recorded", null, "", 0);
            Assert.Equal(latched, transport.Refusal);
            Assert.Equal([latched], seen);
            Assert.Null(transport.ReplayMismatch);

            // ClearReason keeps the latch; the next send and a reconnect reach nothing.
            transport.ClearReason();
            Assert.Equal(KlineReason.NotRecorded, transport.LastReason);
            Assert.False(Transmit(iface, Ident, out _));
            Assert.Equal(remaining, transport.ReplayRemaining);
            Assert.True(iface.InterfaceDisconnect());
            bool connected;
            try { connected = iface.InterfaceConnect(); }
            catch (EdiabasNet.EdiabasNetException) { connected = false; }
            Assert.False(connected);
            Assert.Equal(1, transport.Opens);
            Assert.Equal(KlineReason.NotRecorded, transport.LastReason);
            Assert.Single(seen);
            // The refused send was not written, so the sent log holds the 4096 that were.
            Assert.Equal(4096, transport.Sent.Count);
        }
    }

    [Fact]
    public void Ds2Concept_IsRefusedWhenSet_AndNothingIsSent()
    {
        // The recording expects nothing: a send or a line change would be a replay mismatch.
        var (ed, iface) = Create(KlineTransport.Replay(_rec.Empty()));
        using (ed)
        {
            Assert.True(iface.InterfaceConnect());
            Assert.Null(iface.Transport.Refusal);
            // The concept reaches libkline first, so EdiabasLib's line setting is refused.
            Assert.Throws<EdiabasNet.EdiabasNetException>(() => iface.CommParameter = [0x0006, 9600, 0, 0, 0, 0, 0, 0]);
            Assert.Equal(KlineReason.GateRefused, iface.Transport.LastReason);
            Assert.Equal(new KlineRefusal("concept", "ds2", 0x0006u, "", 0), iface.Transport.Refusal);
        }
    }

    [Fact]
    public void ConceptDeclaredBeforeConnect_IsJudgedAtConnect_AndARefusalFailsTheConnect()
    {
        var transport = KlineTransport.Replay(_rec.Empty());
        var (ed, iface) = Create(transport);
        using (ed)
        {
            transport.SetConcept([0x010C]);
            Assert.Equal(KlineReason.Ok, transport.LastReason);
            Assert.Null(transport.Refusal);
            bool connected;
            try { connected = iface.InterfaceConnect(); }
            catch (EdiabasNet.EdiabasNetException) { connected = false; }
            Assert.False(connected);
            Assert.False(transport.IsOpen);
            Assert.Equal(KlineReason.GateRefused, transport.LastReason);
            Assert.Equal(new KlineRefusal("concept", "unknown_concept", 0x010Cu, "", 0), transport.Refusal);
        }
    }

    [Fact]
    public void RefusedSend_KeepsTheFrame_AfterDisconnect()
    {
        var (ed, iface) = Create(KlineTransport.Replay(_rec.BmwFastExchange(Ident, IdentResponse)));
        using (ed)
        {
            Assert.True(iface.InterfaceConnect());
            iface.CommParameter = (uint[])EdInterfaceBase.CommParameterBmwFast.Clone();
            Assert.False(Transmit(iface, ClearFaults, out _));
            Assert.True(iface.InterfaceDisconnect());
            Assert.False(iface.Transport.IsOpen);
            // The frame as it reached libkline: the telegram and the checksum EdiabasLib appended.
            Assert.Equal(new KlineRefusal("send", "service", 0x010Fu, "83 12 F1 14 FF FF 98", 7), iface.Transport.Refusal);
        }
    }

    [Fact]
    public void TheTransportOpensItsOwnPath_NotTheInterfacesComPort()
    {
        var (ed, iface) = Create(KlineTransport.Device("/dev/does-not-exist-a", null), "/dev/does-not-exist-b");
        using (ed)
        {
            bool connected;
            try { connected = iface.InterfaceConnect(); }
            catch (EdiabasNet.EdiabasNetException) { connected = false; }
            Assert.False(connected);
            Assert.Equal(KlineReason.NoDevice, iface.Transport.LastReason);
            Assert.Equal("/dev/does-not-exist-a", KlineTransport.LastOpenPath);
        }
    }

    [Fact]
    public void TheLibraryPath_IsBesideTheAssembly_WhateverKlineLibSays()
    {
        var before = Environment.GetEnvironmentVariable("KLINE_LIB");
        Environment.SetEnvironmentVariable("KLINE_LIB", "/nonexistent/libkline.dylib");
        try
        {
            var file = OperatingSystem.IsMacOS() ? "libkline.dylib" : "libkline.so";
            Assert.Equal(Path.Combine(AppContext.BaseDirectory, file), KlineNative.LibraryPath());
            Assert.NotEmpty(KlineLibrary.Version());
        }
        finally
        {
            Environment.SetEnvironmentVariable("KLINE_LIB", before);
        }
    }

    [Fact]
    public void Library_ReportsTheGateItCarries()
    {
        Assert.Equal(2u, KlineLibrary.RuleVersion());
        Assert.Matches("^[0-9a-f]{12}$", KlineLibrary.ListSha256_12());
    }

    [Fact]
    public void CableHolders_MissingPathIsNobody_NullPathThrows()
    {
        Assert.Empty(KlineLibrary.CableHolders("/dev/does-not-exist"));
        Assert.Throws<InvalidOperationException>(() => KlineLibrary.CableHolders(null));
    }

    [Fact]
    public void CableHolders_NamesAChildHoldingTheFile_AndNobodyOnceItHasExited()
    {
        if (OperatingSystem.IsWindows()) return; // libkline runs on macOS and Linux
        using var held = new HeldFile();
        Assert.Equal([held.Pid], held.WaitForHolders(TimeSpan.FromSeconds(5)));
        held.Exit();
        Assert.Empty(KlineLibrary.CableHolders(held.Path));
    }

    /// The BMW-FAST ident exchange replayed leniently and recorded: the recording libkline
    /// wrote, which a strict replay accepts.
    string RecordedIdent()
    {
        var dir = _rec.NewDir();
        var (ed, iface) = Create(KlineTransport.Replay(_rec.BmwFastExchange(Ident, IdentResponse), recordDir: dir));
        using (ed)
        {
            Assert.True(iface.InterfaceConnect());
            iface.CommParameter = (uint[])EdInterfaceBase.CommParameterBmwFast.Clone();
            Assert.True(Transmit(iface, Ident, out _), "recorded run: " + iface.Transport.LastReason);
            Assert.True(iface.InterfaceDisconnect());
        }
        return Recordings.OnlyFile(dir);
    }

    [Fact]
    public void Replay_recorded_then_strict_BmwFastIdent_matches_call_for_call()
    {
        var recorded = RecordedIdent();
        var (ed, iface) = Create(KlineTransport.Replay(recorded, strict: true));
        using (ed)
        {
            Assert.True(iface.InterfaceConnect());
            iface.CommParameter = (uint[])EdInterfaceBase.CommParameterBmwFast.Clone();
            Assert.True(Transmit(iface, Ident, out var response), "strict replay: " + iface.Transport.LastReason + " " + iface.Transport.ReplayMismatch);
            Assert.Equal(Recordings.WithChecksum(IdentResponse), response.Take(IdentResponse.Length + 1).ToArray());
            Assert.True(iface.InterfaceDisconnect());
            Assert.Null(iface.Transport.ReplayMismatch);
            Assert.Equal(0, iface.Transport.ReplayRemaining);
        }
    }

    [Fact]
    public void Strict_replay_with_other_parameters_is_a_mismatch()
    {
        var recorded = RecordedIdent();
        var (ed, iface) = Create(KlineTransport.Replay(recorded, strict: true));
        using (ed)
        {
            Assert.True(iface.InterfaceConnect());
            var parameters = (uint[])EdInterfaceBase.CommParameterBmwFast.Clone();
            Assert.Equal(115200u, parameters[1]);
            parameters[1] = 9600;
            // EdiabasLib may report the refused line setting itself.
            try { iface.CommParameter = parameters; }
            catch (EdiabasNet.EdiabasNetException) { }
            Assert.False(Transmit(iface, Ident, out _));
            Assert.True(iface.InterfaceDisconnect());
            // The concept, not the line: KlineInterface declares the concept, whose params hold the baud, before it sets the line.
            Assert.Contains("(concept)", iface.Transport.ReplayMismatch);
            Assert.Contains("recorded 271,115200", iface.Transport.ReplayMismatch);
        }
    }

    [Fact]
    public void Strict_replay_keeps_the_first_sessions_mismatch_across_a_reconnect()
    {
        var recorded = RecordedIdent();
        var (ed, iface) = Create(KlineTransport.Replay(recorded, strict: true));
        using (ed)
        {
            Assert.True(iface.InterfaceConnect());
            iface.CommParameter = (uint[])EdInterfaceBase.CommParameterBmwFast.Clone();
            // Another read than the recorded one: allowed by the gate, a mismatch in the replay.
            Assert.False(Transmit(iface, [0x82, 0x12, 0xF1, 0x1A, 0x81], out _));
            Assert.True(iface.InterfaceDisconnect());
            var first = iface.Transport.ReplayMismatch;
            Assert.Contains("(send)", first);
            Assert.Contains("recorded 8212F11A80", first);
            Assert.Equal(KlineReason.ReplayMismatch, iface.Transport.LastReason);

            // A second session replays the recording from its first event and matches it all.
            // (The transport would declare the kept concept at connect, which the recording does
            // not hold there; clear it so the session starts as the recorded one did.)
            iface.Transport.SetConcept(null);
            Assert.True(iface.InterfaceConnect());
            iface.CommParameter = (uint[])EdInterfaceBase.CommParameterBmwFast.Clone();
            Assert.True(Transmit(iface, Ident, out _), "second session: " + iface.Transport.LastReason);
            Assert.Equal(first, iface.Transport.ReplayMismatch);
            Assert.True(iface.InterfaceDisconnect());

            Assert.Equal(first, iface.Transport.ReplayMismatch);
            Assert.Equal(2, iface.Transport.ReplayOpens);
        }
    }

    [Fact]
    public void Strict_replay_of_one_session_opens_the_recording_once()
    {
        var transport = KlineTransport.Replay(RecordedIdent(), strict: true);
        var (ed, iface) = Create(transport);
        using (ed)
        {
            Assert.Equal(0, transport.ReplayOpens);
            Assert.True(iface.InterfaceConnect());
            iface.CommParameter = (uint[])EdInterfaceBase.CommParameterBmwFast.Clone();
            Assert.True(Transmit(iface, Ident, out _));
            Assert.True(iface.InterfaceDisconnect());
            Assert.Equal(1, transport.ReplayOpens);
        }
    }

    [Fact]
    public void Strict_replay_stopped_early_leaves_events()
    {
        var recorded = RecordedIdent();
        var (ed, iface) = Create(KlineTransport.Replay(recorded, strict: true));
        using (ed)
        {
            Assert.True(iface.InterfaceConnect());
            iface.CommParameter = (uint[])EdInterfaceBase.CommParameterBmwFast.Clone();
            Assert.True(iface.InterfaceDisconnect());
            Assert.Null(iface.Transport.ReplayMismatch);
            Assert.True(iface.Transport.ReplayRemaining > 0);
        }
    }

    [Fact]
    public void A_transport_never_connected_was_not_opened()
    {
        var transport = KlineTransport.Replay(RecordedIdent(), strict: true);
        var (ed, iface) = Create(transport);
        using (ed)
        {
            Assert.False(transport.WasOpened);
            Assert.True(iface.InterfaceConnect());
            Assert.True(transport.WasOpened);
            Assert.True(iface.InterfaceDisconnect());
            Assert.True(transport.WasOpened);
        }
    }

    [Fact]
    public void Connect_WhenOpen_KeepsTheSession()
    {
        // Reconnecting must not restart the port (or the replay at its first event).
        var rec = _rec.Write(
            "{\"op\":\"send\",\"hex\":\"" + Convert.ToHexString(Recordings.WithChecksum(Ident)) + "\"}\n" +
            "{\"op\":\"recv\",\"hex\":\"" + Convert.ToHexString(Recordings.WithChecksum(Ident)) + Convert.ToHexString(Recordings.WithChecksum(IdentResponse)) + "\"}\n" +
            "{\"op\":\"send\",\"hex\":\"" + Convert.ToHexString(Recordings.WithChecksum(Ident)) + "\"}\n" +
            "{\"op\":\"recv\",\"hex\":\"" + Convert.ToHexString(Recordings.WithChecksum(Ident)) + Convert.ToHexString(Recordings.WithChecksum(Second)) + "\"}\n");
        var (ed, iface) = Create(KlineTransport.Replay(rec));
        using (ed)
        {
            Assert.True(iface.InterfaceConnect());
            iface.CommParameter = (uint[])EdInterfaceBase.CommParameterBmwFast.Clone();
            Assert.True(Transmit(iface, Ident, out _));
            Assert.True(iface.InterfaceConnect());
            iface.CommParameter = (uint[])EdInterfaceBase.CommParameterBmwFast.Clone();
            Assert.True(Transmit(iface, Ident, out var response), "second exchange: " + iface.Transport.LastReason);
            Assert.Equal(Recordings.WithChecksum(Second), response.Take(Second.Length + 1).ToArray());
        }
    }

    // ---- libkline's sent log, kept by the transport (S5) ------------------------------------

    [Fact]
    public void Sent_AfterDisconnect_IsTheRecordingsSends()
    {
        var transport = KlineTransport.Replay(_rec.BmwFastExchange(Ident, IdentResponse));
        var (ed, iface) = Create(transport);
        using (ed)
        {
            Assert.Empty(transport.Sent);
            Assert.Equal(0, transport.Opens);
            Assert.True(iface.InterfaceConnect());
            iface.CommParameter = (uint[])EdInterfaceBase.CommParameterBmwFast.Clone();
            Assert.True(Transmit(iface, Ident, out _), "TransmitData failed: " + transport.LastReason);
            // An open session's frames are in once it is handed back.
            Assert.Empty(transport.Sent);
            Assert.True(iface.InterfaceDisconnect());
            var frame = Assert.Single(transport.Sent);
            // The recording's send: the telegram and the checksum EdiabasLib appended.
            Assert.Equal(Recordings.WithChecksum(Ident), frame.Bytes);
            Assert.Equal(0x010Fu, frame.Concept);
            Assert.Equal(KlineSentStatus.Sent, frame.Status);
            Assert.True(transport.SentComplete);
            Assert.Equal(1, transport.Opens);
            // Kept after close, and a second disconnect adds nothing.
            Assert.True(iface.InterfaceDisconnect());
            Assert.Single(transport.Sent);
        }
    }

    [Fact]
    public void Sent_KeepsEverySessionsFrames_InOrder_AcrossAReconnect()
    {
        var transport = KlineTransport.Replay(_rec.BmwFastExchange(Ident, IdentResponse));
        var (ed, iface) = Create(transport);
        using (ed)
        {
            for (var i = 0; i < 2; i++)
            {
                Assert.True(iface.InterfaceConnect());
                iface.CommParameter = (uint[])EdInterfaceBase.CommParameterBmwFast.Clone();
                Assert.True(Transmit(iface, Ident, out _), $"session {i + 1}: {transport.LastReason}");
                Assert.True(iface.InterfaceDisconnect());
            }

            Assert.Equal(2, transport.Opens);
            Assert.Equal(2, transport.Sent.Count);
            Assert.All(transport.Sent, f => Assert.Equal(Recordings.WithChecksum(Ident), f.Bytes));
        }
    }

    [Fact]
    public void Sent_ListsAFrameTheReplayMismatched_AsFailed_AndNotARefusedOne()
    {
        var transport = KlineTransport.Replay(_rec.Empty());
        var (ed, iface) = Create(transport);
        using (ed)
        {
            Assert.True(iface.InterfaceConnect());
            iface.CommParameter = (uint[])EdInterfaceBase.CommParameterBmwFast.Clone();
            Assert.False(Transmit(iface, Ident, out _));
            Assert.Equal(KlineReason.ReplayMismatch, transport.LastReason);
            // The gate refuses this one: never handed to the cable, so not listed.
            Assert.False(Transmit(iface, ClearFaults, out _));
            Assert.True(iface.InterfaceDisconnect());
            var frame = Assert.Single(transport.Sent);
            Assert.Equal(Recordings.WithChecksum(Ident), frame.Bytes);
            Assert.Equal(KlineSentStatus.Failed, frame.Status);
        }
    }

    [Fact]
    public void Sent_IsEmpty_AndNothingOpened_WhenTheOpenFails()
    {
        // A device path that does not exist: the open fails, no session, nothing sent.
        var transport = KlineTransport.Device("/dev/does-not-exist-kline-sent", null);
        var (ed, iface) = Create(transport, "/dev/does-not-exist-kline-sent");
        using (ed)
        {
            bool connected;
            try { connected = iface.InterfaceConnect(); }
            catch (EdiabasNet.EdiabasNetException) { connected = false; }
            Assert.False(connected);
            Assert.Equal(0, transport.Opens);
            Assert.Empty(transport.Sent);
            Assert.True(transport.SentComplete);
        }
    }
}
