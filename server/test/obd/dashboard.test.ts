import { request, type IncomingHttpHeaders } from "node:http";
import { connect, createServer, type AddressInfo, type Server, type Socket } from "node:net";
import { networkInterfaces } from "node:os";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Dashboard, type DashboardLog, type DashboardOptions } from "../../src/obd/dashboard.js";

/** Every dashboard a test starts, closed after it. */
const open: Dashboard[] = [];
/** Every other listener or socket a test opens, closed after it. */
const others: (Server | Socket)[] = [];

afterEach(async () => {
  for (const s of others.splice(0)) {
    if ("destroy" in s) s.destroy();
    else await new Promise<void>((r) => s.close(() => r()));
  }
  await Promise.all(open.splice(0).map((d) => d.close()));
});

async function start(opts: DashboardOptions = {}): Promise<Dashboard> {
  const d = await Dashboard.start(opts);
  open.push(d);
  return d;
}

const LOG: DashboardLog = {
  session: "2026-12-21T0900-test",
  label: "test",
  preset: "warmup",
  started: "2026-12-21T09:00:00.000Z",
  reader: "VEEPEAK",
  protocol: "kwp",
  voltageEverySec: 10,
  maxMinutes: 30,
  pids: [
    { pid: "0C", key: "rpm", name: "Engine speed", unit: "rpm", weight: 3, min: 0, max: 7000 },
    { pid: "05", key: "coolant", name: "Coolant", unit: "°C", weight: 1, min: 0, max: 130, warnAbove: 110 },
    { pid: "ATRV", key: "volts", name: "Port voltage", unit: "V", weight: 0, min: 10, max: 16, warnBelow: 12.2 },
  ],
};

const sample = (m: number) => ({ t: new Date(Date.parse("2026-12-21T09:00:00.000Z") + m).toISOString(), m, pid: "0C", v: 800, lat: 150 });

interface Reply {
  status: number;
  headers: IncomingHttpHeaders;
  body: string;
}

/** One request with the headers given verbatim (Host included unless `host` is null); resolves when the response ends. */
function get(d: Dashboard, path: string, headers: Record<string, string> = {}, method = "GET"): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port: d.port, path, method, headers: { Host: `127.0.0.1:${d.port}`, ...headers }, agent: false }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (c: string) => (body += c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
      res.on("error", reject);
    });
    req.on("error", reject);
    req.end();
  });
}

/** A raw request (for what Node's client will not send, such as no Host at all); resolves with the status line's code. */
function raw(d: Dashboard, text: string): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const s = connect(d.port, "127.0.0.1");
    others.push(s);
    let got = "";
    s.setEncoding("utf8");
    s.on("data", (c: string) => (got += c));
    s.on("end", () => resolve({ status: Number(/^HTTP\/1\.1 (\d{3})/.exec(got)?.[1] ?? 0), text: got }));
    s.on("error", reject);
    s.write(text);
  });
}

interface Stream {
  status: number;
  headers: IncomingHttpHeaders;
  /** Every complete message so far: `{event, data}` (data parsed), `{comment}` or `{retry}`. */
  messages: Msg[];
  /** Resolves once a message passes `pred`. */
  until(pred: (msgs: Msg[]) => boolean): Promise<Msg[]>;
  closed: Promise<void>;
  close(): void;
}
type Msg = { event: string; data: unknown } | { comment: string } | { retry: number };

const events = (msgs: Msg[]) => msgs.filter((m): m is { event: string; data: unknown } => "event" in m);

/** Opens `/events` and parses the stream as it comes. */
function stream(d: Dashboard, headers: Record<string, string> = {}): Promise<Stream> {
  return new Promise((resolve, reject) => {
    const req = request(
      { host: "127.0.0.1", port: d.port, path: "/events", headers: { Host: `127.0.0.1:${d.port}`, ...headers }, agent: false },
      (res) => {
        const messages: Msg[] = [];
        let buf = "";
        let waiters: (() => void)[] = [];
        let onClosed: () => void = () => {};
        const closed = new Promise<void>((r) => (onClosed = r));
        res.setEncoding("utf8");
        res.on("data", (c: string) => {
          buf += c;
          let at: number;
          while ((at = buf.indexOf("\n\n")) >= 0) {
            const block = buf.slice(0, at);
            buf = buf.slice(at + 2);
            const fields = block.split("\n");
            const ev = fields.find((f) => f.startsWith("event: "));
            const data = fields.find((f) => f.startsWith("data: "));
            const retry = fields.find((f) => f.startsWith("retry: "));
            if (ev !== undefined && data !== undefined) messages.push({ event: ev.slice(7), data: JSON.parse(data.slice(6)) });
            else if (retry !== undefined) messages.push({ retry: Number(retry.slice(7)) });
            else if (block.startsWith(":")) messages.push({ comment: block.slice(1).trim() });
            else messages.push({ comment: `unparsed: ${block}` });
          }
          for (const w of waiters) w();
        });
        res.on("close", () => {
          onClosed();
          for (const w of waiters) w();
        });
        res.on("error", () => {});
        resolve({
          status: res.statusCode ?? 0,
          headers: res.headers,
          messages,
          closed,
          close: () => req.destroy(),
          until: (pred) =>
            new Promise((ok, fail) => {
              const check = () => {
                if (pred(messages)) {
                  waiters = waiters.filter((w) => w !== check);
                  ok(messages);
                } else if (res.destroyed && res.readableEnded) fail(new Error(`stream ended first: ${JSON.stringify(messages)}`));
              };
              waiters.push(check);
              check();
            }),
        });
      },
    );
    req.on("error", reject);
    req.end();
  });
}

const COMMON = {
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
};

describe("Dashboard: the listener", () => {
  it("listens on 127.0.0.1 only, on a free port by default, and gives its address", async () => {
    const d = await start();
    expect(d.port).toBeGreaterThan(0);
    expect(d.url).toBe(`http://127.0.0.1:${d.port}/`);
    const page = await get(d, "/");
    expect(page.status).toBe(200);
  });

  it("refuses a TCP connect on every other IPv4 address of this Mac (ECONNREFUSED)", async () => {
    const d = await start();
    const addresses = Object.values(networkInterfaces())
      .flat()
      .filter((a) => a !== undefined && a.family === "IPv4" && !a.internal)
      .map((a) => a?.address ?? "");
    // On a host with no non-internal IPv4 address (no network) there is nothing to connect to: the
    // check holds vacuously and this test says so instead of failing or skipping.
    if (addresses.length === 0) {
      console.log("dashboard LAN check: this host has no non-internal IPv4 address, nothing to refuse (vacuous pass)");
    }
    for (const address of addresses) {
      const code = await new Promise<string>((resolve) => {
        const s = connect(d.port, address);
        s.on("connect", () => {
          s.destroy();
          resolve("connected");
        });
        s.on("error", (e: NodeJS.ErrnoException) => resolve(e.code ?? e.message));
      });
      expect(code, address).toBe("ECONNREFUSED");
    }
  });

  it("listens on a configured free port", async () => {
    const probe = createServer();
    await new Promise<void>((r) => probe.listen(0, "127.0.0.1", () => r()));
    const port = (probe.address() as AddressInfo).port;
    await new Promise<void>((r) => probe.close(() => r()));
    const d = await start({ port });
    expect(d.port).toBe(port);
    expect(d.url).toBe(`http://127.0.0.1:${port}/`);
  });

  it("falls back to a free port, with a line to log, when the configured one is taken", async () => {
    const taken = createServer();
    others.push(taken);
    await new Promise<void>((r) => taken.listen(0, "127.0.0.1", () => r()));
    const port = (taken.address() as AddressInfo).port;
    const lines: string[] = [];
    const d = await start({ port, log: (m) => lines.push(m) });
    expect(d.port).not.toBe(port);
    expect(d.port).toBeGreaterThan(0);
    expect(lines.join("\n")).toContain(String(port));
    expect((await get(d, "/")).status).toBe(200);
  });

  it("falls back to a free port, with a line to log, when the configured one is out of 1024-65535", async () => {
    const lines: string[] = [];
    const d = await start({ port: 80, log: (m) => lines.push(m) });
    expect(d.port).not.toBe(80);
    expect(lines).toHaveLength(1);
  });

  it("sets the server's timeouts and header cap", async () => {
    const d = await start();
    // The server is private; its settings are read through the test-only accessor.
    const s = (d as unknown as { server: { headersTimeout: number; requestTimeout: number; maxHeadersCount: number } }).server;
    expect(s.headersTimeout).toBe(10_000);
    expect(s.requestTimeout).toBe(10_000);
    expect(s.maxHeadersCount).toBe(64);
  });
});

describe("Dashboard: the request rules, in order", () => {
  it("421 for a Host that is not exactly 127.0.0.1:<port> or localhost:<port>", async () => {
    const d = await start();
    for (const host of ["evil.example", `evil.example:${d.port}`, "127.0.0.1", `127.0.0.1:${d.port + 1}`, `[::1]:${d.port}`, `LOCALHOST:${d.port}`, `0.0.0.0:${d.port}`]) {
      const r = await get(d, "/", { Host: host });
      expect(r.status, host).toBe(421);
      expect(r.body.split("\n").filter((l) => l !== "").length, host).toBeLessThanOrEqual(1);
    }
    expect((await get(d, "/", { Host: `localhost:${d.port}` })).status).toBe(200);
    expect((await get(d, "/", { Host: `127.0.0.1:${d.port}` })).status).toBe(200);
  });

  it("421 for a request with no Host at all", async () => {
    const d = await start();
    const r = await raw(d, "GET / HTTP/1.1\r\nConnection: close\r\n\r\n");
    expect(r.status).toBe(421);
  });

  it("403 for an Origin that is not this page's", async () => {
    const d = await start();
    for (const origin of ["https://evil.example", "null", `http://127.0.0.1:${d.port + 1}`, `https://127.0.0.1:${d.port}`, `http://localhost:${d.port}/`]) {
      const r = await get(d, "/events", { Origin: origin });
      expect(r.status, origin).toBe(403);
      expect(r.headers["access-control-allow-origin"]).toBeUndefined();
    }
    const ok = await stream(d, { Origin: `http://localhost:${d.port}` });
    expect(ok.status).toBe(200);
    ok.close();
    const ok2 = await stream(d, { Origin: `http://127.0.0.1:${d.port}` });
    expect(ok2.status).toBe(200);
    ok2.close();
  });

  it("the Host check comes before the Origin check, and the Origin check before the method", async () => {
    const d = await start();
    expect((await get(d, "/", { Host: "evil.example", Origin: "https://evil.example" }, "POST")).status).toBe(421);
    expect((await get(d, "/", { Origin: "https://evil.example" }, "POST")).status).toBe(403);
  });

  it("403 for /events with a Sec-Fetch-Site of cross-site or same-site; it takes no stream slot", async () => {
    const d = await start();
    for (const site of ["cross-site", "same-site"]) {
      const dests: Record<string, string>[] = [{}, { "Sec-Fetch-Mode": "no-cors", "Sec-Fetch-Dest": "image" }, { "Sec-Fetch-Mode": "navigate", "Sec-Fetch-Dest": "document" }];
      for (const dest of dests) {
        const r = await get(d, "/events", { "Sec-Fetch-Site": site, ...dest });
        expect(r.status, `${site} ${JSON.stringify(dest)}`).toBe(403);
        expect(r.headers).toMatchObject(COMMON);
        expect(r.body.split("\n").filter((l) => l !== "").length).toBeLessThanOrEqual(1);
      }
    }
    // Nine refused ones later, all eight places are free for the owner's own tabs.
    for (let i = 0; i < 9; i++) expect((await get(d, "/events", { "Sec-Fetch-Site": "cross-site", "Sec-Fetch-Mode": "no-cors", "Sec-Fetch-Dest": "empty" })).status).toBe(403);
    const streams = await Promise.all(Array.from({ length: 8 }, () => stream(d, { "Sec-Fetch-Site": "same-origin" })));
    for (const st of streams) expect(st.status).toBe(200);
    for (const st of streams) st.close();
  });

  it("serves /events with Sec-Fetch-Site same-origin, none, or no Sec-Fetch-Site at all", async () => {
    const d = await start();
    const cases: Record<string, string>[] = [{ "Sec-Fetch-Site": "same-origin", "Sec-Fetch-Mode": "cors", "Sec-Fetch-Dest": "empty" }, { "Sec-Fetch-Site": "none" }, {}];
    for (const headers of cases) {
      const st = await stream(d, headers);
      expect(st.status, JSON.stringify(headers)).toBe(200);
      st.close();
    }
  });

  it("serves the page to a top-level navigation from another site; 403 for anything else from one", async () => {
    const d = await start();
    const nav = { "Sec-Fetch-Mode": "navigate", "Sec-Fetch-Dest": "document" };
    for (const site of ["cross-site", "same-site", "same-origin", "none"]) {
      expect((await get(d, "/", { "Sec-Fetch-Site": site, ...nav })).status, site).toBe(200);
      expect((await get(d, "/?from=claude", { "Sec-Fetch-Site": site, ...nav })).status, site).toBe(200);
    }
    for (const dest of ["iframe", "image", "script", "embed", "object", "empty"]) {
      const mode = dest === "iframe" ? "navigate" : "no-cors";
      expect((await get(d, "/", { "Sec-Fetch-Site": "cross-site", "Sec-Fetch-Mode": mode, "Sec-Fetch-Dest": dest })).status, dest).toBe(403);
    }
    expect((await get(d, "/", { "Sec-Fetch-Site": "cross-site" })).status).toBe(403);
    expect((await get(d, "/", { "Sec-Fetch-Site": "cross-site", "Sec-Fetch-Mode": "no-cors", "Sec-Fetch-Dest": "document" })).status).toBe(403);
    // A navigation's exception is for the page only: never for the stream or another path.
    expect((await get(d, "/x", { "Sec-Fetch-Site": "cross-site", ...nav })).status).toBe(403);
  });

  it("compares the Sec-Fetch values exactly: an odd case or a duplicated header does not get through", async () => {
    const d = await start();
    // Node joins a repeated Sec-Fetch-* header with ", ", so neither value matches exactly.
    // (Leading and trailing blanks are not a case: HTTP strips them before the value reaches the handler.)
    for (const value of ["Same-Origin", "NONE", "same-origin;", "same-origin x"]) {
      expect((await get(d, "/events", { "Sec-Fetch-Site": value })).status, value).toBe(403);
    }
    const dup = (name: string, a: string, b: string) => `${name}: ${a}\r\n${name}: ${b}\r\n`;
    const host = `Host: 127.0.0.1:${d.port}\r\n`;
    expect((await raw(d, `GET /events HTTP/1.1\r\n${host}${dup("Sec-Fetch-Site", "same-origin", "same-origin")}Connection: close\r\n\r\n`)).status).toBe(403);
    expect((await raw(d, `GET /events HTTP/1.1\r\n${host}${dup("Sec-Fetch-Site", "cross-site", "same-origin")}Connection: close\r\n\r\n`)).status).toBe(403);
    const crossNav = `Sec-Fetch-Site: cross-site\r\n${dup("Sec-Fetch-Mode", "navigate", "navigate")}Sec-Fetch-Dest: document\r\n`;
    expect((await raw(d, `GET / HTTP/1.1\r\n${host}${crossNav}Connection: close\r\n\r\n`)).status).toBe(403);
    expect((await get(d, "/", { "Sec-Fetch-Site": "cross-site", "Sec-Fetch-Mode": "Navigate", "Sec-Fetch-Dest": "Document" })).status).toBe(403);
  });

  it("the Origin check comes before the Sec-Fetch-Site check, and that one before the method", async () => {
    const d = await start();
    const r = await get(d, "/", { Origin: "https://evil.example", "Sec-Fetch-Site": "same-origin" }, "POST");
    expect([r.status, r.body]).toEqual([403, "Forbidden: another site's page cannot read this one.\n"]);
    const s2 = await get(d, "/", { "Sec-Fetch-Site": "cross-site" }, "POST");
    expect(s2.status).toBe(403);
    expect(s2.headers.allow).toBeUndefined();
  });

  it("405 with Allow: GET for any other method, and the body is never read", async () => {
    const d = await start();
    for (const method of ["POST", "PUT", "DELETE", "HEAD", "OPTIONS", "PATCH"]) {
      const r = await get(d, "/", {}, method);
      expect(r.status, method).toBe(405);
      expect(r.headers.allow, method).toBe("GET");
    }
    // A POST that promises a body it never sends is answered at once.
    const r = await raw(d, `POST /events HTTP/1.1\r\nHost: 127.0.0.1:${d.port}\r\nContent-Length: 100000\r\n\r\npartial`);
    expect(r.status).toBe(405);
  });

  it("the page at / (query string ignored), the stream at /events, 404 for anything else", async () => {
    const d = await start();
    expect((await get(d, "/?x=1")).status).toBe(200);
    const s = await stream(d);
    expect(s.status).toBe(200);
    s.close();
    for (const path of ["/index.html", "/events/", "/favicon.ico", "//", "/../", "/session/x"]) {
      const r = await get(d, path);
      expect(r.status, path).toBe(404);
      expect(r.body.split("\n").filter((l) => l !== "").length).toBeLessThanOrEqual(1);
    }
  });
});

describe("Dashboard: the headers", () => {
  it("every response has no-store, nosniff, no-referrer and no CORS header", async () => {
    const d = await start();
    const replies = [
      await get(d, "/"),
      await get(d, "/nope"),
      await get(d, "/", {}, "POST"),
      await get(d, "/", { Origin: "https://evil.example" }),
      await get(d, "/", { Host: "evil.example" }),
    ];
    const s = await stream(d);
    s.close();
    for (const r of [...replies, s]) {
      expect(r.headers, String(r.status)).toMatchObject(COMMON);
      expect(r.headers["access-control-allow-origin"]).toBeUndefined();
    }
  });

  it("the page is HTML with a CSP carrying a fresh 16-byte nonce that its script and style tags carry", async () => {
    const d = await start();
    const a = await get(d, "/");
    const b = await get(d, "/");
    expect(a.headers["content-type"]).toBe("text/html; charset=utf-8");
    const nonceOf = (r: Reply) => /script-src 'nonce-([^']+)'/.exec(String(r.headers["content-security-policy"]))?.[1] ?? "";
    const n = nonceOf(a);
    expect(Buffer.from(n, "base64")).toHaveLength(16);
    expect(nonceOf(b)).not.toBe(n);
    expect(a.headers["content-security-policy"]).toBe(
      `default-src 'none'; script-src 'nonce-${n}'; style-src 'nonce-${n}'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
    );
    expect(a.body).toMatch(/^<!DOCTYPE html>/i);
    for (const tag of a.body.match(/<(script|style)\b[^>]*>/g) ?? []) expect(tag).toContain(`nonce="${n}"`);
    expect(a.body).toMatch(/<script\b/);
    expect(a.body).toMatch(/<style\b/);
    // style-src by nonce: an inline style attribute would be refused by the CSP.
    expect(a.body).not.toMatch(/\sstyle\s*=/i);
  });

  it("the stream is text/event-stream", async () => {
    const d = await start();
    const s = await stream(d);
    expect(s.headers["content-type"]).toBe("text/event-stream");
    s.close();
  });
});

describe("Dashboard: the stream", () => {
  it("before any log: retry, then hello with running false, then nothing else", async () => {
    const d = await start();
    const s = await stream(d);
    await s.until((m) => m.length >= 2);
    expect(s.messages).toEqual([{ retry: 2000 }, { event: "hello", data: { v: 1, running: false } }]);
    s.close();
  });

  it("gives hello, log, the ring oldest first, then live events, in that order", async () => {
    const d = await start();
    d.beginLog(LOG);
    d.publish("sample", sample(100));
    d.publish("link", { up: false, t: "2026-12-21T09:00:01.000Z", reason: "bluetooth link lost" });
    d.publish("readfail", { t: "2026-12-21T09:00:01.100Z", m: 1100, pid: "05", status: "timeout" });
    d.publish("link", { up: true, t: "2026-12-21T09:00:02.000Z" });
    d.publish("gap", { from: "2026-12-21T09:00:01.000Z", to: "2026-12-21T09:00:02.000Z", m0: 1000, m1: 2000, reason: "bluetooth link lost", attempts: 1 });
    const s = await stream(d);
    await s.until((m) => events(m).length >= 7);
    d.publish("sample", sample(2500));
    await s.until((m) => events(m).length >= 8);
    expect(s.messages[0]).toEqual({ retry: 2000 });
    expect(events(s.messages).map((e) => e.event)).toEqual(["hello", "log", "sample", "link", "readfail", "link", "gap", "sample"]);
    expect(events(s.messages)[0]?.data).toEqual({ v: 1, running: true });
    expect(events(s.messages)[1]?.data).toEqual(LOG);
    expect(events(s.messages)[2]?.data).toEqual(sample(100));
    expect(events(s.messages)[7]?.data).toEqual(sample(2500));
    // Every message is `event:` and one `data:` line: no id.
    s.close();
  });

  it("sends no id field, and each data is one line of JSON", async () => {
    const d = await start();
    d.beginLog({ ...LOG, label: "two\nlines" });
    d.publish("gap", { from: "a", to: "b", m0: 0, m1: 1, reason: "x\ny", attempts: 1, lastError: "a\r\nb" });
    const text = await new Promise<string>((resolve, reject) => {
      const req = request({ host: "127.0.0.1", port: d.port, path: "/events", headers: { Host: `127.0.0.1:${d.port}` }, agent: false }, (res) => {
        let got = "";
        res.setEncoding("utf8");
        res.on("data", (c: string) => {
          got += c;
          if (got.includes("event: gap")) {
            req.destroy();
            resolve(got);
          }
        });
      });
      req.on("error", reject);
      req.end();
    });
    expect(text).not.toMatch(/^id:/m);
    const blocks = text.split("\n\n").filter((b) => b.startsWith("event: "));
    for (const b of blocks) {
      const lines = b.split("\n");
      expect(lines).toHaveLength(2);
      expect(lines[1]).toMatch(/^data: \{.*\}$/);
    }
  });

  it("end sets running false; a new beginLog empties the ring and running is true again", async () => {
    const d = await start();
    d.beginLog(LOG);
    d.publish("sample", sample(1));
    d.publish("end", { t: "2026-12-21T09:01:00.000Z", m: 60_000, reason: "stopped by user", samples: 1, gaps: 0 });
    const a = await stream(d);
    await a.until((m) => events(m).length >= 4);
    expect(events(a.messages).map((e) => [e.event, e.event === "hello" ? e.data : null])).toEqual([
      ["hello", { v: 1, running: false }],
      ["log", null],
      ["sample", null],
      ["end", null],
    ]);
    // A live stream gets the new log at once.
    d.beginLog({ ...LOG, session: "second" });
    await a.until((m) => events(m).length >= 5);
    expect(events(a.messages)[4]).toEqual({ event: "log", data: { ...LOG, session: "second" } });
    a.close();
    d.publish("sample", sample(7));
    const b = await stream(d);
    await b.until((m) => events(m).length >= 3);
    expect(events(b.messages)).toEqual([
      { event: "hello", data: { v: 1, running: true } },
      { event: "log", data: { ...LOG, session: "second" } },
      { event: "sample", data: sample(7) },
    ]);
    b.close();
  });

  it("the ring keeps the last 20 000 events of the log, oldest first", async () => {
    const d = await start();
    d.beginLog(LOG);
    for (let i = 0; i < 20_005; i++) d.publish("sample", sample(i));
    const s = await stream(d);
    await s.until((m) => events(m).length >= 20_002);
    const ev = events(s.messages);
    expect(ev).toHaveLength(20_002);
    expect(ev[2]?.data).toEqual(sample(5));
    expect(ev[20_001]?.data).toEqual(sample(20_004));
    s.close();
  });

  it("hello says what the ring no longer holds, so a late viewer's counts are the whole log's; a new log starts again", async () => {
    const d = await start();
    d.beginLog(LOG);
    d.publish("sample", sample(0));
    d.publish("gap", { m0: 1, m1: 2, reason: "x" });
    d.publish("readfail", { m: 3, pid: "05", status: "no_data" });
    d.publish("readfail", { m: 4, pid: "05", status: "timeout" });
    d.publish("readfail", { m: 5, pid: "05", status: "reader_busy" });
    d.publish("link", { up: true });
    for (let i = 0; i < 20_000; i++) d.publish("sample", sample(10 + i));
    const s = await stream(d);
    await s.until((m) => events(m).length >= 1);
    expect(events(s.messages)[0]?.data).toEqual({ v: 1, running: true, before: { samples: 1, gaps: 1, fails: { "05": { n: 2, last: "timeout" } } } });
    s.close();
    d.beginLog(LOG);
    const t = await stream(d);
    await t.until((m) => events(m).length >= 1);
    expect(events(t.messages)[0]?.data).toEqual({ v: 1, running: true });
    t.close();
  });

  it("sends a heartbeat comment every heartbeatMs", async () => {
    const d = await start({ heartbeatMs: 30 });
    const s = await stream(d);
    await s.until((m) => m.filter((x) => "comment" in x && x.comment === "hb").length >= 2);
    s.close();
  });

  it("serves at most 8 streams at once: a ninth gets 503, and a closed one frees its place", async () => {
    const d = await start();
    const streams = await Promise.all(Array.from({ length: 8 }, () => stream(d)));
    for (const s of streams) expect(s.status).toBe(200);
    const ninth = await get(d, "/events");
    expect(ninth.status).toBe(503);
    expect(ninth.headers).toMatchObject(COMMON);
    streams[0]?.close();
    await vi.waitFor(async () => {
      const again = await stream(d);
      again.close();
      expect(again.status).toBe(200);
    });
    for (const s of streams) s.close();
  });

  it("destroys a stream whose unsent bytes pass 8 MiB; publish never throws and the others go on", async () => {
    const lines: string[] = [];
    const d = await start({ log: (m) => lines.push(m) });
    d.beginLog(LOG);
    // A viewer that never reads: its socket's buffers fill, then the response's.
    const stalled = connect(d.port, "127.0.0.1");
    others.push(stalled);
    await new Promise<void>((r) => stalled.on("connect", () => r()));
    stalled.write(`GET /events HTTP/1.1\r\nHost: 127.0.0.1:${d.port}\r\n\r\n`);
    stalled.pause();
    const stalledClosed = new Promise<void>((r) => stalled.on("close", () => r()));
    stalled.on("error", () => {});
    const good = await stream(d);
    await good.until((m) => events(m).length >= 2);
    // Let the stalled stream be registered before the flood.
    await vi.waitFor(() => expect((d as unknown as { streams: Set<unknown> }).streams.size).toBe(2));
    const big = { t: "2026-12-21T09:00:00.000Z", m: 0, pid: "0C", status: "x".repeat(1000) };
    // In batches of ~100 KiB with a turn of the event loop between, so the reading viewer keeps up.
    for (let batch = 0; batch < 400 && lines.length === 0; batch++) {
      for (let i = 0; i < 100; i++) expect(() => d.publish("readfail", big)).not.toThrow();
      await new Promise((r) => setTimeout(r, 1));
    }
    expect(lines.join("\n")).toMatch(/8 MiB/);
    expect(lines).toHaveLength(1);
    expect((d as unknown as { streams: Set<unknown> }).streams.size).toBe(1);
    // The paused client sees the close only once it reads again.
    stalled.resume();
    await stalledClosed;
    expect(events(good.messages).length).toBeGreaterThan(5000);
    d.publish("sample", sample(42));
    await good.until((m) => events(m).some((e) => e.event === "sample"));
    good.close();
  });

  it("publish and beginLog never throw, whatever a viewer's socket did or the data holds", async () => {
    const lines: string[] = [];
    const d = await start({ log: (m) => lines.push(m) });
    const s = await stream(d);
    await s.until((m) => events(m).length >= 1);
    s.close();
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    expect(() => d.beginLog(LOG)).not.toThrow();
    expect(() => d.publish("sample", sample(1))).not.toThrow();
    expect(() => d.publish("sample", circular)).not.toThrow();
    expect(() => d.publish("sample", { n: 1n })).not.toThrow();
    expect(() => d.beginLog(circular as unknown as DashboardLog)).not.toThrow();
    // A viewer whose socket is destroyed under it.
    const t = await stream(d);
    await t.until((m) => events(m).length >= 1);
    const conns = (d as unknown as { streams: Set<{ destroy(): void }> }).streams;
    for (const c of conns) c.destroy();
    expect(() => d.publish("sample", sample(2))).not.toThrow();
    t.close();
    expect(lines.length).toBeGreaterThan(0);
  });
});

describe("Dashboard: close()", () => {
  it("ends every stream and connection at once, and the port is free after", async () => {
    const d = await Dashboard.start();
    const port = d.port;
    const a = await stream(d);
    const b = await stream(d);
    // A keep-alive connection with no request in flight.
    const idle = connect(port, "127.0.0.1");
    others.push(idle);
    await new Promise<void>((r) => idle.on("connect", () => r()));
    const idleClosed = new Promise<void>((r) => idle.on("close", () => r()));
    idle.on("error", () => {});
    const t0 = Date.now();
    await d.close();
    await Promise.all([a.closed, b.closed, idleClosed]);
    expect(Date.now() - t0).toBeLessThan(2000);
    const code = await new Promise<string>((resolve) => {
      const s = connect(port, "127.0.0.1");
      s.on("connect", () => {
        s.destroy();
        resolve("connected");
      });
      s.on("error", (e: NodeJS.ErrnoException) => resolve(e.code ?? ""));
    });
    expect(code).toBe("ECONNREFUSED");
    // A second close, and a publish after close, are harmless.
    await d.close();
    expect(() => d.publish("sample", sample(1))).not.toThrow();
  });
});
