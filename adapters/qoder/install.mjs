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
    qoder: undefined,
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
    else if (arg === "--qoder") options.qoder = argv[++index];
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
  return `Qoder adapter for @super-terminal/terminal-core

Usage:
  node scripts/setup-qoder.mjs [options]

Options:
  --workspace <path>     Terminal default working directory
  --scope <scope>        local, user, or project (default: local)
  --name <name>          MCP server name (default: persistent-terminal)
  --max-sessions <n>     Maximum concurrent sessions (default: 12)
  --qoder <path>         Explicit qodercli worker runtime path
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

function findBundledQoder() {
  const roots = [
    "D:\\APPplus\\Qoder",
    "D:\\APPplus\\Qoder CN",
    join(process.env.LOCALAPPDATA || "", "Qoder"),
    join(process.env.LOCALAPPDATA || "", "Qoder CN"),
  ].filter(Boolean);
  for (const root of roots) {
    if (!existsSync(root)) continue;
    const versionsRoot = join(root, ".qoder-versions");
    if (existsSync(versionsRoot)) {
      for (const version of readdirSync(versionsRoot, { withFileTypes: true })) {
        if (!version.isDirectory()) continue;
        const candidate = join(
          versionsRoot,
          version.name,
          "resources",
          "app.asar.unpacked",
          "node_modules",
          "@qoder-ai",
          "qoder-agent-sdk",
          "dist",
          "_worker",
          "qoder-worker-runtime.obf.mjs",
        );
        if (existsSync(candidate)) return candidate;
      }
    }
    const candidate = join(
      root,
      "resources",
      "app.asar.unpacked",
      "node_modules",
      "@qoder-ai",
      "qoder-agent-sdk",
      "dist",
      "_worker",
      "qoder-worker-runtime.obf.mjs",
    );
    if (existsSync(candidate)) return candidate;
  }
  return undefined;
}

function resolveQoder(explicit) {
  for (const candidate of [explicit, process.env.QODER_BIN, process.env.QODERCLI_PATH, findBundledQoder(), findOnPath("qodercli")]) {
    if (candidate && existsSync(candidate)) return candidate;
  }
  throw new Error("Qoder CLI runtime not found. Pass --qoder <path> or set QODER_BIN.");
}

function runQoder(runtime, args) {
  return spawnSync(process.execPath, [runtime, ...args], {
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
  const runtime = resolveQoder(options.qoder);
  const existing = runQoder(runtime, ["mcp", "get", options.name]);
  const exists = existing.status === 0 && !/not found/i.test(existing.stdout || "");
  if (exists && !options.force) {
    throw new Error(`MCP server '${options.name}' already exists. Re-run with --force to replace it.`);
  }
  const added = runQoder(runtime, [
    "mcp",
    "add-json",
    "--scope",
    options.scope,
    options.name,
    JSON.stringify(config),
  ]);
  if (added.status !== 0) {
    throw new Error(added.stderr || added.stdout || `Qoder CLI exited with ${added.status}.`);
  }
  process.stdout.write(`Registered MCP server '${options.name}' in Qoder (${options.scope}).\n`);
  process.stdout.write(`Workspace: ${workspace}\n`);
  process.stdout.write(`Server: ${defaultServerPath}\n`);
  process.stdout.write(`Qoder runtime: ${runtime}\n`);
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}
