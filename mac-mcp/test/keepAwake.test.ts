import { describe, expect, it } from "vitest";
import { KeepAwake } from "../src/keepAwake.js";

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
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain("ENOENT");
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
