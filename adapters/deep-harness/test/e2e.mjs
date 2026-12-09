import { spawn, spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const adapterRoot = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(adapterRoot, "../../..");
const serverPath = join(repoRoot, "packages", "terminal-core", "dist", "server.mjs");
const workspace = process.env.DSH_E2E_WORKSPACE || repoRoot;
const profile = process.env.DSH_E2E_PROFILE || "headless";
const windowsPwsh = join(process.env.ProgramFiles || "C:\\Program Files", "PowerShell", "7", "pwsh.exe");
const shell = process.platform === "win32"
  ? (existsSync(windowsPwsh) ? windowsPwsh : "pwsh")
  : "/bin/bash";
const markers = ["ALPHA_OK", "BETA_OK", "GAMMA_OK"];
const commandFor = (marker) => process.platform === "win32"
  ? `Write-Output ${marker}`
  : `printf '%s\\n' '${marker}'`;
const markerStart = "# >>> super-terminal persistent-terminal >>>";
const markerEnd = "# <<< super-terminal persistent-terminal <<<";

function skip(reason, message) {
  console.log(`DSH_E2E_SKIP: ${reason}`);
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

function findBundledDsh() {
  const candidates = [
    "D:\\APPplus\\dsh\\resources\\runtime\\cli\\bin\\dsh.cmd",
    "C:\\Program Files\\DeepSeek Harness\\resources\\runtime\\cli\\bin\\dsh.cmd",
  ];
  return candidates.find((candidate) => existsSync(candidate));
}

function resolveDsh() {
  for (const candidate of [process.env.DSH_BIN, findBundledDsh(), findOnPath("dsh")]) {
    if (candidate && existsSync(candidate)) return candidate;
  }
  return undefined;
}

function yamlQuote(value) {
  return `'${String(value).replaceAll("'", "''")}'`;
}

function patchBlock() {
  return [
    markerStart,
    "- insert:",
    "    - id: mcp-persistent-terminal",
    "      name: '@deepseek-ai/dsh-mcp-client'",
    "      config:",
    "        serverName: 'persistent-terminal'",
    "        transport: stdio",
    `        command: ${yamlQuote(process.execPath)}`,
    "        args:",
    `          - ${yamlQuote(serverPath)}`,
    "          - '--workspace'",
    `          - ${yamlQuote(workspace)}`,
    "          - '--shell'",
    `          - ${yamlQuote(shell)}`,
    "          - '--max-sessions'",
    "          - '12'",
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

function prepareIsolatedDshHome(tempRoot, sourceDshHome, sourceProfileRoot) {
  const dshHome = join(tempRoot, "dsh-home");
  const profileRoot = join(dshHome, "profiles", profile);
  mkdirSync(dirname(profileRoot), { recursive: true });
  cpSync(sourceProfileRoot, profileRoot, { recursive: true });

  for (const name of [
    ".credentials.yaml",
    ".env",
    ".trae-auth.cn.json",
    ".trae-auth.deleted.cn.json",
  ]) {
    const source = join(sourceDshHome, name);
    if (existsSync(source)) cpSync(source, join(dshHome, name));
  }

  const patchPath = join(profileRoot, "cordis.patch.yml");
  const current = existsSync(patchPath) ? readFileSync(patchPath, "utf8") : "";
  writeFileSync(patchPath, replaceBlock(current, patchBlock()), "utf8");
  return dshHome;
}

function isAuthFailure(output) {
  return /not logged in|no_credential|login required|unauthorized|invalid api key|authentication failed|(?:api[ _-]?key|credential|token).*(?:missing|required|not set|invalid)|(?:missing|required|not set).*(?:api[ _-]?key|credential|token)/i.test(output);
}

function runDsh(dshExecutable, args, env) {
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(dshExecutable, args, {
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

    const configuredTimeoutMs = Number(process.env.DSH_E2E_TIMEOUT_MS);
    const timeoutMs = Number.isFinite(configuredTimeoutMs) && configuredTimeoutMs > 0
      ? configuredTimeoutMs
      : 240_000;
    const timeout = setTimeout(() => {
      child.kill();
      const output = [stdout, stderr].filter(Boolean).join("\n");
      finish(new Error(`DeepSeek Harness E2E timed out after ${timeoutMs}ms.${output ? `\n${output}` : ""}`));
    }, timeoutMs);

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
  const toolCalls = events.filter((event) => event.type === "tool_call");
  const toolNames = toolCalls.map((event) => event.tool);
  for (const name of [
    "mcp__persistent-terminal__terminal_create_session",
    "mcp__persistent-terminal__terminal_run",
    "mcp__persistent-terminal__terminal_read",
    "mcp__persistent-terminal__terminal_close_session",
  ]) {
    if (!toolNames.includes(name)) {
      throw new Error(`DeepSeek Harness did not call required tool: ${name}`);
    }
  }

  const createdNames = toolCalls
    .filter((event) => event.tool === "mcp__persistent-terminal__terminal_create_session")
    .map((event) => event.input?.name);
  for (const name of ["alpha", "beta", "gamma"]) {
    if (!createdNames.includes(name)) throw new Error(`DeepSeek Harness did not create required session: ${name}`);
  }

  const runCommands = toolCalls
    .filter((event) => event.tool === "mcp__persistent-terminal__terminal_run")
    .map((event) => event.input?.command || "");
  for (const marker of markers) {
    if (!runCommands.some((command) => command.includes(marker))) {
      throw new Error(`DeepSeek Harness did not run required command for ${marker} with ${shell}.`);
    }
  }

  const finalEvent = [...events].reverse().find((event) => event.type === "final");
  const finalText = finalEvent?.text || "";
  if (!finalText.includes("DSH_E2E_OK ALPHA_OK BETA_OK GAMMA_OK")) {
    throw new Error(`Unexpected DeepSeek Harness final result: ${finalText}`);
  }
  return finalText;
}

async function main() {
  if (!existsSync(serverPath)) throw new Error(`Terminal core is not built: ${serverPath}`);

  const dsh = resolveDsh();
  if (!dsh) {
    skip("runtime_not_found", "DeepSeek Harness launcher not found. Set DSH_BIN, then rerun.");
    return;
  }

  const sourceDshHome = process.env.DSH_HOME || join(homedir(), ".dsh");
  const sourceProfileRoot = join(sourceDshHome, "profiles", profile);
  if (!existsSync(sourceProfileRoot)) {
    skip(
      "profile_not_found",
      `DeepSeek Harness profile '${profile}' was not found under ${sourceDshHome}. Run the adapter setup or set DSH_E2E_PROFILE.`,
    );
    return;
  }

  const tempRoot = mkdtempSync(join(tmpdir(), "terminal-dsh-e2e-"));
  try {
    const dshHome = prepareIsolatedDshHome(tempRoot, sourceDshHome, sourceProfileRoot);
    const isCmdLauncher = dsh.toLowerCase().endsWith(".cmd");
    const dshExecutable = isCmdLauncher ? resolve(dirname(dsh), "../../../../DeepSeek Harness.exe") : dsh;
    const dshCli = isCmdLauncher
      ? resolve(dirname(dsh), "../../../app.asar/dsh/node_modules/@deepseek-ai/dsh-desktop-host/lib/cli.js")
      : undefined;
    const launcherArgs = dshCli ? ["--expose-internals", dshCli] : [];

    const prompt = [
      "Use the persistent-terminal MCP server.",
      "Create three sessions named alpha, beta, and gamma.",
      `In parallel, run these exact commands in the matching sessions: alpha: ${commandFor("ALPHA_OK")}; beta: ${commandFor("BETA_OK")}; gamma: ${commandFor("GAMMA_OK")}.`,
      "Read all three sessions and verify output isolation.",
      "Close all sessions.",
      "Finish with exactly: DSH_E2E_OK ALPHA_OK BETA_OK GAMMA_OK",
    ].join("\n");

    const result = await runDsh(dshExecutable, [
      ...launcherArgs,
      "--profile",
      profile,
      "--json",
      "--permission-mode",
      "danger-full-access",
      "--approval-policy",
      "never",
      prompt,
    ], {
      ...process.env,
      DSH_HOME: dshHome,
      ELECTRON_RUN_AS_NODE: "1",
    });

    const combined = `${result.stdout}\n${result.stderr}`;
    if (isAuthFailure(combined)) {
      skip("no_credential", "DeepSeek Harness credentials are unavailable. Configure the profile credentials, then rerun this E2E test.");
      return;
    }
    if (result.code !== 0) {
      throw new Error(`DeepSeek Harness exited with ${result.code} before a valid final event.\n${result.stderr || result.stdout}`);
    }

    const finalText = validateAgentOutput(parseEvents(result.stdout));
    console.log(`DeepSeek Harness E2E passed: real agent created, ran, read, and closed three parallel terminal sessions (shell: ${shell}).`);
    console.log(finalText);
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
