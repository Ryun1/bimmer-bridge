/**
 * For dev/engine-diff.ts: compares two `ediabasd` engines' answers (pure functions), and a
 * JSON-lines client that can only send the read-only methods.
 */
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";

export interface ValueDifference {
  path: string;
  a: unknown;
  b: unknown;
}

const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);

/**
 * Every leaf where a and b differ, with its path (`jobs[3].verdict.review`). A missing key and
 * `null` differ (the missing side is `undefined`); arrays compare by index, so an extra element
 * is a difference at its index; an array against an object, or any two leaves that are not
 * identical, is one difference at that path.
 */
export function diffValues(a: unknown, b: unknown, path = ""): ValueDifference[] {
  if (Array.isArray(a) && Array.isArray(b)) {
    const out: ValueDifference[] = [];
    for (let i = 0; i < Math.max(a.length, b.length); i++) {
      const p = `${path}[${i}]`;
      if (i >= a.length) out.push({ path: p, a: undefined, b: b[i] });
      else if (i >= b.length) out.push({ path: p, a: a[i], b: undefined });
      else out.push(...diffValues(a[i], b[i], p));
    }
    return out;
  }
  if (isObject(a) && isObject(b)) {
    const out: ValueDifference[] = [];
    const keys = [...Object.keys(a), ...Object.keys(b).filter((k) => !Object.hasOwn(a, k))];
    for (const k of keys) {
      const p = path === "" ? k : `${path}.${k}`;
      if (!Object.hasOwn(b, k)) out.push({ path: p, a: a[k], b: undefined });
      else if (!Object.hasOwn(a, k)) out.push({ path: p, a: undefined, b: b[k] });
      else out.push(...diffValues(a[k], b[k], p));
    }
    return out;
  }
  return Object.is(a, b) ? [] : [{ path, a, b }];
}

/** n items spread evenly over the list, first and last included; all of them when n >= length. */
export function spread<T>(items: readonly T[], n: number): T[] {
  if (items.length <= n) return [...items];
  if (n <= 1) return items.slice(0, Math.max(n, 0));
  return Array.from({ length: n }, (_, i) => items[Math.round((i * (items.length - 1)) / (n - 1))] as T);
}

/**
 * One entry per name, in the order given: a .prg and a .grp of one name are one ECU to the
 * engines, which read the .prg, so that is the entry kept.
 */
export function uniqueEcus<T extends { ecu: string; type: string }>(files: readonly T[]): T[] {
  const byName = new Map<string, T>();
  for (const f of files) if (f.type === "prg" || !byName.has(f.ecu)) byName.set(f.ecu, f);
  return [...byName.values()];
}

/** One engine's answer to one request, as its JSON line gave it (without the id). */
export type Answer = { ok: true; result: unknown } | { ok: false; error: { code: string; message: string; details: unknown } };

/** `same`; `message_only`: both failed with the same code and details, only the message text
 * differs; `different`: anything else. */
export type Comparison = { kind: "same" | "message_only" | "different"; differences: ValueDifference[] };

/** The answer as it is compared: `durationMs` dropped from a result; an error's code, details
 * and message. */
function comparable(x: Answer): unknown {
  if (x.ok) {
    if (!isObject(x.result)) return { ok: true, result: x.result };
    const { durationMs: _, ...rest } = x.result;
    return { ok: true, result: rest };
  }
  return { ok: false, error: { code: x.error.code, details: x.error.details ?? null, message: x.error.message } };
}

/** Compares two answers to the same request. Paths are relative to the result (`jobs[1].name`)
 * or the error (`error.code`); an answer against an error differs at `ok`. */
export function compareAnswers(a: Answer, b: Answer): Comparison {
  let differences: ValueDifference[];
  if (a.ok !== b.ok) {
    differences = [{ path: "ok", a: a.ok ? a.result : a.error, b: b.ok ? b.result : b.error }];
  } else if (a.ok) {
    differences = diffValues((comparable(a) as { result: unknown }).result, (comparable(b) as { result: unknown }).result);
  } else {
    differences = diffValues((comparable(a) as { error: unknown }).error, (comparable(b) as { error: unknown }).error, "error");
  }
  if (differences.length === 0) return { kind: "same", differences };
  const messageOnly = !a.ok && differences.every((d) => d.path === "error.message");
  return { kind: messageOnly ? "message_only" : "different", differences };
}

/** A path with its indexes dropped (`jobs[12].comment` → `jobs[].comment`), to count
 * differences by kind. */
export const pathClass = (path: string): string => path.replace(/\[\d+\]/g, "[]");

/** The only methods this client can send: none of them runs a job or opens the cable. */
export type ReadOnlyMethod = "ecus" | "describe" | "describeFile";

/**
 * `ediabasd serve --config CONFIG` as a child, one request at a time, answers matched by id.
 * A request that gets no answer within `timeoutMs`, or whose child exits, is answered with the
 * error `engine_timeout` / `engine_exited`, and the next request starts a fresh child.
 */
export class Engine {
  private child: ChildProcessWithoutNullStreams | undefined;
  private waiting: { id: number; child: ChildProcessWithoutNullStreams; done: (a: Answer) => void } | undefined;
  private next = 1;
  private stderr = "";
  private readonly binary: string;
  private readonly config: string;
  private readonly env: NodeJS.ProcessEnv;
  private readonly timeoutMs: number;

  constructor(binary: string, config: string, env: NodeJS.ProcessEnv, timeoutMs: number) {
    this.binary = binary;
    this.config = config;
    this.env = env;
    this.timeoutMs = timeoutMs;
  }

  private start(): ChildProcessWithoutNullStreams {
    const child = spawn(this.binary, ["serve", "--config", this.config], { env: this.env, stdio: ["pipe", "pipe", "pipe"] });
    this.stderr = "";
    child.stderr.on("data", (d: Buffer) => {
      this.stderr = (this.stderr + d.toString()).slice(-2000);
    });
    // Only the request sent to this child is answered from it: a child killed after a timeout
    // can still exit (or write) while the next child serves the next request.
    const finish = (a: Answer) => {
      const w = this.waiting;
      if (w === undefined || w.child !== child) return;
      this.waiting = undefined;
      w.done(a);
    };
    child.on("error", (e) => {
      if (this.child === child) this.child = undefined;
      finish({ ok: false, error: { code: "engine_exited", message: e.message, details: null } });
    });
    child.on("exit", (code) => {
      if (this.child === child) this.child = undefined;
      finish({ ok: false, error: { code: "engine_exited", message: `exited with code ${code}: ${this.stderr.trim()}`, details: null } });
    });
    // A child gone before (or while) a request is written: the write fails with EPIPE, which
    // answers that request as the child's exit does.
    child.stdin.on("error", (e) => {
      finish({ ok: false, error: { code: "engine_exited", message: `could not write to the engine: ${e.message}`, details: null } });
    });
    createInterface({ input: child.stdout }).on("line", (line) => {
      let msg: { id?: unknown; ok?: unknown; result?: unknown; error?: { code?: unknown; message?: unknown; details?: unknown } };
      try {
        msg = JSON.parse(line) as typeof msg;
      } catch {
        return;
      }
      if (msg.id !== this.waiting?.id) return;
      finish(
        msg.ok === true
          ? { ok: true, result: msg.result }
          : { ok: false, error: { code: String(msg.error?.code), message: String(msg.error?.message), details: msg.error?.details ?? null } },
      );
    });
    return child;
  }

  request(method: ReadOnlyMethod, params: Record<string, unknown>): Promise<Answer> {
    if (method !== "ecus" && method !== "describe" && method !== "describeFile") throw new Error(`refused to send ${String(method)}`);
    this.child ??= this.start();
    const child = this.child;
    const id = this.next++;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.waiting = undefined;
        if (this.child === child) this.child = undefined;
        child.kill("SIGKILL");
        resolve({ ok: false, error: { code: "engine_timeout", message: `no answer in ${this.timeoutMs} ms`, details: null } });
      }, this.timeoutMs);
      this.waiting = {
        id,
        child,
        done: (a) => {
          clearTimeout(timer);
          resolve(a);
        },
      };
      child.stdin.write(`${JSON.stringify({ id, method, params })}\n`);
    });
  }

  /** Ends the child's input and waits for it to exit (killing it after 10 s), so nothing it
   * writes lands after its caller removes the state directory. */
  close(): Promise<void> {
    const child = this.child;
    this.child = undefined;
    if (child === undefined || child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
    return new Promise((resolve) => {
      const timer = setTimeout(() => child.kill("SIGKILL"), 10_000);
      child.once("exit", () => {
        clearTimeout(timer);
        resolve();
      });
      child.stdin.end();
    });
  }
}
