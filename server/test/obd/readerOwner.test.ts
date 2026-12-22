import { describe, expect, it } from "vitest";
import { nextState, type ReaderEvent, type ReaderLink, type ReaderState, type RunningLog } from "../../src/obd/readerOwner.js";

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

  /** What each event changes; a state that is not named stays as it is, the same object. */
  const CHANGES: { event: ReaderEvent; as?: string; to: Partial<Record<Name, ReaderState>> }[] = [
    { event: { type: "open", link: NEW, for: "one-shot" }, to: { idle: { name: "opening", link: NEW, for: "one-shot" } } },
    { event: { type: "open", link: NEW, for: "log" }, to: { idle: { name: "opening", link: NEW, for: "log" } } },
    { event: { type: "opened", link: L }, to: { "opening for a one-shot": STATES["ready, in use"], "opening for a log": STATES["logging, not begun"] } },
    { event: { type: "opened", link: NEW }, as: "another link opened", to: {} },
    { event: { type: "take", for: "one-shot" }, to: { ready: STATES["ready, in use"], "ready, in use": STATES["ready, in use"] } },
    { event: { type: "take", for: "log" }, to: { ready: STATES["logging, not begun"], "ready, in use": STATES["logging, not begun"] } },
    { event: { type: "done" }, to: { ready: STATES.ready, "ready, in use": STATES.ready } },
    { event: { type: "begun", log: LOG }, to: { "logging, not begun": STATES.logging } },
    { event: { type: "not begun", keep: true }, to: { "logging, not begun": STATES.ready } },
    { event: { type: "not begun", keep: false }, to: { "logging, not begun": CLOSING } },
    { event: { type: "reopen", link: NEW }, to: { "logging, not begun": { name: "logging", link: NEW, log: null }, logging: { name: "logging", link: NEW, log: LOG } } },
    { event: { type: "log ended", log: LOG }, to: { logging: CLOSING } },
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
  });
});
