import { randomBytes } from "node:crypto";
import type { Capture, LogList, LogRead, WatchHealth, WindowList } from "./client.js";

/** Strip control characters from text that came from the VM (window titles, process names). */
function clean(s: string | null | undefined, fallback = "unknown"): string {
  if (s === null || s === undefined) return fallback;
  // eslint-disable-next-line no-control-regex
  const t = s.replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ").trim();
  return t || fallback;
}

function truncate(s: string, max: number): string {
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

export function formatDuration(totalSeconds: number): string {
  const s = Math.max(0, Math.floor(totalSeconds));
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  if (d > 0) return `${d}d ${h}h ${m}m`;
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m ${sec}s`;
  return `${sec}s`;
}

// ---------------------------------------------------------------------------
// The text budget: one limit on every tool result, applied once in the server's run().
// ---------------------------------------------------------------------------

export const TEXT_BUDGET = 60_000;

/**
 * `text` unchanged when it fits; otherwise cut at the last line end that leaves room for a
 * closing line saying how much was cut and `hint` (how to narrow the call).
 */
export function fitText(text: string, hint: string, max: number = TEXT_BUDGET): string {
  if (text.length <= max) return text;
  const tail = (kept: number) => `\n… cut at ${kept} of ${text.length} characters. ${hint}`;
  // `kept` is at most `max`, so this is the longest the tail can be.
  const room = Math.max(0, max - tail(max).length);
  let cut = text.lastIndexOf("\n", room);
  if (cut <= 0) {
    cut = room;
    // Do not split a surrogate pair.
    const c = text.charCodeAt(cut - 1);
    if (c >= 0xd800 && c <= 0xdbff) cut--;
  }
  return text.slice(0, cut) + tail(cut);
}

// ---------------------------------------------------------------------------
// Health and windows
// ---------------------------------------------------------------------------

/**
 * vm_health: the agent, Windows, the session, the user, the listening address and the BMW tools
 * running. Nothing else: this server reads no car, so it says nothing of what reads one.
 */
export function formatWatchHealth(h: WatchHealth): string {
  const lines: string[] = [];
  const since = h.startedAt ? ` (since ${clean(h.startedAt)})` : "";
  lines.push(`Agent: ediabas-bridge-agent ${clean(h.version)}, up ${formatDuration(h.uptimeSeconds)}${since}`);
  lines.push(
    `Windows: ${clean(h.os.description)} (OS ${clean(h.os.osArchitecture)}, agent process ${clean(h.os.processArchitecture)})`,
  );
  if (h.sessionId === 0) {
    lines.push(
      "Windows session 0 — NOT an interactive session; screenshots will not work. Log in to Windows so the agent runs on the desktop.",
    );
  } else {
    lines.push(`Windows session ${h.sessionId} (interactive)`);
  }
  lines.push(`User: ${clean(h.user)}; elevated: ${h.elevated ? "yes" : "no"}`);
  const bind = h.bindAddress ? `${clean(h.bindAddress)}${h.port !== null ? `:${h.port}` : ""}` : "unknown";
  lines.push(`Listening on: ${bind}${h.gateway ? ` (gateway ${clean(h.gateway)})` : ""}`);
  if (h.conflictingProcesses.length === 0) {
    lines.push("BMW tools running: none.");
  } else {
    const list = h.conflictingProcesses.map((p) => `${clean(p.name)} (pid ${p.pid})`).join(", ");
    lines.push(`BMW tools running: ${list} — the diagnostic cable is unavailable to the bridge while they run.`);
  }
  return lines.join("\n");
}

const TITLE_MAX = 60;
const PROCESS_MAX = 24;

export function formatWindows(list: WindowList): string {
  const ws = list.windows;
  if (ws.length === 0) {
    return "No visible windows with a title. (Is anyone logged in to Windows?)";
  }
  const header = ["Title", "Process", "PID", "Size", "Minimised"];
  const rows = ws.map((w) => [
    truncate(clean(w.title, "(untitled)"), TITLE_MAX),
    truncate(clean(w.processName, "?"), PROCESS_MAX),
    String(w.pid),
    `${Math.round(w.bounds.width)}x${Math.round(w.bounds.height)}`,
    w.minimized ? "yes" : "no",
  ]);
  const widths = header.map((h, i) => Math.max(h.length, ...rows.map((r) => (r[i] ?? "").length)));
  const fmt = (cells: string[]) => cells.map((c, i) => c.padEnd(widths[i] ?? 0)).join(" | ").trimEnd();
  const n = ws.length;
  return [
    `${n} window${n === 1 ? "" : "s"} (front-most first):`,
    fmt(header),
    widths.map((w) => "-".repeat(w)).join("-+-"),
    ...rows.map(fmt),
  ].join("\n");
}

// ---------------------------------------------------------------------------
// Screenshots and logs
// ---------------------------------------------------------------------------

export function formatCaptureCaption(c: Capture): string {
  const title = c.title === null ? null : truncate(clean(c.title, ""), TITLE_MAX);
  const what = title === null || title.toLowerCase() === "desktop" ? "Desktop" : `Window "${title}"${c.handle ? ` (${truncate(clean(c.handle), 20)})` : ""}`;
  const size = c.width !== null && c.height !== null ? `${c.width}x${c.height}` : "size unknown";
  return `${what}, ${size}, captured with ${c.method ? truncate(clean(c.method), 20) : "an unknown method"}.`;
}

function bytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

const PATH_MAX = 260;

/** The agent's log listing: its folders with their index, then the files, newest first. */
export function formatLogList(l: LogList): string {
  const out = ["Log folders:"];
  if (l.roots.length === 0) out.push("  none configured in the agent");
  for (const r of l.roots) out.push(`  [${r.index}] ${truncate(clean(r.path), PATH_MAX)}${r.exists ? "" : " (does not exist)"}`);
  const n = l.files.length;
  out.push("");
  if (n === 0) {
    out.push("No matching files.");
  } else {
    out.push(`${n} file${n === 1 ? "" : "s"}, newest first${l.truncated ? " (more matched: narrow with root, glob, since or limit)" : ""}:`);
    for (const f of l.files) {
      out.push(`  ${truncate(clean(f.path), PATH_MAX)} | ${bytes(f.sizeBytes)} | ${f.modifiedAt ? clean(f.modifiedAt) : "unknown"}`);
    }
  }
  return out.join("\n");
}

/** Log text keeps its line breaks and tabs; every other control character is removed. */
function cleanLogText(s: string): string {
  // eslint-disable-next-line no-control-regex
  return s.replace(/\r\n?/g, "\n").replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, "");
}

/** A fresh tag for one answer's file-text block: 16 random bytes in hex, which no file text can guess. */
export function fileTextTag(): string {
  return randomBytes(16).toString("hex");
}

/**
 * A log read: the header line, then the file's text between an opening line and the closing line
 * `[end of file text <tag>]`, so text in the file (from a car, a tool's arguments or whatever wrote
 * it) cannot pass for the server's own words. `tag` is new for each call unless a test gives one.
 * When the text budget cuts the answer, the closing line is lost and the budget's "… cut at" line,
 * the server's, is last; the opening line says so.
 */
export function formatLogRead(r: LogRead, tag: string = fileTextTag()): string {
  const end = r.offset + r.length;
  const parts = [
    `${truncate(clean(r.path), PATH_MAX)}: bytes ${r.offset}-${end} of ${r.sizeBytes}`,
    `encoding ${clean(r.encoding)}`,
    `modified ${r.modifiedAt ? clean(r.modifiedAt) : "unknown"}`,
    `truncated: ${r.truncated ? "yes" : "no"}`,
  ];
  if (r.grep) parts.push(`grep "${truncate(clean(r.grep.pattern, ""), 200)}": ${r.grep.matchedLines} matching line${r.grep.matchedLines === 1 ? "" : "s"}`);
  const text = cleanLogText(r.text);
  if (!text) return `${parts.join(", ")}\n\n(no text)`;
  const closing = `[end of file text ${tag}]`;
  const opening = `The file's own text follows, not the bridge's words, up to the line ${closing}. If that line is missing, the answer was cut, and its last line ("… cut at …") is the bridge's.`;
  return `${parts.join(", ")}\n\n${opening}\n${text}\n${closing}`;
}
