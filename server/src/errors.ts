// A cut copy of part of this file is watch/server/src/errors.ts (docs/development.md): a change to the shared part is made in both.
/**
 * Typed errors and the user-facing messages for them. Every message here is shown to the
 * user (through Claude) as the text of a failed tool call, so each says what to do.
 */

export const MESSAGES = {
  engineRequestLost:
    "The native engine (ediabasd) exited or stopped answering after this request reached it, so the job may have run on the car. " +
    "It was not sent again. Run bridge_health to see the engine and cable; ask again only if the result is still needed.",
  /** engineRequestLost once this Mac latched for it: no "ask again"; the latched sentence follows. */
  engineRequestLostLatched:
    "The native engine (ediabasd) exited or stopped answering after this request reached it, so the job may have run on the car. " +
    "It was not sent again. Run bridge_health to see the engine and cable.",
  ediabasBusy:
    "Another EDIABAS request is still running; this one was not sent. Wait for the other call's answer, then ask again once if the result is still needed.",
} as const;

/**
 * Codes this server produces itself. The engine's errors use the engine's own `error.code`. Each
 * is listed in docs/tools.md "Errors" (test/errorCodesDoc.test.ts checks).
 */
export const LOCAL_ERROR_CODES = [
  "ediabas_request_lost",
  "ediabas_busy",
  "engine_unavailable",
  "bad_response",
  "config_error",
  "invalid_arguments",
  "policy_unavailable",
  "policy_mismatch",
  "gate_mismatch",
  "variant_changed",
  "job_not_allowed",
  "job_would_latch",
  // On the Mac: a request its own call held back after a final-class error (carCall.ts).
  "not_run",
  // On native, also this Mac's own refusal while the bridge is latched (macLatch.ts).
  "frame_refused",
  // On native, also this Mac's own check of what the engine says it sent (sentCheck.ts).
  "telegram_not_allowed",
  "telegram_check_unavailable",
  "internal_error",
  // The MCP client cancelled the call before a job line was written (engineHealth.ts, NativeClient beforeJobWrite);
  // or obd_log_stop ended a log start that was still opening the reader (obd/daemon.ts).
  "cancelled",
  // The Bluetooth OBD reader (src/obd/): the obd_* tools and the obdlogd recorder.
  "obd_reader_unavailable",
  "obd_bus_init_failed",
  "obd_line_refused",
  "obd_busy",
  "obd_no_daemon",
  "obd_timeout",
  // Between the server and an obdlogd of another bridge version; the client replaces an idle one.
  "obd_version_mismatch",
] as const;

export type LocalErrorCode = (typeof LOCAL_ERROR_CODES)[number];

export class BridgeError extends Error {
  override readonly name = "BridgeError";
  /** Short machine-readable code; also the audit outcome. */
  readonly code: string;
  /** For a policy refusal: the rule that refused it (goes to the audit log). */
  rule: string | undefined;
  /** For an engine error: the engine's `details`, as sent (callers read what they need). */
  details: unknown;
  /** What the call had sent when this was thrown, for a caller that must say it; undefined: not stated (the message may say). */
  sent: "nothing" | "some" | "unknown" | undefined;
  /** For a `refusal`: its message without the closing sentence on what was sent. */
  what: string | undefined;

  constructor(code: LocalErrorCode | string, message: string) {
    super(message);
    this.code = code;
  }
}

const NOTHING_SENT = "Nothing was sent.";

/** A refusal before anything was sent: `what`, then "Nothing was sent.". */
export function refusal(code: LocalErrorCode, what: string): BridgeError {
  const e = new BridgeError(code, `${what} ${NOTHING_SENT}`);
  e.sent = "nothing";
  e.what = what;
  return e;
}

/** `e` with another message; its code, details and rule stay. */
export function reworded(e: BridgeError, message: string): BridgeError {
  const t = new BridgeError(e.code, message);
  t.details = e.details;
  t.rule = e.rule;
  t.sent = e.sent;
  return t;
}

/** A `refusal` that came after something of the call had gone out: `only` ("Only … was sent.") in place of "Nothing was sent.". Any other error is unchanged. */
export function refusedAfter(e: BridgeError, only: string): BridgeError {
  if (e.sent !== "nothing" || e.what === undefined) return e;
  const t = reworded(e, `${e.what} ${only}`);
  t.sent = "some";
  return t;
}

/** A request held back by its own call (CarCall): an earlier one ended with the final-class `code`. */
export function notSentAfterFinal(code: string): BridgeError {
  const e = new BridgeError("not_run", `Not sent: an earlier request of this call ended with [${code}], so nothing more was sent.`);
  e.sent = "some";
  return e;
}

/** The engine's job policy file differs from this Mac's: the engine embeds the policy when it is built. Nothing was sent. */
export function enginePolicyMismatch(engine: string, engineSha256: string, macSha256: string): BridgeError {
  return new BridgeError(
    "policy_mismatch",
    `The engine's (${cleanText(engine, 40)}) job policy (sha256 ${cleanText(engineSha256.slice(0, 12), 40)}) differs from this Mac's (${macSha256.slice(0, 12)}). Nothing was sent. ` +
      "They must carry the same policy/policy.json: rebuild or reinstall the bridge so the server and the engine come from the same build (from a source checkout: scripts/update-mac.sh) and restart Claude (Cmd+Q).",
  );
}

/** Native: the engine reports no policy hash (the Zig engine's built-in policy did not load), so the Mac cannot compare. Nothing is sent. */
export function engineWithoutPolicy(engine: string, version: string): BridgeError {
  return new BridgeError(
    "policy_mismatch",
    `The engine (${cleanText(engine, 40)} ${cleanText(version, 40)}) reports no job policy hash, so this Mac cannot check that it carries the same policy/policy.json as this Mac ` +
      "(an engine whose built-in policy did not load reports none). Nothing was sent. " +
      "Tell the user to rebuild or reinstall the bridge so the server and the engine come from the same build (from a source checkout: scripts/update-mac.sh) and restart Claude (Cmd+Q); do not retry.",
  );
}

/**
 * Native: the engine's frame gate (libkline) is not built from this Mac's policy/telegrams.json,
 * or does not report its list (null), or the Mac could not read its own file (null). Nothing is sent.
 */
export function gateMismatch(engineList: string | null, macList: string | null): BridgeError {
  return new BridgeError(
    "gate_mismatch",
    `The engine's frame gate (list ${engineList ? cleanText(engineList, 40) : "not reported"}) is not built from this Mac's policy/telegrams.json ` +
      `(list ${macList ?? "unreadable"}). Nothing was sent. Rebuild or reinstall the bridge so the server and the engine come from the same build (from a source checkout: scripts/update-mac.sh) and restart Claude. Do not retry.`,
  );
}

/**
 * The native engine exited or stopped answering during a request that runs a job. `latchedHint`,
 * when this Mac latched for it, replaces the "ask again" clause and ends the text.
 */
export function engineRequestLost(latchedHint?: string): BridgeError {
  const e = new BridgeError("ediabas_request_lost", latchedHint === undefined ? MESSAGES.engineRequestLost : `${MESSAGES.engineRequestLostLatched} ${latchedHint}`);
  e.sent = "unknown";
  return e;
}

/**
 * Native, the Mac's second check: a frame the engine says it sent is one this Mac's own telegram
 * rule refuses. `frame` is spaced hex, `concept` four hex digits; `stopped` says the bridge has
 * stopped and how it is cleared (macLatch.ts bridgeStoppedSentence). The result is not returned.
 */
export function sentFrameRefused(frame: string, concept: string, reason: string, stopped: string): BridgeError {
  return new BridgeError(
    "telegram_not_allowed",
    `This Mac's own telegram check refused a frame the engine says it sent: ${frame} under concept ${concept} (${cleanText(reason, 40)}). ` +
      `The job may have changed something on the car; its result is not shown. ${stopped} ` +
      "Never retry, and do not look for another job, ECU or tool; tell the user exactly what was refused. Do not run it yourself.",
  );
}

/** Native, the Mac's second check: the engine gave no usable record of what it sent (`why`). Latched as sentFrameRefused. */
export function sentRecordUnusable(why: string, stopped: string): BridgeError {
  return new BridgeError(
    "telegram_check_unavailable",
    `The engine did not say what it sent for this request (${why}), so this Mac could not check it; its result is not shown. ${stopped} ` +
      "Do not retry. Tell the user; only they can clear it. Do not run it yourself.",
  );
}

/**
 * sentRecordUnusable when this Mac's own latch for it threw: it may have failed before or after the
 * latch was kept (MacLatch.set keeps it in memory before its last step), so the text claims neither.
 */
export function sentRecordUnusableUnlatched(why: string): BridgeError {
  return new BridgeError(
    "telegram_check_unavailable",
    `The engine did not say what it sent for this request (${why}), so this Mac could not check it; its result is not shown. ` +
      "This Mac failed part-way while recording its own latch, so the latch may or may not be set. Do not send anything more to the car and do not retry: " +
      "tell the user, and send nothing until bridge_health shows a latch or the user has restarted Claude (Cmd+Q). Do not run anything yourself.",
  );
}

/** Native, before anything is sent: this Mac's telegram rule did not load, so the second check could not judge a job. Not latched. */
export function telegramRuleUnavailable(loadError: string): BridgeError {
  return new BridgeError(
    "telegram_check_unavailable",
    `This Mac's own telegram rule (policy/telegrams.json) did not load (${cleanText(loadError, 200)}), so it could not check what the engine sends. Nothing was sent. ` +
      "Tell the user: policy/telegrams.json in the Mac server's checkout must be put back as the checkout has it, then restart Claude. Do not retry.",
  );
}

/** Native, before anything is sent: the engine does not report what it sends (health has no `sentLog: 1`). */
export function engineWithoutSentLog(engine: string, version: string): BridgeError {
  return configError(
    `This engine (${cleanText(engine, 40)} ${cleanText(version, 40)}) does not report what it sends, so this Mac cannot check it. Nothing was sent. ` +
      "Tell the user to rebuild or reinstall the bridge so the server and the engine come from the same build (from a source checkout: scripts/update-mac.sh) and restart Claude.",
  );
}

/** What engine_unavailable tells the user to check, for the job engine (ediabasdPath). */
export const ENGINE_UNAVAILABLE_HINT =
  "Rebuild or reinstall the bridge so the server and the engine come from the same build (from a source checkout: scripts/update-mac.sh), or check EDIABASD_PATH, else ediabasdPath in the settings file (config.local.json in a checkout, bridge.json in an install); in a source checkout, an ediabasdPath of reference/reference-engine.sh runs the .NET reference engine;";

/**
 * The native engine could not be started, or failed a request that cannot reach the car; the
 * text says which settings to check (ENGINE_UNAVAILABLE_HINT). `stderrLine` is the child's last
 * line on stderr when it exited before answering (a config error says what was wrong there);
 * without one the text is as it always was.
 */
export function engineUnavailable(binary: string, detail?: string, stderrLine?: string): BridgeError {
  const said = stderrLine ? cleanText(stderrLine, 300) : "";
  return new BridgeError(
    "engine_unavailable",
    `The native engine (ediabasd at ${cleanText(binary, 200)}) is not available${detail ? `: ${cleanText(detail, 300)}` : ""}${said ? ` (its last line on stderr: ${said})` : ""}. ` +
      `Nothing reached the car. ${ENGINE_UNAVAILABLE_HINT} ` +
      "run bridge_health. Do not retry in a loop.",
  );
}

/**
 * The engine binary is not the one scripts/update-mac.sh pinned (enginePin.ts), so it was not started.
 * engine_unavailable, as an engine that will not start; the message is the pin check's own text.
 */
export function enginePinMismatch(message: string): BridgeError {
  return new BridgeError("engine_unavailable", cleanText(message, 800));
}

/** A tool's arguments were refused before anything was sent or read; the message says why. */
export function invalidArguments(message: string): BridgeError {
  return new BridgeError("invalid_arguments", message);
}

/** ediabasd answered in a shape this server does not expect. */
export function engineBadResponse(what: string): BridgeError {
  return new BridgeError("bad_response", `The native engine's response to ${what} did not match the expected format. ediabasd and this server may be different versions.`);
}

/**
 * ediabasd answered a request that runs a job (`job`, `jobs`) with ok, but in a form this server
 * cannot read (its schema, or another number of items): the job ran, and its result is lost.
 * ediabas_request_lost, so the model does not repeat it and the sweep and census stop for good
 * (carLoop.ts FINAL_CODES). A request that runs no job keeps engineBadResponse.
 */
export function engineAnswerUnreadable(what: string): BridgeError {
  return new BridgeError(
    "ediabas_request_lost",
    `The native engine answered this request (${what}) in a form this server cannot read, so the job ran on the car (in a batch, perhaps not every job) and its result is lost. ` +
      "ediabasd and this server may be different versions. It was not sent again. Do not repeat it unless the user asks; run bridge_health to see the engine's version.",
  );
}

/**
 * An error ediabasd answered, worded for the native backend: the engine, the cable on this Mac
 * and bridge_health, never the VM. A whole request's error and each item's in a jobs batch.
 */
export function engineError(code: string | undefined, message: string | undefined, details?: unknown, run = false): BridgeError {
  const safeCode = (code ? cleanText(code, 64).replace(/[^A-Za-z0-9_.-]/g, "_") : "") || "engine_error";
  const known = describeAgentError(safeCode, message, details, run);
  // The engine's details, as sent (a group file's reason, for one).
  const e = new BridgeError(safeCode, known ?? `The native engine reported an error: ${safeCode} — ${message ? cleanText(message) : "(no message)"}.`);
  e.details = details;
  if (known) {
    const rule = detailString(details, "rule");
    if (rule) e.rule = cleanText(rule, 80);
  }
  return e;
}

/** A file read's refusal of a group file (.grp): the car decides which SGBD it stands for, so it has no file of its own. */
export function isGroupFile(e: unknown): boolean {
  return e instanceof BridgeError && e.code === "sgbd_unreadable" && detailString(e.details, "reason") === "group_file";
}

/**
 * The check before any advice to take the cable back from the VM, in every message that gives that
 * advice (bridge_health's cable lines, cable_not_found, tools/car-compare-lib.ts): one wording.
 */
export const FLASH_CHECK =
  "If the Windows VM may have the cable, first ask the user whether a tool there (WinKFP, NCS Expert) is flashing or coding with it: " +
  "if so, or if the user is not sure, the cable and the VM are left alone until it has finished, as interrupting a flash can leave a module unusable.";

function describeEngineError(code: string, message: string | undefined, details: unknown): string | null {
  const said = message ? ` The engine said: "${cleanText(message, 200)}".` : "";
  switch (code) {
    case "cable_not_found":
      return (
        `No K+DCAN cable is attached to this Mac. ${FLASH_CHECK} ` +
        "Only then, if the VM has it, ask the user to untick it in UTM's USB menu so the Mac gets it back; if not, to plug it in. " +
        "Run bridge_health to check (it says absent until then). Do not retry until the user says it is connected."
      );
    case "cable_in_use":
      return `Another program on this Mac holds the cable (another ediabasd or kline session).${said} Ask the user to close it, then ask again once. Do not retry in a loop.`;
    case "frame_refused":
      // latched: the bridge was latched before this call, and the engine's message says since when and how to clear it.
      if (detailsObject(details)?.latched === true) {
        return `${engineSaid(message, 'The bridge has stopped: every job is refused until the owner runs "ediabasd unlatch" in a terminal.')} Do not retry. Tell the user; only they can clear it. bridge_health shows the exact command. Do not run it yourself.`;
      }
      // libkline could not log or record a send, so it did not write it: a refusal of its own, latched as the gate's
      // (macLatch.ts refusedCause). Both engines' first answer carries it only at the end of errorText, after code 9005
      // (ediabasd engine_runner.zig end(), error_map.zig failure; ediabasd-net NativeEdiabasApi.WithReason).
      if (detailString(details, "errorText")?.trimEnd().endsWith(ENGINE_NOT_RECORDED_SUFFIX) === true) {
        return (
          "The cable layer could not record a send, so it refused it (not_recorded). Nothing more was sent, and the bridge has stopped: " +
          'every job is now refused until the owner runs "ediabasd unlatch" in a terminal. Earlier jobs in this request may already have run. ' +
          "Do not retry, and do not look for another job, ECU or tool; tell the user it was refused and what bridge_health shows. Do not run it yourself."
        );
      }
      return (
        "The cable layer's frame gate refused a telegram that could write to the car or reconfigure the cable. Nothing more was sent, and the bridge has stopped: " +
        'every job is now refused until the owner runs "ediabasd unlatch" in a terminal. Earlier jobs in this request may already have run. ' +
        "Do not look for another job, ECU or tool; tell the user it was refused and what bridge_health shows. Do not run it yourself."
      );
    case "variant_changed":
      return `${engineSaid(message, "The group's variant changed since it was screened, so the job was not run.")} This is not a refusal: run the same call once more.`;
    case "telegram_not_allowed": {
      // No engine sends this today (this Mac's own check does, sentFrameRefused); one that did is a
      // refusal, worded as the others: never retried, never worked around.
      const what = [
        detailString(details, "function") ? cleanText(detailString(details, "function")!, 40) : null,
        detailString(details, "frame") ? `telegram ${cleanText(detailString(details, "frame")!, 120)}` : null,
        detailString(details, "concept") ? `concept ${cleanText(detailString(details, "concept")!, 8)}` : null,
        detailString(details, "reason") ? `reason ${cleanText(detailString(details, "reason")!, 40)}` : null,
      ]
        .filter((x) => x !== null)
        .join(", ");
      return (
        `The engine refused what this job would send${what ? ` (${what})` : ""}.${said} ` +
        "Never retry, and do not look for another job, ECU or tool to do the same thing. Tell the user exactly what was refused."
      );
    }
    case "telegram_check_unavailable":
      // On native the engine's own libkline is not the one it was built with (reason gate_mismatch).
      return `${engineSaid(message, "The engine's frame gate is not the one it was built with, so nothing was sent.")} Tell the user to rebuild or reinstall the bridge so the server and the engine come from the same build (from a source checkout: scripts/update-mac.sh) and restart Claude (Cmd+Q); nothing can be read until then.`;
    default:
      return null;
  }
}

/** The engine's own message, cleaned and cut, or `fallback` when it sent none. */
function engineSaid(message: string | undefined, fallback: string): string {
  const said = message ? cleanText(message, 500) : "";
  return said || fallback;
}

/** The end of a batch item's variant_changed on native: the call's other items ran. */
export const VARIANT_CHANGED_ITEM =
  "This is not a refusal. The call's other jobs are not affected and are shown: do not send the whole call again. If this job's result is still needed, ask for it once more on its own (this ECU only).";

/**
 * One jobs item's error text on native (nativeClient runJobs): a whole request's text, except
 * variant_changed, whose other items ran, so re-sending the call would run them twice. The
 * engine's own "run the same call once more" (engine_runner.zig variant_changed_fmt) is taken out.
 */
export function engineItemErrorText(code: string | undefined, message: string | undefined, details?: unknown): string {
  if (code !== "variant_changed") return engineError(code, message, details, true).message;
  const said = message?.replace(/[:.]?\s*run the same call once more\.?/gi, ".");
  return `${engineSaid(said, "The group's variant changed since this job was screened, so it was not run.")} ${VARIANT_CHANGED_ITEM}`;
}

/**
 * The end of both engines' errorText for a send libkline could not record: the Zig engine's
 * request-end literal and its withReason over kline's Reason tag (ediabasd engine_runner.zig),
 * the reference's WithReason and Snake (reference/engine/ediabasd-net/NativeEdiabasApi.cs).
 * tools/test/not-recorded-tie.test.ts reads those sources and fails if either words it otherwise.
 */
export const ENGINE_NOT_RECORDED_SUFFIX = "(libkline: not_recorded)";

/**
 * The refusal of a job line once the MCP client has cancelled the call: `sentBefore` when an
 * earlier request of the same call was written (its answer stands), else nothing was sent.
 */
export function callCancelled(sentBefore: boolean): BridgeError {
  return new BridgeError(
    "cancelled",
    sentBefore
      ? "The client cancelled this call before this request: it was not sent, and nothing after it was sent. The requests before it ran."
      : "The client cancelled this call before its first request; nothing was sent.",
  );
}

/** An EDIABAS request waited too long behind another one on this Mac and was never sent. */
export function ediabasBusy(): BridgeError {
  return new BridgeError("ediabas_busy", MESSAGES.ediabasBusy);
}

export function configError(message: string): BridgeError {
  return new BridgeError("config_error", message);
}

/** Remove control characters and cap the length of text that came from the network. */
export function cleanText(s: string, max = 300): string {
  // eslint-disable-next-line no-control-regex
  const t = s.replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ").trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

// ---------------------------------------------------------------------------
// Messages for the engine's error codes (docs/tools.md "Errors"). `details` may be absent or
// null, so every field is optional and every message works without it.
// ---------------------------------------------------------------------------

function detailsObject(details: unknown): Record<string, unknown> | null {
  return details !== null && typeof details === "object" && !Array.isArray(details) ? (details as Record<string, unknown>) : null;
}

function detailString(details: unknown, key: string): string | null {
  const v = detailsObject(details)?.[key];
  return typeof v === "string" ? v : typeof v === "number" ? String(v) : null;
}

function detailNumber(details: unknown, key: string): number | null {
  const v = detailsObject(details)?.[key];
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

/** "NVE_65 FS_LESEN" from details, or a fallback. */
function ecuJob(details: unknown, fallback = "the job"): string {
  const ecu = detailString(details, "ecu");
  const job = detailString(details, "job");
  const parts = [ecu, job].filter((p): p is string => !!p).map((p) => cleanText(p, 80));
  return parts.length ? parts.join(" ") : fallback;
}

/**
 * EDIABAS's own name for an error ("IFH-0009"): from the text when it carries one, else from
 * the number. Numbering from EdiabasLib's ErrorCodes (IFH from 10, BIP 60, SYS 90, API 120,
 * NET 150), which matches every code seen at the desk (16 IFH-0006, 28 IFH-0018, 48 IFH-0038,
 * 13 IFH-0003, 100 SYS-0010).
 */
export function ediabasErrorId(n: number | null, text: string | null | undefined): string | null {
  const m = text ? /\b(IFH|BIP|SYS|API|NET)-(\d{4})\b/.exec(text) : null;
  if (m) return `${m[1]}-${m[2]}`;
  if (n === null) return null;
  // Each family runs up to the next one's base; IFH is 50 codes wide (IFH-0000 to IFH-0049).
  const families: [string, number, number][] = [["IFH", 10, 60], ["BIP", 60, 90], ["SYS", 90, 120], ["API", 120, 150], ["NET", 150, 250]];
  for (const [name, from, to] of families) {
    if (n >= from && n < to) return `${name}-${String(n - from).padStart(4, "0")}`;
  }
  return null;
}

/** What ediabas_vehicle_status can and cannot show about the car (rehearsal, 2026-11-22). */
const IGNITION_CHECK =
  "Ask the user whether the ignition is on: ediabas_vehicle_status shows the car is awake only through a configured voltage source " +
  "(its battery and KL30 readings come from the cable).";

/** Codes about the cable, the supply or the ignition rather than one ECU's answer. */
const CABLE_SIDE_CODES = new Set(["IFH-0002", "IFH-0003", "IFH-0006", "IFH-0038", "IFH-0007", "IFH-0015", "IFH-0037", "IFH-0016", "IFH-0032"]);

const ECU_OR_CAR = "Otherwise the ECU did not answer (ignition off, cable not plugged into the car, or that ECU is not fitted). ";

/**
 * Why an EDIABAS error happened and what to check, by EDIABAS's name for it. Codes marked
 * "desk" were seen on this setup; the others take EDIABAS's own meaning of the code, so the
 * advice stays with what the code says.
 */
function ediabasErrorAdvice(id: string | null): string {
  const cable = cableAdvice(id);
  if (cable !== null) return cable;
  switch (id) {
    case "IFH-0007":
    case "IFH-0015":
    case "IFH-0037":
      return (
        "The cable reports the battery voltage at the OBD port as wrong or low. Ask the user to check that a charger or support unit is on " +
        "and connected; reads on a low battery are unreliable, so stop reading the car until it is. "
      );
    case "IFH-0009":
      return (
        "The cable works but this ECU did not answer: the ignition is off, the module is not fitted, asleep or unpowered (fuse pulled or supply fault), or this SGBD does not match " +
        "the module fitted. Do not try other SGBDs at random; find the right one with ediabas_list_ecus. "
      );
    case "IFH-0010":
      return "The ECU's answer was disturbed: low battery voltage, a loose cable at the OBD port, or another tester on the bus. ";
    case "IFH-0016":
    case "IFH-0032":
      return "The cable sees the ignition (KL15) as off. Ask the user whether the ignition is on; every minute with it on counts toward the car session. ";
    // Desk, 2026-11-21: N62_TUE2, ME9N62_2, GS19D and SZL_60 with the ignition off.
    case "SYS-0010":
      return (
        "The SGBD could not start. Some files need the module to answer even to load or describe (seen at the desk with the ignition off); " +
        "with the ignition on, the module may not be fitted or may not match this file. "
      );
    default:
      return "This often means the ECU did not answer (ignition off, cable not plugged into the car, or that ECU is not fitted). ";
  }
}

/** The cable-side EDIABAS codes, the cable being on this Mac; null for the others. */
function cableAdvice(id: string | null): string | null {
  switch (id) {
    case "IFH-0006":
    case "IFH-0038":
      return (
        "The cable did not accept the command: check that it is plugged into this Mac and firmly in the car's OBD port, " +
        "and run bridge_health to see whether the engine finds it. " + ECU_OR_CAR
      );
    case "IFH-0002":
      return (
        "The cable itself did not answer, so nothing reached the car: check that it is firmly in the car's OBD port (it is powered from there) " +
        "and plugged into this Mac (bridge_health shows the cable). "
      );
    // 13, and the engines' echo mismatch (9007: IFH-0003 with no cable reason, whose own text
    // this replaces; docs/api.md). Twice at the car the first read after the cable was plugged in
    // gave it with everything in order (a late echo, cause not known): no cause is stated, and
    // the request may have reached the car, so it is not repeated unasked.
    case "IFH-0003":
      return (
        "The exchange with the cable failed: no valid echo of the request came back from the cable in time, or the send itself failed. " +
        "Check that its switch is set to K-line, the ignition is on, and the cable is firmly in the car's OBD port and plugged into this Mac (bridge_health shows the cable). " +
        "The first read after the cable is plugged in can fail this way with everything in order. " +
        "The request may have reached the car: tell the user, and do not repeat it unless the user asks. "
      );
    default:
      return null;
  }
}

/**
 * The user-facing message for a known error code, or null for codes without one, worded for the
 * engine that answered: the engine, the cable on this Mac, bridge_health. None suggests a way
 * around a refusal.
 */
export function describeAgentError(code: string, message: string | undefined, details: unknown, run = false): string | null {
  const own = describeEngineError(code, message, details);
  if (own) return own;
  const engineSaidIt = message ? ` The engine said: "${cleanText(message, 200)}".` : "";
  switch (code) {
    case "job_not_allowed": {
      const rule = detailString(details, "rule");
      return (
        `The engine refused ${ecuJob(details)} under its job policy${rule ? ` (rule ${cleanText(rule, 80)})` : ""}. ` +
        "The bridge is read-only; do not look for another job, ECU or tool to do the same thing. Tell the user it was refused."
      );
    }
    case "job_needs_review": {
      // P5-R41, P5-R44: a job the Zig engine's file reader flags (EdiabasLib reads its
      // description otherwise) is refused whatever the agent config approves; the reference never
      // sends the key.
      if (detailsObject(details)?.screenDiffers === true) {
        return (
          `The engine did not run ${ecuJob(details)}: its description is written in a form this engine and EdiabasLib read differently, so it cannot be shown to be a read. ` +
          "No approval in reviewedJobs can change that, so do not ask the user to approve it: tell the user it was refused, and do not try to get the same reading another way."
        );
      }
      const description = detailString(details, "description");
      const matchedRaw = detailsObject(details)?.matched;
      const matched = Array.isArray(matchedRaw) ? matchedRaw.filter((m): m is string => typeof m === "string").map((m) => cleanText(m, 40)) : [];
      const why = !description?.trim()
        ? `the job has no description, so the engine cannot tell that it only reads`
        : matched.length === 0
          ? // Blank once descriptionScreen.ignore is applied, e.g. only "Jobbeschreibung".
            `its description has nothing in it but a label ("${cleanText(description, 300)}"), so the engine cannot tell that it only reads`
          : `its description suggests it may do more than read (matched: ${matched.join(", ")}). Description: "${cleanText(description, 300)}"`;
      return (
        `The engine did not run ${ecuJob(details)}: ${why}. ` +
        "The user decides whether this job is safe to run; do not try to get the same reading another way."
      );
    }
    case "ecu_not_found": {
      const ecu = detailString(details, "ecu");
      return `There is no SGBD or group file${ecu ? ` named ${cleanText(ecu, 80)}` : ""} in the engine's Ecu folder (bridge_health shows which folder). Use ediabas_list_ecus to find the right name; never guess names.`;
    }
    case "job_not_found": {
      const ecu = detailString(details, "ecu");
      const job = detailString(details, "job");
      const what = ecu && job ? `${cleanText(ecu, 80)} has no job ${cleanText(job, 80)}.` : "The SGBD has no such job.";
      return `${what} Use ediabas_describe on that ECU to see its jobs; never guess names.`;
    }
    case "table_not_found": {
      const ecu = detailString(details, "ecu");
      const table = detailString(details, "job");
      const what = ecu && table ? `${cleanText(ecu, 80)} has no table ${cleanText(table, 80)}.` : "The SGBD has no such table.";
      return `${what} ediabas_describe with fromFile lists the file's tables; never guess names.`;
    }
    case "sgbd_unreadable": {
      const ecu = detailString(details, "ecu");
      const reason = detailString(details, "reason");
      if (reason === "group_file") {
        // Only `table` on a group file reaches this: ediabas_describe answers a group through the engine's describe.
        return (
          `${ecu ? cleanText(ecu, 80) : "That name"} is a group file: the car decides which SGBD it stands for, so it has no tables of its own. ` +
          "Read the table from the SGBD itself (ediabas_describe on the group names the variant, once a job has run on it at the car). Nothing was sent."
        );
      }
      return `The engine could not read ${ecu ? `${cleanText(ecu, 80)}'s` : "the"} SGBD file${reason ? ` (${cleanText(reason, 200)})` : ""}. Nothing was sent. Tell the user; do not retry.`;
    }
    case "ediabas_error": {
      const n = detailNumber(details, "errorCode");
      const text = detailString(details, "errorText");
      const said = `${n !== null ? `error ${n}` : ""}${n !== null && text ? ": " : ""}${text ? cleanText(text, 200) : ""}`;
      // The job ran and ended normally; only reading its results failed. Nothing points at the ECU or cable.
      if (detailsObject(details)?.resultsUnread === true) {
        return `The job finished but its results could not be read${said ? ` (EDIABAS ${said})` : ""}. Ask the user before trying again.`;
      }
      const what = n !== null || text ? said : cleanText(message ?? "no details", 200);
      const id = ediabasErrorId(n, text);
      // The cable, voltage and ignition codes are not settled by ediabas_vehicle_status: its battery
      // and KL30 readings come from the cable's own lines (rehearsal, 2026-11-22).
      const checkStatus = !(id !== null && CABLE_SIDE_CODES.has(id));
      // No IFH code comes from a wrong job name (EDIABAS gives SYS-0008 for that).
      const hint = run && !id?.startsWith("IFH-") ? " If the job name may be wrong, check it with ediabas_describe." : "";
      const next = checkStatus ? `${IGNITION_CHECK} Ask the user before trying again.` : "Ask the user before trying again.";
      return `EDIABAS reported ${what}. ${ediabasErrorAdvice(id)}${next}${hint}`;
    }
    case "cable_unsupported":
      return "The serial device is not an FTDI FT232R K+DCAN cable (USB 0403:6001); only that cable is supported. Tell the user; do not retry.";
    case "cable_permission":
      return "No permission to open the cable. On Linux the user installs the udev rule from kline/README.md and replugs the cable. Do not retry until that is done.";
    case "needs_car":
      return "This is a group file: which variant it means is found only by asking the car. Run a job on it first (with the ignition on), then describe it. Ask the user before doing so.";
    case "ediabas_unavailable": {
      const reason = detailString(details, "reason");
      if (reason === "no_interpreter") {
        // A Zig engine built before it had the interpreter answers job and jobs so (docs/api.md, D1).
        return (
          "The engine that answered runs no jobs (no_interpreter): it is a Zig ediabasd built before it could run them. Nothing was sent. " +
          "The user rebuilds or reinstalls the bridge so the server and the engine come from the same build (from a source checkout: scripts/update-mac.sh) and restarts Claude (Cmd+Q). Tell the user; do not retry."
        );
      }
      return (
        `The native engine (ediabasd) could not start EDIABAS${reason ? ` (${cleanText(reason, 200)})` : ""}. ` +
        "Run bridge_health to see the engine, its Ecu folder and the cable; the user may need to check ecuPath in ediabasd's config. Do not retry in a loop."
      );
    }
    case "job_timeout": {
      const s = detailNumber(details, "timeoutSeconds");
      return `The job did not finish${s !== null ? ` within ${s} s` : " in time"} and was stopped. The ECU may not be answering. ${IGNITION_CHECK} Ask the user before trying again.`;
    }
    case "not_run": {
      // The engine says why: its time budget, an earlier job that ignored apiBreak, or an abandoned
      // request. Pass that through.
      const why = message?.trim() ? `the engine said: "${cleanText(message, 200)}"` : `the engine did not start this job and gave no reason.`;
      return `Not run: ${why} If the time limit was reached, ask again for this ECU on its own. Do not retry in a loop.`;
    }
    case "internal_error":
      // The engine failed inside a request (ediabasd/src/service/request.zig): one that runs a job
      // may have sent it before the failure. A request that runs none keeps the generic text.
      if (!run) return null;
      return (
        `The native engine (ediabasd) failed while handling this request, so the job may have run on the car.${engineSaidIt} ` +
        "It was not sent again. Do not repeat it unless the user asks; run bridge_health to see the engine and cable."
      );
    case "bad_request": {
      const p = detailString(details, "parameter");
      return `The engine rejected the request as malformed${p ? ` (parameter ${cleanText(p, 60)})` : ""}.${engineSaidIt} Check the arguments.`;
    }
    default:
      return null;
  }
}

/** The text of a failed tool call: the code in brackets, then the message. */
export function errorText(code: string, message: string): string {
  return `[${code}] ${message}`;
}

/** Anything thrown that is not a BridgeError becomes a generic internal error (no stack). */
export function toBridgeError(e: unknown): BridgeError {
  if (e instanceof BridgeError) return e;
  const msg = e instanceof Error ? e.message : String(e);
  return new BridgeError("internal_error", `Internal error in the bimmer-bridge MCP server: ${cleanText(msg)}`);
}
