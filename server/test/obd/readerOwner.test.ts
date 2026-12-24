import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BridgeError } from "../../src/errors.js";
import { LogEndedError } from "../../src/obd/logger.js";
import type { Port } from "../../src/obd/port.js";
import { nextState, ReaderOwner, type OpenReader, type ReaderEvent, type ReaderLink, type ReaderState, type RunningLog } from "../../src/obd/readerOwner.js";
import type { ElmSession } from "../../src/obd/session.js";
import { FakeElm } from "./fakeElm.js";
import { VirtualTime } from "./virtualTime.js";

const link = (usable = true): ReaderLink => ({ opened: new Promise(() => {}), gone: new Promise(() => {}), opening: false, usable, close: () => {} });
const LOG: RunningLog = { session: "a", info: { elm: "", protocol: null, dpn: "" }, logger: { runOneShot: () => Promise.reject(new Error("not run")), stop: () => {} }, done: Promise.resolve() };

describe("the reader's states", () => {
  const L = link();
  const NEW = link();
  const STATES = {
    idle: { name: "idle" },
    "opening for a one-shot": { name: "opening", link: L, for: "one-shot" },
    "opening for a log": { name: "opening", link: L, for: "log" },
    ready: { name: "ready", link: L, inUse: false },
    "ready, in use": { name: "ready", link: L, inUse: true },
    "logging, not begun": { name: "logging", link: L, log: null },
    logging: { name: "logging", link: L, log: LOG },
    closing: { name: "closing", link: L },
    shutdown: { name: "shutdown", link: L },
  } satisfies Record<string, ReaderState>;
  type Name = keyof typeof STATES;
  const SHUT: ReaderState = { name: "shutdown", link: L };
  const CLOSING: ReaderState = STATES.closing;
  const IDLE: ReaderState = STATES.idle;

  /** A caller's mistake, and thrown as one. */
  const TWICE = "taken twice";

  /** What each event changes; a state that is not named stays as it is, the same object. */
  const CHANGES: { event: ReaderEvent; as?: string; to: Partial<Record<Name, ReaderState | typeof TWICE>> }[] = [
    { event: { type: "open", link: NEW, for: "one-shot" }, to: { idle: { name: "opening", link: NEW, for: "one-shot" } } },
    { event: { type: "open", link: NEW, for: "log" }, to: { idle: { name: "opening", link: NEW, for: "log" } } },
    { event: { type: "opened", link: L }, to: { "opening for a one-shot": STATES["ready, in use"], "opening for a log": STATES["logging, not begun"] } },
    { event: { type: "opened", link: NEW }, as: "another link opened", to: {} },
    { event: { type: "take", for: "one-shot" }, to: { ready: STATES["ready, in use"], "ready, in use": TWICE } },
    { event: { type: "take", for: "log" }, to: { ready: STATES["logging, not begun"], "ready, in use": TWICE } },
    { event: { type: "done" }, to: { ready: STATES.ready, "ready, in use": STATES.ready } },
    { event: { type: "begun", log: LOG }, to: { "logging, not begun": STATES.logging } },
    { event: { type: "not begun", keep: true }, to: { "logging, not begun": STATES.ready } },
    { event: { type: "not begun", keep: false }, to: { "logging, not begun": CLOSING } },
    { event: { type: "reopen", link: NEW }, to: { "logging, not begun": { name: "logging", link: NEW, log: null }, logging: { name: "logging", link: NEW, log: LOG } } },
    { event: { type: "log ended", log: LOG }, to: { logging: STATES.ready } },
    { event: { type: "log ended", log: { ...LOG } }, as: "another log ended", to: {} },
    { event: { type: "stop" }, to: { "opening for a log": CLOSING } },
    { event: { type: "dropped", link: L }, to: { ready: CLOSING, "ready, in use": CLOSING } },
    { event: { type: "gone", link: L }, to: { "opening for a one-shot": IDLE, "opening for a log": IDLE, ready: IDLE, "ready, in use": IDLE, closing: IDLE, shutdown: { name: "shutdown", link: null } } },
    { event: { type: "gone", link: NEW }, as: "another link gone", to: {} },
    { event: { type: "unused" }, to: { ready: CLOSING } },
    {
      event: { type: "shutdown" },
      to: { idle: { name: "shutdown", link: null }, "opening for a one-shot": SHUT, "opening for a log": SHUT, ready: SHUT, "ready, in use": SHUT, "logging, not begun": SHUT, logging: SHUT, closing: SHUT },
    },
  ];

  it.each(CHANGES.flatMap(({ event, as, to }) => (Object.keys(STATES) as Name[]).map((from) => ({ from, what: as ?? Object.values(event).filter((v) => typeof v !== "object").join(" "), event, to: to[from] }))))(
    "$from, $what",
    ({ from, event, to }) => {
      if (to === TWICE) {
        expect(() => nextState(STATES[from], event)).toThrow("in use");
        return;
      }
      const next = nextState(STATES[from], event);
      if (to === undefined) expect(next).toBe(STATES[from]);
      else expect(next).toEqual(to);
      // A link that is there is never let go of but by its own end, or by the log whose last one is gone.
      const before = STATES[from].name === "idle" ? null : L;
      const after = next.name === "idle" ? null : next.link;
      if (before !== null && after !== before) expect(["gone", "reopen"]).toContain(event.type);
    },
  );

  it("a link that is no more use is closed, not kept", () => {
    const dead = link(false);
    expect(nextState({ name: "ready", link: dead, inUse: true }, { type: "done" })).toEqual({ name: "closing", link: dead });
    expect(nextState({ name: "logging", link: dead, log: null }, { type: "not begun", keep: true })).toEqual({ name: "closing", link: dead });
    // The log closed its session, or lost it.
    expect(nextState({ name: "logging", link: dead, log: LOG }, { type: "log ended", log: LOG })).toEqual({ name: "closing", link: dead });
  });
});

/** A reader whose opens and releases take time, and a count of the links there are at once: from the open's start to the port's release. */
class Rig {
  readonly time = new VirtualTime();
  readonly elms: FakeElm[] = [];
  readonly owner: ReaderOwner;
  opens = 0;
  alive = 0;
  mostAlive = 0;
  openMs = 100;
  releaseMs = 50;
  openFails = false;
  log: TestLog | null = null;

  constructor() {
    this.owner = new ReaderOwner({ openPort: () => this.open(), session: {}, unusedMs: 60_000 });
  }

  private async open(): Promise<Port> {
    this.opens++;
    this.alive++;
    this.mostAlive = Math.max(this.mostAlive, this.alive);
    const { openMs, releaseMs, openFails } = this;
    await this.time.wait(openMs);
    if (openFails) {
      this.alive--;
      throw new BridgeError("obd_reader_unavailable", "switched off");
    }
    const elm = new FakeElm({}, { delayMs: 5 });
    this.elms.push(elm);
    const released = new Promise<void>((resolve) => {
      elm.onClose(() => {
        this.time.setTimeout(() => {
          this.alive--;
          resolve();
        }, releaseMs);
      });
    });
    return { write: (l) => elm.write(l), onData: (cb) => elm.onData(cb), onClose: (cb) => elm.onClose(cb), close: () => elm.close(), released };
  }

  get state(): ReaderState {
    return (this.owner as unknown as { state: ReaderState }).state;
  }

  /** The state in a word or two. */
  get at(): string {
    const s = this.state;
    if (s.name === "opening") return `opening for a ${s.for}`;
    return s.name === "ready" && s.inUse ? "ready, in use" : s.name;
  }

  /** "ok", or the code it was refused with. */
  private outcome(p: Promise<unknown>): Promise<string> {
    return p.then(
      () => "ok",
      (e: unknown) => (e instanceof BridgeError ? e.code : String(e)),
    );
  }
  oneShot(ms = 0): Promise<string> {
    return this.outcome(
      this.owner.oneShot(async (s) => {
        await s.volts();
        if (ms > 0) await this.time.wait(ms);
      }),
    );
  }
  startLog(prepareMs = 0): Promise<string> {
    return this.outcome(
      this.owner.startLog(
        () => (prepareMs > 0 ? this.time.wait(prepareMs) : Promise.resolve()),
        (reader) => {
          this.log = new TestLog(this.owner, reader);
          return { log: this.log, result: null };
        },
      ),
    );
  }
  drop(): void {
    this.elms.at(-1)?.drop("switched off");
  }
}

/** A log as the owner sees one: it uses its session until it is stopped, closes it and says so. */
class TestLog implements RunningLog {
  readonly session = "test-log";
  readonly info: OpenReader["info"];
  readonly done: Promise<void>;
  reason: string | null = null;
  private setDone: () => void = () => {};
  private elm: ElmSession;
  private readonly owner: ReaderOwner;

  constructor(owner: ReaderOwner, reader: OpenReader) {
    this.owner = owner;
    this.info = reader.info;
    this.elm = reader.session;
    this.done = new Promise((resolve) => {
      this.setDone = resolve;
    });
  }

  readonly logger = {
    runOneShot: <T>(fn: (s: ElmSession) => Promise<T>): Promise<T> => (this.reason === null ? fn(this.elm) : Promise.reject(new LogEndedError("ended"))),
    stop: (reason: string): void => {
      if (this.reason !== null) return;
      this.reason = reason;
      this.elm.close();
      void this.owner.logEnded(this).then(this.setDone);
    },
  };

  /** What the logger does when its link is lost. */
  async reconnect(): Promise<void> {
    this.elm.close();
    const s = await this.owner.reopen();
    if (this.reason === null) this.elm = s;
    else s.close();
  }
}

describe("ReaderOwner", () => {
  let rig: Rig;
  beforeEach(() => {
    rig = new Rig();
    vi.stubGlobal("setTimeout", rig.time.setTimeout);
    vi.stubGlobal("clearTimeout", rig.time.clearTimeout);
    vi.spyOn(performance, "now").mockImplementation(() => rig.time.now);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });
  const pass = (ms: number) => rig.time.run(rig.time.wait(ms));

  /** Brings the reader into a state, and says what the work that did it comes to. */
  const INTO: Record<string, () => Promise<{ work: Promise<string> } | null>> = {
    idle: async () => null,
    "opening for a one-shot": async () => {
      const p = rig.oneShot();
      await pass(10);
      return { work: p };
    },
    "opening for a log": async () => {
      const p = rig.startLog();
      await pass(10);
      return { work: p };
    },
    ready: async () => {
      await rig.time.run(rig.oneShot());
      return null;
    },
    "ready, in use": async () => {
      const p = rig.oneShot(5000);
      await pass(3000);
      return { work: p };
    },
    logging: async () => {
      await rig.time.run(rig.startLog());
      return null;
    },
    closing: async () => {
      await rig.time.run(rig.oneShot());
      await pass(60_020);
      return null;
    },
    shutdown: async () => {
      void rig.owner.shutdown("bye");
      return null;
    },
  };

  /**
   * Every state against every event from outside: the state right after it, the one it comes to rest in,
   * the opens there have been, and what the event's own call (or, for the others, the work it met) came to.
   * A client that goes away is no event here: nothing is done for it (daemon.test.ts).
   */
  const TABLE: [from: string, event: string, then: string, rest: string, opens: number, outcome: string | null][] = [
    ["idle", "one-shot", "opening for a one-shot", "ready", 1, "ok"],
    ["idle", "log start", "opening for a log", "logging", 1, "ok"],
    ["idle", "stop", "idle", "idle", 0, null],
    ["idle", "port closed", "idle", "idle", 0, null],
    ["idle", "idle timer", "idle", "idle", 0, null],
    ["idle", "shutdown", "shutdown", "shutdown", 0, null],
    ["opening for a one-shot", "one-shot", "opening for a one-shot", "ready", 1, "ok"],
    ["opening for a one-shot", "log start", "opening for a one-shot", "logging", 1, "ok"],
    ["opening for a one-shot", "stop", "opening for a one-shot", "ready", 1, "ok"],
    ["opening for a one-shot", "port closed", "opening for a one-shot", "idle", 1, "obd_reader_unavailable"],
    ["opening for a one-shot", "shutdown", "shutdown", "shutdown", 1, "ok"],
    ["opening for a log", "one-shot", "opening for a log", "logging", 1, "ok"],
    ["opening for a log", "log start", "opening for a log", "logging", 1, "obd_busy"],
    ["opening for a log", "stop", "closing", "idle", 1, "cancelled"],
    ["opening for a log", "port closed", "opening for a log", "idle", 1, "obd_reader_unavailable"],
    ["opening for a log", "shutdown", "shutdown", "shutdown", 1, "obd_no_daemon"],
    ["ready", "one-shot", "ready, in use", "ready", 1, "ok"],
    ["ready", "log start", "logging", "logging", 1, "ok"],
    ["ready", "stop", "ready", "ready", 1, null],
    ["ready", "port closed", "closing", "idle", 1, null],
    ["ready", "idle timer", "closing", "idle", 1, null],
    ["ready", "shutdown", "shutdown", "shutdown", 1, null],
    ["ready, in use", "one-shot", "ready, in use", "ready", 1, "ok"],
    ["ready, in use", "log start", "ready, in use", "logging", 1, "ok"],
    ["ready, in use", "stop", "ready, in use", "ready", 1, "ok"],
    ["ready, in use", "port closed", "closing", "idle", 1, "ok"],
    ["ready, in use", "shutdown", "shutdown", "shutdown", 1, "ok"],
    ["logging", "one-shot", "logging", "logging", 1, "ok"],
    ["logging", "log start", "logging", "logging", 1, "obd_busy"],
    ["logging", "stop", "closing", "idle", 1, null],
    ["logging", "port closed", "logging", "logging", 2, null],
    ["logging", "idle timer", "logging", "logging", 1, null],
    ["logging", "shutdown", "shutdown", "shutdown", 1, null],
    ["closing", "one-shot", "closing", "ready", 2, "ok"],
    ["closing", "log start", "closing", "logging", 2, "ok"],
    ["closing", "stop", "closing", "idle", 1, null],
    ["closing", "port closed", "closing", "idle", 1, null],
    ["closing", "idle timer", "idle", "idle", 1, null],
    ["closing", "shutdown", "shutdown", "shutdown", 1, null],
    ["shutdown", "one-shot", "shutdown", "shutdown", 0, "obd_no_daemon"],
    ["shutdown", "log start", "shutdown", "shutdown", 0, "obd_no_daemon"],
    ["shutdown", "stop", "shutdown", "shutdown", 0, null],
    ["shutdown", "port closed", "shutdown", "shutdown", 0, null],
    ["shutdown", "idle timer", "shutdown", "shutdown", 0, null],
    ["shutdown", "shutdown", "shutdown", "shutdown", 0, null],
  ];

  it.each(TABLE)("%s, %s: %s, then %s (%i opens, %s)", async (from, event, then, rest, opens, outcome) => {
    const met = await INTO[from]?.();
    expect(rig.at).toBe(from);
    let own: Promise<string> | null = null;
    if (event === "one-shot") own = rig.oneShot();
    if (event === "log start") own = rig.startLog();
    if (event === "stop") rig.owner.stop("stopped");
    if (event === "shutdown") void rig.owner.shutdown("bye");
    if (event === "port closed") {
      // An open under way gives no port to close before it is one.
      if (from.startsWith("opening")) await pass(100);
      rig.drop();
      if (from === "logging") void rig.log?.reconnect();
    }
    if (event === "idle timer") await pass(60_005);
    // Promises go on; no time passes.
    await new Promise((resolve) => setImmediate(resolve));
    expect(rig.at).toBe(then);
    const came = own ?? met?.work ?? null;
    if (came !== null) expect(await rig.time.run(came)).toBe(outcome);
    else expect(outcome).toBeNull();
    await pass(8000);
    expect(rig.at).toBe(rest);
    expect(rig.opens).toBe(opens);
    expect(rig.mostAlive).toBeLessThanOrEqual(1);
    if (rest === "idle" || rest === "shutdown") expect(rig.alive).toBe(0);
  });

  it("a start that is stopped leaves the reader open when it was open before, for the next call or the unused time", async () => {
    await rig.time.run(rig.oneShot());
    const start = rig.startLog(500);
    await pass(100);
    expect(rig.at).toBe("logging");
    rig.owner.stop("stopped");
    expect(await rig.time.run(start)).toBe("cancelled");
    expect(rig.at).toBe("ready");
    await pass(60_100);
    expect(rig.at).toBe("idle");
    expect([rig.opens, rig.elms[0]?.written.at(-1)]).toEqual([1, "ATPC"]);
  });

  it("a log that ends while its link is down lets go of the reader: the next one-shot opens it", async () => {
    await rig.time.run(rig.startLog());
    rig.drop();
    await pass(100);
    rig.log?.logger.stop("stopped");
    await pass(100);
    expect(rig.at).toBe("idle");
    expect(await rig.time.run(rig.oneShot())).toBe("ok");
    expect(rig.opens).toBe(2);
  });

  it("in any order of events there is one link at a time, every call is answered, and after a shutdown none is left or made", async () => {
    let logs = 0;
    for (let seed = 1; seed <= 200; seed++) {
      vi.stubGlobal("setTimeout", (rig = new Rig()).time.setTimeout);
      vi.stubGlobal("clearTimeout", rig.time.clearTimeout);
      let a = seed;
      const pick = <T>(list: readonly T[]): T => list[Math.floor(((a = (a * 48271) % 2147483647) / 2147483647) * list.length)] as T;
      const calls: Promise<unknown>[] = [];
      for (let i = 0; i < 25; i++) {
        rig.openMs = pick([0, 100, 20_000]);
        rig.releaseMs = pick([0, 50, 3000]);
        rig.openFails = pick([false, false, false, true]);
        const event = pick(["one-shot", "one-shot", "log", "log", "stop", "drop", "reconnect"]);
        if (event === "one-shot") calls.push(rig.oneShot(pick([0, 2000])));
        if (event === "log") calls.push(rig.startLog(pick([0, 500])));
        if (event === "stop") rig.owner.stop("stopped");
        if (event === "drop") rig.drop();
        if (event === "reconnect" && rig.at === "logging" && rig.log !== null) calls.push(rig.log.reconnect().catch(() => {}));
        if (rig.log !== null) logs++;
        await pass(pick([0, 0, 1, 30, 700, 5000, 70_000]));
        expect(rig.mostAlive, `seed ${seed}`).toBeLessThanOrEqual(1);
      }
      const down = rig.owner.shutdown("bye");
      const { opens } = rig;
      calls.push(rig.oneShot(), rig.startLog());
      await rig.time.run(Promise.all([down, ...calls]));
      expect(rig.state, `seed ${seed}`).toEqual({ name: "shutdown", link: null });
      expect(rig.alive, `seed ${seed}`).toBe(0);
      expect(rig.opens, `seed ${seed}`).toBe(opens);
      expect(rig.mostAlive, `seed ${seed}`).toBeLessThanOrEqual(1);
    }
    expect(logs).toBeGreaterThan(200);
  }, 30_000);
});
