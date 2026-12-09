import { spawnSync } from "node:child_process";
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { assertEqual, assertOk, listFiles, sha256 } from "./release.mjs";

const WINDOWS_PREBUILDS = new Set(["win32-x64", "win32-arm64"]);
const NON_WINDOWS_PATH_SEGMENT = /(^|\/)(darwin|linux)([-\/]|$)/;
const GENERATED_SERVER_MARKERS = Object.freeze([
  ["unsupported_platform guard", /unsupported_platform/],
  ["Windows ConPTY guard", /supported only on Windows \(win32\) with ConPTY/],
  ["ConPTY option", /useConpty:\s*true/],
  ["EAGAIN retry", /EAGAIN/],
  ["EWOULDBLOCK retry", /EWOULDBLOCK/],
  ["pending write accounting", /pendingWriteBytes/],
  ["Windows process-tree cleanup", /taskkill/],
  ["PowerShell process enumeration", /Get-Process/],
  ["PowerShell 7 shell", /pwsh/],
  ["PowerShell 5.1 rejection", /Windows PowerShell 5\.1 is not supported/],
]);

export function assertWindowsBuildHost(label) {
  if (process.platform !== "win32") {
    const error = new Error(`unsupported_platform: ${label} builds are supported only on Windows (win32) with ConPTY.`);
    error.code = "unsupported_platform";
    throw error;
  }
}

function requiredWindowsNodePtyFiles(arch) {
  assertOk(arch === "x64" || arch === "arm64", `Unsupported Windows node-pty architecture: ${arch}`);
  const prebuild = `prebuilds/win32-${arch}`;
  return [
    "LICENSE",
    "package.json",
    "lib/index.js",
    `${prebuild}/pty.node`,
    `${prebuild}/conpty.node`,
    `${prebuild}/conpty_console_list.node`,
    `${prebuild}/conpty/OpenConsole.exe`,
    `${prebuild}/conpty/conpty.dll`,
    `${prebuild}/winpty-agent.exe`,
    `${prebuild}/winpty.dll`,
  ];
}

export async function validateWindowsNodePty(pluginRoot, options = {}) {
  const arch = options.arch || process.arch;
  const nodePtyRoot = join(pluginRoot, "runtime", "node_modules", "node-pty");
  const files = await listFiles(nodePtyRoot);
  const fileSet = new Set(files);

  for (const required of requiredWindowsNodePtyFiles(arch)) {
    assertOk(fileSet.has(required), `Staged node-pty is missing ${required}`);
  }
  assertOk(!fileSet.has("README.md"), "Staged node-pty must not include its cross-platform README.md");
  assertOk(!fileSet.has("lib/unixTerminal.js"), "Staged node-pty must not include lib/unixTerminal.js");

  const prebuildRoot = join(nodePtyRoot, "prebuilds");
  const prebuildEntries = await readdir(prebuildRoot, { withFileTypes: true });
  for (const entry of prebuildEntries) {
    assertOk(entry.isDirectory(), `Unexpected staged node-pty prebuild entry: ${entry.name}`);
    assertOk(WINDOWS_PREBUILDS.has(entry.name), `Staged node-pty contains a non-Windows prebuild: ${entry.name}`);
  }

  for (const name of files) {
    const normalized = name.replaceAll("\\", "/");
    const lower = normalized.toLowerCase();
    assertOk(!NON_WINDOWS_PATH_SEGMENT.test(lower), `Staged node-pty contains a non-Windows path: ${normalized}`);
    assertOk(!lower.endsWith("/spawn-helper") && lower !== "spawn-helper", `Staged node-pty contains a Unix spawn-helper: ${normalized}`);
    assertOk(!lower.includes("unixterminal"), `Staged node-pty contains a Unix terminal module: ${normalized}`);
    assertOk(!/\.(?:dylib|so)$/.test(lower), `Staged node-pty contains a Unix native library: ${normalized}`);
    if (/\.(?:node|dll|exe)$/.test(lower)) {
      assertOk(lower.startsWith("prebuilds/win32-"), `Staged node-pty contains a native file outside win32 prebuilds: ${normalized}`);
    }
  }

  return { files, prebuilds: prebuildEntries.map((entry) => entry.name).sort() };
}

export async function validateGeneratedServer(serverPath, label) {
  const source = await readFile(serverPath, "utf8");
  assertOk(source.length > 0, `${label} generated server is empty`);
  for (const [marker, pattern] of GENERATED_SERVER_MARKERS) {
    assertOk(pattern.test(source), `${label} generated server is missing its ${marker}`);
  }
  return source;
}

export function assertNonWindowsStartupFails(serverPath, label, platform) {
  assertOk(platform === "linux" || platform === "darwin", `Unsupported fail-fast platform: ${platform}`);
  const script = [
    `Object.defineProperty(process, "platform", { value: ${JSON.stringify(platform)} });`,
    "try {",
    `  await import(${JSON.stringify(pathToFileURL(serverPath).href)});`,
    '  process.stderr.write("expected_import_failure\\n");',
    "  process.exit(2);",
    "} catch (error) {",
    '  const message = error && (error.stack || error.message) || String(error);',
    '  if (!error || error.code !== "unsupported_platform" || !String(message).includes("supported only on Windows")) {',
    '    process.stderr.write(String(message) + "\\n");',
    "    process.exit(3);",
    "  }",
    '  process.stdout.write("unsupported_platform\\n");',
    "}",
  ].join("\n");
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
    encoding: "utf8",
    windowsHide: true,
    timeout: 20_000,
  });
  assertOk(!result.error, `${label} ${platform} fail-fast check failed to run: ${result.error?.message || "unknown error"}`);
  assertEqual(result.status, 0, `${label} ${platform} fail-fast exit status`);
  assertOk(result.stdout.includes("unsupported_platform"), `${label} ${platform} fail-fast check did not report unsupported_platform`);
}

export async function validateWindowsRuntimeArtifacts(options) {
  assertWindowsBuildHost("Windows runtime validation");
  const arch = options.arch || process.arch;
  const checked = [];

  if (options.core) {
    await validateGeneratedServer(options.core, "terminal-core");
    for (const platform of ["linux", "darwin"]) {
      assertNonWindowsStartupFails(options.core, "terminal-core", platform);
    }
    checked.push("terminal-core");
  }

  if (options.plugin) {
    await validateGeneratedServer(options.plugin, "zcode-persistent-terminal");
    for (const platform of ["linux", "darwin"]) {
      assertNonWindowsStartupFails(options.plugin, "zcode-persistent-terminal", platform);
    }
    checked.push("zcode-persistent-terminal");
  }

  if (options.pluginRoot) {
    const nodePty = await validateWindowsNodePty(options.pluginRoot, { arch });
    const build = JSON.parse(await readFile(join(options.pluginRoot, "BUILD.json"), "utf8"));
    assertEqual(build.platform, "win32", "plugin BUILD platform");
    assertEqual(build.arch, arch, "plugin BUILD architecture");
    assertEqual(build.terminalBackend, "conpty", "plugin BUILD terminal backend");
    const panel = await readFile(join(options.pluginRoot, "ui", "panel.html"), "utf8");
    assertOk(panel.length > 0, "Plugin panel.html is empty");
    checked.push(`node-pty (${nodePty.prebuilds.join(", ")})`);
  }

  assertOk(checked.length > 0, "No Windows runtime artifacts were selected");
  return checked;
}

export async function validateCorePluginParity(repoRoot) {
  const pairs = [
    ["packages/terminal-core/src/terminal-store.ts", "plugin-src/zcode-persistent-terminal/src/terminal-store.ts"],
    ["packages/terminal-core/test/terminal-store.test.ts", "plugin-src/zcode-persistent-terminal/test/terminal-store.test.ts"],
  ];
  for (const [corePath, pluginPath] of pairs) {
    const [core, plugin] = await Promise.all([
      readFile(join(repoRoot, corePath), "utf8"),
      readFile(join(repoRoot, pluginPath), "utf8"),
    ]);
    assertEqual(sha256(core), sha256(plugin), `core/plugin parity for ${corePath}`);
  }
}
