// Not upstream code.

using System;
using System.Runtime.InteropServices;

namespace EdiabasLib.Native
{
    /// libkline calls that need no open cable.
    public static unsafe class KlineLibrary
    {
        /// libkline's version; throws if the library cannot be loaded.
        public static string Version() => KlineNative.Version();

        /// The single FTDI 0403:6001 cable's device path; null when there are none or several
        /// (count says which). Opens nothing.
        public static string FindCable(out int count) => KlineNative.FindCable(out count);

        /// The cable at path without opening it: "absent", "free", "locked" (another session
        /// holds it), "unsupported" (not an FTDI FT232R) or "unknown" (an I/O error).
        public static string CableState(string path) => KlineNative.kline_cable_state(path ?? "") switch
        {
            0 => "absent",
            1 => "free",
            2 => "locked",
            3 => "unsupported",
            _ => "unknown",
        };

        /// The telegram rule version libkline's frame gate enforces.
        public static uint RuleVersion() => KlineNative.kline_rule_version();

        /// The first 12 hex digits of the SHA-256 of the allow-list built into libkline.
        public static string ListSha256_12() => Marshal.PtrToStringUTF8(KlineNative.kline_list_sha256_12());

        /// The pids of this user's other processes that have the device at path open (its cu./tty.
        /// sibling too, on macOS); empty when none. Opens nothing. Throws when libkline reports an
        /// error, so an error is never read as "nobody".
        public static int[] CableHolders(string path)
        {
            var pids = new int[16];
            while (true)
            {
                int n;
                fixed (int* p = pids)
                {
                    n = KlineNative.kline_cable_holders(path, p, (UIntPtr)pids.Length);
                }
                if (n < 0) throw new InvalidOperationException("kline_cable_holders failed for " + path);
                if (n <= pids.Length) return pids.AsSpan(0, n).ToArray();
                pids = new int[n];
            }
        }
    }
}
