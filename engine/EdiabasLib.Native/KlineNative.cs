// Not upstream code. P/Invoke over libkline's C ABI (kline/include/kline.h).

using System;
using System.IO;
using System.Reflection;
using System.Runtime.InteropServices;

namespace EdiabasLib.Native
{
    /// Why a libkline call failed; the numbers are kline.h's kline_reason.
    public enum KlineReason
    {
        Ok = 0,
        NoDevice = 1,
        Locked = 2,
        NotFtdi = 3,
        Permission = 4,
        GateRefused = 5,
        Io = 6,
        Timeout = 7,
        Cancelled = 8,
        ReplayMismatch = 9,
        Unsupported = 10,
        NotRecorded = 11,
    }

    internal static unsafe class KlineNative
    {
        const string Lib = "kline";

        static KlineNative()
        {
            NativeLibrary.SetDllImportResolver(typeof(KlineNative).Assembly, Resolve);
        }

        /// libkline in the application's directory (AppContext.BaseDirectory), and nowhere else:
        /// no environment variable and no search path can put another library in its place.
        internal static string LibraryPath() =>
            Path.Combine(AppContext.BaseDirectory, OperatingSystem.IsMacOS() ? "libkline.dylib" : "libkline.so");

        static IntPtr Resolve(string name, Assembly assembly, DllImportSearchPath? path)
        {
            if (name != Lib) return IntPtr.Zero;
            return NativeLibrary.Load(LibraryPath());
        }

        /// kline_refusal_t in kline.h, field for field.
        [StructLayout(LayoutKind.Sequential)]
        public struct Refusal
        {
            public uint Concept;
            public int HasConcept;
            public fixed byte What[8];
            public fixed byte Reason[24];
            public UIntPtr FrameLen;
            public fixed byte Frame[64];
        }

        [DllImport(Lib)] public static extern int kline_open_ex(string path, string recordDir, uint latencyMs, out IntPtr k);
        [DllImport(Lib)] public static extern IntPtr kline_latency(IntPtr k);
        [DllImport(Lib)] public static extern int kline_open_replay(string recordingPath, out IntPtr k);
        public const uint ReplayStrict = 1;
        [DllImport(Lib)] public static extern int kline_open_replay_ex(string recordingPath, uint flags, string recordDir, out IntPtr k);
        [DllImport(Lib)] public static extern UIntPtr kline_replay_mismatch(IntPtr k, byte* buf, UIntPtr len);
        [DllImport(Lib)] public static extern UIntPtr kline_replay_remaining(IntPtr k);
        [DllImport(Lib)] public static extern void kline_close(IntPtr k);
        [DllImport(Lib)] public static extern int kline_set_line(IntPtr k, uint baud, byte dataBits, byte parity);
        [DllImport(Lib)] public static extern int kline_set_dtr(IntPtr k, int on);
        [DllImport(Lib)] public static extern int kline_set_rts(IntPtr k, int on);
        [DllImport(Lib)] public static extern int kline_get_dsr(IntPtr k, out int dsr);
        [DllImport(Lib)] public static extern int kline_set_break(IntPtr k, int on);
        [DllImport(Lib)] public static extern int kline_set_concept(IntPtr k, uint* parameters, UIntPtr count);
        [DllImport(Lib)] public static extern int kline_set_interbyte(IntPtr k, uint ms);
        [DllImport(Lib)] public static extern int kline_send(IntPtr k, byte* data, UIntPtr len);
        [DllImport(Lib)] public static extern int kline_receive(IntPtr k, byte* buf, UIntPtr len, uint timeoutMs, uint telEndMs);
        [DllImport(Lib)] public static extern int kline_purge(IntPtr k);
        [DllImport(Lib)] public static extern void kline_cancel(IntPtr k, int on);
        [DllImport(Lib)] public static extern int kline_find_cable(byte* path, UIntPtr pathLen);
        [DllImport(Lib)] public static extern int kline_cable_state(string path);
        [DllImport(Lib)] public static extern IntPtr kline_version();
        [DllImport(Lib)] public static extern int kline_refusal(IntPtr k, out Refusal r);
        [DllImport(Lib)] public static extern uint kline_rule_version();
        [DllImport(Lib)] public static extern IntPtr kline_list_sha256_12();
        [DllImport(Lib)] public static extern int kline_cable_holders(string path, int* pids, UIntPtr cap);
        /// libkline's sent log (kline.h): how many frames this handle logged, and frame i.
        [DllImport(Lib)] public static extern UIntPtr kline_sent_count(IntPtr k);
        [DllImport(Lib)] public static extern int kline_sent_frame(IntPtr k, UIntPtr i, byte* buf, UIntPtr cap, out UIntPtr len, out uint concept, out int hasConcept, out int status);

        public static string Version() => Marshal.PtrToStringUTF8(kline_version());

        /// The single FTDI cable's path, or null with the count of cables found (0 or more than 1).
        public static string FindCable(out int count)
        {
            var buf = new byte[1024];
            fixed (byte* p = buf)
            {
                count = kline_find_cable(p, (UIntPtr)buf.Length);
            }
            if (count != 1) return null;
            var end = Array.IndexOf(buf, (byte)0);
            return System.Text.Encoding.UTF8.GetString(buf, 0, end < 0 ? buf.Length : end);
        }
    }
}
