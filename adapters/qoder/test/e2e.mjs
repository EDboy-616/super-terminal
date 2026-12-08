import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const adapterRoot = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(adapterRoot, "../../..");
const serverPath = join(repoRoot, "packages", "terminal-core", "dist", "server.mjs");
const workspace = process.env.QODER_E2E_WORKSPACE || repoRoot;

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
        const candidate = join(versionsRoot, version.name, "resources", "app.asar.unpacked", "node_modules", "@qoder-ai", "qoder-agent-sdk", "dist", "_worker", "qoder-worker-runtime.obf.mjs");
        if (existsSync(candidate)) return candidate;
      }
    }
  }
  return undefined;
}

function resolveQoder() {
  for (const candidate of [process.env.QODER_BIN, process.env.QODERCLI_PATH, findBundledQoder()]) {
    if (candidate && existsSync(candidate)) return candidate;
  }
  throw new Error("Qoder CLI runtime not found. Set QODER_BIN.");
}

if (!existsSync(serverPath)) throw new Error(`Terminal core is not built: ${serverPath}`);

const runtime = resolveQoder();
const tempRoot = mkdtempSync(join(tmpdir(), "terminal-qoder-e2e-"));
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
  "Use the persistent-terminal MCP server.",
  "Create three sessions named alpha, beta, and gamma.",
  "In parallel, run commands printing ALPHA_OK, BETA_OK, and GAMMA_OK.",
  "Read all three sessions and verify output isolation.",
  "Close all sessions.",
  "Finish with exactly: QODER_E2E_OK ALPHA_OK BETA_OK GAMMA_OK",
].join("\n");

const args = [
  runtime,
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

const child = spawn(process.execPath, args, {
  cwd: repoRoot,
  windowsHide: true,
  stdio: ["ignore", "pipe", "pipe"],
});

let stdout = "";
let stderr = "";
let settled = false;

function finish(error) {
  if (settled) return;
  settled = true;
  clearTimeout(timeout);
  child.kill();
  rmSync(tempRoot, { recursive: true, force: true });

  const combined = `${stdout}\n${stderr}`;
  if (combined.includes("Not logged in") || combined.includes("no_credential")) {
    console.error("Qoder is not logged in. Run /login in Qoder, then rerun this E2E test.");
    process.exitCode = 2;
    return;
  }
  if (error) {
    console.error(error);
    if (stderr) console.error(stderr);
    process.exitCode = 1;
    return;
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
    if (!toolNames.has(name)) {
      console.error(`Qoder did not call required tool: ${name}`);
      process.exitCode = 1;
      return;
    }
  }

  const finalEvent = [...events].reverse().find((event) => event.type === "result" || event.type === "final");
  const finalText = finalEvent?.result || finalEvent?.text || "";
  if (!finalText.includes("QODER_E2E_OK ALPHA_OK BETA_OK GAMMA_OK")) {
    console.error(`Unexpected Qoder final result: ${finalText}`);
    process.exitCode = 1;
    return;
  }

  console.log("Qoder E2E passed: real agent created, ran, read, and closed three parallel terminal sessions.");
  console.log(finalText);
}

const timeout = setTimeout(() => finish(new Error("Qoder E2E timed out.")), 240_000);
child.stdout.on("data", (chunk) => {
  stdout += chunk.toString();
  if (stdout.includes('"type":"result"') || stdout.includes('"type":"final"')) finish();
});
child.stderr.on("data", (chunk) => { stderr += chunk.toString(); });
child.on("error", (error) => finish(error));
child.on("close", (code) => {
  if (!settled) finish(new Error(`Qoder exited with ${code} before final event.`));
});
