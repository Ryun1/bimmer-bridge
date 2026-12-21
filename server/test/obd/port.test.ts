import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { constants, fstatSync, promises as fsp } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import { afterEach, describe, expect, it } from "vitest";
import { BridgeError } from "../../src/errors.js";
import { defaultObdPolicyPath, loadObdPolicy } from "../../src/obd/policy.js";
import { O_EXLOCK, openSppPort, type Port } from "../../src/obd/port.js";

const policy = loadObdPolicy(defaultObdPolicyPath());

async function codeOf(p: Promise<unknown> | (() => unknown)): Promise<string> {
  try {
    await (typeof p === "function" ? p() : p);
  } catch (e) {
    return e instanceof BridgeError ? e.code : `not a BridgeError: ${String(e)}`;
  }
  return "resolved";
}

/**
 * A pseudo-terminal standing in for the reader's /dev/cu.* device (Node has no posix_openpt).
 * The helper prints the slave's path, then one hex line per read from the master; a hex line on
 * its stdin is written to the master (what the "reader" prints).
 */
const PTY_HELPER = `
import os, pty, select, sys
m, s = pty.openpty()
print(os.ttyname(s), flush=True)
inp = sys.stdin.buffer
while True:
    r, _, _ = select.select([m, inp], [], [])
    if inp in r:
        line = inp.readline()
        if not line:
            break
        os.write(m, bytes.fromhex(line.decode().strip()))
    if m in r:
        try:
            d = os.read(m, 1024)
        except OSError:
            break
        print(d.hex(), flush=True)
`;

class Pty {
  readonly received: string[] = [];
  private readonly child: ChildProcessWithoutNullStreams;
  readonly path: string;
  private constructor(child: ChildProcessWithoutNullStreams, path: string) {
    this.child = child;
    this.path = path;
  }

  static async start(): Promise<Pty> {
    const child = spawn("python3", ["-I", "-c", PTY_HELPER], { stdio: ["pipe", "pipe", "pipe"] });
    let out = "";
    const path = await new Promise<string>((resolve, reject) => {
      child.once("error", reject);
      child.stdout.on("data", (d: Buffer) => {
        out += d.toString();
        const nl = out.indexOf("\n");
        if (nl >= 0) resolve(out.slice(0, nl).trim());
      });
    });
    const pty = new Pty(child, path);
    out = out.slice(out.indexOf("\n") + 1);
    const take = () => {
      let nl: number;
      while ((nl = out.indexOf("\n")) >= 0) {
        pty.received.push(Buffer.from(out.slice(0, nl).trim(), "hex").toString("latin1"));
        out = out.slice(nl + 1);
      }
    };
    take();
    child.stdout.removeAllListeners("data");
    child.stdout.on("data", (d: Buffer) => {
      out += d.toString();
      take();
    });
    return pty;
  }

  /** Everything the port wrote, joined. */
  text(): string {
    return this.received.join("");
  }

  /** The "reader" prints `s`. */
  print(s: string): void {
    this.child.stdin.write(`${Buffer.from(s, "latin1").toString("hex")}\n`);
  }

  stop(): void {
    this.child.stdin.end();
    this.child.kill();
  }
}

const until = async (cond: () => boolean, ms = 1000) => {
  const end = Date.now() + ms;
  while (!cond() && Date.now() < end) await new Promise((r) => setTimeout(r, 5));
};

describe.skipIf(process.platform !== "darwin")("openSppPort on a pty (macOS)", () => {
  let pty: Pty | undefined;
  let port: Port | undefined;
  afterEach(() => {
    port?.close();
    pty?.stop();
    port = undefined;
    pty = undefined;
  });

  it("writes ATI as ATI\\r, and reads what the reader prints", async () => {
    pty = await Pty.start();
    port = await openSppPort(pty.path, policy);
    const chunks: string[] = [];
    port.onData((c) => chunks.push(c.toString("latin1")));
    port.write("ATI");
    await until(() => pty!.text().length >= 4);
    expect(pty.text()).toBe("ATI\r");
    pty.print("ELM327 v1.5\r\r>");
    await until(() => chunks.join("").endsWith(">"));
    // Raw mode: CR is not turned into LF, nothing is echoed back by the line discipline.
    expect(chunks.join("")).toBe("ELM327 v1.5\r\r>");
  });

  it("refuses 04 with [obd_line_refused] and nothing reaches the reader", async () => {
    pty = await Pty.start();
    port = await openSppPort(pty.path, policy);
    expect(await codeOf(() => port!.write("04"))).toBe("obd_line_refused");
    port.write("ATRV");
    await until(() => pty!.text().length >= 5);
    expect(pty.text()).toBe("ATRV\r");
  });

  it("openSppPort is [obd_reader_unavailable] while another open holds the device's O_EXLOCK", async () => {
    pty = await Pty.start();
    const held = await fsp.open(pty.path, constants.O_RDONLY | constants.O_NOCTTY | constants.O_NONBLOCK | O_EXLOCK);
    try {
      expect(await codeOf(openSppPort(pty.path, policy))).toBe("obd_reader_unavailable");
    } finally {
      await held.close();
    }
  });

  it("while a port is open, the device's O_EXLOCK is held: another O_EXLOCK open fails with EAGAIN; after close() it is free", async () => {
    pty = await Pty.start();
    port = await openSppPort(pty.path, policy);
    // The stream is live (libuv has reopened the tty by now): the lock must outlast that.
    port.write("ATI");
    await until(() => pty!.text().length >= 4);
    const lockFlags = constants.O_RDONLY | constants.O_NOCTTY | constants.O_NONBLOCK | O_EXLOCK;
    const second = await fsp.open(pty.path, lockFlags).then(
      async (h) => {
        await h.close();
        return "opened";
      },
      (e: NodeJS.ErrnoException) => e.code,
    );
    expect(second).toBe("EAGAIN");
    expect(await codeOf(openSppPort(pty.path, policy))).toBe("obd_reader_unavailable");
    port.close();
    port = undefined;
    let after = "";
    const tryOpen = async () => {
      after = await fsp.open(pty!.path, lockFlags).then(
        async (h) => {
          await h.close();
          return "opened";
        },
        (e: NodeJS.ErrnoException) => e.code ?? "error",
      );
    };
    for (let i = 0; i < 100 && after !== "opened"; i++) {
      await tryOpen();
      if (after !== "opened") await new Promise((r) => setTimeout(r, 10));
    }
    expect(after).toBe("opened");
  });

  it("a missing device is [obd_reader_unavailable]", async () => {
    expect(await codeOf(openSppPort("/dev/cu.no-such-reader-here", policy))).toBe("obd_reader_unavailable");
  });

  it("close() reports through onClose, and write after close is [obd_reader_unavailable]", async () => {
    pty = await Pty.start();
    const p = await openSppPort(pty.path, policy);
    const whys: string[] = [];
    p.onClose((w) => whys.push(w));
    p.close();
    await until(() => whys.length > 0);
    expect(whys).toEqual(["closed"]);
    expect(await codeOf(() => p.write("ATI"))).toBe("obd_reader_unavailable");
  });
});

describe("openSppPort open timeout (Review Focus 1)", () => {
  it("an open that never settles is [obd_reader_unavailable] soon after openTimeoutMs (a generous bound: CI is loaded)", async () => {
    const t0 = Date.now();
    const code = await codeOf(openSppPort("/dev/cu.OBDII", policy, { openTimeoutMs: 100, open: () => new Promise<FileHandle>(() => {}) }));
    expect(code).toBe("obd_reader_unavailable");
    expect(Date.now() - t0).toBeLessThan(2000);
  });

  it("an open that settles after the timeout is closed, so no fd is left open", async () => {
    let settled: FileHandle | undefined;
    let fd = -1;
    const open = () =>
      new Promise<FileHandle>((resolve) => {
        setTimeout(() => {
          void fsp.open("/dev/null", "r").then((h) => {
            settled = h;
            fd = h.fd;
            resolve(h);
          });
        }, 120);
      });
    expect(await codeOf(openSppPort("/dev/cu.OBDII", policy, { openTimeoutMs: 50, open }))).toBe("obd_reader_unavailable");
    await until(() => settled !== undefined, 1000);
    await new Promise((r) => setTimeout(r, 20));
    expect(fd).toBeGreaterThanOrEqual(0);
    expect(() => fstatSync(fd)).toThrow(/EBADF/);
  });

  it.each(["darwin", "linux"] as const)("on %s: opens the device O_RDWR|O_NOCTTY|O_NONBLOCK; on darwin first a lock fd with O_EXLOCK (0x20), closed when the open fails", async (platform) => {
    const real = Object.getOwnPropertyDescriptor(process, "platform");
    Object.defineProperty(process, "platform", { value: platform });
    const flags: number[] = [];
    let lockFd = -1;
    let code: string;
    try {
      code = await codeOf(
        openSppPort("/dev/cu.OBDII", policy, {
          openTimeoutMs: 1000,
          open: async (_p, f) => {
            flags.push(f);
            if (platform === "darwin" && flags.length === 1) {
              const h = await fsp.open("/dev/null", "r");
              lockFd = h.fd;
              return h;
            }
            throw Object.assign(new Error("ENOENT: no such file"), { code: "ENOENT" });
          },
        }),
      );
    } finally {
      if (real) Object.defineProperty(process, "platform", real);
    }
    expect(code).toBe("obd_reader_unavailable");
    expect(O_EXLOCK).toBe(0x20);
    const base = constants.O_RDWR | constants.O_NOCTTY | constants.O_NONBLOCK;
    if (platform === "darwin") {
      expect(flags).toEqual([constants.O_RDONLY | constants.O_NOCTTY | constants.O_NONBLOCK | 0x20, base]);
      await until(() => {
        try {
          fstatSync(lockFd);
          return false;
        } catch {
          return true;
        }
      });
      expect(() => fstatSync(lockFd)).toThrow(/EBADF/);
    } else {
      expect(flags).toEqual([base]);
    }
  });
});
