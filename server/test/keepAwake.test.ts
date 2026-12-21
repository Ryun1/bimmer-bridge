import { EventEmitter } from "node:events";
import { describe, expect, it } from "vitest";
import { CAR_SESSION_GAP_MS } from "../src/carSession.js";
import { awakeCommandFor, CAFFEINATE, KeepAwake, SYSTEMD_INHIBIT, watchAwakeChild } from "../src/keepAwake.js";

function fake() {
  const spawned: { cmd: string; args: string[]; killed: number }[] = [];
  const logs: string[] = [];
  const spawn = (cmd: string, args: string[], _onError?: (e: Error) => void) => {
    const rec = { cmd, args, killed: 0 };
    spawned.push(rec);
    return { kill: () => void rec.killed++ };
  };
  return { spawned, logs, spawn, log: (m: string) => void logs.push(m) };
}

describe("KeepAwake", () => {
  it("touch spawns caffeinate -i -t 300", () => {
    const f = fake();
    new KeepAwake(f.spawn, f.log).touch();
    expect(f.spawned).toHaveLength(1);
    expect(f.spawned[0]).toMatchObject({ cmd: "/usr/bin/caffeinate", args: ["-i", "-t", "300"] });
  });

  it("a touch 30 s or more after the last spawn starts a new caffeinate, then kills the old one", () => {
    const f = fake();
    const order: string[] = [];
    let t = 0;
    const k = new KeepAwake(
      (cmd, args, onError) => {
        order.push(`spawn ${f.spawned.length}`);
        const c = f.spawn(cmd, args, onError);
        const i = f.spawned.length - 1;
        return { kill: () => (order.push(`kill ${i}`), c.kill()) };
      },
      f.log,
      () => t,
    );
    k.touch();
    t = 30_000;
    k.touch();
    expect(f.spawned).toHaveLength(2);
    expect(order).toEqual(["spawn 0", "spawn 1", "kill 0"]);
    expect(f.spawned[0]!.killed).toBe(1);
    expect(f.spawned[1]!.killed).toBe(0);
  });

  it("a touch within 30 s of the last spawn keeps the current caffeinate", () => {
    const f = fake();
    let t = 0;
    const k = new KeepAwake(f.spawn, f.log, () => t);
    k.touch();
    t = 29_999;
    k.touch();
    expect(f.spawned).toHaveLength(1);
    expect(f.spawned[0]!.killed).toBe(0);
    t = 60_000;
    k.touch();
    expect(f.spawned).toHaveLength(2);
  });

  it("a touch after stop spawns again at once", () => {
    const f = fake();
    const k = new KeepAwake(f.spawn, f.log, () => 0);
    k.touch();
    k.stop();
    k.touch();
    expect(f.spawned).toHaveLength(2);
  });

  it("stop kills it, once", () => {
    const f = fake();
    const k = new KeepAwake(f.spawn, f.log);
    k.touch();
    k.stop();
    k.stop();
    expect(f.spawned[0]!.killed).toBe(1);
  });

  it("a spawn that throws logs once and later touches do not throw", () => {
    const logs: string[] = [];
    const k = new KeepAwake(() => { throw new Error("ENOENT"); }, (m) => void logs.push(m));
    expect(() => { k.touch(); k.touch(); k.stop(); }).not.toThrow();
    expect(logs).toEqual(["warning: could not run caffeinate; the Mac may sleep during a car session (ENOENT)"]);
  });
});

describe("KeepAwake async spawn error", () => {
  it("logs once and later touches neither throw nor log nor spawn", () => {
    const logs: string[] = [];
    let onError: ((e: Error) => void) | undefined;
    let spawns = 0;
    const k = new KeepAwake((_c, _a, cb) => { spawns++; onError = cb; return { kill() {} }; }, (m) => void logs.push(m));
    k.touch();
    onError!(new Error("spawn ENOENT"));
    onError!(new Error("again"));
    expect(() => { k.touch(); k.touch(); k.stop(); }).not.toThrow();
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain("ENOENT");
    expect(spawns).toBe(1);
  });
});

// SYSTEMD_INHIBIT's paths and options are from memory and have not been run on a Linux machine yet
// (plan 9, decision R3, proposed); these tests pin what is spawned, not that it works.
describe("KeepAwake on Linux", () => {
  it("on Linux a touch starts systemd-inhibit for the session gap", () => {
    const calls: Array<{ cmd: string; args: string[] }> = [];
    const ka = new KeepAwake((cmd, args) => (calls.push({ cmd, args }), { kill() {} }), () => {}, () => 0, SYSTEMD_INHIBIT);
    ka.touch();
    expect(calls).toEqual([{ cmd: "/usr/bin/systemd-inhibit",
      args: ["--what=idle:sleep", "--who=bimmer-bridge", "--why=car session", "--mode=block", "/usr/bin/sleep", String(CAR_SESSION_GAP_MS / 1000)] }]);
  });

  it("a missing systemd-inhibit is logged once, in its own words, and later touches do nothing", () => {
    const logs: string[] = [];
    let spawns = 0;
    const ka = new KeepAwake(() => { spawns++; throw new Error("ENOENT"); }, (m) => logs.push(m), () => 0, SYSTEMD_INHIBIT);
    ka.touch(); ka.touch();
    expect(logs).toEqual(["warning: could not run systemd-inhibit; this computer may suspend during a car session (ENOENT)"]);
    expect(spawns).toBe(1);
  });

  it("awakeCommandFor: darwin caffeinate, linux systemd-inhibit, anything else none", () => {
    expect(awakeCommandFor("darwin")).toBe(CAFFEINATE);
    expect(awakeCommandFor("linux")).toBe(SYSTEMD_INHIBIT);
    expect(awakeCommandFor("win32")).toBeUndefined();
  });
});

describe("watchAwakeChild: a keep-awake child that ends by itself with an error", () => {
  function child() {
    return Object.assign(new EventEmitter(), { killed: false });
  }
  function watched(cmd = "/usr/bin/systemd-inhibit") {
    const c = child();
    const errors: string[] = [];
    watchAwakeChild(c, cmd, (e) => void errors.push(e.message));
    return { c, errors };
  }

  it("an exit with code 1 calls onError naming the command and the code", () => {
    const { c, errors } = watched();
    c.emit("exit", 1, null);
    expect(errors).toEqual(["/usr/bin/systemd-inhibit exited with code 1"]);
  });

  it("an exit with code 0 (the hold lapsed) calls nothing", () => {
    const { c, errors } = watched();
    c.emit("exit", 0, null);
    expect(errors).toEqual([]);
  });

  it("an end by a signal calls nothing", () => {
    const { c, errors } = watched();
    c.emit("exit", null, "SIGTERM");
    expect(errors).toEqual([]);
  });

  it("a child the server stopped calls nothing, whatever its exit code", () => {
    const { c, errors } = watched();
    c.killed = true;
    c.emit("exit", 143, null);
    expect(errors).toEqual([]);
  });

  it("a spawn error still reaches onError as it is", () => {
    const { c, errors } = watched("/usr/bin/caffeinate");
    c.emit("error", new Error("spawn /usr/bin/caffeinate ENOENT"));
    expect(errors).toEqual(["spawn /usr/bin/caffeinate ENOENT"]);
  });

  it("through KeepAwake: warned once with the command's own text, and later touches spawn nothing", () => {
    const logs: string[] = [];
    const children: ReturnType<typeof child>[] = [];
    let t = 0;
    const ka = new KeepAwake(
      (cmd, _args, onError) => {
        const c = Object.assign(child(), { kill() {} });
        watchAwakeChild(c, cmd, onError);
        children.push(c);
        return c;
      },
      (m) => void logs.push(m),
      () => t,
      SYSTEMD_INHIBIT,
    );
    ka.touch();
    children[0]!.emit("exit", 1, null);
    t = 60_000;
    ka.touch();
    expect(children).toHaveLength(1);
    expect(logs).toEqual([
      "warning: could not run systemd-inhibit; this computer may suspend during a car session (/usr/bin/systemd-inhibit exited with code 1)",
    ]);
  });
});
