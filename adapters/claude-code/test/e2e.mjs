import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const adapterRoot = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(adapterRoot, "../../..");
const serverPath = join(repoRoot, "packages", "terminal-core", "dist", "server.mjs");
const workspace = process.env.CLAUDE_E2E_WORKSPACE || repoRoot;
const model = process.env.CLAUDE_E2E_MODEL;

function findOnPath(command) {
  const result = spawnSync(process.platform === "win32" ? "where.exe" : "which", [command], {
    encoding: "utf8",
    windowsHide: true,
  });
  if (result.status !== 0) return undefined;
  return result.stdout.split(/\r?\n/).map((line) => line.trim()).find(Boolean);
}

function findBundledClaude() {
  if (process.platform !== "win32" || !process.env.LOCALAPPDATA) return undefined;
  const root = join(process.env.LOCALAPPDATA, "Claude-3p", "claude-code");
  if (!existsSync(root)) return undefined;
  for (const version of readdirSync(root, { withFileTypes: true })) {
    if (!version.isDirectory()) continue;
    const versionRoot = join(root, version.name);
    for (const build of readdirSync(versionRoot, { withFileTypes: true })) {
      if (!build.isDirectory()) continue;
      const candidate = join(versionRoot, build.name, "claude.exe");
      if (existsSync(candidate)) return candidate;
    }
  }
  return undefined;
}

function resolveClaude() {
  const candidates = [process.env.CLAUDE_CODE_BIN, findOnPath("claude"), findBundledClaude()]
    .filter((value) => Boolean(value));
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  throw new Error("Claude Code executable not found. Set CLAUDE_CODE_BIN.");
}

if (!existsSync(serverPath)) {
  throw new Error(`Terminal core is not built: ${serverPath}`);
}

const claude = resolveClaude();
const tempRoot = mkdtempSync(join(tmpdir(), "terminal-claude-e2e-"));
const configPath = join(tempRoot, "mcp.json");
writeFileSync(configPath, JSON.stringify({
  mcpServers: {
    "persistent-terminal": {
      command: process.execPath,
      args: [serverPath, "--workspace", workspace, "--max-sessions", "12"],
      env: {},
    },
  },
}, null, 2));

const prompt = [
  "Use the persistent-terminal MCP server for this task.",
  "Create three terminal sessions named alpha, beta, and gamma.",
  "In parallel, run one command in each session that prints ALPHA_OK, BETA_OK, and GAMMA_OK respectively.",
  "Read all three sessions and verify their outputs are isolated.",
  "Close all three sessions.",
  "Finish with exactly: CLAUDE_E2E_OK ALPHA_OK BETA_OK GAMMA_OK",
].join("\n");

const args = [
  "-p",
  prompt,
  "--output-format",
  "stream-json",
  "--verbose",
  "--mcp-config",
  configPath,
  "--strict-mcp-config",
  "--permission-mode",
  "bypassPermissions",
  "--no-session-persistence",
];
if (model) args.push("--model", model);

const child = spawn(claude, args, {
  cwd: repoRoot,
  windowsHide: true,
  stdio: ["ignore", "pipe", "pipe"],
});

let stdout = "";
let stderr = "";
child.stdout.on("data", (chunk) => { stdout += chunk.toString(); });
child.stderr.on("data", (chunk) => { stderr += chunk.toString(); });

const timeout = setTimeout(() => {
  child.kill();
}, 180_000);

const exitCode = await new Promise((resolveExit) => {
  child.on("close", resolveExit);
});
clearTimeout(timeout);
rmSync(tempRoot, { recursive: true, force: true });

if (exitCode !== 0) {
  const combined = `${stdout}\n${stderr}`;
  if (combined.includes("no_credential") || combined.includes("Not logged in")) {
    console.error("Claude Code is not logged in. Run /login in Claude Code, then rerun this E2E test.");
    process.exit(2);
  }
  console.error(stderr || stdout);
  process.exit(exitCode || 1);
}

const events = stdout.split(/\r?\n/).filter(Boolean).map((line) => {
  try {
    return JSON.parse(line);
  } catch {
    return null;
  }
}).filter(Boolean);

const toolUses = [];
for (const event of events) {
  if (event.type !== "assistant" || !Array.isArray(event.message?.content)) continue;
  for (const item of event.message.content) {
    if (item.type === "tool_use") toolUses.push(item);
  }
}

const toolNames = new Set(toolUses.map((item) => item.name));
const requiredTools = [
  "mcp__persistent-terminal__terminal_create_session",
  "mcp__persistent-terminal__terminal_run",
  "mcp__persistent-terminal__terminal_read",
  "mcp__persistent-terminal__terminal_close_session",
];
for (const name of requiredTools) {
  if (!toolNames.has(name)) throw new Error(`Claude Code did not call required tool: ${name}`);
}

const finalEvent = [...events].reverse().find((event) => event.type === "result");
const finalText = finalEvent?.result || "";
if (!finalText.includes("CLAUDE_E2E_OK ALPHA_OK BETA_OK GAMMA_OK")) {
  throw new Error(`Unexpected Claude Code final result: ${finalText}`);
}

console.log("Claude Code E2E passed: real agent created, ran, read, and closed three parallel terminal sessions.");
console.log(finalText);
