import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  ENGINE_BREAK_GRACE_MS,
  ENGINE_ENDE_GRACE_MS,
  ENGINE_MAX_JOB_SECONDS,
  NATIVE_QUEUE_WAIT_MS,
  NATIVE_REQUEST_TIMEOUT_MS,
  NATIVE_TIMEOUT_MARGIN_MS,
} from "../src/nativeClient.js";

/** The one number `pattern` captures in a file of this repo, as written there (`10_000` included). */
function numberIn(path: string, pattern: RegExp): number {
  const text = readFileSync(new URL(`../../${path}`, import.meta.url), "utf8");
  const m = text.match(pattern);
  if (!m) throw new Error(`${path}: ${pattern} not found; the constant moved or was renamed, and NATIVE_REQUEST_TIMEOUT_MS must be checked against it`);
  return Number(m[1]!.replace(/_/g, ""));
}

describe("the native request timeout", () => {
  it("is the Zig engine's worst case, read from its source, plus the margin", () => {
    expect(numberIn("ediabasd/src/config.zig", /^const max_job_timeout_limit = (\d[\d_]*);$/m)).toBe(ENGINE_MAX_JOB_SECONDS);
    expect(numberIn("ediabasd/src/service/service.zig", /^pub const break_grace_ms = (\d[\d_]*);$/m)).toBe(ENGINE_BREAK_GRACE_MS);
    expect(numberIn("ediabasd/src/service/engine_runner.zig", /^\s*ende_grace_ms: \?u64 = (\d[\d_]*),$/m)).toBe(ENGINE_ENDE_GRACE_MS);
    expect(NATIVE_REQUEST_TIMEOUT_MS).toBe(ENGINE_MAX_JOB_SECONDS * 1000 + ENGINE_BREAK_GRACE_MS + ENGINE_ENDE_GRACE_MS + NATIVE_TIMEOUT_MARGIN_MS);
    expect(NATIVE_REQUEST_TIMEOUT_MS).toBe(90_000);
  });

  it("the .NET engine runs the VM agent's service, with the same limit and grace", () => {
    expect(numberIn("vm-agent/EdiabasAgent.Core/AgentConfig.cs", /public const int MaxJobTimeoutLimitSeconds = (\d[\d_]*);/)).toBe(ENGINE_MAX_JOB_SECONDS);
    expect(numberIn("vm-agent/EdiabasAgent.Core/EdiabasService.cs", /public const int BreakGraceMs = (\d[\d_]*);/)).toBe(ENGINE_BREAK_GRACE_MS);
  });

  it("a request queued behind one whole request is still sent", () => {
    expect(NATIVE_QUEUE_WAIT_MS).toBeGreaterThan(NATIVE_REQUEST_TIMEOUT_MS);
  });
});
