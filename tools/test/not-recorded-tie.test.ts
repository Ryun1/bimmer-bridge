// tools/test/not-recorded-tie.test.ts
// The Mac words a first frame_refused as "the cable layer could not record a send" only when the
// engine's errorText ends with ENGINE_NOT_RECORDED_SUFFIX (mac-mcp/src/errors.ts). Both engines
// build that text from parts; this reads their sources and checks each part, so a rewording on
// either side fails here instead of the Mac silently falling back to the frame gate's text.
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { ENGINE_NOT_RECORDED_SUFFIX } from "../../mac-mcp/src/errors.ts";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const source = (path: string): string => readFileSync(join(root, path), "utf8");

/** "(libkline: <word>)": the Mac's suffix, split into the frame both engines build and the word. */
const parts = /^\(libkline: ([a-z_]+)\)$/.exec(ENGINE_NOT_RECORDED_SUFFIX);

describe("the not_recorded suffix the Mac keys on is the one both engines build", () => {
  it("the Mac's suffix is (libkline: <word>)", () => {
    expect(parts?.[1]).toBe("not_recorded");
  });
  const word = parts?.[1] ?? "";

  it("Zig: the request-end refusal is that literal", () => {
    expect(source("ediabasd/src/service/engine_runner.zig")).toContain(`.${word} => "${ENGINE_NOT_RECORDED_SUFFIX}",`);
  });

  it("Zig: a job's refusal is withReason over kline's Reason tag, whose name is the word", () => {
    const runner = source("ediabasd/src/service/engine_runner.zig");
    expect(runner).toContain('std.fmt.allocPrint(arena, "{s}{s}(libkline: {s})", .{ text, if (text.len > 0) " " else "", @tagName(reason) })');
    // live.Reason is obd.Reason is kline.session.Reason.
    expect(source("ediabasd/src/link/live.zig")).toContain("pub const Reason = obd.Reason;");
    expect(source("ediabasd/src/link/obd.zig")).toContain("pub const Reason = kline.session.Reason;");
    const session = source("kline/src/session.zig");
    const body = /pub const Reason = enum\(c_int\) \{([\s\S]*?)\n\};/.exec(session)?.[1] ?? "";
    expect(body).toMatch(new RegExp(`^\\s*${word} = \\d+,$`, "m"));
  });

  it(".NET reference: WithReason over Snake, which names NotRecorded with the word", () => {
    const api = source("reference/engine/ediabasd-net/NativeEdiabasApi.cs");
    expect(api).toContain('"(libkline: " + Snake(reason) + ")"');
    expect(api).toContain(`KlineReason.NotRecorded => "${word}",`);
  });
});
