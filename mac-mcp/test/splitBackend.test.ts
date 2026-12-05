// SplitBackend: describes to one backend, jobs to the other. Every response is synthetic.
import { describe, expect, it } from "vitest";
import type { DescribeFileJob, DescribeFileList, DescribeJob, DescribeList, EcuList, FileTable, JobResult, JobsResponse } from "../src/agentClient.js";
import type { EdiabasBackend, JobRequest } from "../src/backend.js";
import { SplitBackend } from "../src/splitBackend.js";

/** Records each call by method name and answers with a value tagged by its own name. */
class Recorder implements EdiabasBackend {
  readonly kind = "native" as const;
  readonly calls: { method: string; args: unknown[] }[] = [];
  readonly name: string;
  constructor(name: string) {
    this.name = name;
  }
  async listEcus(filter?: string): Promise<EcuList> {
    this.calls.push({ method: "listEcus", args: [filter] });
    return { ecuPath: this.name, count: 0, truncated: false, files: [] };
  }
  async describeJobs(q: { ecu: string; filter?: string | undefined; comments?: boolean | undefined }): Promise<DescribeList> {
    this.calls.push({ method: "describeJobs", args: [q] });
    return { ecu: q.ecu, variant: this.name, jobCount: 0, jobs: [] } as DescribeList;
  }
  async describeJob(q: { ecu: string; job: string }): Promise<DescribeJob> {
    this.calls.push({ method: "describeJob", args: [q] });
    return { ecu: q.ecu, job: this.name, arguments: [], results: [] } as unknown as DescribeJob;
  }
  async describeFileJobs(q: { ecu: string }): Promise<DescribeFileList> {
    this.calls.push({ method: "describeFileJobs", args: [q] });
    return { ecu: q.ecu, variant: q.ecu, jobCount: 0, jobs: [] } as unknown as DescribeFileList;
  }
  async describeFileJob(q: { ecu: string; job: string }): Promise<DescribeFileJob> {
    this.calls.push({ method: "describeFileJob", args: [q] });
    return { ecu: q.ecu, job: q.job, arguments: [], results: [], code: null } as unknown as DescribeFileJob;
  }
  async describeFileTable(q: { ecu: string; table: string }): Promise<FileTable> {
    this.calls.push({ method: "describeFileTable", args: [q] });
    return { ecu: q.ecu, table: q.table, columns: [], rows: [], truncated: false } as unknown as FileTable;
  }
  async runJob(body: { ecu: string; job: string; timeoutSeconds?: number | undefined }): Promise<JobResult> {
    this.calls.push({ method: "runJob", args: [body] });
    return { ecu: body.ecu, job: this.name } as unknown as JobResult;
  }
  async runJobs(items: JobRequest[], timeoutSeconds?: number): Promise<JobsResponse> {
    this.calls.push({ method: "runJobs", args: [items, timeoutSeconds] });
    return { items: [], from: this.name } as unknown as JobsResponse;
  }
}

function split() {
  const jobs = new Recorder("jobs");
  const describes = new Recorder("describes");
  return { jobs, describes, backend: new SplitBackend(jobs, describes) };
}

describe("SplitBackend", () => {
  it("is a native backend", () => {
    expect(split().backend.kind).toBe("native");
  });

  it("listEcus goes to the describe side only", async () => {
    const { jobs, describes, backend } = split();
    expect((await backend.listEcus("NVE")).ecuPath).toBe("describes");
    expect(describes.calls).toEqual([{ method: "listEcus", args: ["NVE"] }]);
    expect(jobs.calls).toEqual([]);
  });

  it("describeJobs goes to the describe side only", async () => {
    const { jobs, describes, backend } = split();
    const q = { ecu: "NVE_65", filter: "STATUS", comments: false };
    expect((await backend.describeJobs(q)).variant).toBe("describes");
    expect(describes.calls).toEqual([{ method: "describeJobs", args: [q] }]);
    expect(jobs.calls).toEqual([]);
  });

  it("the file reads go to the job side only: the pre-flight must not wait on the describe engine", async () => {
    const { jobs, describes, backend } = split();
    await backend.describeFileJob({ ecu: "NVE_65", job: "IDENT" });
    await backend.describeFileJobs({ ecu: "NVE_65", code: true });
    await backend.describeFileTable({ ecu: "NVE_65", table: "FORTTEXTE" });
    expect(jobs.calls.map((c) => c.method)).toEqual(["describeFileJob", "describeFileJobs", "describeFileTable"]);
    expect(describes.calls).toEqual([]);
  });

  it("describeJob goes to the describe side only", async () => {
    const { jobs, describes, backend } = split();
    const q = { ecu: "NVE_65", job: "IDENT" };
    expect((await backend.describeJob(q)).job).toBe("describes");
    expect(describes.calls).toEqual([{ method: "describeJob", args: [q] }]);
    expect(jobs.calls).toEqual([]);
  });

  it("runJob goes to the job side only", async () => {
    const { jobs, describes, backend } = split();
    const body = { ecu: "NVE_65", job: "IDENT", timeoutSeconds: 5 };
    expect((await backend.runJob(body)).job).toBe("jobs");
    expect(jobs.calls).toEqual([{ method: "runJob", args: [body] }]);
    expect(describes.calls).toEqual([]);
  });

  it("runJobs goes to the job side only, with its timeout", async () => {
    const { jobs, describes, backend } = split();
    const items = [{ ecu: "NVE_65", job: "IDENT" }];
    expect(((await backend.runJobs(items, 7)) as unknown as { from: string }).from).toBe("jobs");
    expect(jobs.calls).toEqual([{ method: "runJobs", args: [items, 7] }]);
    expect(describes.calls).toEqual([]);
  });
});
