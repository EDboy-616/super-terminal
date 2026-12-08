import { spawnSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const adapterRoot = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(adapterRoot, "../..");
const defaultServerPath = join(repoRoot, "packages", "terminal-core", "dist", "server.mjs");

function parseArgs(argv) {
  const options = {
    workspace: process.cwd(),
    scope: "local",
    name: "persistent-terminal",
    maxSessions: 12,
    force: false,
    dryRun: false,
    help: false,
  };

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--workspace") options.workspace = argv[++index];
    else if (arg === "--scope") options.scope = argv[++index];
    else if (arg === "--name") options.name = argv[++index];
    else if (arg === "--max-sessions") options.maxSessions = Number(argv[++index]);
    else if (arg === "--claude") options.claude = argv[++index];
    else if (arg === "--force") options.force = true;
    else if (arg === "--dry-run") options.dryRun = true;
    else if (arg === "--help" || arg === "-h") options.help = true;
    else throw new Error(`Unknown argument: ${arg}`);
  }

  if (!["local", "user", "project"].includes(options.scope)) {
    throw new Error("--scope must be local, user, or project.");
  }
  if (!Number.isInteger(options.maxSessions) || options.maxSessions < 1 || options.maxSessions > 64) {
    throw new Error("--max-sessions must be an integer between 1 and 64.");
  }
  return options;
}

function helpText() {
  return `Claude Code adapter for @super-terminal/terminal-core

Usage:
  node scripts/setup-claude-code.mjs [options]

Options:
  --workspace <path>     Default terminal working directory
  --scope <scope>        local, user, or project (default: local)
  --name <name>          MCP server name (default: persistent-terminal)
  --max-sessions <n>     Maximum concurrent terminal sessions (default: 12)
  --claude <path>        Explicit Claude Code executable
  --force                Replace an existing MCP server with the same name
  --dry-run              Print the MCP configuration without changing anything
  --help, -h             Show this help
`;
}

function findOnPath(command) {
  const result = spawnSync(process.platform === "win32" ? "where.exe" : "which", [command], {
    encoding: "utf8",
    windowsHide: true,
  });
  if (result.status !== 0) return undefined;
  return result.stdout.split(/\r?\n/).map((line) => line.trim()).find(Boolean);
}

function findBundledClaude() {
  if (process.platform !== "win32") return undefined;
  const localAppData = process.env.LOCALAPPDATA;
  if (!localAppData) return undefined;
  const root = join(localAppData, "Claude-3p", "claude-code");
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

function resolveClaude(explicit) {
  const candidates = [
    explicit,
    process.env.CLAUDE_CODE_BIN,
    findOnPath("claude"),
    findBundledClaude(),
  ].filter((value) => Boolean(value));

  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  throw new Error("Claude Code executable not found. Pass --claude <path> or set CLAUDE_CODE_BIN.");
}

function runClaude(claude, args) {
  return spawnSync(claude, args, {
    encoding: "utf8",
    windowsHide: true,
    maxBuffer: 4 * 1024 * 1024,
  });
}

let options;
try {
  options = parseArgs(process.argv.slice(2));
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}

if (options.help) {
  process.stdout.write(helpText());
  process.exit(0);
}

if (!existsSync(defaultServerPath)) {
  console.error(`Terminal core is not built: ${defaultServerPath}`);
  console.error("Run: npm --prefix packages/terminal-core run build");
  process.exit(1);
}

const workspace = resolve(options.workspace);
const config = {
  command: process.execPath,
  args: [
    defaultServerPath,
    "--workspace",
    workspace,
    "--max-sessions",
    String(options.maxSessions),
  ],
  env: {},
};

if (options.dryRun) {
  process.stdout.write(`${JSON.stringify({ mcpServers: { [options.name]: config } }, null, 2)}\n`);
  process.exit(0);
}

try {
  const claude = resolveClaude(options.claude);
  const existing = runClaude(claude, ["mcp", "get", options.name]);
  if (existing.status === 0 && !options.force) {
    throw new Error(`MCP server '${options.name}' already exists. Re-run with --force to replace it.`);
  }

  const added = runClaude(claude, [
    "mcp",
    "add-json",
    "--scope",
    options.scope,
    options.name,
    JSON.stringify(config),
  ]);
  if (added.status !== 0) {
    throw new Error(added.stderr || added.stdout || `Claude Code exited with ${added.status}.`);
  }

  process.stdout.write(`Registered MCP server '${options.name}' in Claude Code (${options.scope}).\n`);
  process.stdout.write(`Workspace: ${workspace}\n`);
  process.stdout.write(`Server: ${defaultServerPath}\n`);
  process.stdout.write(`Claude: ${claude}\n`);
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}
