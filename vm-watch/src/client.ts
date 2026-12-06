import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import type { WatchConfig } from "./config.js";
import {
  BridgeError,
  agentError,
  agentNotAnswering,
  agentOutdated,
  badResponse,
  forbidden,
  localNetworkBlocked,
  unauthorized,
  unexpectedStatus,
  unprovenAgent,
  vmNotRunning,
  wrongService,
} from "./errors.js";
import { VmLocator, bridgeSubnets, hostPort, isOnLink, type CallContext, type DiscoverySources } from "./locate.js";
import { helloKey } from "./token.js";

export const AGENT_ID = "ediabas-bridge-agent";

/** Every path this client can ask for. Each is asked for with GET; there is no other method. */
export const WATCH_PATHS = ["/hello", "/health", "/windows", "/screen/capture", "/logs", "/logs/read"] as const;
type WatchPath = (typeof WATCH_PATHS)[number];

// ---------------------------------------------------------------------------
// Response schemas (docs/api.md). Unknown extra properties are ignored so the agent can
// add fields without breaking this client.
// ---------------------------------------------------------------------------

/** `/health` cut to what this server reports: the agent sends more, and the rest is dropped. */
export const HealthSchema = z
  .object({
    agent: z.literal(AGENT_ID),
    version: z.string(),
    startedAt: z.string().nullable(),
    uptimeSeconds: z.number().nonnegative(),
    os: z.object({
      description: z.string().nullable(),
      osArchitecture: z.string().nullable(),
      processArchitecture: z.string().nullable(),
    }),
    user: z.string().nullable(),
    elevated: z.boolean(),
    sessionId: z.number().int(),
    bindAddress: z.string().nullable(),
    port: z.number().int().nullable(),
    gateway: z.string().nullable(),
    conflictingProcesses: z.array(z.object({ name: z.string(), pid: z.number().int() })),
  })
  .transform(({ agent: _agent, ...rest }) => rest);
export type WatchHealth = z.infer<typeof HealthSchema>;

export const WindowInfoSchema = z.object({
  handle: z.string(),
  title: z.string(),
  processName: z.string().nullable(),
  pid: z.number().int(),
  bounds: z.object({ x: z.number(), y: z.number(), width: z.number(), height: z.number() }),
  minimized: z.boolean(),
});
export const WindowsSchema = z.object({ windows: z.array(WindowInfoSchema) });
export type WindowList = z.infer<typeof WindowsSchema>;

// `details` may be absent (older agent) or null.
const ErrorInfoSchema = z.object({ code: z.string(), message: z.string(), details: z.unknown().optional() });
const ErrorBodySchema = z.object({ error: ErrorInfoSchema });

export const LogListSchema = z.object({
  roots: z.array(z.object({ index: z.number().int(), path: z.string(), exists: z.boolean() })),
  files: z.array(
    z.object({ path: z.string(), root: z.number().int().nullable().optional(), sizeBytes: z.number(), modifiedAt: z.string().nullable() }),
  ),
  truncated: z.boolean(),
});
export type LogList = z.infer<typeof LogListSchema>;

export const LogReadSchema = z.object({
  path: z.string(),
  sizeBytes: z.number(),
  modifiedAt: z.string().nullable(),
  offset: z.number(),
  length: z.number(),
  encoding: z.string().nullable(),
  truncated: z.boolean(),
  grep: z.object({ pattern: z.string(), matchedLines: z.number().int() }).nullable().optional(),
  text: z.string(),
});
export type LogRead = z.infer<typeof LogReadSchema>;

export interface Capture {
  mimeType: "image/jpeg" | "image/png";
  data: Uint8Array;
  title: string | null;
  handle: string | null;
  method: string | null;
  width: number | null;
  height: number | null;
}
const HelloSchema = z.object({ agent: z.string(), proof: z.unknown() });

/**
 * The agent's `/hello` proof for `nonce` (docs/api.md): lowercase hex
 * HMAC-SHA256(key = SHA-256(token), "ediabas-bridge-hello-v1:" + nonce).
 */
export function helloProof(key: Buffer, nonce: string): string {
  return createHmac("sha256", key).update(`ediabas-bridge-hello-v1:${nonce}`, "utf8").digest("hex");
}

/** Constant-time check of a `/hello` proof; anything but 64 lowercase hex characters fails. */
function proofMatches(proof: unknown, key: Buffer, nonce: string): boolean {
  if (typeof proof !== "string" || !/^[0-9a-f]{64}$/.test(proof)) return false;
  return timingSafeEqual(Buffer.from(proof, "hex"), Buffer.from(helloProof(key, nonce), "hex"));
}

function isAgentErrorBody(body: string): boolean {
  try {
    return ErrorBodySchema.safeParse(JSON.parse(body)).success;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------

export interface TokenSource {
  get(): Promise<string>;
  refresh(): Promise<string>;
}

export interface WatchClientOptions {
  config: WatchConfig;
  tokens: TokenSource;
  sources: DiscoverySources;
  fetch?: typeof fetch | undefined;
  /** Per-request timeout. Default 15 s. */
  requestTimeoutMs?: number | undefined;
  /** Timeout for the `/hello` proof. Default 3 s. */
  probeTimeoutMs?: number | undefined;
  /** Diagnostics (stderr). Never receives the token. */
  log?: ((message: string) => void) | undefined;
}

type FailureKind = "unreachable" | "refused" | "timeout";

/** A transport-level failure (no HTTP response). */
class ConnectionFailure extends Error {
  readonly kind: FailureKind;
  /** Underlying error code or name, e.g. EHOSTUNREACH, TimeoutError. */
  readonly detail: string;

  constructor(kind: FailureKind, detail: string) {
    super(`connection failure: ${kind}`);
    this.kind = kind;
    this.detail = detail;
  }
}

const UNREACHABLE = new Set(["EHOSTDOWN", "EHOSTUNREACH", "ENETUNREACH", "ENETDOWN", "EADDRNOTAVAIL"]);

function classify(e: unknown): ConnectionFailure {
  const err = e as { name?: string; code?: string; cause?: { code?: string; name?: string } } | undefined;
  const name = err?.name ?? "";
  if (name === "TimeoutError" || name === "AbortError") return new ConnectionFailure("timeout", name);
  if (err?.cause?.name === "TimeoutError") return new ConnectionFailure("timeout", "TimeoutError");
  const code = String(err?.cause?.code ?? err?.code ?? "");
  const detail = code || err?.cause?.name || name || "unknown";
  // A connect timeout means the TCP handshake never completed: the VM may be on another address now.
  if (code === "UND_ERR_CONNECT_TIMEOUT") return new ConnectionFailure("unreachable", detail);
  if (code === "ETIMEDOUT") return new ConnectionFailure("timeout", detail);
  if (UNREACHABLE.has(code)) return new ConnectionFailure("unreachable", detail);
  return new ConnectionFailure("refused", detail);
}

type QueryValue = string | number | boolean | undefined;

/** One agent request. Every request is a GET; the type allows no other method and no body. */
interface RequestSpec {
  path: WatchPath;
  query?: Record<string, QueryValue>;
  /** Sent without the token (`GET /hello` only). */
  anonymous?: boolean;
}

interface RawResponse {
  status: number;
  bytes: Uint8Array;
  headers: Record<string, string>;
  token: string;
}

/** Codes that say the address does not hold the agent this Mac knows: its cached address is dropped. */
const NOT_THE_AGENT = new Set(["wrong_service", "bad_response"]);

/** 403 codes that are agent decisions, not the gateway check. */
const AGENT_403_CODES = new Set(["path_not_allowed"]);

function definedQuery(q: Record<string, QueryValue> | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(q ?? {})) if (v !== undefined) out[k] = String(v);
  return out;
}

function describeRequest(spec: RequestSpec): string {
  return `GET ${spec.path}`;
}

function intHeader(v: string | undefined): number | null {
  if (v === undefined || !/^\d+$/.test(v.trim())) return null;
  return Number(v.trim());
}

function decodeTitle(v: string | undefined): string | null {
  if (v === undefined) return null;
  try {
    return decodeURIComponent(v);
  } catch {
    return v;
  }
}

/** HTTP client for the VM agent's watch paths. Every method throws BridgeError with an actionable message. */
export class WatchClient {
  private readonly locator: VmLocator;
  private readonly fetchFn: typeof fetch;
  private readonly requestTimeoutMs: number;
  private readonly probeTimeoutMs: number;
  private readonly log: (message: string) => void;

  private readonly opts: WatchClientOptions;

  constructor(opts: WatchClientOptions) {
    this.opts = opts;
    this.fetchFn = opts.fetch ?? globalThis.fetch;
    this.requestTimeoutMs = opts.requestTimeoutMs ?? 15_000;
    this.probeTimeoutMs = opts.probeTimeoutMs ?? 3_000;
    this.log = opts.log ?? (() => {});
    this.locator = new VmLocator(opts.config, opts.sources, (baseUrl, ctx) => this.probe(baseUrl, ctx), this.log);
  }

  health(): Promise<WatchHealth> {
    return this.json({ path: "/health" }, HealthSchema);
  }

  listWindows(): Promise<WindowList> {
    return this.json({ path: "/windows" }, WindowsSchema);
  }

  capture(o: { window?: string | undefined; maxEdge?: number | undefined } = {}): Promise<Capture> {
    const spec: RequestSpec = { path: "/screen/capture", query: { window: o.window, maxEdge: o.maxEdge } };
    return this.call(spec, (res) => {
      const type = (res.headers["content-type"] ?? "").split(";")[0]?.trim().toLowerCase();
      if ((type !== "image/jpeg" && type !== "image/png") || res.bytes.length === 0) {
        this.log(`request GET /screen/capture failed: not an image (${type || "no content-type"})`);
        throw badResponse("GET /screen/capture");
      }
      return {
        mimeType: type,
        data: res.bytes,
        title: decodeTitle(res.headers["x-window-title"]),
        handle: res.headers["x-window-handle"] ?? null,
        method: res.headers["x-capture-method"] ?? null,
        width: intHeader(res.headers["x-image-width"]),
        height: intHeader(res.headers["x-image-height"]),
      };
    });
  }

  listLogs(q: { root?: number | undefined; glob?: string | undefined; since?: string | undefined; limit?: number | undefined } = {}): Promise<LogList> {
    return this.json({ path: "/logs", query: q }, LogListSchema);
  }

  readLog(q: {
    path: string;
    tailBytes?: number | undefined;
    offset?: number | undefined;
    length?: number | undefined;
    grep?: string | undefined;
  }): Promise<LogRead> {
    return this.json({ path: "/logs/read", query: q }, LogReadSchema);
  }

  private json<T>(spec: RequestSpec, schema: z.ZodType<T>): Promise<T> {
    return this.call(spec, (res) => {
      const what = describeRequest(spec);
      let parsed: unknown;
      try {
        parsed = JSON.parse(Buffer.from(res.bytes).toString("utf8"));
      } catch {
        this.log(`request ${what} failed: response is not JSON`);
        throw badResponse(what);
      }
      const result = schema.safeParse(parsed);
      if (!result.success) {
        this.log(`request ${what} failed: response does not match the contract`);
        throw badResponse(what);
      }
      return result.data;
    });
  }

  private async call<T>(spec: RequestSpec, parse: (res: RawResponse) => T): Promise<T> {
    const ctx: CallContext = { tokenRefreshed: false };
    const first = await this.resolveProven(ctx);
    try {
      return await this.request(first.baseUrl, spec, ctx, parse);
    } catch (e) {
      this.dropIfNotTheAgent(e);
      if (!(e instanceof ConnectionFailure)) throw e;
      this.locator.invalidate();
      if (!first.fromCache) throw this.connectionError(e, first.baseUrl);
    }
    // The cached address stopped answering: find and prove it once more, then give up.
    ctx.proven = undefined;
    const second = await this.resolveProven(ctx);
    try {
      return await this.request(second.baseUrl, spec, ctx, parse);
    } catch (e) {
      this.dropIfNotTheAgent(e);
      if (!(e instanceof ConnectionFailure)) throw e;
      this.locator.invalidate();
      throw this.connectionError(e, second.baseUrl);
    }
  }

  /**
   * The address for this call, proved with `/hello` in this call before any Bearer request
   * (decision D5). Discovery run by this call proves each candidate itself. Anything else (the
   * cache, or a discovery another call ran) is proved here, as another service may hold that
   * address now. If that fails, the cache is dropped and the address found and proved again,
   * so the token never goes to the old address.
   */
  private async resolveProven(ctx: CallContext): Promise<{ baseUrl: string; fromCache: boolean }> {
    const target = await this.locator.resolve(ctx);
    if (ctx.proven?.baseUrl === target.baseUrl) return target;
    try {
      await this.probe(target.baseUrl, ctx);
      return target;
    } catch (e) {
      if (!(e instanceof BridgeError) || e.code === "no_token") throw e;
      this.log(`${target.fromCache ? "cached address" : "address"} ${hostPort(target.baseUrl)} did not prove it is the agent (${e.code}); finding the agent again`);
      this.locator.invalidate();
    }
    const again = await this.locator.resolve(ctx);
    if (ctx.proven?.baseUrl === again.baseUrl) return again;
    try {
      await this.probe(again.baseUrl, ctx);
    } catch (e) {
      if (e instanceof BridgeError && e.code !== "no_token") this.locator.invalidate();
      throw e;
    }
    return again;
  }

  /**
   * Something that is not the agent answered at the cached address (another service took it
   * over): forget the address, so the next call proves identity again before sending the token.
   */
  private dropIfNotTheAgent(e: unknown): void {
    if (e instanceof BridgeError && NOT_THE_AGENT.has(e.code)) this.locator.invalidate();
  }

  /**
   * Map a transport failure. "Unreachable" at an address that is on-link on an up bridge
   * interface means UTM's network is up (a VM is running) yet the connect was refused locally:
   * typically macOS Local Network privacy blocking this process, or the VM still starting.
   */
  private connectionError(e: ConnectionFailure, baseUrl: string): BridgeError {
    if (e.kind !== "unreachable") return agentNotAnswering();
    let host = "";
    try {
      host = new URL(baseUrl).hostname;
    } catch {
      /* invalid URL: treat as off-link */
    }
    let onLink = false;
    try {
      onLink = isOnLink(host, bridgeSubnets(this.opts.sources.networkInterfaces()));
    } catch {
      /* interface lookup failed: fall back */
    }
    return onLink ? localNetworkBlocked() : vmNotRunning(this.opts.config.vmName);
  }

  /**
   * Discovery check (decision D5): `GET /hello` with a fresh nonce and no token. The address is
   * accepted only when it answers as the agent with a proof that matches this Mac's token, so
   * the token is never sent to anything that has not proved it already holds it.
   */
  private async probe(baseUrl: string, ctx: CallContext): Promise<void> {
    const where = hostPort(baseUrl);
    // Read first: without a token there is nothing to check the proof against (no_token).
    let token = await this.opts.tokens.get();
    const nonce = randomBytes(16).toString("hex");
    const spec: RequestSpec = { path: "/hello", query: { nonce }, anonymous: true };
    let res: RawResponse;
    try {
      res = await this.send(baseUrl, spec, ctx, this.probeTimeoutMs, "probe");
    } catch (e) {
      if (e instanceof ConnectionFailure) throw this.connectionError(e, baseUrl);
      throw e;
    }
    const body = Buffer.from(res.bytes).toString("utf8");
    if (res.status !== 200) {
      this.log(`probe ${where} failed: HTTP ${res.status}`);
      // A non-2xx without the agent's error shape came from some other service.
      if (!isAgentErrorBody(body)) throw wrongService(baseUrl);
      // An agent older than /hello checks the token before the path, so it answers 401.
      if (res.status === 401) throw agentOutdated(spec.path);
      // Nothing was sent with the token, but the message is still redacted like any other.
      throw this.httpError(res.status, body, token, spec);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(body);
    } catch {
      this.log(`probe ${where} failed: not the agent (200 without JSON)`);
      throw wrongService(baseUrl);
    }
    const hello = HelloSchema.safeParse(parsed);
    if (!hello.success || hello.data.agent !== AGENT_ID) {
      this.log(`probe ${where} failed: not the agent (wrong or missing "agent" field)`);
      throw wrongService(baseUrl);
    }
    const proof = hello.data.proof;
    let matched = proofMatches(proof, helloKey(token), nonce);
    // The token may have just been installed: re-read it once per tool call and check again.
    if (!matched && !ctx.tokenRefreshed) {
      ctx.tokenRefreshed = true;
      token = await this.opts.tokens.refresh();
      matched = proofMatches(proof, helloKey(token), nonce);
    }
    if (matched) {
      // This exact token, and only to this address, is what the call may now send.
      ctx.proven = { baseUrl, token };
      return;
    }
    this.log(`probe ${where} failed: the proof does not match this Mac's token`);
    throw unprovenAgent(where, this.opts.config.agentUrl !== undefined);
  }

  private async request<T>(baseUrl: string, spec: RequestSpec, ctx: CallContext, parse: (res: RawResponse) => T): Promise<T> {
    const res = await this.send(baseUrl, spec, ctx, this.requestTimeoutMs, "request");
    if (res.status !== 200) {
      this.log(`request ${hostPort(baseUrl)} ${describeRequest(spec)} failed: HTTP ${res.status}`);
      const body = Buffer.from(res.bytes).toString("utf8");
      if (!isAgentErrorBody(body)) {
        // A non-200 without the agent's error shape from an address that proved it is the agent
        // in this call: most likely the agent's web server (Kestrel) refusing the request (400,
        // 413, 431, 503) before the agent's code ran, but possibly another service now. Drop the
        // cached address either way (decision D5).
        this.locator.invalidate();
        throw unexpectedStatus(describeRequest(spec), baseUrl, res.status);
      }
      throw this.httpError(res.status, body, res.token, spec);
    }
    return parse(res);
  }

  /**
   * One request, unauthenticated if `spec.anonymous`, else with the token this call proved at
   * this address (`ctx.proven`), never another. After the agent's 401 the token is re-read for
   * the next call (it may have just been installed; that call proves the address with it
   * first), but nothing is re-sent with it now: the address proved only the old one.
   */
  private async send(baseUrl: string, spec: RequestSpec, ctx: CallContext, timeoutMs: number, label: "probe" | "request"): Promise<RawResponse> {
    let token = "";
    if (!spec.anonymous) {
      if (ctx.proven?.baseUrl !== baseUrl) throw new BridgeError("internal_error", "Internal error: a request was about to go to an address that did not prove it is the agent. Nothing was sent.");
      token = ctx.proven.token;
    }
    let res: { status: number; bytes: Uint8Array; headers: Record<string, string> };
    try {
      res = await this.fetchOnce(baseUrl, spec, token, timeoutMs);
    } catch (e) {
      if (e instanceof ConnectionFailure) {
        const what = label === "request" ? `request ${hostPort(baseUrl)} ${describeRequest(spec)}` : `probe ${hostPort(baseUrl)}`;
        this.log(`${what} failed: ${e.kind} (${e.detail})`);
      }
      throw e;
    }
    if (res.status === 401 && !spec.anonymous && !ctx.tokenRefreshed && isAgentErrorBody(Buffer.from(res.bytes).toString("utf8"))) {
      ctx.tokenRefreshed = true;
      // For the next call only. A missing token then shows up there as no_token.
      await this.opts.tokens.refresh().catch(() => undefined);
    }
    return { ...res, token };
  }

  /** The one place a request leaves this process: always GET, never a body. */
  private async fetchOnce(
    baseUrl: string,
    spec: RequestSpec,
    token: string,
    timeoutMs: number,
  ): Promise<{ status: number; bytes: Uint8Array; headers: Record<string, string> }> {
    const qs = new URLSearchParams(definedQuery(spec.query)).toString();
    const url = baseUrl + spec.path + (qs ? `?${qs}` : "");
    const headers: Record<string, string> = { accept: "application/json" };
    if (!spec.anonymous) headers.authorization = `Bearer ${token}`;
    try {
      const res = await this.fetchFn(url, {
        method: "GET",
        headers,
        redirect: "manual",
        signal: AbortSignal.timeout(timeoutMs),
      });
      const bytes = new Uint8Array(await res.arrayBuffer());
      const kept: Record<string, string> = {};
      res.headers.forEach((value, name) => {
        const n = name.toLowerCase();
        if (n === "content-type" || n.startsWith("x-")) kept[n] = value;
      });
      return { status: res.status, bytes, headers: kept };
    } catch (e) {
      throw classify(e);
    }
  }

  private httpError(status: number, body: string, token: string, spec: RequestSpec): BridgeError {
    if (status === 401) return unauthorized(this.opts.config.agentUrl !== undefined);
    let info: z.infer<typeof ErrorInfoSchema> | undefined;
    try {
      const parsed = ErrorBodySchema.safeParse(JSON.parse(body));
      if (parsed.success) info = parsed.data.error;
    } catch {
      /* not JSON: report the status only */
    }
    if (status === 403 && !(info && AGENT_403_CODES.has(info.code))) return forbidden();
    // The agent knows nothing at this path: it is an older build than this server.
    if (status === 404 && info?.code === "not_found") return agentOutdated(spec.path);
    const redact = (s: string | undefined) => (s && token ? s.split(token).join("[redacted]") : s);
    return agentError(status, redact(info?.code), redact(info?.message), info?.details);
  }
}
