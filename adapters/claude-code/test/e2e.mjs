import { spawn, spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const adapterRoot = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(adapterRoot, "../../..");
const serverPath = join(repoRoot, "packages", "terminal-core", "dist", "server.mjs");
const workspace = process.env.CLAUDE_E2E_WORKSPACE || repoRoot;
const model = process.env.CLAUDE_E2E_MODEL;
const windowsPwsh = join(process.env.ProgramFiles || "C:\\Program Files", "PowerShell", "7", "pwsh.exe");
const shell = process.platform === "win32"
  ? (existsSync(windowsPwsh) ? windowsPwsh : "pwsh")
  : "/bin/bash";
const markers = ["ALPHA_OK", "BETA_OK", "GAMMA_OK"];
const commandFor = (marker) => process.platform === "win32"
  ? `Write-Output ${marker}`
  : `printf '%s\\n' '${marker}'`;

function skip(reason, message) {
  console.log(`CLAUDE_E2E_SKIP: ${reason}`);
  console.log(message);
  process.exitCode = 0;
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
  return undefined;
}

function copyClaudeAuth(sourceRoot, targetRoot) {
  if (!existsSync(sourceRoot)) return;
  mkdirSync(targetRoot, { recursive: true });
  const credentials = join(sourceRoot, ".credentials.json");
  if (existsSync(credentials)) cpSync(credentials, join(targetRoot, ".credentials.json"));
}

function readLoginStatus(claude, configDir) {
  const result = spawnSync(claude, ["auth", "status", "--json"], {
    env: { ...process.env, CLAUDE_CONFIG_DIR: configDir },
    encoding: "utf8",
    windowsHide: true,
    timeout: 15_000,
    maxBuffer: 1024 * 1024,
  });
  if (result.error) return undefined;
  try {
    return JSON.parse(result.stdout);
  } catch {
    return undefined;
  }
}

function hasEnvironmentCredential() {
  return [
    "ANTHROPIC_API_KEY",
    "ANTHROPIC_AUTH_TOKEN",
    "CLAUDE_CODE_OAUTH_TOKEN",
    "AWS_ACCESS_KEY_ID",
    "AWS_PROFILE",
    "GOOGLE_APPLICATION_CREDENTIALS",
    "AZURE_OPENAI_API_KEY",
  ].some((name) => Boolean(process.env[name]?.trim()));
}

function isAuthFailure(output) {
  return /not logged in|no_credential|login required|unauthorized|invalid api key|authentication failed/i.test(output);
}

function runClaude(claude, args, env) {
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(claude, args, {
      cwd: repoRoot,
      env,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let settled = false;

    const finish = (error, code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      if (error) rejectRun(error);
      else resolveRun({ code, stdout, stderr });
    };

    const timeout = setTimeout(() => {
      child.kill();
      finish(new Error("Claude Code E2E timed out."));
    }, 180_000);

    child.stdout.on("data", (chunk) => { stdout += chunk.toString(); });
    child.stderr.on("data", (chunk) => { stderr += chunk.toString(); });
    child.on("error", (error) => finish(error));
    child.on("close", (code) => finish(undefined, code));
  });
}

function parseEvents(stdout) {
  return stdout.split(/\r?\n/).filter(Boolean).map((line) => {
    try {
      return JSON.parse(line);
    } catch {
      return null;
    }
  }).filter(Boolean);
}

function validateAgentOutput(events) {
  const toolUses = [];
  for (const event of events) {
    if (event.type !== "assistant" || !Array.isArray(event.message?.content)) continue;
    for (const item of event.message.content) {
      if (item.type === "tool_use") toolUses.push(item);
    }
  }

  const toolNames = new Set(toolUses.map((item) => item.name));
  for (const name of [
    "mcp__persistent-terminal__terminal_create_session",
    "mcp__persistent-terminal__terminal_run",
    "mcp__persistent-terminal__terminal_read",
    "mcp__persistent-terminal__terminal_close_session",
  ]) {
    if (!toolNames.has(name)) throw new Error(`Claude Code did not call required tool: ${name}`);
  }

  const createdNames = toolUses
    .filter((item) => item.name === "mcp__persistent-terminal__terminal_create_session")
    .map((item) => item.input?.name);
  for (const name of ["alpha", "beta", "gamma"]) {
    if (!createdNames.includes(name)) throw new Error(`Claude Code did not create required session: ${name}`);
  }

  const runCommands = toolUses
    .filter((item) => item.name === "mcp__persistent-terminal__terminal_run")
    .map((item) => item.input?.command || "");
  for (const marker of markers) {
    if (!runCommands.some((command) => command.includes(marker))) {
      throw new Error(`Claude Code did not run required command for ${marker} with ${shell}.`);
    }
  }

  const finalEvent = [...events].reverse().find((event) => event.type === "result");
  const finalText = finalEvent?.result || "";
  if (!finalText.includes("CLAUDE_E2E_OK ALPHA_OK BETA_OK GAMMA_OK")) {
    throw new Error(`Unexpected Claude Code final result: ${finalText}`);
  }
  return finalText;
}

async function main() {
  if (!existsSync(serverPath)) throw new Error(`Terminal core is not built: ${serverPath}`);

  const claude = resolveClaude();
  if (!claude) {
    skip("runtime_not_found", "Claude Code executable not found. Set CLAUDE_CODE_BIN, then rerun.");
    return;
  }

  const tempRoot = mkdtempSync(join(tmpdir(), "terminal-claude-e2e-"));
  try {
    const configDir = join(tempRoot, "config");
    const sourceConfigDir = process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude");
    copyClaudeAuth(sourceConfigDir, configDir);

    const status = readLoginStatus(claude, configDir);
    if (status?.loggedIn === false && !hasEnvironmentCredential()) {
      skip("no_credential", "Claude Code is not logged in. Run /login in Claude Code, then rerun this E2E test.");
      return;
    }

    const configPath = join(tempRoot, "mcp.json");
    writeFileSync(configPath, JSON.stringify({
      mcpServers: {
        "persistent-terminal": {
          command: process.execPath,
          args: [serverPath, "--workspace", workspace, "--shell", shell, "--max-sessions", "12"],
          env: {},
        },
      },
    }, null, 2));

    const prompt = [
      "Use the persistent-terminal MCP server for this task.",
      "Create three terminal sessions named alpha, beta, and gamma.",
      `In parallel, run these exact commands in the matching sessions: alpha: ${commandFor("ALPHA_OK")}; beta: ${commandFor("BETA_OK")}; gamma: ${commandFor("GAMMA_OK")}.`,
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

    const result = await runClaude(claude, args, { ...process.env, CLAUDE_CONFIG_DIR: configDir });
    const combined = `${result.stdout}\n${result.stderr}`;
    if (isAuthFailure(combined)) {
      skip("no_credential", "Claude Code credentials are unavailable. Run /login in Claude Code, then rerun this E2E test.");
      return;
    }
    if (result.code !== 0) {
      throw new Error(`Claude Code exited with ${result.code} before a valid final event.\n${result.stderr || result.stdout}`);
    }

    const finalText = validateAgentOutput(parseEvents(result.stdout));
    console.log(`Claude Code E2E passed: real agent created, ran, read, and closed three parallel terminal sessions (shell: ${shell}).`);
    console.log(finalText);
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
