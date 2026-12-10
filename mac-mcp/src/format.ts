// A cut copy of part of this file is vm-watch/src/format.ts (docs/development.md): a change to the shared part is made in both.
import { randomBytes } from "node:crypto";
import type { Capture, Health, WindowList } from "./agentClient.js";
import type { LogList, LogRead } from "./bridgeLogs.js";
import type { EnginePinCheck } from "./enginePin.js";
import { NOTICE_ENTRIES_MAX, NOTICE_ENTRY_MAX } from "./approvalWatch.js";
import { RESTART_HINT, updateHint } from "./errors.js";
import { olderSide, type OlderSide } from "./versions.js";
import { localTime } from "./formatCommon.js";
import { gateMatches, type NativeHealth } from "./nativeClient.js";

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

/** The agent's policy version against the Mac's (null when the Mac's file did not load). */
function policyLines(h: Health, macPolicyVersion: number | null, macSha256: string | null, macRevision: string | null, side: OlderSide, pinNotes: Record<string, string>): string[] {
  const lines: string[] = [];
  const agentV = h.policyVersion ?? null;
  const caps = h.capabilities ?? null;
  if (caps === null) {
    lines.push(`Agent features: not reported — an older agent build that has only vm_health and vm_list_windows. ${updateHint("agent")}`);
  } else {
    lines.push(`Agent features: ${caps.length ? caps.map((c) => clean(c)).join(", ") : "none"}`);
  }
  const mac = macPolicyVersion === null ? "could not be loaded, so every EDIABAS tool refuses" : `version ${macPolicyVersion}`;
  const agentSha = h.policySha256 ? clean(h.policySha256) : null;
  const sha = (s: string | null) => (s ? ` (sha256 ${s.slice(0, 12)})` : "");
  lines.push(`Job policy: agent ${agentV === null ? "does not report one" : `version ${agentV}`}${sha(agentSha)}; Mac ${mac}${macPolicyVersion === null ? "" : sha(macSha256)}.`);
  if (macRevision !== null) lines.push(`Policy revision: ${clean(macRevision)}`);
  const a = h.approvals;
  if (a && "ignored" in a) {
    lines.push(...approvedJobLines(a, undefined, pinNotes));
  } else if (a) {
    // An agent before 0.5.0, which still approves unpinned entries by name.
    lines.push(`Approved jobs: ${a.pinned} pinned, ${a.unpinned} unpinned.`);
    if (a.unpinned > 0) {
      lines.push(
        `${a.unpinned} unpinned approvals skip the description screen on this older agent and approve nothing from 0.5.0; ediabas_describe prints the pinned entry for each.`,
      );
    }
  }
  if (agentV !== null && macPolicyVersion !== null && agentV !== macPolicyVersion) {
    lines.push(
      `WARNING: the agent's job policy (version ${agentV}) differs from this Mac's (version ${macPolicyVersion}). Each side refuses what its own copy refuses. ${updateHint(side)}`,
    );
  }
  if (agentSha !== null && macSha256 !== null && agentSha.toLowerCase() !== macSha256) {
    lines.push(
      `WARNING: the agent's policy file (sha256 ${agentSha.slice(0, 12)}) is not the same file as this Mac's (${macSha256.slice(0, 12)}), so every ediabas_* tool refuses with [policy_mismatch]. ${updateHint(side)}`,
    );
  }
  return lines;
}

/**
 * `Approved jobs: N pinned, M ignored.`, each entry, and what an ignored entry means (VM agent and engine alike).
 * With `limits` (native), at most `entries` entries are shown, each cut to `entry` characters, then "... and N more".
 */
function approvedJobLines(
  a: { pinned: number; ignored: number; entries?: string[] | undefined },
  limits?: { entries: number; entry: number },
  pinNotes: Record<string, string> = {},
): string[] {
  const lines = [`Approved jobs: ${a.pinned} pinned, ${a.ignored} ignored.`];
  const entries = a.entries ?? [];
  const shown = limits ? entries.slice(0, limits.entries) : entries;
  for (const e of shown) {
    const entry = clean(e);
    const note = pinNotes[entry.split("@")[0]!.toUpperCase()];
    const text = limits ? truncate(entry, limits.entry) : entry;
    lines.push(note === undefined ? `  ${text}` : `  ${text} — ${clean(note)}`);
  }
  if (entries.length > shown.length) lines.push(`  ... and ${entries.length - shown.length} more`);
  if (a.ignored > 0) {
    const n = a.ignored === 1 ? "1 approval entry is" : `${a.ignored} approval entries are`;
    lines.push(`${n} ignored (unpinned, malformed or not upper case); ediabas_describe prints the pinned entry for each.`);
  }
  return lines;
}

/**
 * The agent's telegram rule and check (an agent before them reports neither: nothing is said).
 * The Mac does not enforce the rule, so a different file is a warning, not a refusal.
 */
function telegramLines(h: Health, macSha256: string | null, side: OlderSide): string[] {
  const lines: string[] = [];
  const check = h.telegramCheck ?? null;
  const iface = h.ediabas.interface;
  if (iface !== undefined) {
    lines.push(`EDIABAS interface: ${iface === null ? "from EDIABAS.INI (apiInit)" : `${clean(iface)} (apiInitExt)`}${h.ediabas.requireGate ? "; only a GATE: interface is allowed" : ""}.`);
    const gated = iface !== null && iface.startsWith("GATE:");
    if (h.ediabas.requireGate && !gated) {
      lines.push("WARNING: requireGate is set but the interface is not a GATE: one, so every EDIABAS tool is refused. The user sets ediabasInterface in the agent config.");
    }
    if (!gated) {
      lines.push(
        "WARNING: EDIABAS is opened without the telegram gate (ediabasInterface is not a GATE: interface). Nothing stops a telegram before it is sent; do not read a car like this.",
      );
    } else {
      if (h.ediabas.requireGate !== true) {
        lines.push("WARNING: requireGate is off, so the agent does not insist on an enforcing telegram gate.");
      }
      lines.push(...gateLines(h));
    }
  }
  if (h.telegramsVersion === undefined && check === null) return lines;

  const v = h.telegramsVersion ?? null;
  const agentSha = h.telegramsSha256 ? clean(h.telegramsSha256) : null;
  const mode = check ? clean(check.mode) : "not reported";
  lines.push(
    `Telegram rule: agent ${v === null ? "did not load one" : `version ${v}`}${agentSha ? ` (sha256 ${agentSha.slice(0, 12)})` : ""}; check: ${mode}.`,
  );
  if (check?.mode === "off") {
    lines.push("WARNING: the agent's telegram check is off (telegramCheck in the agent config): nothing checks the bytes EDIABAS sends.");
  } else if (check?.mode === "report") {
    lines.push("WARNING: the telegram check is in report mode: what it finds is logged in the VM, and requests carry on.");
  }
  const latch = check?.latch ?? null;
  if (latch) {
    const what = [latch.function, latch.frame ? `telegram ${latch.frame}` : null, latch.concept ? `concept ${latch.concept}` : null, `reason ${latch.reason}`]
      .filter((x): x is string => x !== null)
      .map((x) => clean(x))
      .join(", ");
    lines.push(
      `TELEGRAM CHECK LATCHED at ${clean(latch.at)} [${clean(latch.code)}] (${what}): ${truncate(clean(latch.message), 400)} ` +
        `Every EDIABAS tool is refused until the user restarts the agent (${RESTART_HINT}). Tell the user what was refused; never retry or look for another way.`,
    );
  }
  if (agentSha !== null && macSha256 !== null && agentSha.toLowerCase() !== macSha256) {
    lines.push(
      `WARNING: the agent's telegram rule (sha256 ${agentSha.slice(0, 12)}) is not the same file as this Mac's policy/telegrams.json (${macSha256.slice(0, 12)}). The agent enforces its own copy. ${updateHint(side)}`,
    );
  }
  return lines;
}

/**
 * XGate.ini's mode and what the loaded gate last reported (an agent before `gate` reports none:
 * nothing is said). Anything short of an enforcing gate with the agent's own list is a warning.
 */
function gateLines(h: Health): string[] {
  const g = h.ediabas.gate ?? null;
  if (g === null) return [];
  const lines: string[] = [];
  const ini = clean(g.iniMode);
  if (g.loadedMode === null && g.loadedRule === null && g.loadedList === null) {
    lines.push(`Telegram gate: XGate.ini Mode=${ini}; not loaded since the agent started.`);
  } else {
    const rule = g.loadedRule === null ? "unknown" : `v${g.loadedRule}`;
    lines.push(`Telegram gate: XGate.ini Mode=${ini}; last loaded: mode=${clean(g.loadedMode)}, rule ${rule}, list ${clean(g.loadedList)}.`);
  }
  if (g.iniMode !== "enforce") {
    lines.push(
      `WARNING: XGate.ini says Mode=${ini}: the telegram gate forwards every telegram. The user sets Mode=enforce in XGate.ini beside api32.dll before any read from a car.`,
    );
  }
  if (g.loadedMode !== null || g.loadedRule !== null || g.loadedList !== null) {
    const agentList = h.telegramsSha256 ? clean(h.telegramsSha256).slice(0, 12) : null;
    const otherList = agentList !== null && (g.loadedList ?? "").toLowerCase() !== agentList.toLowerCase();
    if (g.loadedMode !== "enforce" || otherList) {
      lines.push(
        `WARNING: the loaded XGate32.dll reports mode=${clean(g.loadedMode)}, list ${clean(g.loadedList)}; the agent's telegram rule is ${agentList ?? "unknown"}. The user installs the XGate32.dll built from this release.`,
      );
    }
  }
  return lines;
}

/** The remote shells running in the VM (an agent before the field reports none: nothing is said). */
function remoteShellLines(h: Health): string[] {
  const shells = h.remoteShells;
  if (shells === undefined) return [];
  if (shells === null) {
    return ["WARNING: the agent could not check for a remote shell in the VM (sshd). The user looks at agent.log in the VM."];
  }
  if (shells.length === 0) return [];
  // OpenSSH 9.8+ runs each session as sshd-session, which can outlive Stop-Service sshd.
  const close = shells.includes("sshd-session")
    ? " and closes any open session (an sshd-session that stays listed: log that session out, or restart Windows in the VM)"
    : "";
  return [
    `WARNING: ${shells.map((s) => clean(s)).join(", ")} is running in the VM: a shell into the VM goes around every check of the bridge. Before a session at the car the user stops it (Stop-Service sshd)${close}.`,
  ];
}

export interface MacServerInfo {
  version: string;
  startedAt: Date;
  /** The version in the server files on disk now; null when unreadable. Differs from `version` when Claude was not restarted after an update. */
  diskVersion?: string | null;
}

export function formatHealth(
  h: Health,
  macPolicyVersion: number | null = null,
  mac?: MacServerInfo,
  macPolicySha256: string | null = null,
  macTelegramsSha256: string | null = null,
  macPolicyRevision: string | null = null,
  pinNotes: Record<string, string> = {},
): string {
  const lines: string[] = [];
  if (mac) lines.push(`Mac server ${mac.version}, started ${localTime(mac.startedAt)}`);
  const since = h.startedAt ? ` (since ${clean(h.startedAt)})` : "";
  lines.push(`Agent: ediabas-bridge-agent ${clean(h.version)}, up ${formatDuration(h.uptimeSeconds)}${since}`);
  // A Mac server left running from before an update (Claude not restarted), or an agent not updated.
  const side = olderSide({
    macVersion: mac?.version ?? "",
    agentVersion: clean(h.version),
    macPolicyVersion,
    agentPolicyVersion: h.policyVersion ?? null,
  });
  if (mac && clean(h.version) !== mac.version) {
    lines.push(`WARNING: the Mac server (${mac.version}) and the agent (${clean(h.version)}) are different versions. ${updateHint(side)}`);
  }
  if (mac) lines.push(...diskVersionLines(mac));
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
  const dll = h.ediabas.dllPath ? clean(h.ediabas.dllPath) : "unknown path";
  lines.push(h.ediabas.dllFound ? `EDIABAS DLL: found at ${dll}` : `EDIABAS DLL: NOT found (looked for ${dll})`);
  // Absent on agents without idle release: say nothing rather than guess.
  if (h.ediabas.stuck === true) {
    lines.push(
      "EDIABAS: STUCK: a job did not stop after apiBreak, so the agent no longer touches EDIABAS and every EDIABAS call fails. " +
        "The user needs to restart Windows in the VM (a job stuck in the cable driver may not end with the agent's task).",
    );
  } else if (h.ediabas.heldOpen === true) {
    lines.push("EDIABAS: held open after a failed apiEnd; the interface stays in use until the agent restarts (restart Windows or the scheduled task).");
  } else if (h.ediabas.loaded === true) {
    lines.push("EDIABAS: loaded now, so the next EDIABAS call starts straight away.");
  } else if (h.ediabas.loaded === false) {
    lines.push("EDIABAS: not loaded (released after idle); the next EDIABAS call loads it and takes about 10 s longer. That is normal, not a fault.");
  }
  lines.push(`Last cable use (bridge agent only; BMW tools are not counted): ${h.lastCableUseAt ? clean(h.lastCableUseAt) : "never (since the agent started)"}`);
  lines.push(...policyLines(h, macPolicyVersion, macPolicySha256, macPolicyRevision, side, pinNotes));
  lines.push(...telegramLines(h, macTelegramsSha256, side));
  lines.push(...remoteShellLines(h));
  return lines.join("\n");
}

/** Each engine field printed before the gate and latch warnings is cut to this, so they always fit. */
const ENGINE_FIELD_MAX = 200;

/** The start of bridge_health's line for an engine whose cable is a recording (a dev build): never an engine's own text. */
export const REPLAY_WARNING = "WARNING: this engine is a replay build";
/** The first line of every ediabas_* tool's text while the engine is a replay build. */
export const REPLAY_NOTICE = "REPLAY BUILD: this answer comes from a recording, not from the car.";

/** The cable's line in bridge_health, with what to do when it is not free. */
function cableLine(c: NativeHealth["cable"]): string {
  const field = (x: string) => truncate(clean(x), ENGINE_FIELD_MAX);
  const port = c.port ? field(c.port) : null;
  const latency = c.latency ? `latency ${field(c.latency)}` : "latency not applied yet (no session since the engine started)";
  switch (c.state) {
    case "replay":
      return `${REPLAY_WARNING}: its cable is a recording (${port ?? "source unknown"}), not the car. Nothing it reads comes from the car. It must never be the installed engine.`;
    case "free":
      return `cable: free (${port ?? "port unknown"}, ${latency})`;
    case "locked":
      return `cable: locked (${port ?? "port unknown"}): another session on this Mac holds it (another ediabasd or a kline command). It must be closed before a read.`;
    case "absent":
      return (
        `cable: absent${port ? ` (${port})` : ""}: the K+DCAN cable is not on this Mac. If the Windows VM has it, untick it in UTM's USB menu ` +
        "so the Mac gets it back; otherwise plug it in. Every read fails with [cable_not_found] until then."
      );
    case "several":
      return "cable: several FTDI cables are plugged in; set port in ediabasd's config to the one to use.";
    case "unsupported":
      return `cable: unsupported (${port ?? "port unknown"}): not an FTDI FT232R K+DCAN cable (USB 0403:6001).`;
    default:
      return `cable: ${field(c.state)}${port ? ` (${port})` : ""}: its state could not be read.`;
  }
}

/** The engine's frame gate against this Mac's policy/telegrams.json; anything but a match is a warning (the preflight refuses). */
function frameGateLines(gate: NativeHealth["gate"], macTelegramsSha256: string | null): string[] {
  const macList = macTelegramsSha256 ? macTelegramsSha256.slice(0, 12).toLowerCase() : "unreadable";
  const lines = [
    gate
      ? `Frame gate: rule ${gate.ruleVersion === null ? "unknown" : `v${gate.ruleVersion}`}, list ${gate.list ? truncate(clean(gate.list), GATE_LIST_MAX) : "not reported"}; Mac list ${macList}.`
      : `Frame gate: not reported by the engine; Mac list ${macList}.`,
  ];
  if (!gateMatches(gate, macTelegramsSha256)) {
    lines.push(
      "WARNING: the engine's frame gate is not built from this Mac's policy/telegrams.json, so every ediabas_* tool refuses with [gate_mismatch]. Rebuild ediabasd from this checkout.",
    );
  }
  return lines;
}

// Bounds on engine text in bridge_health, so that no field (a holder's name is another process's)
// can push the safety warnings out of the text budget.
const GATE_LIST_MAX = 16;
const LATCH_FIELD_MAX = 64;
const LATCH_AT_MAX = 40;
/** 64 bytes of spaced hex is 191 characters. */
const LATCH_FRAME_MAX = 200;
const UNLATCH_COMMAND_MAX = 400;
const LATCH_PATH_MAX = 300;
const APPROVALS_PROBLEM_MAX = 300;
const HOLDER_NAME_MAX = 64;
const HOLDERS_SHOWN = 5;

/**
 * What the frame gate refused when it latched, leaving out the parts the engine does not know,
 * and the latch file when the engine names it (the owner's terminal may see another state directory).
 */
function latchLine(l: NonNullable<NativeHealth["latch"]>, unlatchCommand: string, latchPath: string | null | undefined): string {
  const field = (x: string) => truncate(clean(x), LATCH_FIELD_MAX);
  const at = l.at ? ` at ${truncate(clean(l.at), LATCH_AT_MAX)}` : "";
  const target = [l.ecu, l.job].filter((x): x is string => !!x).map(field);
  const during = target.length ? ` during ${target.join(" ")}` : "";
  const concept = l.concept ? `, concept ${field(l.concept)}` : "";
  const frame = l.frame ? `, frame ${truncate(clean(l.frame), LATCH_FRAME_MAX)}` : "";
  return (
    `WARNING: LATCHED${at}: the frame gate refused a ${field(l.what)} (${field(l.reason)})${during}${concept}${frame}. ` +
    `Every job is refused until the owner runs "${truncate(clean(unlatchCommand), UNLATCH_COMMAND_MAX)}" in a terminal. Do not run it yourself.` +
    (latchPath ? ` The latch file is ${truncate(clean(latchPath), LATCH_PATH_MAX)}.` : "")
  );
}

/** One warning per other program holding the cable, at most HOLDERS_SHOWN, then how many more. */
function holderLines(holders: { pid: number; name: string }[]): string[] {
  const lines = holders
    .slice(0, HOLDERS_SHOWN)
    .map((p) => `WARNING: ${truncate(clean(p.name), HOLDER_NAME_MAX)} (pid ${p.pid}) has the cable open. Close it before a session.`);
  if (holders.length > HOLDERS_SHOWN) lines.push(`WARNING: and ${holders.length - HOLDERS_SHOWN} more programs have the cable open.`);
  return lines;
}

/** describeEnginePath's engine in bridge_health: its health, or why it could not be asked. */
export type DescribeEngineStatus = { health: NativeHealth } | { unavailable: string };

const DESCRIBE_WHY_MAX = 300;

/** The describe engine's line: its name and version and policy version, or why it is not available. */
function describeEngineLine(d: DescribeEngineStatus): string {
  if ("unavailable" in d) return `Describe engine: not available (${truncate(clean(d.unavailable), DESCRIBE_WHY_MAX)})`;
  const h = d.health;
  const policy = h.policyVersion === null || h.policyVersion === undefined ? "policy not loaded" : `policy v${h.policyVersion}`;
  return `Describe engine: ${truncate(clean(h.engine), ENGINE_FIELD_MAX)} ${truncate(clean(h.version), ENGINE_FIELD_MAX)}, ${policy}`;
}

/** Whether the describe engine reports an approved-jobs list other than the job engine's (both must report one). */
function approvalsDiffer(job: NativeHealth, d: NativeHealth): boolean {
  return job.approvals !== undefined && d.approvals !== undefined && job.approvals.hash !== d.approvals.hash;
}

/**
 * bridge_health, with describeEnginePath: a warning when the describe engine's approved jobs are not
 * the job engine's, and one carrying its approvalsProblem. Warnings, not refusals: the two engines
 * re-read the config at different moments, and the job engine still decides every run.
 */
function describeApprovalsLines(job: NativeHealth, d: NativeHealth): string[] {
  const name = truncate(clean(d.engine), ENGINE_FIELD_MAX);
  const lines: string[] = [];
  if (approvalsDiffer(job, d)) {
    lines.push(
      `WARNING: the describe engine's (${name}) approved jobs are not the job engine's, so a review state ediabas_describe shows may not be what a run applies. ` +
        "Both engines re-read reviewedJobs from ediabasd's config for every request, so this can pass in a moment; if it stays, the describe engine reads config.json as strict JSON " +
        "(a comment or trailing comma stops it while the job engine carries on).",
    );
  }
  if (d.approvalsProblem) {
    lines.push(
      `WARNING: the describe engine (${name}) could not re-read its config (${truncate(clean(d.approvalsProblem), APPROVALS_PROBLEM_MAX)}). ` +
        "Its approved jobs are its last good list, so a review state ediabas_describe shows may not be what a run applies. " +
        "It reads config.json as strict JSON: a comment or trailing comma stops it while the job engine carries on.",
    );
  }
  return lines;
}

/**
 * ediabas_describe and ediabas_list_ecus, with describeEnginePath: the one line their output starts
 * with when the describe engine's approved jobs are not the job engine's, or it could not re-read
 * them (that first, as it says why); null when neither holds.
 */
export function describeApprovalsWarning(job: NativeHealth, d: NativeHealth): string | null {
  if (d.approvalsProblem) {
    return (
      `WARNING: the describe engine could not re-read its approved-jobs list (${truncate(clean(d.approvalsProblem), APPROVALS_PROBLEM_MAX)}), ` +
      "so the review states shown may not be what a run applies; see bridge_health."
    );
  }
  if (approvalsDiffer(job, d)) {
    return "WARNING: the describe engine's approved-jobs list is not the job engine's, so the review states shown may not be what a run applies; see bridge_health.";
  }
  return null;
}

/**
 * bridge_health: the Mac server, the native engine, the cable and who else holds it, the frame
 * gate and any latch, the job policy and the approved jobs. `unlatchCommand` is the server's own
 * ediabasd and config, so that the owner clears the latch in the state directory the engine reads.
 * `macMemoryLatch` is the warning for a latch this Mac holds in memory only (macLatch.ts), after the engine's.
 */
export function formatBridgeHealth(
  h: NativeHealth,
  macPolicyVersion: number | null,
  mac: MacServerInfo,
  macPolicySha256: string | null,
  macTelegramsSha256: string | null,
  unlatchCommand = "ediabasd unlatch",
  macPolicyRevision: string | null = null,
  describeEngine?: DescribeEngineStatus,
  pinNotes: Record<string, string> = {},
  macMemoryLatch: string | null = null,
  enginePin: string | null = null,
): string {
  const lines = [
    `Mac server ${mac.version}, started ${localTime(mac.startedAt)}; backend: native`,
    ...diskVersionLines(mac),
    `Engine: ${truncate(clean(h.engine), ENGINE_FIELD_MAX)} ${truncate(clean(h.version), ENGINE_FIELD_MAX)}, libkline ${truncate(clean(h.kline), ENGINE_FIELD_MAX)}`,
    ...(describeEngine ? [describeEngineLine(describeEngine)] : []),
    ...(enginePin === null ? [] : [enginePin]),
    `Ecu folder: ${truncate(clean(h.ecuPath), ENGINE_FIELD_MAX)}`,
    cableLine(h.cable),
  ];
  // The gate and latch warnings first: nothing a third process controls comes before them.
  lines.push(...frameGateLines(h.gate, macTelegramsSha256));
  if (h.latch) lines.push(latchLine(h.latch, unlatchCommand, h.latchPath));
  if (macMemoryLatch !== null) lines.push(macMemoryLatch);
  lines.push(...holderLines(h.cable.holders ?? []));
  const engineV = h.policyVersion ?? null;
  const engineSha = h.policySha256 ? clean(h.policySha256) : null;
  const sha = (x: string | null) => (x ? ` (sha256 ${x.slice(0, 12)})` : "");
  const macText = macPolicyVersion === null ? "could not be loaded, so every EDIABAS tool refuses" : `version ${macPolicyVersion}${sha(macPolicySha256)}`;
  lines.push(`Job policy: engine ${engineV === null ? "does not report one" : `version ${engineV}`}${sha(engineSha)}; Mac ${macText}.`);
  if (macPolicyRevision !== null) lines.push(`Policy revision: ${clean(macPolicyRevision)}`);
  if (engineSha !== null && macPolicySha256 !== null && engineSha.toLowerCase() !== macPolicySha256) {
    lines.push(
      `WARNING: the engine's policy file is not the same file as this Mac's, so every ediabas_* tool refuses with [policy_mismatch]. Rebuild ediabasd from this checkout, or restart Claude.`,
    );
  }
  // As the preflight: a describe engine without a policy is a mismatch too.
  if (describeEngine && "health" in describeEngine && macPolicySha256 !== null) {
    const d = describeEngine.health;
    if (!d.policySha256 || d.policySha256.toLowerCase() !== macPolicySha256) {
      lines.push(
        `WARNING: the describe engine's (${truncate(clean(d.engine), ENGINE_FIELD_MAX)}) policy file is not the same file as this Mac's${d.policySha256 ? "" : " (it did not load one)"}, ` +
          "so every ediabas_* tool refuses with [policy_mismatch]. Rebuild the Zig ediabasd from this checkout, or remove describeEnginePath, and restart Claude.",
      );
    }
  }
  if (describeEngine && "health" in describeEngine) lines.push(...describeApprovalsLines(h, describeEngine.health));
  if (h.approvalsProblem) {
    lines.push(
      `WARNING: ediabasd could not re-read its config (${truncate(clean(h.approvalsProblem), APPROVALS_PROBLEM_MAX)}). The approved jobs below are the last good list; ` +
        "a removed approval is not applied until the file is valid.",
    );
  }
  if (h.approvals) lines.push(...approvedJobLines(h.approvals, { entries: NOTICE_ENTRIES_MAX, entry: NOTICE_ENTRY_MAX }, pinNotes));
  return lines.join("\n");
}

/**
 * bridge_health's line for the job engine's pin (enginePin.ts). A refusal here means the binary
 * changed after the running child started: that child runs on, and the next start is refused.
 */
export function enginePinLine(binary: string, r: EnginePinCheck): string {
  if (!r.ok) return `WARNING: engine pin: the next start of the engine is refused: ${truncate(clean(r.message), 800)}`;
  if (r.pinned === null) return `Engine pin: not pinned (${truncate(clean(binary), 200)} is not the checkout's build)`;
  return `Engine pin: matches (commit ${truncate(clean(r.pinned.commit), 80)}, pinned ${truncate(clean(r.pinned.pinnedAt), 40)})`;
}

/** The running server against the files on disk: a restart was missed after an update. */
function diskVersionLines(mac: MacServerInfo): string[] {
  if (mac.diskVersion == null || mac.diskVersion === mac.version) return [];
  return [`WARNING: this Mac server is running ${mac.version}, but the server files on disk are ${mac.diskVersion}: quit Claude completely (Cmd+Q) and open it again.`];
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

/**
 * A log listing. `rootNames` is for the engine's folders (bridge_logs_list): each folder is named
 * (`[1] trace: …`), one the engine reports as null (listed with path "") says `not reported`, and
 * one that is not used says why it may not be. Without it, the VM agent's listing as before.
 */
export function formatLogList(l: LogList, rootNames?: readonly string[]): string {
  const out = ["Log folders:"];
  if (l.roots.length === 0) out.push("  none configured in the agent");
  for (const r of l.roots) {
    if (rootNames === undefined) {
      out.push(`  [${r.index}] ${truncate(clean(r.path), PATH_MAX)}${r.exists ? "" : " (does not exist)"}`);
      continue;
    }
    const name = rootNames[r.index] ?? "folder";
    const shown = r.path === "" ? "not reported" : `${truncate(clean(r.path), PATH_MAX)}${r.exists ? "" : " (not read: missing, not a folder, a link, or not a plain absolute path)"}`;
    out.push(`  [${r.index}] ${name}: ${shown}`);
  }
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
 * it) cannot pass for the bridge's own words. `tag` is new for each call unless a test gives one.
 * When the text budget cuts the answer, the closing line is lost and the budget's "… cut at" line,
 * the bridge's, is last; the opening line says so.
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
