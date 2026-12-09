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
const workspace = process.env.QODER_E2E_WORKSPACE || repoRoot;
const windowsPwsh = join(process.env.ProgramFiles || "C:\\Program Files", "PowerShell", "7", "pwsh.exe");
const shell = process.platform === "win32"
  ? (existsSync(windowsPwsh) ? windowsPwsh : "pwsh")
  : "/bin/bash";
const markers = ["ALPHA_OK", "BETA_OK", "GAMMA_OK"];
const commandFor = (marker) => process.platform === "win32"
  ? `Write-Output ${marker}`
  : `printf '%s\\n' '${marker}'`;

function skip(reason, message) {
  console.log(`QODER_E2E_SKIP: ${reason}`);
  console.log(message);
  process.exitCode = 0;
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

function resolveQoder() {
  for (const candidate of [process.env.QODER_BIN, process.env.QODERCLI_PATH, findBundledQoder()]) {
    if (candidate && existsSync(candidate)) return candidate;
  }
  return undefined;
}

function copyQoderAuth(sourceRoot, targetRoot) {
  if (!existsSync(sourceRoot)) return;
  mkdirSync(targetRoot, { recursive: true });
  for (const name of [".auth", ".keychain-salt"]) {
    const source = join(sourceRoot, name);
    if (existsSync(source)) cpSync(source, join(targetRoot, name), { recursive: true });
  }
}

function readLoginStatus(runtime, configDir) {
  const result = spawnSync(process.execPath, [runtime, "--config-dir", configDir, "status", "-o", "json"], {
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

function isAuthFailure(output) {
  return /not logged in|no_credential|login required|unauthorized|invalid api key|authentication failed/i.test(output);
}

function runQoder(runtime, args, env) {
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(process.execPath, [runtime, ...args], {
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
      finish(new Error("Qoder E2E timed out."));
    }, 240_000);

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
    if (Array.isArray(event.message?.content)) {
      for (const item of event.message.content) {
        if (item.type === "tool_use") toolUses.push(item);
      }
    }
    if (event.type === "tool_use") toolUses.push(event);
  }

  const toolNames = new Set(toolUses.map((item) => item.name));
  for (const name of [
    "mcp__persistent-terminal__terminal_create_session",
    "mcp__persistent-terminal__terminal_run",
    "mcp__persistent-terminal__terminal_read",
    "mcp__persistent-terminal__terminal_close_session",
  ]) {
    if (!toolNames.has(name)) throw new Error(`Qoder did not call required tool: ${name}`);
  }

  const createdNames = toolUses
    .filter((item) => item.name === "mcp__persistent-terminal__terminal_create_session")
    .map((item) => item.input?.name);
  for (const name of ["alpha", "beta", "gamma"]) {
    if (!createdNames.includes(name)) throw new Error(`Qoder did not create required session: ${name}`);
  }

  const runCommands = toolUses
    .filter((item) => item.name === "mcp__persistent-terminal__terminal_run")
    .map((item) => item.input?.command || "");
  for (const marker of markers) {
    if (!runCommands.some((command) => command.includes(marker))) {
      throw new Error(`Qoder did not run required command for ${marker} with ${shell}.`);
    }
  }

  const finalEvent = [...events].reverse().find((event) => event.type === "result" || event.type === "final");
  const finalText = finalEvent?.result || finalEvent?.text || "";
  if (!finalText.includes("QODER_E2E_OK ALPHA_OK BETA_OK GAMMA_OK")) {
    throw new Error(`Unexpected Qoder final result: ${finalText}`);
  }
  return finalText;
}

async function main() {
  if (!existsSync(serverPath)) throw new Error(`Terminal core is not built: ${serverPath}`);

  const runtime = resolveQoder();
  if (!runtime) {
    skip("runtime_not_found", "Qoder CLI runtime not found. Set QODER_BIN or QODERCLI_PATH, then rerun.");
    return;
  }

  const tempRoot = mkdtempSync(join(tmpdir(), "terminal-qoder-e2e-"));
  try {
    const configDir = join(tempRoot, "config");
    const sourceConfigDir = process.env.QODER_CONFIG_DIR || join(homedir(), ".qoder");
    copyQoderAuth(sourceConfigDir, configDir);

    const status = readLoginStatus(runtime, configDir);
    if (status?.logged_in === false) {
      skip("no_credential", "Qoder is not logged in. Run /login in Qoder, then rerun this E2E test.");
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
      "Use the persistent-terminal MCP server.",
      "Create three sessions named alpha, beta, and gamma.",
      `In parallel, run these exact commands in the matching sessions: alpha: ${commandFor("ALPHA_OK")}; beta: ${commandFor("BETA_OK")}; gamma: ${commandFor("GAMMA_OK")}.`,
      "Read all three sessions and verify output isolation.",
      "Close all sessions.",
      "Finish with exactly: QODER_E2E_OK ALPHA_OK BETA_OK GAMMA_OK",
    ].join("\n");

    const args = [
      "--config-dir",
      configDir,
      "-p",
      prompt,
      "--output-format",
      "stream-json",
      "--mcp-config",
      configPath,
      "--strict-mcp-config",
      "--permission-mode",
      "bypass_permissions",
      "--no-session-persistence",
    ];
    if (process.env.QODER_E2E_MODEL) args.push("--model", process.env.QODER_E2E_MODEL);

    const result = await runQoder(runtime, args, { ...process.env, QODER_CONFIG_DIR: configDir });
    const combined = `${result.stdout}\n${result.stderr}`;
    if (isAuthFailure(combined)) {
      skip("no_credential", "Qoder credentials are unavailable. Run /login in Qoder, then rerun this E2E test.");
      return;
    }
    if (result.code !== 0) {
      throw new Error(`Qoder exited with ${result.code} before a valid final event.\n${result.stderr || result.stdout}`);
    }

    const finalText = validateAgentOutput(parseEvents(result.stdout));
    console.log(`Qoder E2E passed: real agent created, ran, read, and closed three parallel terminal sessions (shell: ${shell}).`);
    console.log(finalText);
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
