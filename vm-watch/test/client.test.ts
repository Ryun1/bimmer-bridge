import { createHash } from "node:crypto";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { WATCH_PATHS, WatchClient, helloProof as clientHelloProof, type TokenSource } from "../src/client.js";
import { BridgeError, MESSAGES, unexpectedStatus } from "../src/errors.js";
import { loadWatchConfig, type WatchConfig } from "../src/config.js";
import type { ExecFileFn, ReadFileFn, NetworkInterfacesFn } from "../src/locate.js";
import {
  AGENT_TOKEN,
  LOOPBACK_BRIDGE,
  NO_BRIDGE,
  TEST_VM_MAC,
  VM_BRIDGE,
  answerHello,
  closedPort,
  contractHandler,
  healthBody,
  helloProof,
  json,
  leaseFile,
  startFakeAgent,
  windowsBody,
  type FakeAgent,
} from "./fixtures.js";
import { agentErr, stubHandler } from "./stubAgent.js";

/**
 * Every request any client in this file made (method and URL, as handed to fetch), and every
 * request any fake agent received. The afterAll below checks that all of them are GETs to the
 * watch paths, after every test that ran (the whole file, one test, or a -t filter), so the check
 * depends neither on the order of the tests nor on how many ran.
 */
const sentByClients: { method: string; url: string }[] = [];
const receivedByAgents: { method: string; path: string }[] = [];

const agents: FakeAgent[] = [];
afterEach(async () => {
  while (agents.length) {
    const a = agents.pop()!;
    receivedByAgents.push(...a.requests.map((r) => ({ method: r.method, path: r.path })));
    await a.close();
  }
});
async function fake(...args: Parameters<typeof startFakeAgent>): Promise<FakeAgent> {
  const a = await startFakeAgent(...args);
  agents.push(a);
  return a;
}

function sha256(s: string): Buffer {
  return createHash("sha256").update(s, "utf8").digest();
}

function staticTokens(token: string | null = AGENT_TOKEN): TokenSource & { refresh: ReturnType<typeof vi.fn> } {
  const read = async () => {
    if (token === null) throw new BridgeError("no_token", MESSAGES.noToken);
    return token;
  };
  return { get: vi.fn(read), refresh: vi.fn(read) };
}

/** A token source whose value can change (a token installed while the server runs). */
function changingTokens(initial: string, next: string): TokenSource & { refresh: ReturnType<typeof vi.fn> } {
  let current = initial;
  return {
    get: vi.fn(async () => current),
    refresh: vi.fn(async () => {
      current = next;
      return current;
    }),
  };
}

function config(env: Record<string, string> = {}): WatchConfig {
  // The VM MAC comes from the environment so discovery never runs plutil (see the vmMac tests below).
  return loadWatchConfig({ EDIABAS_VM_MAC: TEST_VM_MAC, ...env }, "/nonexistent-home").config;
}

interface Opts {
  env?: Record<string, string>;
  tokens?: TokenSource;
  fetch?: typeof fetch;
  leases?: string | null;
  /** `plutil -convert json` output for UTM's config.plist; null: plutil fails (no such file). */
  plutil?: string | null;
  ifaces?: unknown;
  requestTimeoutMs?: number;
  probeTimeoutMs?: number;
}

function makeClient(o: Opts = {}) {
  const readFile = vi.fn<ReadFileFn>(async () => {
    if (o.leases == null) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    return o.leases;
  });
  const execFile = vi.fn<ExecFileFn>(async (file) => {
    if (file !== "/usr/bin/plutil") throw new Error(`unexpected program ${file}`);
    if (o.plutil == null) throw new Error("plutil: file does not exist");
    return o.plutil;
  });
  const networkInterfaces = vi.fn<NetworkInterfacesFn>(() => (o.ifaces ?? VM_BRIDGE) as never);
  const inner: typeof fetch = o.fetch ?? ((...a) => fetch(...a));
  const fetchFn = vi.fn<typeof fetch>((input, init) => {
    sentByClients.push({ method: init?.method ?? "GET", url: String(input) });
    return inner(input, init);
  });
  const logs: string[] = [];
  const client = new WatchClient({
    log: (m) => logs.push(m),
    config: config(o.env),
    tokens: o.tokens ?? staticTokens(),
    fetch: fetchFn,
    sources: { readFile, execFile, networkInterfaces },
    requestTimeoutMs: o.requestTimeoutMs,
    probeTimeoutMs: o.probeTimeoutMs,
  });
  return { client, readFile, execFile, networkInterfaces, fetchFn, logs };
}

async function errorOf(p: Promise<unknown>): Promise<BridgeError> {
  const e = await p.then(
    () => {
      throw new Error("expected a rejection");
    },
    (err: unknown) => err,
  );
  expect(e).toBeInstanceOf(BridgeError);
  return e as BridgeError;
}

/** URLs fetched, with the random /hello nonce dropped. */
function calledUrls(f: ReturnType<typeof vi.fn>): string[] {
  return f.mock.calls.map((c) => String(c[0]).replace(/\/hello\?nonce=[0-9a-f]{32}$/, "/hello"));
}

/** The agent's answer at `url`: its /hello proof for `token`, else 200 with `body`. */
function agentResponse(url: string, body: unknown = healthBody(), token = AGENT_TOKEN): Response {
  const u = new URL(url);
  if (u.pathname === "/hello") return okResponse({ agent: "ediabas-bridge-agent", proof: helloProof(token, u.searchParams.get("nonce") ?? "") });
  return okResponse(body);
}

/** A fetch that answers GET /hello like the agent holding `token`, and passes the rest to `inner`. */
function withHello(inner: (url: string, init?: RequestInit) => Promise<Response>, token = AGENT_TOKEN): typeof fetch {
  return async (input, init) => (new URL(String(input)).pathname === "/hello" ? agentResponse(String(input), undefined, token) : inner(String(input), init));
}

/** The Authorization header of every fetch the client made, in order. */
function authHeaders(f: ReturnType<typeof vi.fn>): (string | undefined)[] {
  return f.mock.calls.map((c) => (c[1] as RequestInit | undefined)?.headers as Record<string, string> | undefined).map((h) => h?.authorization);
}

function okResponse(body: unknown = healthBody()): Response {
  return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
}

function connError(code: string, syscall?: string): Error {
  return Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error(code), { code, ...(syscall ? { syscall } : {}) }) });
}

describe("WatchClient with EDIABAS_AGENT_URL", () => {
  it("returns typed health and windows from the real contract", async () => {
    const a = await fake();
    const { client, readFile, execFile } = makeClient({ env: { EDIABAS_AGENT_URL: a.url } });
    const h = await client.health();
    expect(h.version).toBe("0.1.0");
    expect(h.conflictingProcesses).toEqual([{ name: "INPALOAD", pid: 4312 }]);
    const w = await client.listWindows();
    expect(w.windows).toHaveLength(2);
    // /hello goes without the token; everything else carries it
    expect(a.requests.map((r) => r.path.split("?")[0])).toEqual(["/hello", "/health", "/hello", "/windows"]);
    for (const r of a.requests) expect(r.authorization).toBe(r.path.startsWith("/hello?") ? undefined : `Bearer ${AGENT_TOKEN}`);
    // discovery skipped
    expect(readFile).not.toHaveBeenCalled();
    expect(execFile).not.toHaveBeenCalled();
  });

  it("caches the accepted base URL, and proves it again before each call", async () => {
    const a = await fake();
    const { client } = makeClient({ env: { EDIABAS_AGENT_URL: a.url } });
    await client.listWindows();
    await client.listWindows();
    expect(a.requests.map((r) => r.path.split("?")[0])).toEqual(["/hello", "/windows", "/hello", "/windows"]);
  });

  it("still requires the exact agent value", async () => {
    const a = await fake((_req, res) => json(res, 200, { ...healthBody(), agent: "ediabas-bridge-agent-imposter" }));
    const { client } = makeClient({ env: { EDIABAS_AGENT_URL: a.url } });
    const e = await errorOf(client.listWindows());
    expect(e.code).toBe("wrong_service");
    expect(a.requests.map((r) => r.path.split("?")[0])).toEqual(["/hello"]);
  });

  it("rejects a 200 from some other service", async () => {
    const a = await fake((_req, res) => {
      res.writeHead(200, { "content-type": "text/html" });
      res.end("<html>router admin</html>");
    });
    const { client } = makeClient({ env: { EDIABAS_AGENT_URL: a.url } });
    expect((await errorOf(client.health())).code).toBe("wrong_service");
  });

  it("maps connection refused to 'agent not answering'", async () => {
    const port = await closedPort();
    const { client } = makeClient({ env: { EDIABAS_AGENT_URL: `http://127.0.0.1:${port}` } });
    const e = await errorOf(client.health());
    expect(e.code).toBe("agent_not_answering");
    expect(e.message).toBe(MESSAGES.agentNotAnswering);
    expect(e.message).toBe(
      "The VM is up but the agent is not answering. Log in to Windows (the agent starts at log-on), or re-run the installer.",
    );
  });

  it("maps a timeout to 'agent not answering'", async () => {
    const a = await fake(() => {
      /* never respond */
    });
    const { client } = makeClient({ env: { EDIABAS_AGENT_URL: a.url }, probeTimeoutMs: 150 });
    expect((await errorOf(client.health())).code).toBe("agent_not_answering");
  });

  it("applies the request timeout to calls after discovery", async () => {
    const a = await fake();
    const { client } = makeClient({ env: { EDIABAS_AGENT_URL: a.url }, requestTimeoutMs: 150 });
    await client.health();
    a.setHandler((req, res) => {
      if (req.url === "/health" || req.url?.startsWith("/hello?")) contractHandler()(req, res);
      // /windows never answers
    });
    expect((await errorOf(client.listWindows())).code).toBe("agent_not_answering");
  });

  it("maps 401 to the token message and re-reads the token exactly once", async () => {
    // Proved with this Mac's token at /hello, then the VM's token changed (re-installed).
    const a = await fake((req, res) => (answerHello(req, res, AGENT_TOKEN) ? undefined : contractHandler("the-vm-has-a-different-token")(req, res)));
    const tokens = staticTokens();
    const { client } = makeClient({ env: { EDIABAS_AGENT_URL: a.url }, tokens });
    const e = await errorOf(client.health());
    expect(e.code).toBe("unauthorized");
    // EDIABAS_AGENT_URL is set, so the token came from EDIABAS_AGENT_TOKEN: the Keychain is not to blame.
    expect(e.message).toContain("The agent at EDIABAS_AGENT_URL rejected the token.");
    expect(e.message).toContain("EDIABAS_AGENT_TOKEN");
    expect(e.message).not.toMatch(/Keychain token|security add-generic-password/);
    expect(tokens.refresh).toHaveBeenCalledTimes(1);
    expect(e.message).not.toContain(AGENT_TOKEN);
  });

  it("maps 401 without EDIABAS_AGENT_URL to the Keychain message and the token fix", async () => {
    const a = await fake((req, res) => (answerHello(req, res, AGENT_TOKEN) ? undefined : contractHandler("the-vm-has-a-different-token")(req, res)));
    const { client } = makeClient({
      ifaces: LOOPBACK_BRIDGE,
      env: { EDIABAS_AGENT_PORT: String(a.port) },
      leases: leaseFile({ ip: "127.0.0.1", lease: 0x6b01baf4 }),
    });
    const e = await errorOf(client.health());
    expect(e.code).toBe("unauthorized");
    expect(e.message).toBe(`${MESSAGES.unauthorized} ${MESSAGES.noToken.replace("No agent token found. ", "")}`);
  });

  it("after a 401 a newly read token is not sent to an address that proved only the old one", async () => {
    // The agent proves stale-token at /hello, then its token changes before the Bearer request.
    let agentToken = "stale-token";
    const a = await fake((req, res) => {
      if (answerHello(req, res, agentToken)) {
        agentToken = "fresh-token";
        return;
      }
      contractHandler(agentToken)(req, res);
    });
    const tokens = changingTokens("stale-token", "fresh-token");
    const { client } = makeClient({ env: { EDIABAS_AGENT_URL: a.url }, tokens });
    expect((await errorOf(client.listWindows())).code).toBe("unauthorized");
    // the provider was re-read, but nothing went out with the new token in this call
    expect(tokens.refresh).toHaveBeenCalledTimes(1);
    expect(a.requests.map((r) => r.authorization)).toEqual([undefined, "Bearer stale-token"]);
  });

  it("the call after a 401 proves the address with the re-read token, then sends it", async () => {
    let agentToken = "stale-token";
    let rotate = true;
    const a = await fake((req, res) => {
      if (answerHello(req, res, agentToken)) {
        if (rotate) agentToken = "fresh-token";
        rotate = false;
        return;
      }
      contractHandler(agentToken)(req, res);
    });
    const tokens = changingTokens("stale-token", "fresh-token");
    const { client } = makeClient({ env: { EDIABAS_AGENT_URL: a.url }, tokens });
    expect((await errorOf(client.listWindows())).code).toBe("unauthorized");
    expect((await client.listWindows()).windows).toHaveLength(2);
    expect(a.requests.map((r) => `${r.path.split("?")[0]} ${r.authorization ?? "none"}`)).toEqual([
      "/hello none",
      "/windows Bearer stale-token",
      "/hello none",
      "/windows Bearer fresh-token",
    ]);
  });

  it("each call proves the address itself, even when it joins another call's discovery", async () => {
    const a = await fake();
    const { client } = makeClient({ env: { EDIABAS_AGENT_URL: a.url } });
    const [w1, w2] = await Promise.all([client.listWindows(), client.listWindows()]);
    expect(w1.windows).toHaveLength(2);
    expect(w2.windows).toHaveLength(2);
    expect(a.requests.filter((r) => r.path.startsWith("/hello?"))).toHaveLength(2);
  });

  it("maps 403 to the firewall message", async () => {
    const a = await fake((_req, res) => json(res, 403, { error: { code: "forbidden", message: "Caller is not the gateway." } }));
    const { client } = makeClient({ env: { EDIABAS_AGENT_URL: a.url } });
    const e = await errorOf(client.health());
    expect(e.code).toBe("forbidden");
    expect(e.message).toBe("The agent refused this Mac's address (firewall or gateway check).");
  });

  it("passes other agent errors through with code and message", async () => {
    const a = await fake();
    const { client } = makeClient({ env: { EDIABAS_AGENT_URL: a.url } });
    await client.health();
    a.setHandler((req, res) => {
      if (req.url === "/windows") json(res, 500, { error: { code: "internal_error", message: "Something failed; see the agent log." } });
      else contractHandler()(req, res);
    });
    const e = await errorOf(client.listWindows());
    expect(e.code).toBe("internal_error");
    expect(e.message).toContain("internal_error");
    expect(e.message).toContain("Something failed; see the agent log.");
  });

  it("a non-JSON error body after a proved /hello is bad_response naming the status", async () => {
    const a = await fake();
    const { client } = makeClient({ env: { EDIABAS_AGENT_URL: a.url } });
    await client.health();
    a.setHandler((req, res) => {
      if (req.url === "/windows") {
        res.writeHead(502);
        res.end("Bad gateway");
      } else contractHandler()(req, res);
    });
    const e = await errorOf(client.listWindows());
    expect(e.code).toBe("bad_response");
    expect(e.message).toContain("HTTP 502");
  });

  it("treats a malformed 200 body as an error, not a crash", async () => {
    const a = await fake((req, res) => {
      if (answerHello(req, res, AGENT_TOKEN)) return;
      if (req.url === "/health") json(res, 200, { ...healthBody(), uptimeSeconds: "a while", os: null });
      else json(res, 200, { windows: [{ title: 5 }] });
    });
    const { client } = makeClient({ env: { EDIABAS_AGENT_URL: a.url } });
    const e = await errorOf(client.health());
    expect(e.code).toBe("bad_response");
    const e2 = await errorOf(client.listWindows());
    expect(e2.code).toBe("bad_response");
  });

  it("treats invalid JSON in a 200 from the agent as bad_response", async () => {
    const a = await fake();
    const { client } = makeClient({ env: { EDIABAS_AGENT_URL: a.url } });
    await client.health();
    a.setHandler((req, res) => {
      if (req.url === "/windows") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end("{not json");
      } else contractHandler()(req, res);
    });
    expect((await errorOf(client.listWindows())).code).toBe("bad_response");
  });

  it("reports no token without contacting anything", async () => {
    const { client, fetchFn } = makeClient({ env: { EDIABAS_AGENT_URL: "http://127.0.0.1:9" }, tokens: staticTokens(null) });
    const e = await errorOf(client.health());
    expect(e.code).toBe("no_token");
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("reports an invalid EDIABAS_AGENT_URL", async () => {
    const { client, fetchFn } = makeClient({ env: { EDIABAS_AGENT_URL: "ftp://x" } });
    expect((await errorOf(client.health())).code).toBe("config_error");
    expect(fetchFn).not.toHaveBeenCalled();
  });
});

describe("identity before token (D5)", () => {
  it("the client's proof matches the documented vector", () => {
    const vector = "496e963110d8963be46b16878c70fbd5003960c525362880c4f7514a06a608bd";
    expect(clientHelloProof(sha256("test-token"), "00112233445566778899aabbccddeeff")).toBe(vector);
    expect(helloProof("test-token", "00112233445566778899aabbccddeeff")).toBe(vector);
  });

  it("probe: sends GET /hello with a fresh 32-hex nonce and no Authorization, then the authenticated request", async () => {
    const a = await fake();
    const { client } = makeClient({ env: { EDIABAS_AGENT_URL: a.url } });
    await client.listWindows();
    await errorOf(makeClient({ env: { EDIABAS_AGENT_URL: a.url } }).client.capture()); // a second probe: another nonce
    const hellos = a.requests.filter((r) => r.path.startsWith("/hello"));
    expect(hellos).toHaveLength(2);
    for (const h of hellos) {
      expect(h.method).toBe("GET");
      expect(h.path).toMatch(/^\/hello\?nonce=[0-9a-f]{32}$/);
      expect(h.authorization).toBeUndefined();
    }
    expect(hellos[0]!.path).not.toBe(hellos[1]!.path);
    expect(a.requests[1]).toMatchObject({ path: "/windows", authorization: `Bearer ${AGENT_TOKEN}` });
  });

  it("probe: an impostor answering /hello with a wrong proof never receives an Authorization header", async () => {
    const a = await fake((req, res) => {
      if (req.url?.startsWith("/hello")) json(res, 200, { agent: "ediabas-bridge-agent", proof: "0".repeat(64) });
      else json(res, 200, req.url === "/windows" ? windowsBody() : healthBody());
    });
    const tokens = staticTokens();
    const { client, fetchFn, logs } = makeClient({ env: { EDIABAS_AGENT_URL: a.url }, tokens });
    const e = await errorOf(client.listWindows());
    expect(e.code).toBe("wrong_service");
    expect(e.message).toMatch(/could not prove it holds this Mac's token/);
    expect(e.message).not.toContain(AGENT_TOKEN);
    // the token is re-read once in case it was just installed, then the check fails again
    expect(tokens.refresh).toHaveBeenCalledTimes(1);
    expect(a.requests.map((r) => r.path.split("?")[0])).toEqual(["/hello"]);
    expect(a.requests.every((r) => r.authorization === undefined)).toBe(true);
    expect(authHeaders(fetchFn).every((h) => h === undefined)).toBe(true);
    expect(logs).toContain(`probe 127.0.0.1:${a.port} failed: the proof does not match this Mac's token`);
  });

  it("probe: a proof in the wrong format (not 64 lowercase hex) is wrong_service", async () => {
    for (const proof of ["", "0".repeat(63), "A".repeat(64), 42, null]) {
      const a = await fake((req, res) => json(res, 200, { agent: "ediabas-bridge-agent", proof }));
      const e = await errorOf(makeClient({ env: { EDIABAS_AGENT_URL: a.url } }).client.health());
      expect(e.code).toBe("wrong_service");
      expect(a.requests.every((r) => r.authorization === undefined)).toBe(true);
    }
  });

  it("probe: an agent with another token is wrong_service, and is never sent this Mac's token", async () => {
    const a = await fake(contractHandler("the-vm-has-a-different-token"));
    const { client } = makeClient({ env: { EDIABAS_AGENT_URL: a.url } });
    const e = await errorOf(client.health());
    expect(e.code).toBe("wrong_service");
    expect(e.message).toContain("EDIABAS_AGENT_TOKEN"); // the override's fix
    expect(a.requests.every((r) => r.authorization === undefined)).toBe(true);
  });

  it("probe: a token installed while the server runs is picked up by the proof check", async () => {
    const a = await fake(contractHandler("fresh-token"));
    const tokens = changingTokens("stale-token", "fresh-token");
    const { client } = makeClient({ env: { EDIABAS_AGENT_URL: a.url }, tokens });
    expect((await client.listWindows()).windows).toHaveLength(2);
    expect(tokens.refresh).toHaveBeenCalledTimes(1);
    expect(a.requests.map((r) => r.authorization)).toEqual([undefined, "Bearer fresh-token"]);
  });

  it("probe: an impostor answering 404 to /hello -> wrong_service, no Authorization sent", async () => {
    const a = await fake((_req, res) => {
      res.writeHead(404, { "content-type": "text/html" });
      res.end("<html>Not Found</html>");
    });
    const { client } = makeClient({ env: { EDIABAS_AGENT_URL: a.url } });
    expect((await errorOf(client.listWindows())).code).toBe("wrong_service");
    expect(a.requests).toHaveLength(1);
    expect(a.requests.every((r) => r.authorization === undefined)).toBe(true);
  });

  it("probe: an agent older than /hello (401 in the agent's shape) is agent_outdated, no Authorization sent", async () => {
    const old = (req: import("node:http").IncomingMessage, res: import("node:http").ServerResponse) => {
      if (req.headers.authorization !== `Bearer ${AGENT_TOKEN}`) {
        json(res, 401, { error: { code: "unauthorized", message: "Missing or invalid bearer token." } }, { "www-authenticate": "Bearer" });
      } else json(res, 200, healthBody());
    };
    const a = await fake(old);
    const tokens = staticTokens();
    const e = await errorOf(makeClient({ env: { EDIABAS_AGENT_URL: a.url }, tokens }).client.health());
    expect(e.code).toBe("agent_outdated");
    expect(e.message).toContain("/hello");
    expect(a.requests).toHaveLength(1);
    expect(a.requests[0]!.authorization).toBeUndefined();
    expect(tokens.refresh).not.toHaveBeenCalled();
  });

  it("probe: the gateway's 403 at /hello is still forbidden", async () => {
    const a = await fake((_req, res) => json(res, 403, { error: { code: "forbidden", message: "Caller is not the gateway." } }));
    expect((await errorOf(makeClient({ env: { EDIABAS_AGENT_URL: a.url } }).client.health())).code).toBe("forbidden");
  });

  describe("a cached address that stops being the agent (F7)", () => {
    type H = (req: import("node:http").IncomingMessage, res: import("node:http").ServerResponse) => void;
    const LEASE = leaseFile({ ip: "127.0.0.1", lease: 0x6b01baf4 });

    /** Discovery via a lease to a local fake agent, which then gets replaced by `next`. */
    async function cachedThenReplaced(next: H, tokens?: TokenSource) {
      const a = await fake(stubHandler());
      const c = makeClient({ ifaces: LOOPBACK_BRIDGE, env: { EDIABAS_AGENT_PORT: String(a.port) }, leases: LEASE, tokens });
      await c.client.listWindows();
      expect(c.readFile).toHaveBeenCalledTimes(1);
      a.setHandler(next);
      receivedByAgents.push(...a.requests.map((r) => ({ method: r.method, path: r.path })));
      a.requests.length = 0;
      return { a, ...c };
    }

    const notFound: H = (_req, res) => {
      res.writeHead(404, { "content-type": "text/plain" });
      res.end("not found");
    };
    const otherJson: H = (_req, res) => json(res, 200, { status: "ok", hello: "from another service" });

    it("the cached address is proved with /hello (fresh nonce, no token) before every call", async () => {
      const a = await fake(stubHandler());
      const { client, readFile } = makeClient({ ifaces: LOOPBACK_BRIDGE, env: { EDIABAS_AGENT_PORT: String(a.port) }, leases: LEASE });
      await client.listWindows();
      await client.listWindows();
      await client.listLogs();
      expect(readFile).toHaveBeenCalledTimes(1); // still cached: no discovery
      expect(a.requests.map((r) => `${r.path.split("?")[0]} ${r.authorization ? "token" : "none"}`)).toEqual([
        "/hello none",
        "/windows token",
        "/hello none",
        "/windows token",
        "/hello none",
        "/logs token",
      ]);
      const nonces = a.requests.filter((r) => r.path.startsWith("/hello")).map((r) => r.path);
      expect(new Set(nonces).size).toBe(3);
    });

    for (const [name, impostor] of [
      ["answers 404 without the agent's error shape", notFound],
      ["answers 200 with other JSON", otherJson],
    ] as const) {
      it(`cached address now ${name}: no request to it ever carries Authorization, the cache is dropped and discovery runs`, async () => {
        const { a, client, readFile } = await cachedThenReplaced(impostor);
        const first = await errorOf(client.listWindows());
        expect(first.code).toBe("wrong_service"); // the only candidate is not the agent: its own error
        expect(readFile).toHaveBeenCalledTimes(2); // discovery ran again on the first call
        await errorOf(client.readLog({ path: "C:\\x\\a.trc" }));
        await errorOf(client.health());
        expect(a.requests.length).toBeGreaterThan(0);
        // Review Focus 3: including the very first request after the swap
        expect(a.requests.every((r) => r.authorization === undefined && r.path.startsWith("/hello?"))).toBe(true);
      });
    }

    it("cached address now holds an agent with another token: never sent this Mac's token", async () => {
      const { a, client, readFile } = await cachedThenReplaced(contractHandler("another-token"));
      expect((await errorOf(client.listWindows())).code).toBe("wrong_service");
      expect(readFile).toHaveBeenCalledTimes(2);
      expect(a.requests.every((r) => r.authorization === undefined)).toBe(true);
    });

    it("cached address now holds an agent older than /hello: agent_outdated, never sent the token", async () => {
      const old: H = (_req, res) => json(res, 401, { error: { code: "unauthorized", message: "Missing or invalid bearer token." } }, { "www-authenticate": "Bearer" });
      const { a, client, readFile, logs } = await cachedThenReplaced(old);
      expect((await errorOf(client.listWindows())).code).toBe("agent_outdated");
      expect(readFile).toHaveBeenCalledTimes(2);
      expect(a.requests.every((r) => r.authorization === undefined)).toBe(true);
      expect(logs.some((l) => /cached address 127\.0\.0\.1:\d+ did not prove it is the agent \(agent_outdated\)/.test(l))).toBe(true);
    });

    it("a proven agent whose answer is a 404 without the agent's error shape -> bad_response, cache invalidated, next call rediscovers", async () => {
      const { client, readFile } = await cachedThenReplaced((req, res) => (answerHello(req, res, AGENT_TOKEN) ? undefined : notFound(req, res)));
      expect((await errorOf(client.listWindows())).code).toBe("bad_response");
      await errorOf(client.listWindows());
      expect(readFile).toHaveBeenCalledTimes(2); // discovery ran again
    });

    it("a proven agent whose 200 fails the schema -> bad_response, cache invalidated", async () => {
      const { client, readFile } = await cachedThenReplaced((req, res) => (answerHello(req, res, AGENT_TOKEN) ? undefined : otherJson(req, res)));
      expect((await errorOf(client.listWindows())).code).toBe("bad_response");
      await errorOf(client.listWindows());
      expect(readFile).toHaveBeenCalledTimes(2);
    });

    it("an agent error in its own shape keeps the cache", async () => {
      const { client, readFile } = await cachedThenReplaced(
        stubHandler({ "GET /windows": () => agentErr(500, "internal_error", "Something failed; see the agent log.") }),
      );
      expect((await errorOf(client.listWindows())).code).toBe("internal_error");
      await errorOf(client.listWindows());
      expect(readFile).toHaveBeenCalledTimes(1);
    });

    it("a 401 that is not in the agent's shape is not answered with a re-read token", async () => {
      const tokens = staticTokens();
      const { client } = await cachedThenReplaced((req, res) => {
        if (answerHello(req, res, AGENT_TOKEN)) return;
        res.writeHead(401);
        res.end("who are you");
      }, tokens);
      expect((await errorOf(client.listWindows())).code).toBe("bad_response");
      expect(tokens.refresh).not.toHaveBeenCalled();
    });
  });
});

describe("WatchClient discovery", () => {
  it("says the VM is not running and contacts nothing when no bridge interface is up", async () => {
    const { client, fetchFn } = makeClient({
      ifaces: NO_BRIDGE,
      leases: leaseFile({ ip: "192.168.64.3", lease: 0x6b01baf4 }),
    });
    const e = await errorOf(client.health());
    expect(e.code).toBe("vm_not_running");
    expect(e.message).toContain("The VM does not appear to be running. Start the 'Windows' VM in UTM and log in.");
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("uses the configured VM name in the message", async () => {
    const { client } = makeClient({ ifaces: NO_BRIDGE, env: { EDIABAS_VM_NAME: "Win11" } });
    expect((await errorOf(client.health())).message).toContain("Start the 'Win11' VM in UTM");
  });

  it("skips a newer lease that is off-link (a former UTM subnet) and contacts only the newest on-link one", async () => {
    const fetchMock = vi.fn<typeof fetch>(withHello(async () => okResponse()));
    const { client, fetchFn } = makeClient({
      fetch: fetchMock,
      // the newest lease (192.168.65.3) is off-link and is never contacted; the on-link one is used
      leases: leaseFile({ ip: "192.168.65.3", lease: 0x7f000000 }, { ip: "192.168.64.3", lease: 0x6b01baf4 }),
    });
    await client.health();
    expect(calledUrls(fetchFn)).toEqual(["http://192.168.64.3:8765/hello", "http://192.168.64.3:8765/health"]);
  });

  it("says the VM is not running, naming the newest lease, when every lease for the MAC is off-link", async () => {
    const { client, fetchFn } = makeClient({
      fetch: vi.fn(withHello(async () => okResponse())),
      leases: leaseFile({ ip: "192.168.66.3", lease: 0x6b01baf4 }, { ip: "192.168.65.3", lease: 0x7f000000 }),
    });
    const e = await errorOf(client.health());
    expect(e.code).toBe("vm_not_running");
    expect(e.message).toContain("192.168.65.3");
    expect(e.message).toContain("none of its DHCP leases is on the UTM network (the newest is 192.168.65.3)");
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("contacts only the newest of two on-link leases: exactly one probe", async () => {
    const fetchMock = vi.fn<typeof fetch>(withHello(async () => okResponse()));
    const { client, fetchFn } = makeClient({
      fetch: fetchMock,
      leases: leaseFile({ ip: "192.168.64.9", lease: 0x60000000 }, { ip: "192.168.64.3", lease: 0x6b01baf4 }),
    });
    await client.health();
    expect(calledUrls(fetchFn)).toEqual(["http://192.168.64.3:8765/hello", "http://192.168.64.3:8765/health"]);
  });

  it("when the newest on-link lease fails its probe, that is the answer: no older lease is tried", async () => {
    const fetchMock = vi.fn<typeof fetch>(async (url) =>
      String(url).includes("192.168.64.3") ? okResponse({ status: "ok", agent: "some-other-agent" }) : agentResponse(String(url)),
    );
    const { client, fetchFn } = makeClient({
      fetch: fetchMock,
      leases: leaseFile(
        { ip: "192.168.65.3", lease: 0x7f000000 }, // off-link: skipped
        { ip: "192.168.64.3", lease: 0x6b01baf4 }, // the one contacted
        { ip: "192.168.64.4", lease: 0x6b01ba00 }, // older: never tried
      ),
    });
    expect((await errorOf(client.listWindows())).code).toBe("wrong_service");
    expect(calledUrls(fetchFn)).toEqual(["http://192.168.64.3:8765/hello"]);
  });

  it("accepts only the exact agent value: another service at the newest lease is wrong_service, no older lease is tried", async () => {
    const fetchMock = vi.fn<typeof fetch>(async (url) =>
      String(url).includes("192.168.64.3")
        ? okResponse({ status: "ok", agent: "some-other-agent" })
        : agentResponse(String(url)),
    );
    const { client, fetchFn } = makeClient({
      fetch: fetchMock,
      leases: leaseFile({ ip: "192.168.64.3", lease: 0x6b01baf4 }, { ip: "192.168.64.4", lease: 0x6b01ba00 }),
    });
    expect((await errorOf(client.listWindows())).code).toBe("wrong_service");
    expect(calledUrls(fetchFn)).toEqual(["http://192.168.64.3:8765/hello"]);
    expect(authHeaders(fetchFn)).toEqual([undefined]);
  });

  it("says wrong_service when something else answers at the only address", async () => {
    const { client } = makeClient({
      fetch: vi.fn(async () => new Response("<html></html>", { status: 200 })),
      leases: leaseFile({ ip: "192.168.64.3", lease: 0x6b01baf4 }),
    });
    expect((await errorOf(client.health())).code).toBe("wrong_service");
  });

  it("maps connection refused at an on-link address to 'agent not answering'", async () => {
    const { client } = makeClient({
      fetch: vi.fn(async () => {
        throw connError("ECONNREFUSED");
      }),
      leases: leaseFile({ ip: "192.168.64.3", lease: 0x6b01baf4 }),
    });
    const e = await errorOf(client.health());
    expect(e.code).toBe("agent_not_answering");
  });

  it("maps unreachable-class errors at an on-link address to 'local_network_blocked'", async () => {
    for (const code of ["EHOSTUNREACH", "EHOSTDOWN", "ENETUNREACH", "ENETDOWN", "EADDRNOTAVAIL"]) {
      const { client, logs } = makeClient({
        fetch: vi.fn(async () => {
          throw connError(code, "connect");
        }),
        leases: leaseFile({ ip: "192.168.64.3", lease: 0x6b01baf4 }),
      });
      const e = await errorOf(client.health());
      expect(e.code).toBe("local_network_blocked");
      expect(e.message).toBe(MESSAGES.localNetworkBlocked);
      expect(e.message).toContain("System Settings > Privacy & Security > Local Network");
      expect(logs).toContain(`probe 192.168.64.3:8765 failed: unreachable (${code})`);
    }
  });

  it("says agent_outdated when the candidate is an agent without /hello (it answers 401)", async () => {
    const { client, fetchFn } = makeClient({
      fetch: vi.fn(async () => new Response(JSON.stringify({ error: { code: "unauthorized", message: "Missing or invalid bearer token." } }), { status: 401 })),
      leases: leaseFile({ ip: "192.168.64.3", lease: 0x6b01baf4 }),
    });
    const e = await errorOf(client.health());
    expect(e.code).toBe("agent_outdated");
    expect(authHeaders(fetchFn).every((h) => h === undefined)).toBe(true);
  });

  it("a wrong proof at the only candidate ends as wrong_service, with the token fix", async () => {
    const { client } = makeClient({
      fetch: vi.fn(async () => okResponse({ agent: "ediabas-bridge-agent", proof: "0".repeat(64) })),
      leases: leaseFile({ ip: "192.168.64.3", lease: 0x6b01baf4 }),
    });
    const e = await errorOf(client.health());
    expect(e.code).toBe("wrong_service");
    expect(e.message).toContain("could not prove it holds this Mac's token");
  });

  it("a pre-0.5.0 agent (401 on /hello) at the only candidate ends as agent_outdated, not vm_not_running", async () => {
    const { client } = makeClient({
      fetch: vi.fn(async () => new Response(JSON.stringify({ error: { code: "unauthorized", message: "Missing or invalid bearer token." } }), { status: 401 })),
      leases: leaseFile({ ip: "192.168.64.3", lease: 0x6b01baf4 }, { ip: "192.168.64.4", lease: 1 }),
    });
    expect((await errorOf(client.health())).code).toBe("agent_outdated");
  });

  it("re-reads the token at most once per call", async () => {
    const tokens = staticTokens();
    const { client } = makeClient({
      tokens,
      fetch: vi.fn(async () => okResponse({ agent: "ediabas-bridge-agent", proof: "0".repeat(64) })),
      leases: leaseFile({ ip: "192.168.64.3", lease: 3 }),
    });
    await errorOf(client.health());
    expect(tokens.refresh).toHaveBeenCalledTimes(1);
    await errorOf(client.health());
    expect(tokens.refresh).toHaveBeenCalledTimes(2);
  });

  it("with no lease for the MAC nothing is contacted and no other program runs", async () => {
    const { client, fetchFn, execFile } = makeClient({ fetch: vi.fn(withHello(async () => okResponse())), leases: null });
    const e = await errorOf(client.health());
    expect(e.code).toBe("vm_not_running");
    expect(fetchFn).not.toHaveBeenCalled();
    expect(execFile).not.toHaveBeenCalled(); // the MAC is configured: no plutil, no arp, no utmctl
  });

  describe("VM MAC from UTM's config", () => {
    const NO_MAC = { EDIABAS_VM_MAC: "" };
    const UTM_CONFIG = JSON.stringify({ Backend: "QEMU", Network: [{ Hardware: "virtio-net-pci", MacAddress: "02:00:00:00:00:01", Mode: "Shared" }] });
    const PLIST = "/nonexistent-home/Library/Containers/com.utmapp.UTM/Data/Documents/Windows.utm/config.plist";

    it("reads the MAC from UTM's config.plist for the VM when EDIABAS_VM_MAC is not set", async () => {
      const { client, execFile, fetchFn } = makeClient({
        env: NO_MAC,
        fetch: vi.fn(withHello(async () => okResponse())),
        plutil: UTM_CONFIG,
        leases: leaseFile({ ip: "192.168.64.3", lease: 0x6b01baf4 }),
      });
      await client.health();
      expect(calledUrls(fetchFn)[0]).toBe("http://192.168.64.3:8765/hello");
      expect(execFile).toHaveBeenCalledWith("/usr/bin/plutil", ["-convert", "json", "-o", "-", PLIST], expect.any(Object));
    });

    it("looks in the config of the VM named by EDIABAS_VM_NAME", async () => {
      const { client, execFile } = makeClient({
        env: { ...NO_MAC, EDIABAS_VM_NAME: "Win11" },
        fetch: vi.fn(withHello(async () => okResponse())),
        plutil: UTM_CONFIG,
        leases: leaseFile({ ip: "192.168.64.3", lease: 0x6b01baf4 }),
      });
      await client.health();
      expect(execFile.mock.calls[0]?.[1]).toEqual(["-convert", "json", "-o", "-", PLIST.replace("Windows.utm", "Win11.utm")]);
    });

    it("EDIABAS_VM_MAC wins: UTM's config is not read", async () => {
      const { client, execFile } = makeClient({
        fetch: vi.fn(withHello(async () => okResponse())),
        plutil: JSON.stringify({ Network: [{ MacAddress: "02:00:00:00:00:99" }] }),
        leases: leaseFile({ ip: "192.168.64.3", lease: 0x6b01baf4 }),
      });
      await client.health();
      expect(execFile).not.toHaveBeenCalled();
    });

    it("without any MAC: reads no leases and says how to set it", async () => {
      const { client, readFile, execFile } = makeClient({
        env: NO_MAC,
        fetch: vi.fn(withHello(async () => okResponse())),
        plutil: null,
        leases: leaseFile({ ip: "192.168.64.3", lease: 0x6b01baf4 }),
      });
      const e = await errorOf(client.health());
      expect(e.code).toBe("vm_not_running");
      expect(e.message).toContain(`its MAC address is not set and could not be read from ${PLIST}`);
      expect(e.message).toContain("set EDIABAS_VM_MAC to the VM's MAC address, or EDIABAS_VM_NAME if the VM in UTM is not called 'Windows'");
      expect(readFile).not.toHaveBeenCalled();
      expect(execFile.mock.calls.map((c) => c[0])).toEqual(["/usr/bin/plutil"]);
    });

    it("a MAC with no lease names it and the settings to check", async () => {
      const { client } = makeClient({ fetch: vi.fn(withHello(async () => okResponse())), leases: "" });
      const e = await errorOf(client.health());
      expect(e.code).toBe("vm_not_running");
      expect(e.message).toContain("its MAC address 02:00:00:00:00:01 is not in the DHCP leases; if that is not the VM's MAC, set EDIABAS_VM_MAC");
    });
  });

  it("on a connection failure clears the cache and resolves once more", async () => {
    let vmIp = "192.168.64.3";
    let leases = leaseFile({ ip: vmIp, lease: 0x6b01baf4 });
    const fetchMock = vi.fn<typeof fetch>(async (url) => {
      if (!String(url).includes(`${vmIp}:`)) throw connError("ECONNREFUSED");
      return String(url).endsWith("/windows") ? okResponse(windowsBody()) : agentResponse(String(url));
    });
    const c = makeClient({ fetch: fetchMock, leases });
    await c.client.listWindows();
    // the VM gets a new address
    vmIp = "192.168.64.4";
    leases = leaseFile({ ip: vmIp, lease: 0x6b01baf5 });
    c.readFile.mockImplementation(async () => leases);
    const w = await c.client.listWindows();
    expect(w.windows).toHaveLength(2);
    expect(calledUrls(c.fetchFn)).toEqual([
      "http://192.168.64.3:8765/hello",
      "http://192.168.64.3:8765/windows",
      "http://192.168.64.3:8765/hello", // the re-proof fails: the cache is dropped
      "http://192.168.64.4:8765/hello",
      "http://192.168.64.4:8765/windows",
    ]);
  });

  it("works end to end against a real local agent treated as on-link", async () => {
    const a = await fake();
    const { client } = makeClient({
      ifaces: LOOPBACK_BRIDGE,
      env: { EDIABAS_AGENT_PORT: String(a.port) },
      leases: leaseFile({ ip: "127.0.0.1", lease: 0x6b01baf4 }),
    });
    const h = await client.health();
    expect(h.version).toBe("0.1.0");
  });

  it("never puts the token in an error message", async () => {
    const msgs: string[] = [];
    const cases: Opts[] = [
      { ifaces: NO_BRIDGE },
      { fetch: vi.fn(async () => new Response(`{"error":{"code":"bad","message":"echo ${AGENT_TOKEN}"}}`, { status: 500 })), env: { EDIABAS_AGENT_URL: "http://127.0.0.1:1" } },
      { fetch: vi.fn(async () => new Response("x", { status: 401 })), env: { EDIABAS_AGENT_URL: "http://127.0.0.1:1" } },
      { fetch: vi.fn(async () => okResponse({ agent: AGENT_TOKEN })), env: { EDIABAS_AGENT_URL: "http://127.0.0.1:1" } },
    ];
    for (const o of cases) msgs.push((await errorOf(makeClient(o).client.health())).message);
    for (const m of msgs) expect(m).not.toContain(AGENT_TOKEN);
  });
});

describe("local network blocked (macOS Local Network privacy)", () => {
  const LEASES = leaseFile({ ip: "192.168.64.3", lease: 0x6b01baf4 });

  it("maps EHOSTUNREACH on a request right after discovery", async () => {
    const { client, logs } = makeClient({
      fetch: vi.fn(async (url) => {
        if (String(url).includes("/hello")) return agentResponse(String(url));
        throw connError("EHOSTUNREACH", "connect");
      }),
      leases: LEASES,
    });
    expect((await errorOf(client.listWindows())).code).toBe("local_network_blocked");
    expect(logs).toContain("request 192.168.64.3:8765 GET /windows failed: unreachable (EHOSTUNREACH)");
  });

  it("maps EHOSTUNREACH on the cached-address path", async () => {
    let blocked = false;
    const { client, fetchFn } = makeClient({
      fetch: vi.fn(async (url) => {
        if (blocked && String(url).endsWith("/windows")) throw connError("EHOSTUNREACH", "connect");
        return String(url).endsWith("/windows") ? okResponse(windowsBody()) : agentResponse(String(url));
      }),
      leases: LEASES,
    });
    await client.listWindows();
    blocked = true;
    const e = await errorOf(client.listWindows());
    expect(e.code).toBe("local_network_blocked");
    // re-proved, cached request failed, cache cleared, re-resolved once, retried once
    expect(calledUrls(fetchFn).slice(2)).toEqual([
      "http://192.168.64.3:8765/hello",
      "http://192.168.64.3:8765/windows",
      "http://192.168.64.3:8765/hello",
      "http://192.168.64.3:8765/windows",
    ]);
  });

  it("maps EHOSTUNREACH when the cached address and the re-probe are both blocked", async () => {
    let blocked = false;
    const { client } = makeClient({
      fetch: vi.fn(async (url) => {
        if (blocked) throw connError("EHOSTUNREACH", "connect");
        return String(url).endsWith("/windows") ? okResponse(windowsBody()) : agentResponse(String(url));
      }),
      leases: LEASES,
    });
    await client.listWindows();
    blocked = true;
    expect((await errorOf(client.listWindows())).code).toBe("local_network_blocked");
  });

  it("still says 'VM not running' with no bridge interface", async () => {
    const { client, fetchFn } = makeClient({ ifaces: NO_BRIDGE, leases: LEASES });
    expect((await errorOf(client.health())).code).toBe("vm_not_running");
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("still says 'VM not running' for an unreachable explicit URL that is not on a bridge subnet", async () => {
    const { client } = makeClient({
      env: { EDIABAS_AGENT_URL: "http://10.9.9.9:8765" },
      fetch: vi.fn(async () => {
        throw connError("EHOSTUNREACH", "connect");
      }),
    });
    expect((await errorOf(client.health())).code).toBe("vm_not_running");
  });

  it("uses local_network_blocked for an unreachable explicit URL on a bridge subnet", async () => {
    const { client } = makeClient({
      env: { EDIABAS_AGENT_URL: "http://192.168.64.3:8765" },
      fetch: vi.fn(async () => {
        throw connError("EHOSTUNREACH", "connect");
      }),
    });
    expect((await errorOf(client.health())).code).toBe("local_network_blocked");
  });

  it("keeps timeouts as 'agent not answering'", async () => {
    const { client, logs } = makeClient({
      fetch: vi.fn(async () => {
        throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
      }),
      leases: LEASES,
    });
    expect((await errorOf(client.health())).code).toBe("agent_not_answering");
    expect(logs).toContain("probe 192.168.64.3:8765 failed: timeout (TimeoutError)");
  });
});

describe("a request that failed on the connection is sent again once", () => {
  const LEASES = leaseFile({ ip: "192.168.64.3", lease: 0x6b01baf4 });

  /** `path` fails once with `code`, then answers. */
  function failOnce(path: string, code: string, body: unknown) {
    let fail = false;
    const c = makeClient({
      fetch: vi.fn(async (url) => {
        const u = String(url);
        if (fail && u.endsWith(path)) {
          fail = false;
          throw connError(code);
        }
        if (u.endsWith(path)) return okResponse(body);
        return u.endsWith("/windows") ? okResponse(windowsBody()) : agentResponse(u);
      }),
      leases: LEASES,
    });
    return { ...c, arm: () => (fail = true) };
  }

  it.each(["UND_ERR_CONNECT_TIMEOUT", "ETIMEDOUT"])("GET /windows after %s: resolved again and re-sent", async (code) => {
    const { client: c, fetchFn, arm } = failOnce("/windows", code, windowsBody());
    await c.listWindows();
    arm();
    expect((await c.listWindows()).windows).toHaveLength(2);
    expect(calledUrls(fetchFn).slice(2)).toEqual([
      "http://192.168.64.3:8765/hello",
      "http://192.168.64.3:8765/windows",
      "http://192.168.64.3:8765/hello",
      "http://192.168.64.3:8765/windows",
    ]);
  });

  it("plain GETs are re-sent after a reset", async () => {
    for (const [path, run] of [
      ["/windows", (c: WatchClient) => c.listWindows()],
      ["/logs", (c: WatchClient) => c.listLogs()],
      ["/health", (c: WatchClient) => c.health()],
    ] as const) {
      let reset = false;
      const { client: c, fetchFn } = makeClient({
        fetch: vi.fn(async (url) => {
          const u = String(url);
          if (reset && u.endsWith(path)) {
            reset = false;
            throw connError("ECONNRESET");
          }
          if (u.endsWith("/logs")) return okResponse({ roots: [], files: [], truncated: false });
          return u.endsWith("/windows") ? okResponse(windowsBody()) : agentResponse(u);
        }),
        leases: LEASES,
      });
      await c.listWindows();
      reset = true;
      await run(c).catch(() => undefined); // body shape is not the point here
      expect(calledUrls(fetchFn).slice(2).filter((u) => u.endsWith(path) || u.endsWith("/health")).length).toBeGreaterThanOrEqual(2);
    }
  });
});

describe("a proved address answering a non-200 without the agent's error shape", () => {
  // The address proved it holds the token in this call, so the likeliest sender is the agent's
  // own web server (Kestrel) refusing the request before the agent's code ran.
  const LEASES = leaseFile({ ip: "192.168.64.3", lease: 0x6b01baf4 });

  function shapeless(status: number, body = ""): Response {
    return new Response(body, { status, headers: body ? { "content-type": "text/html" } : {} });
  }

  /** `path` answers `fail()` while `failing` is set; /hello and everything else answer as the agent. */
  function client(path: string, fail: () => Response) {
    const state = { failing: true, sent: 0 };
    const c = makeClient({
      fetch: vi.fn(async (url) => {
        const u = String(url);
        if (new URL(u).pathname === path) {
          state.sent++;
          if (state.failing) return fail();
        }
        return u.endsWith("/windows") ? okResponse(windowsBody()) : agentResponse(u);
      }),
      leases: LEASES,
    });
    return { ...c, state };
  }

  it("a shapeless 503 on GET /windows is bad_response naming the status, not wrong_service", async () => {
    const { client: c } = client("/windows", () => shapeless(503));
    const e = await errorOf(c.listWindows());
    expect(e.code).toBe("bad_response");
    expect(e.message).toContain("HTTP 503");
    expect(e.message).toContain("without the agent's error format");
    expect(e.message).toContain("192.168.64.3:8765");
    expect(e.message).not.toContain("EDIABAS_AGENT_URL");
  });

  it("GET /windows: the cached address is dropped, so the next call runs discovery again", async () => {
    const { client: c, state, readFile } = client("/windows", () => shapeless(503));
    state.failing = false;
    await c.listWindows(); // discovered and cached
    await c.listWindows(); // from the cache
    expect(readFile).toHaveBeenCalledTimes(1);
    state.failing = true;
    await errorOf(c.listWindows());
    state.failing = false;
    await c.listWindows();
    expect(readFile).toHaveBeenCalledTimes(2);
  });

  it("the token never appears in the message, even when the body carries it", async () => {
    const a = await fake((req, res) => {
      if (answerHello(req, res, AGENT_TOKEN)) return;
      res.writeHead(503);
      res.end(`${AGENT_TOKEN}`);
    });
    const { client: c } = makeClient({ env: { EDIABAS_AGENT_URL: a.url } });
    const e = await errorOf(c.listWindows());
    expect(e.code).toBe("bad_response");
    expect(e.message).toContain("HTTP 503");
    expect(e.message).not.toContain(AGENT_TOKEN);
  });

  it("the message names host and port only, never URL credentials", () => {
    const e = unexpectedStatus("GET /windows", "http://u:p@1.2.3.4:8765", 431);
    expect(e.message).toContain("1.2.3.4:8765");
    expect(e.message).not.toContain("u:p");
  });

  it("the /hello probe still says wrong_service for a shapeless non-200", async () => {
    const { client: c, fetchFn } = makeClient({
      fetch: vi.fn(async () => shapeless(503, "<html>Service Unavailable</html>")),
      leases: LEASES,
    });
    expect((await errorOf(c.health())).code).toBe("wrong_service");
    expect(calledUrls(fetchFn)).toEqual(["http://192.168.64.3:8765/hello"]);
    expect(authHeaders(fetchFn)).toEqual([undefined]);
  });
});

describe("stderr diagnostics", () => {
  it("logs the accepted address and its source", async () => {
    const ok = vi.fn(withHello(async () => okResponse()));
    const viaLeases = makeClient({ fetch: ok, leases: leaseFile({ ip: "192.168.64.3", lease: 1 }) });
    await viaLeases.client.health();
    expect(viaLeases.logs).toContain("discovery accepted 192.168.64.3:8765 (source: leases)");

    const viaEnv = makeClient({ fetch: ok, env: { EDIABAS_AGENT_URL: "http://127.0.0.1:4567" } });
    await viaEnv.client.health();
    expect(viaEnv.logs).toContain("discovery accepted 127.0.0.1:4567 (source: env)");
  });

  it("logs refused connections and HTTP statuses, never the token", async () => {
    const a = await fake((_req, res) => json(res, 403, { error: { code: "forbidden", message: "Caller is not the gateway." } }));
    const http = makeClient({ env: { EDIABAS_AGENT_URL: a.url } });
    await errorOf(http.client.health());
    expect(http.logs).toContain(`probe 127.0.0.1:${a.port} failed: HTTP 403`);

    const port = await closedPort();
    const refused = makeClient({ env: { EDIABAS_AGENT_URL: `http://127.0.0.1:${port}` } });
    await errorOf(refused.client.health());
    expect(refused.logs).toContain(`probe 127.0.0.1:${port} failed: refused (ECONNREFUSED)`);

    const b = await fake();
    const req = makeClient({ env: { EDIABAS_AGENT_URL: b.url } });
    await req.client.health();
    b.setHandler((r, res) => (r.url === "/windows" ? json(res, 500, { error: { code: "internal_error", message: AGENT_TOKEN } }) : contractHandler()(r, res)));
    await errorOf(req.client.listWindows());
    expect(req.logs).toContain(`request 127.0.0.1:${b.port} GET /windows failed: HTTP 500`);

    const wrong = makeClient({ env: { EDIABAS_AGENT_URL: "http://127.0.0.1:1" }, fetch: vi.fn(async () => okResponse({ agent: "x" })) });
    await errorOf(wrong.client.health());
    expect(wrong.logs.join("\n")).toMatch(/probe 127\.0\.0\.1:1 failed: not the agent/);

    for (const l of [...http.logs, ...refused.logs, ...req.logs, ...wrong.logs]) {
      expect(l).not.toContain(AGENT_TOKEN);
      expect(l.toLowerCase()).not.toContain("bearer");
      expect(l.toLowerCase()).not.toContain("authorization");
    }
  });
});

describe("WatchClient, the five watch paths", () => {
  async function stubbed(overrides: Parameters<typeof stubHandler>[0] = {}) {
    const a = await fake(stubHandler(overrides));
    return { a, agent: a, ...makeClient({ env: { EDIABAS_AGENT_URL: a.url } }) };
  }

  it("calls every path with the documented method, path and query, and no body", async () => {
    const { a, client } = await stubbed();
    await client.health();
    await client.listWindows();
    await client.capture({ window: "INPA - BMW", maxEdge: 800 });
    await client.listLogs({ root: 1, glob: "*.trc", since: "2026-11-21T00:00:00Z", limit: 5 });
    await client.readLog({ path: "C:\\EDIABAS\\TRACE\\api.trc", offset: 10, length: 20, grep: "ERR" });
    await client.readLog({ path: "C:\\x\\a.trc", tailBytes: 4096 });
    const seen = a.requests.filter((r) => !r.path.startsWith("/hello")).map((r) => `${r.method} ${r.path}${r.body ? ` ${r.body}` : ""}`);
    expect(seen).toEqual([
      "GET /health",
      "GET /windows",
      "GET /screen/capture?window=INPA+-+BMW&maxEdge=800",
      "GET /logs?root=1&glob=*.trc&since=2026-11-21T00%3A00%3A00Z&limit=5",
      "GET /logs/read?path=C%3A%5CEDIABAS%5CTRACE%5Capi.trc&offset=10&length=20&grep=ERR",
      "GET /logs/read?path=C%3A%5Cx%5Ca.trc&tailBytes=4096",
    ]);
    expect(a.requests.filter((r) => !r.path.startsWith("/hello")).every((r) => r.authorization === `Bearer ${AGENT_TOKEN}`)).toBe(true);
  });

  it("every request is a GET to one of the six paths", async () => {
    const { client, agent } = await stubbed();
    await client.health();
    await client.listWindows();
    await client.capture();
    await client.listLogs();
    await client.readLog({ path: "C:\\x\\a.trc" });
    expect(agent.requests.length).toBe(10);
    for (const r of agent.requests) {
      expect(r.method).toBe("GET");
      expect(WATCH_PATHS).toContain(new URL(r.path, "http://stub").pathname);
    }
  });

  it("the client has no method that names EDIABAS", () => {
    expect(Object.getOwnPropertyNames(WatchClient.prototype).filter((n) => /ediabas|job|describe|ecus/i.test(n))).toEqual([]);
  });

  // This pin reads the prototype, so it sees every method, getter and setter declared in the class
  // body, TypeScript's `private` ones included. It cannot see a `#private` method, a function kept
  // in a field (`post = async () => …`) or a static member: none of those is on the prototype. The
  // next two tests cover the last two; a `#private` method is invisible at run time, and what holds
  // there is the boundary test's source checks (the only fetch is client.ts's, and its only method
  // is a GET).
  it("has exactly these methods, private ones included: a new one must be added here, in sight of a reviewer", () => {
    expect(Object.getOwnPropertyNames(WatchClient.prototype).sort()).toEqual(
      [
        "call",
        "capture",
        "connectionError",
        "constructor",
        "dropIfNotTheAgent",
        "fetchOnce",
        "health",
        "httpError",
        "json",
        "listLogs",
        "listWindows",
        "probe",
        "readLog",
        "request",
        "resolveProven",
        "send",
      ].sort(),
    );
  });

  it("has no static members", () => {
    expect(Object.getOwnPropertyNames(WatchClient).sort()).toEqual(["length", "name", "prototype"]);
    expect(Object.getOwnPropertySymbols(WatchClient)).toEqual([]);
  });

  it("keeps no function in a field but the fetch and the logger it was given", () => {
    const { client } = makeClient();
    const functionFields = Object.entries(client)
      .filter(([, v]) => typeof v === "function")
      .map(([k]) => k)
      .sort();
    expect(functionFields).toEqual(["fetchFn", "log"]);
  });

  it("returns typed answers from each path", async () => {
    const { client } = await stubbed();
    const h = await client.health();
    expect(h).toEqual({
      version: "0.1.0",
      startedAt: "2026-11-21T15:04:05Z",
      uptimeSeconds: 512,
      os: { description: "Microsoft Windows 10.0.26100", osArchitecture: "Arm64", processArchitecture: "X86" },
      user: "user",
      elevated: false,
      sessionId: 1,
      bindAddress: "192.168.64.3",
      port: 8765,
      gateway: "192.168.64.1",
      conflictingProcesses: [],
    });
    expect((await client.listWindows()).windows.map((w) => w.title)).toEqual(["INPA - BMW Group", "Program Manager"]);
    const logs = await client.listLogs();
    expect(logs.roots).toHaveLength(2);
    expect(logs.files[0]).toMatchObject({ path: "C:\\EDIABAS\\TRACE\\api.trc", root: 0, sizeBytes: 20480 });
    const read = await client.readLog({ path: "C:\\x\\a.trc", grep: "ERR" });
    expect(read).toMatchObject({ path: "C:\\x\\a.trc", grep: { pattern: "ERR", matchedLines: 2 }, text: "line one\r\nline\ttwo\u001b[31m\nline three" });
  });

  it("returns capture bytes and decoded headers", async () => {
    const { client } = await stubbed();
    const c = await client.capture({ window: "INPA" });
    expect(c.mimeType).toBe("image/jpeg");
    expect(Buffer.from(c.data)).toEqual(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 0xff, 0xd9]));
    expect(c).toMatchObject({ title: "INPA - BMW Group ü", handle: "0x000A0B2C", method: "printwindow", width: 1280, height: 800 });
  });

  it("a capture that is not an image is bad_response", async () => {
    const { client, logs } = await stubbed({ "GET /screen/capture": () => ({ status: 200, body: { not: "an image" } }) });
    expect((await errorOf(client.capture())).code).toBe("bad_response");
    expect(logs).toContain("request GET /screen/capture failed: not an image (application/json)");
  });

  it("uses 15 s for every request and 3 s for the /hello proof", async () => {
    const { client } = await stubbed();
    const spy = vi.spyOn(AbortSignal, "timeout");
    try {
      await client.health(); // probe (3 s) + request
      spy.mockClear();
      await client.listWindows();
      await client.capture();
      await client.listLogs();
      await client.readLog({ path: "C:\\x\\a.trc" });
      // each call: the 3 s /hello re-proof, then the request
      expect(spy.mock.calls.map((c) => c[0])).toEqual([3_000, 15_000, 3_000, 15_000, 3_000, 15_000, 3_000, 15_000]);
    } finally {
      spy.mockRestore();
    }
  });

  it("tolerates unknown extra fields, and keeps only this server's health fields", async () => {
    const { client } = await stubbed({
      "GET /health": () => ({ status: 200, body: { ...healthBody(), policyVersion: 7, capabilities: ["capture"], futureThing: true } }),
      "GET /windows": () => ({ status: 200, body: { ...windowsBody(), newField: 1 } }),
    });
    const h = await client.health();
    expect(Object.keys(h).sort()).toEqual(
      ["bindAddress", "conflictingProcesses", "elevated", "gateway", "os", "port", "sessionId", "startedAt", "uptimeSeconds", "user", "version"],
    );
    expect((await client.listWindows()).windows).toHaveLength(2);
  });

  it.each([
    ["absent", undefined],
    ["null", null],
  ])("handles error details %s", async (_n, details) => {
    const { client } = await stubbed({ "GET /screen/capture": () => agentErr(409, "window_minimized", "minimised", details) });
    const e = await errorOf(client.capture({ window: "INPA" }));
    expect(e.code).toBe("window_minimized");
    expect(e.message).toBe("The window is minimised, and the bridge never restores windows. Ask the user to restore it in the VM, then ask again.");
  });

  it("words the agent's own codes for these paths", async () => {
    const { client } = await stubbed({
      "GET /windows": () => agentErr(503, "desktop_unavailable", "locked"),
      "GET /screen/capture": () => agentErr(404, "window_not_found", "no", { window: "X" }),
      "GET /logs/read": () => agentErr(404, "file_not_found", "no"),
      "GET /logs": () => agentErr(400, "bad_request", "bad glob", { parameter: "glob" }),
    });
    expect((await errorOf(client.listWindows())).message).toMatch(/^The VM's screen cannot be captured: Windows is locked/);
    expect((await errorOf(client.capture({ window: "X" }))).message).toMatch(/^No visible window in the VM matches that/);
    expect((await errorOf(client.readLog({ path: "C:\\x\\a.trc" }))).message).toBe("There is no such file in the VM. Use vm_logs_list to see which log files exist.");
    expect((await errorOf(client.listLogs({ glob: "[" }))).message).toBe('The agent rejected the request as malformed (parameter glob). The agent said: "bad glob". Check the arguments.');
  });

  it("tells the gateway 403 apart from the agent's path refusal", async () => {
    const { client } = await stubbed({
      "GET /logs/read": () => agentErr(403, "path_not_allowed", "no", { reason: "UNC path" }),
      "GET /logs": () => agentErr(403, "forbidden", "Caller is not the gateway."),
    });
    const path = await errorOf(client.readLog({ path: "\\\\x\\y" }));
    expect(path.code).toBe("path_not_allowed");
    expect(path.message).toContain("(UNC path)");
    expect(path.details).toEqual({ reason: "UNC path" });
    const fw = await errorOf(client.listLogs());
    expect(fw.code).toBe("forbidden");
    expect(fw.message).toMatch(/firewall/);
  });

  it("maps 404 not_found to agent_outdated", async () => {
    // contractHandler is the Phase 1 agent: it has only /health and /windows.
    const a2 = await fake(contractHandler());
    const c2 = makeClient({ env: { EDIABAS_AGENT_URL: a2.url } }).client;
    const old = await errorOf(c2.capture());
    expect(old.code).toBe("agent_outdated");
    expect(old.message).toMatch(/does not know \/screen\/capture.*Update line/);
    for (const p of [() => c2.listLogs(), () => c2.readLog({ path: "C:\\a" })]) {
      expect((await errorOf(p())).code).toBe("agent_outdated");
    }
  });
});

// Across this whole file: every request any client sent, and any fake agent received, is a GET to
// one of the six paths. In afterAll, after the top-level afterEach has collected the last fake
// agent's requests; a failure here fails the file.
afterAll(() => {
  for (const r of sentByClients) {
    expect(r.method, r.url).toBe("GET");
    expect(WATCH_PATHS, r.url).toContain(new URL(r.url).pathname);
  }
  for (const r of receivedByAgents) {
    expect(r.method, r.path).toBe("GET");
    expect(WATCH_PATHS, r.path).toContain(new URL(r.path, "http://stub").pathname);
  }
});
