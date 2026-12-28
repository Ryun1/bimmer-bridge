import { describe, expect, it } from "vitest";
import { installOf, nextSteps } from "../../src/setup/nextSteps.js";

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
  });
});
