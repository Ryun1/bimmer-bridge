// The response shapes every backend shares (docs/api.md): the VM agent (agentClient.ts) and the
// native engine (nativeClient.ts) answer the ediabas_* requests in these. Unknown extra properties
// are ignored so a backend can add fields without breaking this server.
import { z } from "zod";

// `details` may be absent (older agent) or null.
export const ErrorInfoSchema = z.object({ code: z.string(), message: z.string(), details: z.unknown().optional() });
/**
 * An error as the agent or the engine sent it. `text` never comes from the wire (the schema drops
 * it): this server sets it when it has already described the error for the backend that answered,
 * and the error is then shown with that text as it is.
 */
export type AgentErrorInfo = z.infer<typeof ErrorInfoSchema> & { text?: string | undefined };

/** A result set: field name to value (string, number, hex string or null). */
const ResultSet = z.record(z.string(), z.unknown());

export const JobResultSchema = z.object({
  ecu: z.string(),
  job: z.string(),
  variant: z.string().nullable().optional(),
  jobStatus: z.string().nullable().optional(),
  systemResults: ResultSet.nullable().optional(),
  sets: z.array(ResultSet),
  durationMs: z.number().nullable().optional(),
});
export type JobResult = z.infer<typeof JobResultSchema>;

export const BatchItemSchema = z.object({
  ok: z.boolean(),
  result: JobResultSchema.nullable().optional(),
  error: ErrorInfoSchema.nullable().optional(),
});
export type BatchItem = Omit<z.infer<typeof BatchItemSchema>, "error"> & { error?: AgentErrorInfo | null | undefined };

export const JobsResponseSchema = z.object({ items: z.array(BatchItemSchema), durationMs: z.number().nullable().optional() });
export type JobsResponse = Omit<z.infer<typeof JobsResponseSchema>, "items"> & { items: BatchItem[] };

export const EcusSchema = z.object({
  ecuPath: z.string().nullable(),
  count: z.number().int(),
  truncated: z.boolean(),
  files: z.array(z.object({ name: z.string(), type: z.string() })),
});
export type EcuList = z.infer<typeof EcusSchema>;

const VerdictSchema = z.object({ allowed: z.boolean(), rule: z.string(), review: z.string() });
export type AgentVerdict = z.infer<typeof VerdictSchema>;

export const DescribeListSchema = z.object({
  ecu: z.string(),
  variant: z.string().nullable().optional(),
  jobCount: z.number().int().nullable().optional(),
  jobs: z.array(z.object({ name: z.string(), comment: z.string().nullable().optional(), verdict: VerdictSchema })),
  durationMs: z.number().nullable().optional(),
  // Why the agent stopped reading descriptions before the end (time_limit, tool_started,
  // ediabas_stuck, abandoned); null when it read them all. Older agents omit it.
  commentsCutOff: z.string().nullable().optional(),
});
export type DescribeList = z.infer<typeof DescribeListSchema>;

const ParamSchema = z.object({ name: z.string(), type: z.string().nullable().optional(), comment: z.string().nullable().optional() });

export const DescribeJobSchema = z.object({
  ecu: z.string(),
  variant: z.string().nullable().optional(),
  job: z.string(),
  comment: z.string().nullable().optional(),
  // 12 lower-case hex digits, what a pinned reviewedJobs entry holds; older agents omit it.
  descriptionHash: z.string().nullable().optional(),
  verdict: VerdictSchema,
  arguments: z.array(ParamSchema),
  results: z.array(ParamSchema),
  durationMs: z.number().nullable().optional(),
});
export type DescribeJob = z.infer<typeof DescribeJobSchema>;

/** `/ediabas/describe-file`: the same answers read from the SGBD file itself (agent 0.8.0+). */
const FileSource = { file: z.string(), source: z.literal("file") };
/** Base64 of a job's code bytes (asked with `code=true`); null when the agent did not return it. */
const CodeField = z.string().nullable().optional();

export const DescribeFileListSchema = DescribeListSchema.extend({
  ...FileSource,
  // `arguments` and `results` come with `detail=true` (agent 0.12.0+).
  jobs: z.array(
    z.object({
      name: z.string(),
      comment: z.string().nullable().optional(),
      verdict: VerdictSchema,
      code: CodeField,
      arguments: z.array(ParamSchema).optional(),
      results: z.array(ParamSchema).optional(),
    }),
  ),
  info: z.record(z.string(), z.string()),
  tables: z.array(z.string()),
});
export type DescribeFileList = z.infer<typeof DescribeFileListSchema>;

export const DescribeFileJobSchema = DescribeJobSchema.extend({ ...FileSource, code: CodeField });
export type DescribeFileJob = z.infer<typeof DescribeFileJobSchema>;

export const FileTableSchema = z.object({
  ecu: z.string(),
  ...FileSource,
  table: z.string(),
  columns: z.array(z.string()),
  rowCount: z.number().int(),
  matched: z.number().int(),
  rows: z.array(z.array(z.string())),
  truncated: z.boolean(),
  durationMs: z.number().nullable().optional(),
});
export type FileTable = z.infer<typeof FileTableSchema>;
