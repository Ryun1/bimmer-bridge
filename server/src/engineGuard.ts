import type { SgbdFiles } from "./backend.js";
import type { ApprovalWatch } from "./approvalWatch.js";
import { announce, type CallState } from "./callState.js";
import type { SendGuard } from "./carCall.js";
import { checkEngineHealth, type EngineChecks } from "./engineHealth.js";
import { cleanText, configError } from "./errors.js";
import { REPLAY_NOTICE } from "./format.js";
import type { NativeHealth } from "./nativeClient.js";
import { createPreflight, nativeHealthStamp, preflightDecision, preflightOrThrow, preflightStamp, safeCheck, type Preflight, type PreflightConfig, type StampHealth } from "./preflight.js";
import type { SnapshotStore } from "./snapshotStore.js";
import { meaningsFor, type Meaning } from "./valueMeanings.js";

/** What the SGBD says a job's results mean (valueMeanings.ts); reads its file when it is not held yet. Never throws. */
export type LiveMeanings = (ecu: string, job: string) => Promise<Map<string, Meaning>>;

/**
 * The meanings this server already holds, for a stored session's report: it asks the engine
 * nothing. `notCached` is told what that left out (valueMeanings.ts meaningsFor).
 */
export type HeldMeanings = (ecu: string, job: string, notCached: (result?: string) => void) => Promise<Map<string, Meaning>>;

export interface EngineGuardDeps {
  files: SgbdFiles;
  nativeHealth: () => Promise<NativeHealth>;
  checks: EngineChecks;
  /** A setting that stops the engine (ServerParts.backendError). */
  backendError: string | undefined;
  approvals: ApprovalWatch;
  preflight: PreflightConfig;
  snapshots: SnapshotStore;
  dataDir: string;
  now: () => number;
  log: (message: string) => void;
}

/**
 * What stands between a tool and the engine, for the server's life: the health check before every
 * ediabas_* request (with the approvals watch it feeds), the pre-flight of the jobs, and the value
 * meanings, which come from the descriptions the pre-flight holds.
 */
export interface EngineGuard extends SendGuard {
  /** The health check of a call that reads files only. */
  fileHealth(call: CallState): Promise<void>;
  /** The engine's health as it is, unjudged; a change of the approved jobs is announced (bridge_health). */
  observe(call: CallState): Promise<NativeHealth>;
  meanings: LiveMeanings;
  heldMeanings: HeldMeanings;
}

export function createEngineGuard(d: EngineGuardDeps): EngineGuard {
  /** The newest health answer (every ediabas_* tool asks before it sends). */
  let lastHealth: StampHealth | null = null;
  // The pre-flight telegram check (spec 1.3): one Preflight per engine version, telegrams.json
  // hash and the engine's Ecu folder, as its health gives them, so its saved cache is dropped when
  // any changes.
  let held: { stamp: string; p: Preflight } | null = null;
  const preflight = (): Preflight => {
    const stamp = preflightStamp(lastHealth);
    if (held?.stamp === stamp) return held.p;
    const rule = d.checks.telegramRule();
    if (rule.loadError !== null) d.log(`warning: the pre-flight's telegram rule did not load (${rule.loadError}); every car tool is refused.`);
    const { preflight: p } = createPreflight({ client: d.files, snapshots: d.snapshots, rule, dataDir: d.dataDir, health: lastHealth, log: d.log });
    held = { stamp, p };
    return p;
  };

  // A table an SGBD names is read once per ECU and table for the server's life. Any failure gives no meanings.
  const tables = new Map<string, { columns: string[]; rows: string[][] }>();
  const readTable = (ecu: string, heldOnly: boolean) => async (table: string): Promise<{ columns: string[]; rows: string[][] } | null> => {
    const key = `${ecu.toUpperCase()}\u0000${table.toUpperCase()}`;
    const hit = tables.get(key);
    if (hit) return hit;
    if (heldOnly) return null;
    try {
      const t = await d.files.describeFileTable({ ecu, table });
      const v = { columns: t.columns, rows: t.rows };
      if (!t.truncated) tables.set(key, v);
      return t.truncated ? null : v;
    } catch {
      return null;
    }
  };

  const observe = async (call: CallState) => {
    const h = await d.nativeHealth();
    announce(call, d.approvals.observe(h.approvals, new Date(d.now())));
    return h;
  };
  /**
   * One health round trip that feeds the approvals watch, whose notice is added to the call's. A
   * failure throws, as the tool's own request would have. The engine's job policy and frame gate
   * must be this Mac's, or nothing is sent; a call that sends jobs also needs the engine's state
   * folder to come from its config, so a terminal run with the same config keeps the same latch.
   */
  const health = async (call: CallState, sendsJobs: boolean): Promise<void> => {
    if (d.backendError !== undefined) throw configError(d.backendError);
    const h = await d.nativeHealth();
    const { replay } = checkEngineHealth(h, d.checks, sendsJobs);
    // The pre-flight's cache key: the engine's version, and the rule its gate was just shown to match.
    lastHealth = nativeHealthStamp(h, d.checks.telegramsSha256);
    // ediabasd re-reads reviewedJobs for every request, so a change is announced at the next call.
    if (replay) announce(call, REPLAY_NOTICE);
    announce(call, d.approvals.observe(h.approvals, new Date(d.now())));
  };

  return {
    observe,
    fileHealth: (call) => health(call, false),
    health: (call) => health(call, true),
    preflight: (items) => preflightOrThrow(preflight(), d.preflight, items, d.log),
    async preflightOne({ ecu, job }) {
      const v = await safeCheck(preflight(), ecu, job, d.log);
      const c = preflightDecision(v, d.preflight, ecu, job, `${cleanText(ecu, 80)} ${cleanText(job, 80)}`);
      return c.block ? { wouldLatch: v.detail } : { warning: c.warning };
    },
    meanings: (ecu, job) => meaningsFor(preflight(), ecu, job, readTable(ecu, false)),
    heldMeanings: (ecu, job, notCached) => meaningsFor(preflight(), ecu, job, readTable(ecu, true), true, notCached),
  };
}
