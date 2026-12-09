import { build } from "esbuild";
import { existsSync } from "node:fs";
import { chmod, cp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  assertEqual,
  assertOk,
  expectedBackend,
  getSourceDateEpoch,
  isoFromEpoch,
  listFiles,
  resolveGitCommit,
  sha256,
} from "../../../scripts/release/lib/release.mjs";

const sourceRoot = fileURLToPath(new URL("..", import.meta.url));
const repoRoot = resolve(sourceRoot, "../..");
const stageRoot = resolve(repoRoot, "plugins/zcode-persistent-terminal");
const runtimeRoot = join(stageRoot, "runtime");
const uiRoot = join(stageRoot, "ui");
const uiBuildRoot = join(sourceRoot, ".build-ui");
const nodeModules = join(sourceRoot, "node_modules");
const pluginManifest = JSON.parse(await readFile(join(sourceRoot, ".zcode-plugin/plugin.json"), "utf8"));
const packageJson = JSON.parse(await readFile(join(sourceRoot, "package.json"), "utf8"));
const pluginVersion = pluginManifest.version;
assertEqual(packageJson.version, pluginVersion, "Plugin package/manifest version");
const gitCommit = resolveGitCommit(repoRoot);
assertOk(gitCommit, "Could not resolve Git commit; set SUPER_TERMINAL_GIT_COMMIT when building from a source archive");
const sourceDateEpoch = getSourceDateEpoch(repoRoot);
assertOk(sourceDateEpoch > 0, "SOURCE_DATE_EPOCH must resolve to a positive commit timestamp");
const nodePtyPackage = JSON.parse(await readFile(join(nodeModules, "node-pty/package.json"), "utf8"));
const esbuildPackage = JSON.parse(await readFile(join(nodeModules, "esbuild/package.json"), "utf8"));

await rm(stageRoot, { recursive: true, force: true });
await rm(uiBuildRoot, { recursive: true, force: true });
await mkdir(runtimeRoot, { recursive: true });
await mkdir(uiRoot, { recursive: true });
await mkdir(uiBuildRoot, { recursive: true });

await build({
  entryPoints: [join(sourceRoot, "src/server.ts")],
  outfile: join(runtimeRoot, "server.mjs"),
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node20",
  external: ["node-pty"],
  minify: false,
  sourcemap: false,
  legalComments: "none",
  logLevel: "info",
});

await build({
  entryPoints: [join(sourceRoot, "src/ui.ts")],
  outdir: uiBuildRoot,
  entryNames: "app",
  bundle: true,
  platform: "browser",
  format: "iife",
  target: ["chrome120"],
  minify: true,
  sourcemap: false,
  legalComments: "none",
  logLevel: "info",
});

const uiJs = await readFile(join(uiBuildRoot, "app.js"), "utf8");
const uiCss = await readFile(join(uiBuildRoot, "app.css"), "utf8");
const panelHtml = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>持久终端</title>
  <style>${uiCss.replace(/<\/style/gi, "<\\/style")}</style>
</head>
<body>
  <div id="app">
    <main class="terminal-app">
      <header class="terminal-topbar">
        <div class="terminal-brand">
          <span class="brand-mark" aria-hidden="true"></span>
          <strong>PERSISTENT TERMINAL</strong>
        </div>
        <div id="session-tabs" class="session-tabs" role="tablist" aria-label="终端会话"></div>
        <div class="terminal-actions">
          <button id="new-session" class="action-button" type="button" aria-label="新建会话">+ NEW</button>
          <button id="search-terminal" class="action-button" type="button" aria-label="搜索终端输出">FIND</button>
          <button id="clear-screen" class="action-button" type="button">CLEAR</button>
          <button id="copy-terminal" class="action-button" type="button">COPY</button>
          <button id="close-session" class="action-button" type="button" disabled>CLOSE</button>
        </div>
      </header>

      <div id="search-bar" class="search-bar" hidden>
        <input id="search-input" class="search-input" type="search" placeholder="搜索终端输出" aria-label="搜索终端输出">
        <span id="search-status" class="search-status"></span>
        <button id="search-prev" class="action-button" type="button" aria-label="上一个">↑</button>
        <button id="search-next" class="action-button" type="button" aria-label="下一个">↓</button>
        <button id="search-close" class="action-button" type="button" aria-label="关闭搜索">×</button>
      </div>

      <section class="session-heading">
        <div>
          <span id="session-index" class="session-label">ACTIVE SESSION / 01</span>
          <h1 id="session-title" class="session-title">正在连接…</h1>
        </div>
        <div id="session-state" class="session-state" data-status="running">
          <span class="state-dot" aria-hidden="true"></span>
          <span id="session-state-text">CONNECTING</span>
        </div>
      </section>

      <div class="session-context">
        <span id="session-shell">Detecting shell…</span>
        <span id="session-cwd">—</span>
      </div>

      <div id="terminal-container" class="terminal-container" aria-label="持久终端"></div>

      <footer class="terminal-statusbar">
        <span class="status-item"><strong>ZCODE</strong> / PERSISTENT</span>
        <span id="status-size" class="status-item">— × —</span>
        <span id="status-display" class="status-item">TRUECOLOR · U15G · IMG</span>
        <span id="status-progress" class="status-progress" hidden><span id="status-progress-bar"></span></span>
        <span class="status-item">UTF-8</span>
        <span class="status-connection"><span class="state-dot" aria-hidden="true"></span>MCP CONNECTED</span>
      </footer>

      <div id="error-banner" class="error-banner" role="alert" hidden></div>
      <div id="confirm-overlay" class="confirm-overlay" hidden>
        <div class="confirm-dialog" role="alertdialog" aria-modal="true" aria-labelledby="confirm-title" aria-describedby="confirm-message">
          <h2 id="confirm-title" class="confirm-title">关闭终端会话？</h2>
          <p id="confirm-message" class="confirm-message"></p>
          <div class="confirm-actions">
            <button id="confirm-cancel" class="action-button" type="button">取消</button>
            <button id="confirm-accept" class="action-button confirm-danger" type="button">关闭会话</button>
          </div>
        </div>
      </div>
      <div id="loading-overlay" class="loading-overlay">
        <span class="loading-spinner" aria-hidden="true"></span>
        <span id="loading-text">正在连接持久终端…</span>
      </div>
    </main>
  </div>
  <script>${uiJs.replace(/<\/script/gi, "<\\/script")}</script>
</body>
</html>
`;

if (Buffer.byteLength(panelHtml, "utf8") > 4 * 1024 * 1024) {
  throw new Error("Panel HTML exceeds ZCode's 4 MiB resource limit.");
}
await writeFile(join(uiRoot, "panel.html"), panelHtml, "utf8");

const nodePtyTarget = join(runtimeRoot, "node_modules/node-pty");
await cp(join(nodeModules, "node-pty"), nodePtyTarget, { recursive: true });
if (process.platform === "linux") {
  const linuxPrebuildRoot = join(nodePtyTarget, "prebuilds", `linux-${process.arch}`);
  await mkdir(linuxPrebuildRoot, { recursive: true });
  await cp(join(nodePtyTarget, "build/Release/pty.node"), join(linuxPrebuildRoot, "pty.node"));
  const spawnHelper = join(nodePtyTarget, "build/Release/spawn-helper");
  if (existsSync(spawnHelper)) {
    await cp(spawnHelper, join(linuxPrebuildRoot, "spawn-helper"));
    await chmod(join(linuxPrebuildRoot, "spawn-helper"), 0o755);
  }
}
for (const helper of [
  join(nodePtyTarget, "prebuilds/darwin-arm64/spawn-helper"),
  join(nodePtyTarget, "prebuilds/darwin-x64/spawn-helper"),
]) {
  await chmod(helper, 0o755);
}
for (const removable of ["build", "third_party", "deps", "src", "scripts", "binding.gyp"]) {
  await rm(join(nodePtyTarget, removable), { recursive: true, force: true });
}
await pruneGeneratedFiles(nodePtyTarget);

await writeFile(
  join(runtimeRoot, "package.json"),
  `${JSON.stringify({ name: "zcode-persistent-terminal-runtime", private: true, type: "module" }, null, 2)}\n`,
  "utf8",
);

await cp(join(sourceRoot, ".zcode-plugin"), join(stageRoot, ".zcode-plugin"), { recursive: true });
await cp(join(sourceRoot, "README.md"), join(stageRoot, "README.md"));
await cp(join(repoRoot, "LICENSE"), join(stageRoot, "LICENSE"));

const noticePackages = [
  "@modelcontextprotocol/core",
  "@modelcontextprotocol/ext-apps",
  "@modelcontextprotocol/server",
  "@modelcontextprotocol/client",
  "node-pty",
  "zod",
  "@xterm/xterm",
  "@xterm/addon-fit",
  "@xterm/addon-clipboard",
  "@xterm/addon-image",
  "@xterm/addon-progress",
  "@xterm/addon-search",
  "@xterm/addon-serialize",
  "@xterm/addon-unicode-graphemes",
  "@xterm/addon-web-links",
  "@xterm/addon-webgl",
  "js-base64",
];
const notices = ["# Third-party notices", ""];
for (const packageName of noticePackages) {
  const packageRoot = join(nodeModules, packageName);
  const packageJson = JSON.parse(await readFile(join(packageRoot, "package.json"), "utf8"));
  const license = packageJson.license || "Unknown";
  notices.push(`- ${packageName}@${packageJson.version} — ${license}`);
  const licenseFile = await findLicenseFile(packageRoot);
  if (licenseFile) {
    const target = join(stageRoot, "licenses", packageName.replaceAll("/", "__"));
    await mkdir(target, { recursive: true });
    await cp(licenseFile, join(target, "LICENSE"));
  }
}
notices.push("", "Full license texts are preserved under `licenses/` when provided by each package.");
await writeFile(join(stageRoot, "THIRD_PARTY_NOTICES.md"), `${notices.join("\n")}\n`, "utf8");

const files = {};
for (const name of await listFiles(stageRoot, new Set(["BUILD.json"]))) {
  files[name] = sha256(await readFile(join(stageRoot, name)));
}
await writeFile(
  join(stageRoot, "BUILD.json"),
  `${JSON.stringify({
    schemaVersion: 1,
    plugin: "zcode-persistent-terminal",
    version: pluginVersion,
    builtAt: isoFromEpoch(sourceDateEpoch),
    sourceDateEpoch,
    gitCommit,
    node: process.version,
    platform: process.platform,
    arch: process.arch,
    terminalBackend: expectedBackend(process.platform),
    toolchain: {
      esbuild: esbuildPackage.version,
      nodePty: nodePtyPackage.version,
    },
    files,
  }, null, 2)}\n`,
  "utf8",
);

await rm(uiBuildRoot, { recursive: true, force: true });
console.log(`Built ${stageRoot}`);
console.log(`Panel size: ${Buffer.byteLength(panelHtml, "utf8")} bytes`);

async function findLicenseFile(packageRoot) {
  for (const candidate of ["LICENSE", "LICENSE.md", "LICENSE.txt", "LICENSE-MIT", "LICENSE-APACHE"]) {
    try {
      await readFile(join(packageRoot, candidate));
      return join(packageRoot, candidate);
    } catch {
      // Try the next conventional license filename.
    }
  }
  return null;
}

async function pruneGeneratedFiles(root) {
  for (const entry of await readdir(root, { withFileTypes: true })) {
    const path = join(root, entry.name);
    if (entry.isDirectory()) {
      await pruneGeneratedFiles(path);
    } else if (entry.name.endsWith(".map") || entry.name.endsWith(".pdb") || entry.name.endsWith(".test.js")) {
      await rm(path, { force: true });
    }
  }
}
