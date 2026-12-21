/**
 * What the ediabas_* tools need from the engine (NativeClient, `ediabasd serve` as a child
 * process), in docs/api.md's shapes.
 */
import type { DescribeFileJob, DescribeFileList, DescribeJob, DescribeList, EcuList, FileTable, JobResult, JobsResponse } from "./apiTypes.js";

export interface JobRequest {
  ecu: string;
  job: string;
  args?: string | undefined;
  results?: string | undefined;
}

export interface EdiabasBackend {
  listEcus(filter?: string): Promise<EcuList>;
  describeJobs(q: { ecu: string; filter?: string | undefined; comments?: boolean | undefined }): Promise<DescribeList>;
  describeJob(q: { ecu: string; job: string }): Promise<DescribeJob>;
  /** The SGBD file read directly: no EDIABAS, no cable, nothing sent. `code` adds each job's code. */
  describeFileJobs(q: { ecu: string; filter?: string | undefined; detail?: boolean | undefined; code?: boolean | undefined }): Promise<DescribeFileList>;
  /** One job from the SGBD file, with its code. */
  describeFileJob(q: { ecu: string; job: string }): Promise<DescribeFileJob>;
  /** One table of the SGBD file, rows filtered by `filter` (any cell). */
  describeFileTable(q: { ecu: string; table: string; filter?: string | undefined }): Promise<FileTable>;
  runJob(body: { ecu: string; job: string; args?: string | undefined; results?: string | undefined; timeoutSeconds?: number | undefined }): Promise<JobResult>;
  /**
   * 1..20 items; the caller chunks. `timeoutSeconds` applies to each item. `startWithinSeconds`
   * (a whole number, at least 1): no item starts later than this after the request began; one not
   * started comes back `ok: false` with code `not_run`.
   */
  runJobs(items: JobRequest[], timeoutSeconds?: number, startWithinSeconds?: number): Promise<JobsResponse>;
}
