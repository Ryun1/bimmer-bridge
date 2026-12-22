// A real CarCall (src/carCall.ts) over fakes, for tests of what sends through one. Synthetic
// answers only; nothing is sent anywhere.
import type { JobsResponse } from "../src/apiTypes.js";
import type { AtWrite, JobPort, JobRequest } from "../src/backend.js";
import { newCallState, type CallState } from "../src/callState.js";
import { createCarCall, type CarCall, type CarCallDeps, type SendGuard } from "../src/carCall.js";
import type { BatchDeps } from "../src/faults.js";
import type { PolicyGuard } from "../src/policy.js";

const ANY_JOB = { evaluate: () => ({ allowed: true }) } as unknown as PolicyGuard;
const unused = () => Promise.reject(new Error("the test's fake car has no such request"));

export interface FakeCarParts {
  port: Partial<JobPort>;
  /** Default: every job is allowed. */
  policy?: PolicyGuard;
  guard?: Partial<SendGuard>;
  call?: CallState;
  session?: CarCallDeps["session"];
  snapshots?: CarCallDeps["snapshots"];
  keepAwake?: CarCallDeps["keepAwake"];
}

export function fakeCar(p: FakeCarParts): CarCall {
  return createCarCall(
    {
      port: { runJob: p.port.runJob ?? unused, runJobs: p.port.runJobs ?? unused },
      policy: p.policy ?? ANY_JOB,
      guard: { health: async () => {}, preflight: async () => [], preflightOne: async () => ({ warning: null }), ...p.guard },
      session: p.session ?? { record: () => {}, isCarEcu: () => true, startedAt: () => null },
      snapshots: p.snapshots ?? { record: () => null },
      keepAwake: p.keepAwake,
    },
    p.call ?? newCallState(),
  );
}

/** The batch tools' dependencies as a test gives them: the engine's jobs request and the policy in place of a CarCall. */
export type BatchFakes = Omit<BatchDeps, "car"> & {
  client: { runJobs: (items: JobRequest[], timeoutSeconds?: number, atWrite?: AtWrite) => Promise<JobsResponse> };
  policy: PolicyGuard;
};

export function batchDeps({ client, policy, ...rest }: BatchFakes): BatchDeps {
  return { ...rest, car: fakeCar({ port: { runJobs: (items, t, w) => client.runJobs(items, t, w) }, policy }) };
}
