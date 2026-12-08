import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const adapterRoot = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(adapterRoot, "../..");
const defaultServerPath = join(repoRoot, "packages", "terminal-core", "dist", "server.mjs");
const markerStart = "# >>> super-terminal persistent-terminal >>>";
const markerEnd = "# <<< super-terminal persistent-terminal <<<";

function parseArgs(argv) {
  const options = {
    workspace: process.cwd(),
    profile: "headless",
    serverName: "persistent-terminal",
    maxSessions: 12,
    dsh: undefined,
    skipInstall: false,
    dryRun: false,
    help: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--workspace") options.workspace = argv[++index];
    else if (arg === "--profile") options.profile = argv[++index];
    else if (arg === "--server-name") options.serverName = argv[++index];
    else if (arg === "--max-sessions") options.maxSessions = Number(argv[++index]);
    else if (arg === "--dsh") options.dsh = argv[++index];
    else if (arg === "--skip-install") options.skipInstall = true;
    else if (arg === "--dry-run") options.dryRun = true;
    else if (arg === "--help" || arg === "-h") options.help = true;
    else throw new Error(`Unknown argument: ${arg}`);
  }
  if (!/^[A-Za-z0-9_-]{1,32}$/.test(options.serverName)) {
    throw new Error("--server-name must match [A-Za-z0-9_-]{1,32}.");
  }
  if (!Number.isInteger(options.maxSessions) || options.maxSessions < 1 || options.maxSessions > 64) {
    throw new Error("--max-sessions must be an integer between 1 and 64.");
  }
  return options;
}

function helpText() {
  return `DeepSeek Harness adapter for @super-terminal/terminal-core

Usage:
  node scripts/setup-deep-harness.mjs [options]

Options:
  --workspace <path>      Terminal default working directory
  --profile <name>        DSH profile (default: headless)
  --server-name <name>    MCP namespace (default: persistent-terminal)
  --max-sessions <n>      Maximum concurrent sessions (default: 12)
  --dsh <path>            Explicit dsh launcher
  --skip-install          Do not run dsh plugin add
  --dry-run               Print the Cordis patch without changing files
  --help, -h              Show this help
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

function findBundledDsh() {
  const candidates = [
    "D:\\APPplus\\dsh\\resources\\runtime\\cli\\bin\\dsh.cmd",
    "C:\\Program Files\\DeepSeek Harness\\resources\\runtime\\cli\\bin\\dsh.cmd",
  ];
  return candidates.find((candidate) => existsSync(candidate));
}

function resolveDsh(explicit) {
  for (const candidate of [explicit, process.env.DSH_BIN, findBundledDsh(), findOnPath("dsh")]) {
    if (candidate && existsSync(candidate)) return candidate;
  }
  throw new Error("DeepSeek Harness launcher not found. Pass --dsh <path> or set DSH_BIN.");
}

function yamlQuote(value) {
  return `'${String(value).replaceAll("'", "''")}'`;
}

function patchBlock(options, workspace) {
  return [
    markerStart,
    "- insert:",
    `    - id: mcp-${options.serverName}`,
    "      name: '@deepseek-ai/dsh-mcp-client'",
    "      config:",
    `        serverName: ${yamlQuote(options.serverName)}`,
    "        transport: stdio",
    `        command: ${yamlQuote(process.execPath)}`,
    "        args:",
    `          - ${yamlQuote(defaultServerPath)}`,
    "          - '--workspace'",
    `          - ${yamlQuote(workspace)}`,
    "          - '--max-sessions'",
    `          - '${options.maxSessions}'`,
    `        cwd: ${yamlQuote(workspace)}`,
    "        toolCallTimeoutMs: 130000",
    "        failOnStartupError: true",
    markerEnd,
  ].join("\n");
}

function replaceBlock(content, block) {
  const start = content.indexOf(markerStart);
  const end = content.indexOf(markerEnd);
  if (start >= 0 && end >= 0) {
    return content.slice(0, start) + block + content.slice(end + markerEnd.length);
  }
  return `${content.trimEnd()}\n\n${block}\n`;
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
const dshHome = process.env.DSH_HOME || join(homedir(), ".dsh");
const profileRoot = join(dshHome, "profiles", options.profile);
const patchPath = join(profileRoot, "cordis.patch.yml");
const block = patchBlock(options, workspace);

if (options.dryRun) {
  process.stdout.write(`${block}\n`);
  process.exit(0);
}

try {
  const dsh = resolveDsh(options.dsh);
  if (!existsSync(profileRoot)) {
    throw new Error(`DSH profile not found: ${profileRoot}`);
  }
  if (!options.skipInstall) {
    const installed = spawnSync(dsh, [
      "plugin",
      "--profile",
      options.profile,
      "add",
      "@deepseek-ai/dsh-mcp-client@0.2.2-rc.5",
    ], {
      encoding: "utf8",
      windowsHide: true,
      maxBuffer: 8 * 1024 * 1024,
    });
    if (installed.status !== 0) {
      throw new Error(installed.stderr || installed.stdout || `dsh plugin add failed with ${installed.status}.`);
    }
  }

  const current = existsSync(patchPath) ? readFileSync(patchPath, "utf8") : "";
  const next = replaceBlock(current, block);
  const tempPath = `${patchPath}.super-terminal.tmp`;
  writeFileSync(tempPath, next, "utf8");
  renameSync(tempPath, patchPath);

  process.stdout.write(`Registered MCP server '${options.serverName}' in DSH profile '${options.profile}'.\n`);
  process.stdout.write(`Patch: ${patchPath}\n`);
  process.stdout.write(`Workspace: ${workspace}\n`);
  process.stdout.write(`Server: ${defaultServerPath}\n`);
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}
