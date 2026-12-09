import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { accessSync, constants, existsSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { createRequire } from "node:module";
import { basename, delimiter, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";

const repoRoot = resolve(fileURLToPath(new URL("..", import.meta.url)));
const coreRoot = resolve(repoRoot, "packages/terminal-core");
const pluginSourceRoot = resolve(repoRoot, "plugin-src/zcode-persistent-terminal");
const pluginStageRoot = resolve(repoRoot, "plugins/zcode-persistent-terminal");
const coreServerPath = resolve(coreRoot, "dist/server.mjs");
const requiredTools = [
  "terminal_activate_session",
  "terminal_close_session",
  "terminal_create_session",
  "terminal_list_sessions",
  "terminal_read",
  "terminal_resize",
  "terminal_run",
  "terminal_write",
].sort();

class ContractError extends Error {
  constructor(message) {
    super(message);
    this.name = "ContractError";
  }
}

function check(condition, message) {
  if (!condition) throw new ContractError(message);
}

function equal(actual, expected, label) {
  check(
    actual === expected,
    `${label}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`,
  );
}

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isSequence(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function samePath(left, right) {
  const a = resolve(left);
  const b = resolve(right);
  return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

async function readText(path, label) {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    throw new ContractError(`Cannot read ${label} at ${path}: ${error.message}`);
  }
}

async function readJson(path, label) {
  const text = await readText(path, label);
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new ContractError(`Invalid JSON in ${label} at ${path}: ${error.message}`);
  }
}

async function requireNonEmptyFile(path, label) {
  let info;
  try {
    info = await stat(path);
  } catch (error) {
    throw new ContractError(`Missing ${label}: ${path} (${error.message})`);
  }
  check(info.isFile() && info.size > 0, `${label} must be a non-empty file: ${path}`);
}

function extractConst(source, name, label) {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = source.match(new RegExp(`const\\s+${escaped}\\s*=\\s*["']([^"']+)["']`));
  check(match, `${label}: could not find const ${name}`);
  return match[1];
}

function textOf(result) {
  return (result.content || [])
    .filter((item) => item.type === "text")
    .map((item) => item.text)
    .join("\n");
}

function structuredOf(result, label) {
  check(!result.isError, `${label} returned isError=true: ${textOf(result)}`);
  check(isObject(result.structuredContent), `${label} must return structuredContent as an object`);
  return result.structuredContent;
}

async function step(label, operation) {
  try {
    await operation();
    console.log(`[ok] ${label}`);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new ContractError(`${label}: ${message}`);
  }
}

function validateManifest(manifest, version, label) {
  check(isObject(manifest), `${label} must be a JSON object`);
  equal(manifest.name, "zcode-persistent-terminal", `${label} name`);
  equal(manifest.version, version, `${label} version`);

  const server = manifest.mcpServers?.terminal;
  check(isObject(server), `${label} is missing mcpServers.terminal`);
  equal(server.type, "stdio", `${label} MCP server type`);
  equal(server.command, "node", `${label} MCP server command`);
  equal(server.cwd, "${ZCODE_PROJECT_DIR}", `${label} MCP server cwd`);
  check(
    Array.isArray(server.args)
      && server.args.length === 1
      && server.args[0] === "${ZCODE_PLUGIN_ROOT}/runtime/server.mjs",
    `${label} MCP server args must launch \${ZCODE_PLUGIN_ROOT}/runtime/server.mjs`,
  );

  const surfaces = Array.isArray(manifest.ui?.surfaces) ? manifest.ui.surfaces : [];
  const terminalSurfaces = surfaces.filter((surface) => surface?.id === "terminal");
  equal(terminalSurfaces.length, 1, `${label} terminal UI surface count`);
  equal(terminalSurfaces[0].server, "terminal", `${label} terminal UI server`);
  equal(
    terminalSurfaces[0].resourceUri,
    `ui://zcode-persistent-terminal/panel-${version}.html`,
    `${label} terminal UI resourceUri`,
  );
}

async function verifyPluginContract() {
  const pluginPackage = await readJson(resolve(pluginSourceRoot, "package.json"), "plugin package.json");
  const sourceManifest = await readJson(
    resolve(pluginSourceRoot, ".zcode-plugin/plugin.json"),
    "source plugin manifest",
  );
  const stagedManifest = await readJson(
    resolve(pluginStageRoot, ".zcode-plugin/plugin.json"),
    "published plugin manifest",
  );
  const pluginServerSource = await readText(
    resolve(pluginSourceRoot, "src/server.ts"),
    "plugin server source",
  );

  const version = pluginPackage.version;
  check(typeof version === "string" && /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(version), "Plugin package version must be semantic");
  equal(extractConst(pluginServerSource, "PLUGIN_VERSION", "plugin server source"), version, "plugin source PLUGIN_VERSION");
  equal(extractConst(pluginServerSource, "SURFACE_ID", "plugin server source"), "terminal", "plugin source SURFACE_ID");
  check(
    /const\s+PANEL_URI\s*=\s*`ui:\/\/zcode-persistent-terminal\/panel-\$\{PLUGIN_VERSION\}\.html`/.test(pluginServerSource),
    "Plugin server source PANEL_URI must be derived from PLUGIN_VERSION",
  );

  validateManifest(sourceManifest, version, "source plugin manifest");
  validateManifest(stagedManifest, version, "published plugin manifest");
  check(isDeepStrictEqual(sourceManifest, stagedManifest), "Source and published plugin manifests differ");

  await requireNonEmptyFile(resolve(pluginStageRoot, "runtime/server.mjs"), "published MCP runtime");
  await requireNonEmptyFile(resolve(pluginStageRoot, "ui/panel.html"), "published UI panel");
}

async function verifyCoreVersion() {
  const corePackage = await readJson(resolve(coreRoot, "package.json"), "terminal-core package.json");
  const coreSource = await readText(resolve(coreRoot, "src/server.ts"), "terminal-core server source");
  equal(extractConst(coreSource, "VERSION", "terminal-core server source"), corePackage.version, "terminal-core source/package version");
  return corePackage.version;
}

function isExecutable(path, windows = process.platform === "win32") {
  try {
    accessSync(path, windows ? constants.F_OK : constants.X_OK);
    return existsSync(path);
  } catch {
    return false;
  }
}

function commandSucceeds(command, args) {
  try {
    execFileSync(command, args, {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 5_000,
      windowsHide: true,
    });
    return true;
  } catch {
    return false;
  }
}

function resolveShell() {
  if (process.platform === "win32") {
    const candidates = [];
    for (const root of [process.env.ProgramFiles, process.env.ProgramW6432, "C:\\Program Files"]) {
      if (root) candidates.push(join(root, "PowerShell", "7", "pwsh.exe"));
    }
    for (const entry of (process.env.PATH || "").split(delimiter).filter(Boolean)) {
      const directory = entry.replace(/^"|"$/g, "");
      candidates.push(join(directory, "pwsh.exe"), join(directory, "pwsh"));
    }
    for (const candidate of [...new Set(candidates.map((path) => resolve(path)))]) {
      if (!isExecutable(candidate, true)) continue;
      try {
        const major = Number(execFileSync(
          candidate,
          ["-NoProfile", "-NonInteractive", "-Command", "$PSVersionTable.PSVersion.Major"],
          {
            encoding: "utf8",
            stdio: ["ignore", "pipe", "pipe"],
            timeout: 5_000,
            windowsHide: true,
          },
        ).trim());
        if (major >= 7) return { path: candidate, label: `PowerShell ${major} (pwsh)` };
      } catch {
        // Try the next pwsh candidate.
      }
    }
    throw new ContractError("PowerShell 7 (pwsh.exe) is required on Windows but was not found");
  }

  const candidates = ["/bin/bash", "/usr/bin/bash"];
  for (const entry of (process.env.PATH || "").split(delimiter).filter(Boolean)) {
    candidates.push(join(entry, "bash"));
  }
  for (const candidate of [...new Set(candidates.map((path) => resolve(path)))]) {
    if (isExecutable(candidate, false) && commandSucceeds(candidate, ["--version"])) {
      return { path: candidate, label: "bash" };
    }
  }
  throw new ContractError("bash is required on Unix but was not found");
}

function shellCommand(marker) {
  return process.platform === "win32"
    ? `Write-Output '${marker}'`
    : `printf '%s\\n' '${marker}'`;
}

async function startMcpClient(shell, coreVersion) {
  await requireNonEmptyFile(coreServerPath, "terminal-core dist/server.mjs");
  let require;
  try {
    require = createRequire(resolve(coreRoot, "package.json"));
  } catch (error) {
    throw new ContractError(`Cannot resolve terminal-core dependencies: ${error.message}`);
  }

  let Client;
  let StdioClientTransport;
  try {
    ({ Client } = require("@modelcontextprotocol/client"));
    ({ StdioClientTransport } = require("@modelcontextprotocol/client/stdio"));
  } catch (error) {
    throw new ContractError(`Cannot load @modelcontextprotocol/client; run npm ci in packages/terminal-core: ${error.message}`);
  }

  const env = Object.fromEntries(
    Object.entries(process.env).filter((entry) => typeof entry[1] === "string"),
  );
  for (const key of Object.keys(env)) {
    if (["terminal_shell", "persistent_terminal_shell", "zcode_terminal_shell"].includes(key.toLowerCase())) {
      delete env[key];
    }
  }

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [coreServerPath, "--workspace", repoRoot, "--shell", shell.path, "--max-sessions", "8"],
    cwd: repoRoot,
    env,
    stderr: "pipe",
  });
  let stderr = "";
  transport.stderr?.setEncoding("utf8");
  transport.stderr?.on("data", (chunk) => {
    if (stderr.length < 64 * 1024) stderr += chunk;
  });

  const client = new Client({ name: "super-terminal-integration-contract", version: "1.0.0" });
  await client.connect(transport, { timeout: 30_000 });
  const serverVersion = client.getServerVersion();
  equal(serverVersion?.name, "persistent-terminal-mcp", "MCP server name");
  equal(serverVersion?.version, coreVersion, "MCP server version");

  return { client, getStderr: () => stderr };
}

async function verifyTools(client) {
  const { tools } = await client.listTools({}, { timeout: 30_000, cacheMode: "refresh" });
  check(Array.isArray(tools), "tools/list must return a tools array");
  const names = tools.map((tool) => tool.name).sort();
  equal(new Set(names).size, names.length, "MCP tool names must be unique");
  check(
    isDeepStrictEqual(names, requiredTools),
    `Core tool set mismatch: expected ${JSON.stringify(requiredTools)}, got ${JSON.stringify(names)}`,
  );

  const byName = new Map(tools.map((tool) => [tool.name, tool]));
  const read = byName.get("terminal_read");
  const run = byName.get("terminal_run");
  const write = byName.get("terminal_write");
  equal(read?.annotations?.readOnlyHint, true, "terminal_read readOnlyHint");
  equal(read?.annotations?.openWorldHint, false, "terminal_read openWorldHint");
  equal(run?.annotations?.openWorldHint, true, "terminal_run openWorldHint");
  equal(run?.annotations?.destructiveHint, true, "terminal_run destructiveHint");
  equal(write?.annotations?.openWorldHint, true, "terminal_write openWorldHint");
  equal(write?.annotations?.destructiveHint, true, "terminal_write destructiveHint");
}

async function callTool(client, name, args = {}) {
  return client.callTool(
    { name, arguments: args },
    { timeout: 45_000, maxTotalTimeout: 45_000 },
  );
}

async function verifyEmptyRead(client) {
  const result = await callTool(client, "terminal_read");
  equal(result.isError, true, "terminal_read without a session isError");
  equal(result.structuredContent?.error?.code, "session_not_found", "terminal_read empty-session error code");

  const listed = await callTool(client, "terminal_list_sessions");
  const snapshot = structuredOf(listed, "terminal_list_sessions after empty read");
  equal(snapshot.sessions.length, 0, "terminal_read must not create a session");
  equal(snapshot.activeSessionId, null, "terminal_read must not activate a session");
}

function validateSession(session, shell, label) {
  check(isObject(session), `${label} must be an object`);
  check(typeof session.id === "string" && session.id.length > 0, `${label}.id must be a non-empty string`);
  check(typeof session.name === "string" && session.name.length > 0, `${label}.name must be a non-empty string`);
  check(samePath(session.cwd, repoRoot), `${label}.cwd must be the repository root`);
  check(samePath(session.shell, shell.path), `${label}.shell must be ${shell.path}`);
  equal(session.status, "running", `${label}.status`);
  check(isSequence(session.sequence), `${label}.sequence must be a non-negative integer`);
}

async function verifyLifecycle(client, shell) {
  const token = randomUUID().replaceAll("-", "");
  const markers = [`CONTRACT_ALPHA_${token}`, `CONTRACT_BETA_${token}`];
  const sessionIds = [];

  for (const [index, name] of ["contract-alpha", "contract-beta"].entries()) {
    const created = await callTool(client, "terminal_create_session", { name });
    const structured = structuredOf(created, `terminal_create_session ${name}`);
    validateSession(structured.session, shell, `terminal_create_session ${name}.session`);
    equal(structured.session.name, name, `terminal_create_session ${name} name`);
    equal(structured.snapshot?.activeSessionId, structured.session.id, `terminal_create_session ${name} activeSessionId`);
    sessionIds.push(structured.session.id);
  }
  check(sessionIds[0] !== sessionIds[1], "Created sessions must have distinct ids");

  const runs = await Promise.all(sessionIds.map((sessionId, index) => callTool(client, "terminal_run", {
    sessionId,
    command: shellCommand(markers[index]),
    timeoutMs: 15_000,
    quietMs: 1_000,
  })));

  const commandIds = [];
  for (const [index, result] of runs.entries()) {
    const structured = structuredOf(result, `terminal_run ${index}`);
    equal(structured.session?.id, sessionIds[index], `terminal_run ${index} session.id`);
    check(typeof structured.commandId === "string" && structured.commandId.length > 0, `terminal_run ${index} commandId must be a non-empty string`);
    check(/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(structured.commandId), `terminal_run ${index} commandId must be a UUID`);
    equal(structured.completion, "quiet", `terminal_run ${index} completion`);
    equal(structured.timedOut, false, `terminal_run ${index} timedOut`);
    equal(structured.exitCodeKnown, true, `terminal_run ${index} exitCodeKnown`);
    equal(structured.exitCode, 0, `terminal_run ${index} exitCode`);
    check(isSequence(structured.sequence), `terminal_run ${index} sequence must be a non-negative integer`);
    check(typeof structured.output === "string", `terminal_run ${index} output must be a string`);
    check(structured.output.includes(markers[index]), `terminal_run ${index} output is missing its marker`);
    check(!structured.output.includes(markers[1 - index]), `terminal_run ${index} output leaked the other session's marker`);
    commandIds.push(structured.commandId);
  }
  check(commandIds[0] !== commandIds[1], "terminal_run commandId values must be distinct");

  for (const [index, sessionId] of sessionIds.entries()) {
    const result = await callTool(client, "terminal_read", { sessionId, raw: false });
    const structured = structuredOf(result, `terminal_read ${index}`);
    equal(structured.session?.id, sessionId, `terminal_read ${index} session.id`);
    check(isSequence(structured.sequence), `terminal_read ${index} sequence must be a non-negative integer`);
    check(structured.sequence >= runs[index].structuredContent.sequence, `terminal_read ${index} sequence must not regress`);
    check(typeof structured.output === "string", `terminal_read ${index} output must be a string`);
    check(structured.output.includes(markers[index]), `terminal_read ${index} output is missing its marker`);
    check(!structured.output.includes(markers[1 - index]), `terminal_read ${index} output leaked the other session's marker`);
  }

  for (const [index, sessionId] of sessionIds.entries()) {
    const closed = await callTool(client, "terminal_close_session", { sessionId });
    const snapshot = structuredOf(closed, `terminal_close_session ${index}`);
    check(Array.isArray(snapshot.sessions), `terminal_close_session ${index} snapshot.sessions must be an array`);
    check(!snapshot.sessions.some((session) => session.id === sessionId), `terminal_close_session ${index} did not remove its session`);
    if (index === 0) {
      equal(snapshot.sessions.length, 1, "snapshot after closing the first session");
      equal(snapshot.activeSessionId, sessionIds[1], "active session after closing the first session");
    } else {
      equal(snapshot.sessions.length, 0, "snapshot after closing all sessions");
      equal(snapshot.activeSessionId, null, "active session after closing all sessions");
    }
  }
}

async function cleanupMcp(client) {
  const listed = await callTool(client, "terminal_list_sessions");
  const snapshot = structuredOf(listed, "cleanup terminal_list_sessions");
  for (const session of snapshot.sessions || []) {
    await callTool(client, "terminal_close_session", { sessionId: session.id });
  }
}

async function main() {
  equal(Number(process.versions.node.split(".")[0]) >= 20, true, "Node.js major version >= 20");
  console.log(`Repository: ${repoRoot}`);
  console.log(`Node: ${process.version}`);

  await step("plugin source and published manifest contract", verifyPluginContract);
  const coreVersion = await verifyCoreVersion();
  const shell = resolveShell();
  console.log(`[ok] shell selection: ${shell.label} (${shell.path})`);

  const { client, getStderr } = await startMcpClient(shell, coreVersion);
  let failure;
  try {
    await step("MCP core tool names and annotations", () => verifyTools(client));
    await step("terminal_read without a session does not create one", () => verifyEmptyRead(client));
    await step("create/run/read/close structuredContent and output isolation", () => verifyLifecycle(client, shell));
  } catch (error) {
    failure = error;
  } finally {
    try {
      await cleanupMcp(client);
    } catch (error) {
      if (!failure) failure = error;
      else console.warn(`Warning: cleanup failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    try {
      await client.close();
    } catch (error) {
      if (!failure) failure = error;
      else console.warn(`Warning: MCP client close failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  if (failure) {
    const stderr = getStderr().trim();
    if (stderr) console.error(`MCP server stderr:\n${stderr}`);
    throw failure;
  }
  console.log("\nPASS: Agent integration contract verified.");
}

const watchdog = setTimeout(() => {
  console.error("FAIL: Agent integration contract verification timed out after 180 seconds.");
  process.exit(1);
}, 180_000);
watchdog.unref();

try {
  await main();
} catch (error) {
  console.error(`\nFAIL: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
} finally {
  clearTimeout(watchdog);
}
