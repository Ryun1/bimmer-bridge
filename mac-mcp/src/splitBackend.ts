/**
 * The native backend with two engines (describeEnginePath): ecus and describe go to one, the Zig
 * ediabasd, which reads SGBD files and runs no job; job and jobs go to the other, the .NET
 * ediabasd, as with one engine. The Mac routes; neither engine proxies for the other.
 */
import type { DescribeJob, DescribeList, EcuList, JobResult, JobsResponse } from "./agentClient.js";
import type { EdiabasBackend, JobRequest } from "./backend.js";

export class SplitBackend implements EdiabasBackend {
  readonly kind = "native" as const;
  private readonly jobs: EdiabasBackend;
  private readonly describes: EdiabasBackend;

  constructor(jobs: EdiabasBackend, describes: EdiabasBackend) {
    this.jobs = jobs;
    this.describes = describes;
  }

  listEcus(filter?: string): Promise<EcuList> {
    return this.describes.listEcus(filter);
  }

  describeJobs(q: { ecu: string; filter?: string | undefined; comments?: boolean | undefined }): Promise<DescribeList> {
    return this.describes.describeJobs(q);
  }

  describeJob(q: { ecu: string; job: string }): Promise<DescribeJob> {
    return this.describes.describeJob(q);
  }

  runJob(body: { ecu: string; job: string; args?: string | undefined; results?: string | undefined; timeoutSeconds?: number | undefined }): Promise<JobResult> {
    return this.jobs.runJob(body);
  }

  runJobs(items: JobRequest[], timeoutSeconds?: number): Promise<JobsResponse> {
    return this.jobs.runJobs(items, timeoutSeconds);
  }
}
