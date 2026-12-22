/**
 * What the server asks of the engine (NativeClient, `ediabasd serve` as a child process), in
 * docs/api.md's shapes, in two halves: `SgbdFiles` reads files and sends nothing; `JobPort` is the
 * only way to the car. Only carCall.ts names `JobPort`; the wiring (server.ts) holds the whole engine.
 */
import type { DescribeFileJob, DescribeFileList, DescribeJob, DescribeList, EcuList, FileTable, JobResult, JobsResponse } from "./apiTypes.js";

export interface JobRequest {
  ecu: string;
  job: string;
  args?: string | undefined;
  results?: string | undefined;
}

/**
 * A job or jobs request's own limits, asked in the request's turn, just before its line is written:
 * it may have waited minutes behind another tool's. The answer is the request's start limit now
 * (`startWithinSeconds`, a whole number, at least 1; absent: none), or a stop: then nothing is written, and the
 * call throws StoppedAtWrite with it.
 */
export type AtWrite<S = unknown> = () => { startWithinSeconds?: number | undefined } | { stop: S };

/** A request its AtWrite stopped: nothing was written, so it is no failure of the engine's and no request lost. */
export class StoppedAtWrite extends Error {
  readonly stop: unknown;
  constructor(stop: unknown) {
    super("the caller's limits stopped this request before it was written");
    this.stop = stop;
  }
}

/** The SGBD files and the engine's own describe: nothing here is sent to the car. */
export interface SgbdFiles {
  listEcus(filter?: string): Promise<EcuList>;
  describeJobs(q: { ecu: string; filter?: string | undefined; comments?: boolean | undefined }): Promise<DescribeList>;
  describeJob(q: { ecu: string; job: string }): Promise<DescribeJob>;
  /** The SGBD file read directly: no EDIABAS, no cable, nothing sent. `code` adds each job's code. */
  describeFileJobs(q: { ecu: string; filter?: string | undefined; detail?: boolean | undefined; code?: boolean | undefined }): Promise<DescribeFileList>;
  /** One job from the SGBD file, with its code. */
  describeFileJob(q: { ecu: string; job: string }): Promise<DescribeFileJob>;
  /** One table of the SGBD file, rows filtered by `filter` (any cell). */
  describeFileTable(q: { ecu: string; table: string; filter?: string | undefined }): Promise<FileTable>;
}

/**
 * The files half of an engine as an object of its own. The engine itself typed `SgbdFiles` would
 * still carry `runJob` when the code runs, one `in` check away from a send without the checks.
 */
export function onlyFiles(engine: SgbdFiles): SgbdFiles {
  return {
    listEcus: (filter) => engine.listEcus(filter),
    describeJobs: (q) => engine.describeJobs(q),
    describeJob: (q) => engine.describeJob(q),
    describeFileJobs: (q) => engine.describeFileJobs(q),
    describeFileJob: (q) => engine.describeFileJob(q),
    describeFileTable: (q) => engine.describeFileTable(q),
  };
}

/** The engine's job requests: every call here may reach the car. */
export interface JobPort {
  /** One job. A job request has no start limit of its own: only `atWrite`'s stop counts. */
  runJob(body: { ecu: string; job: string; args?: string | undefined; results?: string | undefined; timeoutSeconds?: number | undefined }, atWrite?: AtWrite): Promise<JobResult>;
  /**
   * 1..20 items; the caller chunks. `timeoutSeconds` applies to each item. With
   * `atWrite`'s start limit no item starts later than that after the request began; one not started
   * comes back `ok: false` with code `not_run`.
   */
  runJobs(items: JobRequest[], timeoutSeconds?: number, atWrite?: AtWrite): Promise<JobsResponse>;
}

/** The whole engine, as NativeClient is and the wiring gets it. */
export interface EdiabasBackend extends SgbdFiles, JobPort {}
