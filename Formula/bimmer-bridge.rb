# url and sha256 name the source archive of the last published release, the sha256 from that release's
# SHA256SUMS. This repository is the tap, so a version bump changes neither: one commit on main
# sets both once the new release is published, and until then `brew install` installs the release
# before (docs/development.md, "The release workflow, the tarballs and the Homebrew formula").
class BimmerBridge < Formula
  desc "Read-only BMW diagnostics: EDIABAS engine for a K+DCAN cable, as an MCP server"
  homepage "https://github.com/Ryun1/bimmer-bridge"
  url "https://github.com/Ryun1/bimmer-bridge/releases/download/v0.17.0/bimmer-bridge-0.17.0.tar.gz"
  sha256 "001a13b74102d47dc3a3cd91fbf130bb53f88ca842dedf2ce28c1d562700b16b"
  license "GPL-3.0-only"

  depends_on "node"
  uses_from_macos "zip" => :build

  # Zig 0.16.0 itself, not Homebrew's zig, which moves on: a newer Zig must not silently build a
  # different engine. URLs and SHA-256 values from https://ziglang.org/download/index.json, the
  # same as scripts/zig-pin.json's (tools/test/packaging.test.ts holds them equal).
  on_macos do
    on_arm do
      resource "zig" do
        url "https://ziglang.org/download/0.16.0/zig-aarch64-macos-0.16.0.tar.xz"
        sha256 "b23d70deaa879b5c2d486ed3316f7eaa53e84acf6fc9cc747de152450d401489"
      end
    end
    on_intel do
      resource "zig" do
        url "https://ziglang.org/download/0.16.0/zig-x86_64-macos-0.16.0.tar.xz"
        sha256 "0387557ed1877bc6a2e1802c8391953baddba76081876301c522f52977b52ba7"
      end
    end
  end
  on_linux do
    on_arm do
      resource "zig" do
        url "https://ziglang.org/download/0.16.0/zig-aarch64-linux-0.16.0.tar.xz"
        sha256 "ea4b09bfb22ec6f6c6ceac57ab63efb6b46e17ab08d21f69f3a48b38e1534f17"
      end
    end
    on_intel do
      resource "zig" do
        url "https://ziglang.org/download/0.16.0/zig-x86_64-linux-0.16.0.tar.xz"
        sha256 "70e49664a74374b48b51e6f3fdfbf437f6395d42509050588bd49abe52ba3d00"
      end
    end
  end

  def install
    zig_dir = buildpath/"zig-0.16.0"
    resource("zig").stage(zig_dir)
    zig = zig_dir/"zig"
    zig_version = Utils.safe_popen_read(zig, "version").strip
    odie "the Zig resource is #{zig_version}, not 0.16.0" if zig_version != "0.16.0"
    ENV["ZIG_GLOBAL_CACHE_DIR"] = (buildpath/"zig-global-cache").to_s

    # Each install runs its tests first and installs nothing if one fails. The archive has no
    # submodule, so the tests that read upstream's test SGBDs skip (no -Drequire_test_ecu). On
    # macOS one more kline test skips here: Homebrew's build sandbox refuses the chmod on a pty
    # that "checking the state does not open the device" needs (scripts/skips.json, "conditional").
    cd("kline") { system zig, "build", "-Doptimize=ReleaseSafe", "--summary", "all" }
    cd("ediabasd") { system zig, "build", "-Doptimize=ReleaseSafe", "--summary", "all" }
    # The OBD reader's Bluetooth LE helper (CoreBluetooth), with the system's swiftc: macOS only,
    # and the stage below puts it in libexec/bimmer-bridge/, not bin/ (Homebrew links bin/ onto
    # PATH; only the server in front of the helper is the gate). On Linux there is no helper.
    # Skipped when the archive has no build script: until a release is cut, url names an archive
    # from before the helper. A newer archive without it still fails loudly, because
    # scripts/stage-install.sh requires the built helper on macOS.
    system "obd-ble/build.sh" if OS.mac? && File.exist?("obd-ble/build.sh")
    # The MCP server is in server/ and the stage script in scripts/. Release v0.16.0's archive, which
    # url names, has the old layout: mac-mcp/ and dev/stage-install.sh. The old names go once url
    # names a release with the new layout.
    server_dir = File.directory?("server") ? "server" : "mac-mcp"
    stage_script = File.exist?("scripts/stage-install.sh") ? "scripts/stage-install.sh" : "dev/stage-install.sh"
    cd server_dir do
      # No package's install script runs: the one package that has one is fsevents, a dev package
      # that ships its binary.
      system "npm", "ci", "--ignore-scripts", "--no-audit", "--no-fund", "--cache=#{HOMEBREW_CACHE}/npm_cache"
      system "npm", "run", "build"
    end
    system "bash", "skills/install.sh", "--no-link"

    # The installed layout (docs/development.md, "The installed layout"). The stage prunes the dev
    # packages from its own copy of node_modules (npm prune --omit=dev there), not from the
    # buildpath's, so no separate prune step is needed here. --node: Claude starts the launcher with
    # a PATH that usually lacks Homebrew's bin/, so it runs this node by its path.
    system "bash", stage_script, "--prefix", prefix, "--absolute",
           "--node", Formula["node"].opt_bin/"node"
  end

  def caveats
    desktop = if OS.mac?
      <<~EOS

        For the Claude desktop app, add under "mcpServers" in
        ~/Library/Application Support/Claude/claude_desktop_config.json, then restart the app:
          "bimmer-bridge": { "command": "#{opt_bin}/bimmer-bridge-mcp" }
      EOS
    else
      ""
    end
    <<~EOS
      bimmer-bridge holds no BMW software and no SGBD file. Before its first read:

      1. Give the engine a config: ~/.config/bimmer-bridge/config.json (under
         $XDG_CONFIG_HOME/bimmer-bridge/ instead when that is an absolute path), naming your own
         SGBD folder and a folder for its latch and audit log, both absolute paths:
           { "ecuPath": "<your Ecu folder>", "stateDir": "<a folder of your own>" }
         Check it with: #{opt_bin}/ediabasd health

      2. Set the K+DCAN cable's switch to K-line.

      3. Register the launcher with Claude Code:
           claude mcp add --scope user bimmer-bridge -- #{opt_bin}/bimmer-bridge-mcp
      #{desktop.chomp}

      4. Give Claude Code the skills (the Claude desktop app takes the same .skill files as an
         upload on claude.ai, Plugins, then Add):
           mkdir -p ~/.claude/skills
           unzip -o #{opt_pkgshare}/skills/bimmer-bridge.skill -d ~/.claude/skills
           unzip -o #{opt_pkgshare}/skills/bmw-standard-tools.skill -d ~/.claude/skills

      The bridge's own settings are optional: the launcher sets EDIABAS_LOCAL_CONFIG, when it is
      unset, to bridge.json in the folder of step 1. Its keys: #{opt_pkgshare}/config.local.example.json
    EOS
  end

  test do
    require "json"
    require "open3"

    (testpath/"Ecu").mkpath
    (testpath/"state").mkpath
    (testpath/"config.json").write <<~JSON
      { "ecuPath": "#{testpath}/Ecu", "port": "/dev/does-not-exist-ediabasd", "stateDir": "#{testpath}/state" }
    JSON
    health = JSON.parse(shell_output("#{bin}/ediabasd health --config #{testpath}/config.json"))
    assert_equal "ediabasd-zig", health["engine"]
    assert_equal version.to_s, health["version"]

    # The launcher with no node on PATH, as Claude starts it: one MCP initialize, answered.
    init = { jsonrpc: "2.0", id: 1, method: "initialize",
             params: { protocolVersion: "2025-06-18", capabilities: {},
                       clientInfo: { name: "brew-test", version: "1" } } }
    env = { "PATH" => "/usr/bin:/bin", "HOME" => testpath.to_s }
    Open3.popen3(env, bin/"bimmer-bridge-mcp") do |stdin, stdout, _stderr, wait|
      stdin.puts JSON.generate(init)
      assert IO.select([stdout], nil, nil, 60), "bimmer-bridge-mcp gave no answer within 60 s"
      answer = JSON.parse(stdout.gets)
      stdin.close
      assert_equal 1, answer["id"]
      assert answer.dig("result", "serverInfo"), "no serverInfo in #{answer}"
      assert_equal 0, wait.value.exitstatus
    end

    # The Bluetooth helper as installed (macOS only), so a binary broken by relocation or signing
    # shows here. An archive from before the helper installs none.
    if OS.mac? && (libexec/"bimmer-bridge/obd-ble").exist?
      assert_equal "obd-ble contract 1", shell_output("#{libexec}/bimmer-bridge/obd-ble --version").strip
    end
  end
end
