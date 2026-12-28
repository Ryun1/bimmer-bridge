import { describe, expect, it } from "vitest";
import { carriedEnv, installOf, nextSteps, stableNode } from "../../src/setup/nextSteps.js";

describe("installOf", () => {
  const cellar = "/opt/homebrew/Cellar/bimmer-bridge/0.19.0/libexec/bimmer-bridge/server/dist/setup.js";
  it("gives Homebrew's opt path, which holds no version, when the launcher is there", () => {
    const asked: string[] = [];
    expect(installOf(cellar, (p) => asked.push(p) > 0)).toEqual({ kind: "installed", prefix: "/opt/homebrew/opt/bimmer-bridge" });
    expect(asked).toEqual(["/opt/homebrew/opt/bimmer-bridge/bin/bimmer-bridge-mcp"]);
    expect(installOf(cellar, () => false)).toEqual({ kind: "installed", prefix: "/opt/homebrew/Cellar/bimmer-bridge/0.19.0" });
  });
  it("gives a tarball's or a staged install's own folder", () => {
    expect(installOf("/a b/x/libexec/bimmer-bridge/server/dist/setup.js", () => true)).toEqual({ kind: "installed", prefix: "/a b/x" });
  });
  it("knows a checkout", () => {
    expect(installOf("/r/server/dist/setup.js", () => true)).toEqual({ kind: "checkout", repo: "/r" });
  });
});

describe("nextSteps", () => {
  const mac = nextSteps({ kind: "installed", prefix: "/a b/x" }, "darwin", "/n/bin/node");
  it("gives the Claude Code command, quoted for the shell", () => {
    expect(mac).toContain("claude mcp add --scope user bimmer-bridge -- '/a b/x/bin/bimmer-bridge-mcp'");
  });
  it("gives the desktop app's entry as JSON, on a Mac only", () => {
    expect(mac).toContain('"bimmer-bridge": { "command": "/a b/x/bin/bimmer-bridge-mcp" }');
    expect(mac).toContain("claude_desktop_config.json");
    expect(nextSteps({ kind: "installed", prefix: "/x" }, "linux", "/n/bin/node")).not.toContain("claude_desktop_config.json");
  });
  it("gives the skills' commands and the first question", () => {
    expect(mac).toContain("mkdir -p ~/.claude/skills");
    for (const s of ["bimmer-bridge", "bmw-standard-tools"]) expect(mac).toContain(`unzip -o '/a b/x/share/bimmer-bridge/skills/${s}.skill' -d ~/.claude/skills`);
    expect(mac).toContain("is the bridge up?");
  });
  it("from a checkout, runs the built server with this node, by its path, and links the skills", () => {
    const t = nextSteps({ kind: "checkout", repo: "/r" }, "darwin", "/n/bin/node");
    expect(t).toContain("claude mcp add --scope user bimmer-bridge -- /n/bin/node /r/server/dist/index.js");
    expect(t).toContain('"bimmer-bridge": { "command": "/n/bin/node", "args": ["/r/server/dist/index.js"] }');
    expect(t).toContain("/r/skills/install.sh");
    expect(t).not.toContain("unzip");
    expect(t).not.toContain("version");
  });
  it("says so when a checkout's node sits in a folder named after its version", () => {
    const nvm = "/u/.nvm/versions/node/v24.16.0/bin/node";
    expect(nextSteps({ kind: "checkout", repo: "/r" }, "darwin", nvm)).toMatch(/v24\.16\.0.*register it again/s);
    expect(nextSteps({ kind: "installed", prefix: "/x" }, "darwin", nvm)).not.toContain("v24.16.0");
  });
  it("hands on the variables this run was given, in both registrations", () => {
    const t = nextSteps({ kind: "installed", prefix: "/x" }, "darwin", "/n", { XDG_CONFIG_HOME: "/u/my dots" });
    expect(t).toContain("claude mcp add --scope user bimmer-bridge -e 'XDG_CONFIG_HOME=/u/my dots' -- /x/bin/bimmer-bridge-mcp");
    expect(t).toContain('"bimmer-bridge": { "command": "/x/bin/bimmer-bridge-mcp", "env": {"XDG_CONFIG_HOME":"/u/my dots"} }');
  });
});

describe("stableNode", () => {
  it("gives Homebrew's opt path, which holds no version, when it is there", () => {
    const real = "/opt/homebrew/Cellar/node@24/24.1.0/bin/node";
    expect(stableNode(real, (p) => p === "/opt/homebrew/opt/node@24/bin/node")).toBe("/opt/homebrew/opt/node@24/bin/node");
    expect(stableNode(real, () => false)).toBe(real);
    expect(stableNode("/usr/local/bin/node", () => true)).toBe("/usr/local/bin/node");
  });
});

describe("carriedEnv", () => {
  const entry = "/x/libexec/bimmer-bridge/server/dist/setup.js";
  const launcher = { EDIABASD_PATH: "/x/bin/ediabasd", EDIABAS_LOCAL_CONFIG: "/u/.config/bimmer-bridge/bridge.json" };
  it("leaves out what the launcher sets by itself", () => {
    expect(carriedEnv(launcher, "/u", entry)).toEqual({});
    expect(carriedEnv({ ...launcher, XDG_CONFIG_HOME: "/u/.config" }, "/u", entry)).toEqual({});
    expect(carriedEnv({ ...launcher, XDG_CONFIG_HOME: "rel" }, "/u", entry)).toEqual({});
    expect(carriedEnv({}, "/u", "/r/server/dist/setup.js")).toEqual({});
  });
  it("keeps another XDG_CONFIG_HOME, and not the settings file the launcher makes of it", () => {
    const env = { ...launcher, XDG_CONFIG_HOME: "/u/dots", EDIABAS_LOCAL_CONFIG: "/u/dots/bimmer-bridge/bridge.json" };
    expect(carriedEnv(env, "/u", entry)).toEqual({ XDG_CONFIG_HOME: "/u/dots" });
  });
  it("keeps an engine and a settings file the user named", () => {
    const named = { EDIABASD_PATH: "/e/ediabasd", EDIABAS_LOCAL_CONFIG: "/e/b.json" };
    expect(carriedEnv(named, "/u", entry)).toEqual(named);
    expect(carriedEnv(launcher, "/u", "/r/server/dist/setup.js")).toEqual(launcher);
  });
});
