// Not upstream code. Binds EdInterfaceObd's public transport delegates to libkline.

using System;
using System.Runtime.InteropServices;
using System.Threading;

namespace EdiabasLib.Native
{
    /// What libkline's gate refused first: what ("send", "concept", "break" or "line"), the
    /// rule's reason or libkline's "line_settings", the concept declared then (null if none), and
    /// for a send the frame as upper-case hex pairs separated by spaces (its first 64 bytes) with
    /// its whole length.
    public sealed record KlineRefusal(string What, string Reason, uint? Concept, string FrameHex, int FrameLength);

    /// How a frame libkline logged went (kline.h, kline_sent_frame): written whole (on a replay,
    /// matched), failed (the write failed, perhaps part-way; on a replay, mismatched), or
    /// cancelled part-way.
    public enum KlineSentStatus
    {
        Sent = 0,
        Failed = 1,
        Cancelled = 2,
    }

    /// One frame libkline logged as handed to the cable, before any byte was written: the
    /// concept in force (null if none), the whole frame, and how the write went.
    public sealed record KlineSentFrame(uint? Concept, byte[] Bytes, KlineSentStatus Status);

    /// The cable (or a replayed recording) behind one EdInterfaceObd. EdiabasLib opens it on
    /// the SGBD's xconnect and closes it on disconnect. Every failure keeps libkline's reason,
    /// because EdiabasLib reduces them all to IFH-0018 (connect) and IFH-0003 (send).
    public sealed unsafe class KlineTransport : IDisposable
    {
        readonly string _path;
        readonly string _recordDir;
        readonly string _replayPath;
        readonly bool _strict;
        readonly int _latencyMs;
        static volatile string _lastOpenLatency;
        readonly object _handleLock = new object();
        IntPtr _handle;
        uint[] _concept;
        volatile KlineReason _first = KlineReason.Ok;
        volatile bool _latched;
        volatile KlineReason _latchedBy = KlineReason.GateRefused;
        volatile KlineRefusal _refusal;
        int _notified;
        static volatile string _lastOpenPath;
        volatile bool _wasOpened;
        volatile string _replayMismatch;
        volatile int _replayRemaining;
        volatile int _replayOpens;
        volatile int _opens;
        readonly System.Collections.Generic.List<KlineSentFrame> _sent = new();
        volatile bool _sentOverflow;

        /// The most frames Sent keeps (libkline's own cap for one handle); past it SentComplete
        /// is false.
        public const int MaxSentFrames = 4096;

        KlineTransport(string path, string recordDir, string replayPath, bool strict, int latencyMs)
        {
            _path = path;
            _recordDir = recordDir;
            _replayPath = replayPath;
            _strict = strict;
            _latencyMs = latencyMs;
        }

        /// The cable at path, recorded to recordDir if set, with the FTDI latency timer at
        /// latencyMs (1 or 16; libkline refuses anything else). EdInterfaceObd's ComPort is
        /// ignored: the transport opens only the path it was made with.
        public static KlineTransport Device(string path, string recordDir, int latencyMs = 1) => new KlineTransport(path, recordDir, null, false, latencyMs);

        /// A recording in place of the cable; the port name is ignored. Strict, every call must
        /// be the recording's next event with the same values; lenient, only the sends are
        /// matched (kline.h, kline_open_replay_ex). With recordDir set the replayed session is
        /// itself recorded there, as a device session is.
        public static KlineTransport Replay(string recordingPath, bool strict = false, string recordDir = null) =>
            new KlineTransport(null, recordDir, recordingPath, strict, 1);

        /// True once Connect has opened the device or the recording.
        public bool WasOpened => _wasOpened;

        /// How many times Connect has opened the recording: 0 until the first open, kept after
        /// Disconnect. A strict replay is one session; each open starts the recording again at
        /// its first event, so more than one open compares a later session with the first one's events.
        public int ReplayOpens => _replayOpens;

        /// How many times Connect has opened the device or the recording (a session), kept
        /// after Disconnect.
        public int Opens => _opens;

        /// Every frame libkline logged on this transport's sessions, in order: a session's are
        /// copied when it is closed (Disconnect), so an open session's are not in yet. Kept
        /// after Disconnect, across sessions, as ReplayMismatch is. A frame the gate refused, or
        /// one libkline could not log, was never written and is not here.
        public System.Collections.Generic.IReadOnlyList<KlineSentFrame> Sent
        {
            get
            {
                lock (_handleLock)
                {
                    return _sent.ToArray();
                }
            }
        }

        /// False when Sent does not hold every frame: more than MaxSentFrames, or one libkline
        /// could not give back.
        public bool SentComplete => !_sentOverflow;

        /// The replay's first mismatch as libkline words it (e.g. "event 1 (line): recorded
        /// 115200 8 none, asked 9600 8 even"); null when there is none. Kept after Disconnect,
        /// and across sessions: a later session never clears or replaces a mismatch an earlier
        /// one had.
        public string ReplayMismatch
        {
            get
            {
                lock (_handleLock)
                {
                    return _replayMismatch ?? (_handle != IntPtr.Zero ? ReadMismatch(_handle) : null);
                }
            }
        }

        /// The replay's events not yet used (kline.h, kline_replay_remaining); 0 on a device.
        /// Kept after Disconnect.
        public int ReplayRemaining
        {
            get
            {
                lock (_handleLock)
                {
                    return _handle != IntPtr.Zero ? ReadRemaining(_handle) : _replayRemaining;
                }
            }
        }

        static string ReadMismatch(IntPtr h)
        {
            var len = (int)KlineNative.kline_replay_mismatch(h, null, UIntPtr.Zero);
            if (len == 0) return null;
            var buf = new byte[len + 1];
            fixed (byte* p = buf)
            {
                KlineNative.kline_replay_mismatch(h, p, (UIntPtr)buf.Length);
            }
            return System.Text.Encoding.UTF8.GetString(buf, 0, len);
        }

        /// Copies the handle's sent log (kline_sent_count, kline_sent_frame) into Sent, before
        /// the handle is closed. Called under _handleLock.
        void KeepSent(IntPtr h)
        {
            var count = (ulong)KlineNative.kline_sent_count(h);
            for (ulong i = 0; i < count; i++)
            {
                if (_sent.Count >= MaxSentFrames)
                {
                    _sentOverflow = true;
                    return;
                }

                if (KlineNative.kline_sent_frame(h, (UIntPtr)i, null, UIntPtr.Zero, out var len, out _, out _, out _) != 0)
                {
                    _sentOverflow = true;
                    return;
                }

                var bytes = new byte[(int)Math.Min((ulong)len, int.MaxValue)];
                int rc;
                uint concept;
                int hasConcept;
                int status;
                fixed (byte* p = bytes)
                {
                    rc = KlineNative.kline_sent_frame(h, (UIntPtr)i, p, (UIntPtr)bytes.Length, out len, out concept, out hasConcept, out status);
                }

                if (rc != 0 || (ulong)len != (ulong)bytes.Length || status is < 0 or > 2)
                {
                    _sentOverflow = true;
                    return;
                }

                _sent.Add(new KlineSentFrame(hasConcept != 0 ? concept : null, bytes, (KlineSentStatus)status));
            }
        }

        static int ReadRemaining(IntPtr h) => (int)Math.Min((ulong)KlineNative.kline_replay_remaining(h), int.MaxValue);

        /// The latency label ("1ms", "16ms", "unsupported") of the most recent device open in
        /// this process; null before any.
        public static string LastOpenLatency => _lastOpenLatency;

        /// For tests: forget the last open's latency.
        internal static void ResetLastOpenLatency() => _lastOpenLatency = null;

        /// For tests: the path of the most recent device open attempted in this process.
        internal static string LastOpenPath => _lastOpenPath;

        public bool IsOpen => _handle != IntPtr.Zero;

        /// The first failure since this transport was made or ClearReason last ran (receive
        /// timeouts aside, which are routine), and from the first latch on what latched it,
        /// whatever followed: GateRefused, or NotRecorded (a send libkline could not log or
        /// record, which it did not write; ediabasd/README.md D73).
        public KlineReason LastReason => _latched ? _latchedBy : _first;

        /// Whether a reason latches the transport: a gate refusal, or a send libkline could not
        /// log or record; after either nothing more is handed to libkline.
        public static bool Latches(KlineReason r) => r is KlineReason.GateRefused or KlineReason.NotRecorded;

        /// Forgets the first failure, so the next job's LastReason is its own. A latch stays:
        /// LastReason is what latched and Refusal is kept. Not called from
        /// TransmitCancel(false), which EdiabasNet runs inside a job's INIT.
        public void ClearReason() => _first = KlineReason.Ok;

        /// What the gate refused first; null until this transport has latched. Kept after the
        /// port closes. A send libkline could not log or record is a send refused for
        /// "not_recorded", with no concept and no frame.
        public KlineRefusal Refusal => _refusal;

        /// Called once, the first time the transport latches, with what was refused (null if
        /// libkline could not say), on whichever thread met the refusal: the job's worker or EdiabasLib's
        /// comm thread. An exception from it is swallowed; the transport stays latched.
        public Action<KlineRefusal> OnRefused { get; set; }

        /// Makes a blocked send or receive return now. EdiabasNet clears it through
        /// TransmitCancel(false) when the next job starts.
        public void Cancel()
        {
            lock (_handleLock)
            {
                if (_handle != IntPtr.Zero) KlineNative.kline_cancel(_handle, 1);
            }
        }

        /// The SGBD's communication parameters (CommParameter); [0] is the concept the frame
        /// gate checks. Kept and declared again at connect if set before the port opened.
        public void SetConcept(uint[] parameters)
        {
            _concept = parameters == null ? null : (uint[])parameters.Clone();
            if (_handle != IntPtr.Zero) Declare();
        }

        bool Declare()
        {
            var p = _concept ?? Array.Empty<uint>();
            fixed (uint* ptr = p)
            {
                return Check(KlineNative.kline_set_concept(_handle, ptr, (UIntPtr)p.Length));
            }
        }

        bool Check(int rc)
        {
            var reason = (KlineReason)rc;
            if (reason == KlineReason.Ok) return true;
            if (Latches(reason))
            {
                if (!_latched) _latchedBy = reason;
                _latched = true;
                if (_refusal == null) _refusal = reason == KlineReason.NotRecorded ? NotRecordedRefusal : ReadRefusal();
                if (Interlocked.Exchange(ref _notified, 1) == 0)
                {
                    try
                    {
                        OnRefused?.Invoke(_refusal);
                    }
                    catch (Exception)
                    {
                        // The latch above holds whatever the callback did.
                    }
                }
            }
            if (reason != KlineReason.Timeout && _first == KlineReason.Ok) _first = reason;
            return false;
        }

        /// The latch for a send libkline could not log or record, as the Zig engine writes it.
        static readonly KlineRefusal NotRecordedRefusal = new KlineRefusal("send", "not_recorded", null, "", 0);

        /// libkline's record of the refusal, read while the handle that latched is still open.
        KlineRefusal ReadRefusal()
        {
            if (_handle == IntPtr.Zero || KlineNative.kline_refusal(_handle, out var r) != 1) return null;
            var len = (int)r.FrameLen;
            var kept = Math.Min(len, 64);
            var hex = new string[kept];
            for (var i = 0; i < kept; i++) hex[i] = r.Frame[i].ToString("X2");
            return new KlineRefusal(CString(r.What, 8), CString(r.Reason, 24),
                r.HasConcept != 0 ? r.Concept : null, string.Join(" ", hex), len);
        }

        static string CString(byte* p, int size)
        {
            var n = 0;
            while (n < size && p[n] != 0) n++;
            return System.Text.Encoding.ASCII.GetString(p, n);
        }

        public void Bind(EdInterfaceObd iface)
        {
            iface.InterfaceConnectFunc = Connect;
            iface.InterfaceDisconnectFunc = Disconnect;
            iface.InterfaceTransmitCancelFunc = TransmitCancel;
            iface.InterfaceSetConfigFunc = SetConfig;
            // Once latched, nothing that moves a line reaches libkline, even with no port open
            // (Connect then opens none). Releasing a break still passes.
            iface.InterfaceSetDtrFunc = on => _latched ? Check((int)KlineReason.GateRefused) : Check(KlineNative.kline_set_dtr(_handle, on ? 1 : 0));
            iface.InterfaceSetRtsFunc = on => _latched ? Check((int)KlineReason.GateRefused) : Check(KlineNative.kline_set_rts(_handle, on ? 1 : 0));
            iface.InterfaceGetDsrFunc = GetDsr;
            iface.InterfaceSetBreakFunc = on => _latched && on ? Check((int)KlineReason.GateRefused) : Check(KlineNative.kline_set_break(_handle, on ? 1 : 0));
            iface.InterfaceSetInterByteTimeFunc = ms => Check(KlineNative.kline_set_interbyte(_handle, (uint)Math.Max(0, ms)));
            iface.InterfacePurgeInBufferFunc = () => Check(KlineNative.kline_purge(_handle));
            iface.InterfaceAdapterEchoFunc = () => true;
            iface.InterfaceSendDataFunc = SendData;
            iface.InterfaceReceiveDataFunc = ReceiveData;
            // Left unset on purpose: no ignition query (it would send an F1 F1 FA frame). With
            // send-pulse unset EdiabasLib times wake-ups with break itself; libkline refuses a
            // break without an accepted concept, and EdiabasLib refuses concepts 0 to 3 while
            // AdapterEcho is true.
        }

        /// Opens the port, or keeps it open: every SGBD's INIT runs xconnect, and upstream's own
        /// transports stay connected when already open (EdInterfaceObd.cs:1572). A gate refusal
        /// stays latched for the life of this transport (one request): once latched, a connect
        /// opens nothing and fails, since an open sets the line and may raise DTR and RTS. port
        /// (EdInterfaceObd's ComPort) is ignored: the transport opens the path it was made with.
        /// A concept declared before the port opened is judged here, and a refusal fails the
        /// connect and closes the port.
        bool Connect(string port, object parameter)
        {
            if (_latched) return Check((int)KlineReason.GateRefused);
            if (_handle != IntPtr.Zero)
            {
                return true;
            }

            IntPtr h;
            if (_replayPath == null) _lastOpenPath = _path;
            var rc = _replayPath != null
                ? KlineNative.kline_open_replay_ex(_replayPath, _strict ? KlineNative.ReplayStrict : 0u, _recordDir, out h)
                : KlineNative.kline_open_ex(_path ?? "", _recordDir, _latencyMs < 0 ? 0u : (uint)_latencyMs, out h);
            if (!Check(rc)) return false;
            if (_replayPath == null) _lastOpenLatency = Marshal.PtrToStringUTF8(KlineNative.kline_latency(h));
            lock (_handleLock) _handle = h;
            _wasOpened = true;
            _opens++;
            if (_replayPath != null) _replayOpens++;
            if (_concept != null && !Declare())
            {
                Disconnect();
                return false;
            }
            return true;
        }

        bool Disconnect()
        {
            lock (_handleLock)
            {
                if (_handle != IntPtr.Zero)
                {
                    // The sent log first, and the handle closed whatever throws: a log that
                    // could not be copied makes SentComplete false (fail closed).
                    try
                    {
                        try
                        {
                            KeepSent(_handle);
                        }
                        catch (Exception)
                        {
                            _sentOverflow = true;
                        }

                        _replayMismatch ??= ReadMismatch(_handle);
                        _replayRemaining = ReadRemaining(_handle);
                    }
                    finally
                    {
                        KlineNative.kline_close(_handle);
                        _handle = IntPtr.Zero;
                    }
                }
                _handle = IntPtr.Zero;
            }
            return true;
        }

        bool TransmitCancel(bool cancel)
        {
            lock (_handleLock)
            {
                if (_handle != IntPtr.Zero) KlineNative.kline_cancel(_handle, cancel ? 1 : 0);
            }
            return true;
        }

        EdInterfaceObd.InterfaceErrorResult SetConfig(EdInterfaceObd.Protocol protocol, int baudRate, int dataBits, EdInterfaceObd.SerialParity parity, bool allowBitBang)
        {
            if (_latched)
            {
                Check((int)KlineReason.GateRefused);
                return EdInterfaceObd.InterfaceErrorResult.ConfigError;
            }
            if (protocol != EdInterfaceObd.Protocol.Uart || baudRate <= 0 || dataBits < 5 || dataBits > 8)
                return EdInterfaceObd.InterfaceErrorResult.ConfigError;
            byte par;
            switch (parity)
            {
                case EdInterfaceObd.SerialParity.None: par = 0; break;
                case EdInterfaceObd.SerialParity.Even: par = 1; break;
                case EdInterfaceObd.SerialParity.Odd: par = 2; break;
                default: return EdInterfaceObd.InterfaceErrorResult.ConfigError;
            }
            return Check(KlineNative.kline_set_line(_handle, (uint)baudRate, (byte)dataBits, par))
                ? EdInterfaceObd.InterfaceErrorResult.NoError
                : EdInterfaceObd.InterfaceErrorResult.ConfigError;
        }

        bool GetDsr(out bool dsr)
        {
            var ok = Check(KlineNative.kline_get_dsr(_handle, out var v));
            dsr = v != 0;
            return ok;
        }

        bool SendData(byte[] sendData, int length, bool setDtr, double dtrTimeCorr)
        {
            // Only concepts 1-3 raise DTR during a send on an echoing cable
            // (EdInterfaceObd.cs:555/627/665); they are out of scope.
            if (setDtr)
            {
                Check((int)KlineReason.Unsupported);
                return false;
            }
            if (_latched) return Check((int)KlineReason.GateRefused);
            if (length < 0 || length > sendData.Length) return Check((int)KlineReason.Io);
            fixed (byte* p = sendData)
            {
                return Check(KlineNative.kline_send(_handle, p, (UIntPtr)length));
            }
        }

        bool ReceiveData(byte[] receiveData, int offset, int length, int timeout, int timeoutTelEnd, EdiabasNet ediabasLog)
        {
            if (length <= 0) return true;
            if (offset < 0 || offset + length > receiveData.Length) return Check((int)KlineReason.Io);
            fixed (byte* p = receiveData)
            {
                return Check(KlineNative.kline_receive(_handle, p + offset, (UIntPtr)length,
                    (uint)Math.Max(0, timeout), (uint)Math.Max(0, timeoutTelEnd)));
            }
        }

        public void Dispose() => Disconnect();
    }
}
