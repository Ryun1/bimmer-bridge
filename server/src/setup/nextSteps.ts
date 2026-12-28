/**
 * What is left after bimmer-bridge-setup, for a person to run or paste: registering the server with
 * Claude and the skills. Text only; nothing is registered here.
 */
import { realpathSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { shellQuote } from "../engineHealth.js";

export type Install = { kind: "installed"; prefix: string } | { kind: "checkout"; repo: string };

/**
 * Where this command runs from; `entry` is setup.js's own real path. In Homebrew's Cellar that path
 * holds the version and is gone after an upgrade, so its opt link is given instead.
 */
export function installOf(entry: string, exists: (path: string) => boolean): Install {
  const staged = /^(.*)\/libexec\/bimmer-bridge\/server\/dist\/[^/]+$/.exec(entry);
  if (staged === null) return { kind: "checkout", repo: join(entry, "..", "..", "..") };
  const prefix = staged[1]!;
  const cellar = /^(.*)\/Cellar\/bimmer-bridge\/[^/]+$/.exec(prefix);
  const opt = cellar === null ? undefined : `${cellar[1]}/opt/bimmer-bridge`;
  return { kind: "installed", prefix: opt !== undefined && exists(`${opt}/bin/bimmer-bridge-mcp`) ? opt : prefix };
}

/** The node to register a checkout's server with: Homebrew's opt link in place of its Cellar path, which goes with an upgrade. */
export function stableNode(node: string, exists: (path: string) => boolean): string {
  const cellar = /^(.*)\/Cellar\/(node(?:@\d+)?)\/[^/]+\/bin\/node$/.exec(node);
  const opt = cellar === null ? undefined : `${cellar[1]}/opt/${cellar[2]}/bin/node`;
  return opt !== undefined && exists(opt) ? opt : node;
}

/**
 * The variables of this run that decide which engine, settings and config the server finds, for the
 * registration: Claude may start the server without them. Not the two the launcher sets by itself
 * (scripts/stage-install.sh), which would tie the registration to this version's folder.
 */
export function carriedEnv(env: Record<string, string | undefined>, home: string, entry: string): Record<string, string> {
  const out: Record<string, string> = {};
  const xdg = env.XDG_CONFIG_HOME;
  const usual = join(home, ".config");
  const configHome = xdg !== undefined && isAbsolute(xdg) ? xdg : usual;
  if (!samePath(configHome, usual)) out.XDG_CONFIG_HOME = configHome;
  const install = installOf(entry, () => false);
  const launcherSets =
    install.kind === "installed" ? { EDIABASD_PATH: `${install.prefix}/bin/ediabasd`, EDIABAS_LOCAL_CONFIG: `${configHome}/bimmer-bridge/bridge.json` } : {};
  for (const key of ["EDIABASD_PATH", "EDIABAS_LOCAL_CONFIG"] as const) {
    const value = env[key]?.trim();
    if (value && !samePath(value, launcherSets[key])) out[key] = value;
  }
  return out;
}

function samePath(a: string, b: string | undefined): boolean {
  const real = (p: string) => {
    try {
      return realpathSync(p);
    } catch {
      return join(p);
    }
  };
  return b !== undefined && real(a) === real(b);
}

/**
 * The steps left. `node` is the absolute path a checkout's server is registered with: the desktop app
 * starts it with a short PATH. `env` is what the server needs to find the same files (carriedEnv).
 */
export function nextSteps(install: Install, platform: NodeJS.Platform, node: string, env: Record<string, string> = {}): string {
  const command = install.kind === "installed" ? [`${install.prefix}/bin/bimmer-bridge-mcp`] : [node, `${install.repo}/server/dist/index.js`];
  const [program, ...args] = command;
  const entry = `"bimmer-bridge": { "command": ${JSON.stringify(program)}${args.length > 0 ? `, "args": [${args.map((a) => JSON.stringify(a)).join(", ")}]` : ""}${Object.keys(env).length > 0 ? `, "env": ${JSON.stringify(env)}` : ""} }`;
  const flags = Object.entries(env).map(([k, v]) => `-e ${shellQuote(`${k}=${v}`)} `).join("");
  const version = install.kind === "checkout" ? /\/(v?\d+\.\d+\.\d+)\//.exec(node)?.[1] : undefined;
  const tied = version === undefined ? "" : `\n     (That node is in the folder of its version, ${version}: when you remove that version, register it again.)`;
  const steps = [`Register it with Claude Code:\n     claude mcp add --scope user bimmer-bridge ${flags}-- ${command.map(shellQuote).join(" ")}${tied}`];
  if (platform === "darwin") {
    steps.push(
      "For the Claude desktop app: quit it, add this under \"mcpServers\" in\n" +
        `     ~/Library/Application Support/Claude/claude_desktop_config.json, and open it again:\n     ${entry}`,
    );
  }
  if (install.kind === "installed") {
    const skills = `${install.prefix}/share/bimmer-bridge/skills`;
    const unzip = ["bimmer-bridge", "bmw-standard-tools"].map((s) => `     unzip -o ${shellQuote(`${skills}/${s}.skill`)} -d ~/.claude/skills`);
    steps.push(`Give Claude Code the skills (the desktop app takes the same files as an upload on claude.ai: Plugins, then Add):\n     mkdir -p ~/.claude/skills\n${unzip.join("\n")}`);
  } else {
    steps.push(`Give Claude Code the skills:\n     ${shellQuote(`${install.repo}/skills/install.sh`)}`);
  }
  steps.push("Set the K+DCAN cable's switch to K-line. In a new Claude session, ask: is the bridge up?");
  return ["Next (nothing below was done for you):", ...steps.map((s, i) => `  ${i + 1}. ${s}`)].join("\n");
}
