import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const adapterRoot = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(adapterRoot, "../../..");
const profile = process.env.DSH_E2E_PROFILE || "headless";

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
  throw new Error("DeepSeek Harness launcher not found. Set DSH_BIN.");
}

const dsh = resolveDsh();
const isCmdLauncher = dsh.toLowerCase().endsWith(".cmd");
const dshExecutable = isCmdLauncher ? resolve(dirname(dsh), "../../../../DeepSeek Harness.exe") : dsh;
const dshCli = isCmdLauncher
  ? resolve(dirname(dsh), "../../../app.asar/dsh/node_modules/@deepseek-ai/dsh-desktop-host/lib/cli.js")
  : undefined;
const launcherArgs = dshCli ? ["--expose-internals", dshCli] : [];
const prompt = [
  "Use the persistent-terminal MCP server.",
  "Create three sessions named alpha, beta, and gamma.",
  "In parallel, run commands printing ALPHA_OK, BETA_OK, and GAMMA_OK.",
  "Read all three sessions and verify output isolation.",
  "Close all sessions.",
  "Finish with exactly: DSH_E2E_OK ALPHA_OK BETA_OK GAMMA_OK",
].join("\n");

const child = spawn(dshExecutable, [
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
  cwd: repoRoot,
  env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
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

  const toolCalls = events.filter((event) => event.type === "tool_call").map((event) => event.tool);
  const required = [
    "mcp__persistent-terminal__terminal_create_session",
    "mcp__persistent-terminal__terminal_run",
    "mcp__persistent-terminal__terminal_read",
    "mcp__persistent-terminal__terminal_close_session",
  ];
  for (const name of required) {
    if (!toolCalls.includes(name)) {
      console.error(`DeepSeek Harness did not call required tool: ${name}`);
      process.exitCode = 1;
      return;
    }
  }

  const finalEvent = [...events].reverse().find((event) => event.type === "final");
  const finalText = finalEvent?.text || "";
  if (!finalText.includes("DSH_E2E_OK ALPHA_OK BETA_OK GAMMA_OK")) {
    console.error(`Unexpected DeepSeek Harness final result: ${finalText}`);
    process.exitCode = 1;
    return;
  }

  console.log("DeepSeek Harness E2E passed: real agent created, ran, read, and closed three parallel terminal sessions.");
  console.log(finalText);
}

const timeout = setTimeout(() => {
  finish(new Error("DeepSeek Harness E2E timed out."));
}, 240_000);

child.stdout.on("data", (chunk) => {
  stdout += chunk.toString();
  if (stdout.includes('"type":"final"')) finish();
});
child.stderr.on("data", (chunk) => { stderr += chunk.toString(); });
child.on("error", (error) => finish(error));
child.on("close", (code) => {
  if (!settled) finish(new Error(`DeepSeek Harness exited with ${code} before final event.`));
});
