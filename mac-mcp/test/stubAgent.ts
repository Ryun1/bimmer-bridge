import type { IncomingMessage, ServerResponse } from "node:http";
import { AGENT_TOKEN, answerHello, json, windowsBody, type Handler } from "./fixtures.js";
import { defaultResponders, type Responder } from "./stubEngine.js";

/**
 * A stub of the VM agent over HTTP, following docs/api.md: the ediabas routes and health of
 * stubEngine.ts, and the VM's own (windows, capture, logs). Every response here is synthetic
 * test data, not a recording of a real ECU.
 */

/** The routes only the VM agent has. */
function vmResponders(): Record<string, Responder> {
  return {
    "GET /windows": () => ({ status: 200, body: windowsBody() }),
    "GET /screen/capture": (r) => ({
      status: 200,
      raw: Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 0xff, 0xd9]),
      headers: {
        "content-type": "image/jpeg",
        "x-window-title": r.query.get("window") === "desktop" ? "desktop" : encodeURIComponent("INPA - BMW Group ü"),
        "x-window-handle": "0x000A0B2C",
        "x-capture-method": "printwindow",
        "x-image-width": "1280",
        "x-image-height": "800",
      },
    }),
    "GET /logs": () => ({
      status: 200,
      body: {
        roots: [
          { index: 0, path: "C:\\EDIABAS\\TRACE", exists: true },
          { index: 1, path: "C:\\NCSEXPER\\WORK", exists: false },
        ],
        files: [{ path: "C:\\EDIABAS\\TRACE\\api.trc", root: 0, sizeBytes: 20480, modifiedAt: "2026-11-21T16:40:02Z" }],
        truncated: false,
      },
    }),
    "GET /logs/read": (r) => ({
      status: 200,
      body: {
        path: r.query.get("path"),
        sizeBytes: 20480,
        modifiedAt: "2026-11-21T16:40:02Z",
        offset: 0,
        length: 20480,
        encoding: "utf-8",
        truncated: false,
        grep: r.query.get("grep") ? { pattern: r.query.get("grep"), matchedLines: 2 } : null,
        text: "line one\r\nline\ttwo\u001b[31m\nline three",
      },
    }),
  };
}

const KNOWN_PATHS = ["/health", "/windows", "/screen/capture", "/logs", "/logs/read", "/ediabas/ecus", "/ediabas/describe", "/ediabas/describe-file", "/ediabas/job", "/ediabas/jobs"];

/** Routes like the agent: GET /hello without a token, then token (401), path (404 not_found), method (405). */
export function stubHandler(overrides: Record<string, Responder> = {}, token: string = AGENT_TOKEN): Handler {
  const responders = { ...defaultResponders(), ...vmResponders(), ...overrides };
  return (req: IncomingMessage, res: ServerResponse) => {
    if (answerHello(req, res, token)) return;
    if (req.headers.authorization !== `Bearer ${token}`) {
      json(res, 401, { error: { code: "unauthorized", message: "Missing or invalid bearer token.", details: null } }, { "www-authenticate": "Bearer" });
      return;
    }
    const url = new URL(req.url ?? "/", "http://stub");
    const key = `${req.method} ${url.pathname}`;
    const responder = responders[key];
    if (!responder) {
      if (KNOWN_PATHS.includes(url.pathname)) json(res, 405, { error: { code: "method_not_allowed", message: "Wrong method.", details: null } });
      else json(res, 404, { error: { code: "not_found", message: "No such path.", details: null } });
      return;
    }
    const text = (req as IncomingMessage & { bodyText?: string }).bodyText ?? "";
    let body: unknown = null;
    if (text) body = JSON.parse(text);
    const reply = responder({ method: req.method ?? "", path: url.pathname, query: url.searchParams, body });
    if ("raw" in reply) {
      res.writeHead(reply.status, reply.headers);
      res.end(reply.raw);
    } else {
      json(res, reply.status, reply.body, reply.headers);
    }
  };
}
