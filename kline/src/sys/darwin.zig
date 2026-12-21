//! Darwin serial ioctls that Zig 0.16's standard library does not declare.
//! Values are for macOS arm64 and x86_64 (identical); the test checks them against the SDK.

const std = @import("std");
const builtin = @import("builtin");

/// ioctl with the request as the SDK declares it (unsigned long). std.c.ioctl takes c_int,
/// which cannot hold the IOSS* requests.
pub extern "c" fn ioctl(fd: c_int, request: c_ulong, ...) c_int;

pub const TIOCEXCL: c_ulong = 0x2000740d; // _IO('t', 13)
pub const TIOCNXCL: c_ulong = 0x2000740e; // _IO('t', 14)
pub const TIOCSBRK: c_ulong = 0x2000747b; // _IO('t', 123)
pub const TIOCCBRK: c_ulong = 0x2000747a; // _IO('t', 122)
pub const TIOCMBIS: c_ulong = 0x8004746c; // _IOW('t', 108, int)
pub const TIOCMBIC: c_ulong = 0x8004746b; // _IOW('t', 107, int)
pub const TIOCMGET: c_ulong = 0x4004746a; // _IOR('t', 106, int)
pub const IOSSIOSPEED: c_ulong = 0x80085402; // _IOW('T', 2, speed_t)
/// Takes the FTDI latency in milliseconds (unsigned long). Use 1, never 0. Resets on replug.
pub const IOSSDATALAT: c_ulong = 0x80085400; // _IOW('T', 0, unsigned long)

/// Bytes received and not yet read (an int), <sys/filio.h>. The recorder's diagnostics; purge.
pub const FIONREAD: c_ulong = 0x4004667f; // _IOR('f', 127, int)
/// Bytes written and not yet sent (an int), <sys/ttycom.h>: the tty's output queue only, not
/// what the driver or the chip holds. The recorder's diagnostics; purge.
pub const TIOCOUTQ: c_ulong = 0x40047473; // _IOR('t', 115, int)

pub const TIOCM_DTR: c_int = 0x002;
pub const TIOCM_RTS: c_int = 0x004;
pub const TIOCM_DSR: c_int = 0x100;

// <sys/termios.h>. std.c.termios types speed_t as an exhaustive enum, so a non-standard
// rate read back after IOSSIOSPEED would be illegal; this layout uses plain integers.
pub const tcflag_t = c_ulong;
pub const speed_t = c_ulong;
pub const NCCS = 20;
pub const termios = extern struct {
    c_iflag: tcflag_t,
    c_oflag: tcflag_t,
    c_cflag: tcflag_t,
    c_lflag: tcflag_t,
    c_cc: [NCCS]u8,
    c_ispeed: speed_t,
    c_ospeed: speed_t,
};
pub extern "c" fn tcgetattr(fd: c_int, t: *termios) c_int;
pub extern "c" fn tcsetattr(fd: c_int, action: c_int, t: *const termios) c_int;
pub extern "c" fn cfmakeraw(t: *termios) void;
pub extern "c" fn cfsetspeed(t: *termios, speed: speed_t) c_int;

pub const TCSANOW: c_int = 0;
pub const TCIOFLUSH: c_int = 3;
pub const VMIN = 16;
pub const VTIME = 17;
pub const IXON: tcflag_t = 0x200;
pub const IXOFF: tcflag_t = 0x400;
pub const IXANY: tcflag_t = 0x800;
pub const CSIZE: tcflag_t = 0x300;
pub const CS5: tcflag_t = 0x000;
pub const CS6: tcflag_t = 0x100;
pub const CS7: tcflag_t = 0x200;
pub const CS8: tcflag_t = 0x300;
pub const CSTOPB: tcflag_t = 0x400;
pub const CREAD: tcflag_t = 0x800;
pub const PARENB: tcflag_t = 0x1000;
pub const PARODD: tcflag_t = 0x2000;
pub const CLOCAL: tcflag_t = 0x8000;
pub const CRTSCTS: tcflag_t = 0x30000; // CCTS_OFLOW | CRTS_IFLOW

// IOKit and CoreFoundation, for finding the USB device behind a /dev node.
pub const io_object_t = c_uint;
pub const CFTypeRef = *const anyopaque;
pub const CFStringRef = *const anyopaque;
pub const CFMutableDictionaryRef = *anyopaque;
// These three are from IOKitLib.h (:112, :1013-1014), which Zig 0.16 cannot @cImport; they
// were checked with clang against the macOS 26 SDK when written.
pub const kIOMainPortDefault: c_uint = 0; // MACH_PORT_NULL
pub const kIORegistryIterateRecursively: c_uint = 1;
pub const kIORegistryIterateParents: c_uint = 2;
pub const kCFStringEncodingUTF8: u32 = 0x08000100;
pub const kCFNumberSInt32Type: isize = 3;
pub extern "c" fn IOServiceMatching(name: [*:0]const u8) ?CFMutableDictionaryRef;
pub extern "c" fn IOServiceGetMatchingServices(main_port: c_uint, matching: CFMutableDictionaryRef, existing: *io_object_t) c_int;
pub extern "c" fn IOIteratorNext(iterator: io_object_t) io_object_t;
pub extern "c" fn IOObjectRelease(object: io_object_t) c_int;
pub extern "c" fn IORegistryEntryCreateCFProperty(entry: io_object_t, key: CFStringRef, allocator: ?*const anyopaque, options: c_uint) ?CFTypeRef;
pub extern "c" fn IORegistryEntrySearchCFProperty(entry: io_object_t, plane: [*:0]const u8, key: CFStringRef, allocator: ?*const anyopaque, options: c_uint) ?CFTypeRef;
pub extern "c" fn CFStringCreateWithCString(alloc: ?*const anyopaque, cstr: [*:0]const u8, encoding: u32) ?CFStringRef;
pub extern "c" fn CFStringGetCString(str: CFStringRef, buffer: [*]u8, size: isize, encoding: u32) u8;
pub extern "c" fn CFNumberGetValue(number: CFTypeRef, the_type: isize, value: *anyopaque) u8;
pub extern "c" fn CFGetTypeID(cf: CFTypeRef) usize;
pub extern "c" fn CFStringGetTypeID() usize;
pub extern "c" fn CFNumberGetTypeID() usize;
pub extern "c" fn CFRelease(cf: CFTypeRef) void;

// libproc, for listing the processes that have the cable open. libproc.h (:85-97) does not
// @cImport in Zig 0.16 (it pulls in mach/message.h), so the functions are declared by hand from
// it; the constants and structs are checked against <sys/proc_info.h> below.
pub const PROC_ALL_PIDS: u32 = 1;
/// The pids (int each) of processes with an open reference to path, written to buffer; the
/// result is the bytes written, or -1. A null buffer gives the size needed for every process.
/// Slow (it also walks every process's memory regions and threads): holders.zig scans the
/// descriptors itself and keeps this only as its tests' oracle.
pub extern "c" fn proc_listpidspath(type: u32, typeinfo: u32, path: [*:0]const u8, pathflags: u32, buffer: ?*anyopaque, buffersize: c_int) c_int;
/// The pids of every process (zombies included), written to buffer; the result is the number
/// of pids written (not bytes), 0 on failure with errno set. A null buffer gives a count with
/// room for some more.
pub extern "c" fn proc_listallpids(buffer: ?*anyopaque, buffersize: c_int) c_int;
/// One flavor of information on process pid, written to buffer; the result is the bytes
/// written, 0 on failure with errno set (and 0 too for a list that is empty).
pub extern "c" fn proc_pidinfo(pid: c_int, flavor: c_int, arg: u64, buffer: ?*anyopaque, buffersize: c_int) c_int;
/// One flavor of information on descriptor fd of process pid; the result is the bytes written,
/// 0 on failure with errno set.
pub extern "c" fn proc_pidfdinfo(pid: c_int, fd: c_int, flavor: c_int, buffer: ?*anyopaque, buffersize: c_int) c_int;

/// proc_pidinfo flavor: the process's descriptors, a proc_fdinfo each. A null buffer gives the
/// bytes for its descriptor table and 20 more.
pub const PROC_PIDLISTFDS: c_int = 1;
/// proc_pidfdinfo flavor: a vnode descriptor's vnode_fdinfo.
pub const PROC_PIDFDVNODEINFO: c_int = 1;
/// proc_fdinfo.proc_fdtype of a descriptor on a vnode (a file, directory or device node).
pub const PROX_FDTYPE_VNODE: u32 = 1;

pub const proc_fdinfo = extern struct {
    proc_fd: i32,
    proc_fdtype: u32,
};
pub const proc_fileinfo = extern struct {
    fi_openflags: u32,
    fi_status: u32,
    fi_offset: i64,
    fi_type: i32,
    fi_guardflags: u32,
};
pub const vinfo_stat = extern struct {
    vst_dev: u32,
    vst_mode: u16,
    vst_nlink: u16,
    vst_ino: u64,
    vst_uid: u32,
    vst_gid: u32,
    vst_atime: i64,
    vst_atimensec: i64,
    vst_mtime: i64,
    vst_mtimensec: i64,
    vst_ctime: i64,
    vst_ctimensec: i64,
    vst_birthtime: i64,
    vst_birthtimensec: i64,
    vst_size: i64,
    vst_blocks: i64,
    vst_blksize: i32,
    vst_flags: u32,
    vst_gen: u32,
    vst_rdev: u32,
    vst_qspare: [2]i64,
};
pub const vnode_info = extern struct {
    vi_stat: vinfo_stat,
    vi_type: c_int,
    vi_pad: c_int,
    vi_fsid: [2]i32,
};
pub const vnode_fdinfo = extern struct {
    pfi: proc_fileinfo,
    pvi: vnode_info,
};

test "darwin ioctl constants match the SDK headers" {
    if (builtin.os.tag != .macos) return error.SkipZigTest;
    const c = @cImport({
        @cInclude("sys/ioctl.h");
        @cInclude("IOKit/serial/ioss.h");
    });
    // Checked again at compile time, so a cross-compiled `--test-no-exec` build verifies them.
    comptime {
        std.debug.assert(@as(c_ulong, c.TIOCEXCL) == TIOCEXCL);
        std.debug.assert(@as(c_ulong, 0x2000740d) == TIOCEXCL);
        std.debug.assert(@as(c_ulong, c.TIOCNXCL) == TIOCNXCL);
        std.debug.assert(@as(c_ulong, 0x2000740e) == TIOCNXCL);
        std.debug.assert(@as(c_ulong, c.TIOCSBRK) == TIOCSBRK);
        std.debug.assert(@as(c_ulong, 0x2000747b) == TIOCSBRK);
        std.debug.assert(@as(c_ulong, c.TIOCCBRK) == TIOCCBRK);
        std.debug.assert(@as(c_ulong, 0x2000747a) == TIOCCBRK);
        std.debug.assert(@as(c_ulong, c.TIOCMBIS) == TIOCMBIS);
        std.debug.assert(@as(c_ulong, 0x8004746c) == TIOCMBIS);
        std.debug.assert(@as(c_ulong, c.TIOCMBIC) == TIOCMBIC);
        std.debug.assert(@as(c_ulong, 0x8004746b) == TIOCMBIC);
        std.debug.assert(@as(c_ulong, c.TIOCMGET) == TIOCMGET);
        std.debug.assert(@as(c_ulong, c.IOSSIOSPEED) == IOSSIOSPEED);
        std.debug.assert(@as(c_ulong, 0x80085402) == IOSSIOSPEED);
        std.debug.assert(@as(c_ulong, c.IOSSDATALAT) == IOSSDATALAT);
        std.debug.assert(@as(c_ulong, 0x80085400) == IOSSDATALAT);
        std.debug.assert(@as(c_int, c.TIOCM_DTR) == TIOCM_DTR);
        std.debug.assert(@as(c_int, c.TIOCM_RTS) == TIOCM_RTS);
        std.debug.assert(@as(c_int, c.TIOCM_DSR) == TIOCM_DSR);
        std.debug.assert(@as(c_ulong, c.FIONREAD) == FIONREAD);
        std.debug.assert(@as(c_ulong, 0x4004667f) == FIONREAD);
        std.debug.assert(@as(c_ulong, c.TIOCOUTQ) == TIOCOUTQ);
        std.debug.assert(@as(c_ulong, 0x40047473) == TIOCOUTQ);
    }
    try std.testing.expectEqual(@as(c_ulong, c.TIOCEXCL), TIOCEXCL);
    try std.testing.expectEqual(@as(c_ulong, 0x2000740d), TIOCEXCL);
    try std.testing.expectEqual(@as(c_ulong, c.TIOCNXCL), TIOCNXCL);
    try std.testing.expectEqual(@as(c_ulong, 0x2000740e), TIOCNXCL);
    try std.testing.expectEqual(@as(c_ulong, c.TIOCSBRK), TIOCSBRK);
    try std.testing.expectEqual(@as(c_ulong, 0x2000747b), TIOCSBRK);
    try std.testing.expectEqual(@as(c_ulong, c.TIOCCBRK), TIOCCBRK);
    try std.testing.expectEqual(@as(c_ulong, 0x2000747a), TIOCCBRK);
    try std.testing.expectEqual(@as(c_ulong, c.TIOCMBIS), TIOCMBIS);
    try std.testing.expectEqual(@as(c_ulong, 0x8004746c), TIOCMBIS);
    try std.testing.expectEqual(@as(c_ulong, c.TIOCMBIC), TIOCMBIC);
    try std.testing.expectEqual(@as(c_ulong, 0x8004746b), TIOCMBIC);
    try std.testing.expectEqual(@as(c_ulong, c.TIOCMGET), TIOCMGET);
    try std.testing.expectEqual(@as(c_ulong, c.IOSSIOSPEED), IOSSIOSPEED);
    try std.testing.expectEqual(@as(c_ulong, 0x80085402), IOSSIOSPEED);
    try std.testing.expectEqual(@as(c_ulong, c.IOSSDATALAT), IOSSDATALAT);
    try std.testing.expectEqual(@as(c_ulong, 0x80085400), IOSSDATALAT);
    try std.testing.expectEqual(@as(c_int, c.TIOCM_DTR), TIOCM_DTR);
    try std.testing.expectEqual(@as(c_int, c.TIOCM_RTS), TIOCM_RTS);
    try std.testing.expectEqual(@as(c_int, c.TIOCM_DSR), TIOCM_DSR);
    try std.testing.expectEqual(@as(c_ulong, c.FIONREAD), FIONREAD);
    try std.testing.expectEqual(@as(c_ulong, c.TIOCOUTQ), TIOCOUTQ);
}

test "darwin termios and IOKit definitions match the SDK headers" {
    if (builtin.os.tag != .macos) return error.SkipZigTest;
    const c = @cImport({
        @cInclude("termios.h");
        // IOKitLib.h and CoreFoundation.h do not translate in Zig 0.16 (mach message types).
        @cInclude("CoreFoundation/CFString.h");
        @cInclude("CoreFoundation/CFNumber.h");
    });
    comptime {
        std.debug.assert(@sizeOf(c.struct_termios) == @sizeOf(termios));
        std.debug.assert(@offsetOf(c.struct_termios, "c_ispeed") == @offsetOf(termios, "c_ispeed"));
        std.debug.assert(@sizeOf(c.tcflag_t) == @sizeOf(tcflag_t));
        std.debug.assert(@sizeOf(c.speed_t) == @sizeOf(speed_t));
        std.debug.assert(c.NCCS == NCCS);
        std.debug.assert(c.TCSANOW == TCSANOW);
        std.debug.assert(c.TCIOFLUSH == TCIOFLUSH);
        std.debug.assert(c.VMIN == VMIN);
        std.debug.assert(c.VTIME == VTIME);
        std.debug.assert(c.IXON == IXON);
        std.debug.assert(c.IXOFF == IXOFF);
        std.debug.assert(c.IXANY == IXANY);
        std.debug.assert(c.CSIZE == CSIZE);
        std.debug.assert(c.CS5 == CS5);
        std.debug.assert(c.CS6 == CS6);
        std.debug.assert(c.CS7 == CS7);
        std.debug.assert(c.CS8 == CS8);
        std.debug.assert(c.CSTOPB == CSTOPB);
        std.debug.assert(c.CREAD == CREAD);
        std.debug.assert(c.PARENB == PARENB);
        std.debug.assert(c.PARODD == PARODD);
        std.debug.assert(c.CLOCAL == CLOCAL);
        std.debug.assert(c.CRTSCTS == CRTSCTS);
        std.debug.assert(c.kCFStringEncodingUTF8 == kCFStringEncodingUTF8);
        std.debug.assert(c.kCFNumberSInt32Type == kCFNumberSInt32Type);
    }
}

test "darwin libproc constants match the SDK headers" {
    if (builtin.os.tag != .macos) return error.SkipZigTest;
    const c = @cImport(@cInclude("sys/proc_info.h"));
    comptime {
        std.debug.assert(c.PROC_ALL_PIDS == PROC_ALL_PIDS);
        std.debug.assert(c.PROC_PIDLISTFDS == PROC_PIDLISTFDS);
        std.debug.assert(c.PROC_PIDFDVNODEINFO == PROC_PIDFDVNODEINFO);
        std.debug.assert(c.PROX_FDTYPE_VNODE == PROX_FDTYPE_VNODE);
        std.debug.assert(@sizeOf(c.struct_proc_fdinfo) == @sizeOf(proc_fdinfo));
        std.debug.assert(@offsetOf(c.struct_proc_fdinfo, "proc_fd") == @offsetOf(proc_fdinfo, "proc_fd"));
        std.debug.assert(@offsetOf(c.struct_proc_fdinfo, "proc_fdtype") == @offsetOf(proc_fdinfo, "proc_fdtype"));
        std.debug.assert(@sizeOf(c.struct_proc_fileinfo) == @sizeOf(proc_fileinfo));
        std.debug.assert(@sizeOf(c.struct_vinfo_stat) == @sizeOf(vinfo_stat));
        std.debug.assert(@offsetOf(c.struct_vinfo_stat, "vst_dev") == @offsetOf(vinfo_stat, "vst_dev"));
        std.debug.assert(@offsetOf(c.struct_vinfo_stat, "vst_ino") == @offsetOf(vinfo_stat, "vst_ino"));
        std.debug.assert(@offsetOf(c.struct_vinfo_stat, "vst_rdev") == @offsetOf(vinfo_stat, "vst_rdev"));
        std.debug.assert(@sizeOf(@FieldType(c.struct_vinfo_stat, "vst_dev")) == @sizeOf(u32));
        std.debug.assert(@sizeOf(@FieldType(c.struct_vinfo_stat, "vst_ino")) == @sizeOf(u64));
        std.debug.assert(@sizeOf(c.struct_vnode_info) == @sizeOf(vnode_info));
        std.debug.assert(@offsetOf(c.struct_vnode_info, "vi_stat") == @offsetOf(vnode_info, "vi_stat"));
        std.debug.assert(@sizeOf(c.struct_vnode_fdinfo) == @sizeOf(vnode_fdinfo));
        std.debug.assert(@offsetOf(c.struct_vnode_fdinfo, "pvi") == @offsetOf(vnode_fdinfo, "pvi"));
        // stat's st_dev and st_ino, which holders.zig compares with vst_dev and vst_ino.
        std.debug.assert(@sizeOf(std.c.dev_t) == @sizeOf(u32));
        std.debug.assert(@sizeOf(std.c.ino_t) == @sizeOf(u64));
    }
}
