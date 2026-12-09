import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";

const sourceRoot = fileURLToPath(new URL("..", import.meta.url));
const stageRoot = resolve(sourceRoot, "../../plugins/zcode-persistent-terminal");
const serverPath = resolve(stageRoot, "runtime/server.mjs");
const pluginManifest = JSON.parse(readFileSync(resolve(stageRoot, ".zcode-plugin/plugin.json"), "utf8"));
const panelUri = `ui://zcode-persistent-terminal/panel-${pluginManifest.version}.html`;
const stateUri = "ui://zcode-persistent-terminal/state.json";

const env = Object.fromEntries(
  Object.entries(process.env).filter((entry) => typeof entry[1] === "string"),
);
const transport = new StdioClientTransport({
  command: process.execPath,
  args: [serverPath],
  cwd: sourceRoot,
  env: {
    ...env,
    ZCODE_WORKSPACE_ROOT: sourceRoot,
    ZCODE_TERMINAL_MAX_OUTPUT_BYTES: "1048576",
    ZCODE_TERMINAL_MAX_SESSIONS: "12",
  },
  stderr: "pipe",
});

let stderr = "";
transport.stderr?.on("data", (chunk) => {
  stderr += chunk.toString();
});

const client = new Client({ name: "zcode-terminal-smoke", version: "0.1.0" });
const deadline = setTimeout(() => {
  console.error("MCP smoke test timed out.");
  if (stderr) console.error(stderr);
  process.exit(1);
}, 90_000);
deadline.unref();

function textOf(result) {
  for (const item of result.content || []) {
    if (item.type === "text") return item.text;
  }
  return "";
}

try {
  await client.connect(transport);

  const { tools } = await client.listTools();
  const names = tools.map((tool) => tool.name);
  for (const required of [
    "terminal_open_panel",
    "terminal_create_session",
    "terminal_list_sessions",
    "terminal_activate_session",
    "terminal_write",
    "terminal_run",
    "terminal_read",
    "terminal_resize",
    "terminal_close_session",
  ]) {
    assert.ok(names.includes(required), `Missing tool: ${required}`);
  }

  const openPanel = tools.find((tool) => tool.name === "terminal_open_panel");
  assert.equal(openPanel?._meta?.ui?.resourceUri, panelUri);
  assert.equal(openPanel?._meta?.ui?.surface, "terminal");
  assert.deepEqual(openPanel?._meta?.ui?.visibility, ["model", "app"]);
  assert.equal(openPanel?._meta?.["openai/ui"]?.preferredModelDisplayMode, "fullscreen");
  const readTool = tools.find((tool) => tool.name === "terminal_read");
  const runTool = tools.find((tool) => tool.name === "terminal_run");
  const writeTool = tools.find((tool) => tool.name === "terminal_write");
  assert.equal(readTool?.annotations?.readOnlyHint, true);
  assert.equal(readTool?.annotations?.openWorldHint, false);
  assert.equal(runTool?.annotations?.openWorldHint, true);
  assert.equal(writeTool?.annotations?.openWorldHint, true);

  const emptyRead = await client.callTool({ name: "terminal_read", arguments: {} });
  assert.equal(emptyRead.isError, true);
  assert.equal(emptyRead.structuredContent?.error?.code, "session_not_found");

  const panel = await client.readResource({ uri: panelUri });
  const panelText = panel.contents[0]?.text || "";
  assert.match(panelText, /<!doctype html>/i);
  assert.match(panelText, /持久终端/);
  assert.match(panelText, /session-tabs/);
  assert.match(panelText, /PERSISTENT TERMINAL/);
  assert.match(panelText, /id="confirm-overlay"/);
  assert.match(panelText, /id="confirm-cancel"/);
  assert.match(panelText, /id="confirm-accept"/);
  assert.match(panelText, /id="search-bar"/);
  assert.match(panelText, /id="search-input"/);
  assert.match(panelText, /id="copy-terminal"/);
  assert.match(panelText, /id="status-progress"/);
  assert.match(panelText, /id="status-display"/);
  assert.ok(!panelText.includes("window.confirm"));
  assert.ok(!panelText.includes("session-select"));
  assert.ok(Buffer.byteLength(panelText, "utf8") < 4 * 1024 * 1024);

  const state = await client.readResource({ uri: stateUri });
  assert.equal(JSON.parse(state.contents[0]?.text || "{}").sessions.length, 0);

  const opened = await client.callTool({ name: "terminal_open_panel", arguments: {} });
  assert.ok(!opened.isError, textOf(opened));
  const snapshot = opened.structuredContent;
  assert.equal(snapshot.sessions.length, 1);
  const sessionId = snapshot.activeSessionId;
  assert.ok(sessionId);

  const command = process.platform === "win32"
    ? "Write-Output 'ZCODE_MCP_TERMINAL_OK'"
    : "printf 'ZCODE_MCP_TERMINAL_OK\\n'";
  const run = await client.callTool({
    name: "terminal_run",
    arguments: { sessionId, command, timeoutMs: 15_000, quietMs: 250 },
  });
  assert.ok(!run.isError, textOf(run));
  assert.match(textOf(run), /ZCODE_MCP_TERMINAL_OK/);
  assert.equal(run.structuredContent?.completion, "quiet");
  assert.equal(run.structuredContent?.timedOut, false);
  assert.equal(run.structuredContent?.exitCodeKnown, true);
  assert.equal(run.structuredContent?.exitCode, 0);
  assert.ok(run.structuredContent?.commandId);

  const listed = await client.callTool({ name: "terminal_list_sessions", arguments: {} });
  assert.ok(!listed.isError, textOf(listed));
  assert.equal(listed.structuredContent.sessions.length, 1);
  assert.equal(listed.structuredContent.activeSessionId, sessionId);

  const created = [];
  for (const name of ["server", "logs", "worker"]) {
    const result = await client.callTool({ name: "terminal_create_session", arguments: { name } });
    assert.ok(!result.isError, textOf(result));
    created.push(result.structuredContent.session.id);
  }
  const multi = await client.callTool({ name: "terminal_list_sessions", arguments: {} });
  assert.ok(!multi.isError, textOf(multi));
  assert.equal(multi.structuredContent.sessions.length, 4);
  assert.equal(multi.structuredContent.activeSessionId, created[2]);
  assert.deepEqual(multi.structuredContent.sessions.map((session) => session.name), ["terminal-1", "server", "logs", "worker"]);

  for (const id of [sessionId, ...created]) {
    const closed = await client.callTool({ name: "terminal_close_session", arguments: { sessionId: id } });
    assert.ok(!closed.isError, textOf(closed));
  }
  const empty = await client.callTool({ name: "terminal_list_sessions", arguments: {} });
  assert.equal(empty.structuredContent.sessions.length, 0);

  console.log("MCP smoke test passed: tools, tabbed UI resource, PTY command, multi-session state, and cleanup.");
} catch (error) {
  console.error(error);
  if (stderr) console.error(stderr);
  process.exitCode = 1;
} finally {
  await client.close().catch(() => undefined);
  clearTimeout(deadline);
  process.exit(process.exitCode || 0);
}
