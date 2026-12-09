import assert from "node:assert/strict";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";

const packageRoot = fileURLToPath(new URL("..", import.meta.url));
const serverPath = resolve(packageRoot, "dist/server.mjs");
const env = Object.fromEntries(
  Object.entries(process.env).filter((entry) => typeof entry[1] === "string"),
);
const transport = new StdioClientTransport({
  command: process.execPath,
  args: [serverPath, "--workspace", packageRoot, "--max-sessions", "8"],
  cwd: packageRoot,
  env,
  stderr: "pipe",
});

let stderr = "";
transport.stderr?.on("data", (chunk) => {
  stderr += chunk.toString();
});

const client = new Client({ name: "terminal-core-smoke", version: "0.1.0" });
const deadline = setTimeout(() => {
  console.error("Terminal core MCP smoke test timed out.");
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
  assert.ok(!names.includes("terminal_open_panel"));
  assert.ok(tools.every((tool) => !tool._meta?.ui));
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

  const sessionIds = [];
  for (const name of ["alpha", "beta", "gamma"]) {
    const created = await client.callTool({ name: "terminal_create_session", arguments: { name } });
    assert.ok(!created.isError, textOf(created));
    sessionIds.push(created.structuredContent.session.id);
  }

  const markers = ["ALPHA_OK", "BETA_OK", "GAMMA_OK"];
  const commands = markers.map((marker) => process.platform === "win32"
    ? `Write-Output '${marker}'`
    : `printf '%s\\n' '${marker}'`);
  const runs = await Promise.all(
    sessionIds.map((sessionId, index) => client.callTool({
      name: "terminal_run",
      arguments: {
        sessionId,
        command: commands[index],
        timeoutMs: 15_000,
        quietMs: 250,
      },
    })),
  );
  runs.forEach((result, index) => {
    assert.ok(!result.isError, textOf(result));
    assert.match(textOf(result), new RegExp(markers[index]));
    assert.equal(result.structuredContent?.completion, "quiet");
    assert.equal(result.structuredContent?.timedOut, false);
    assert.equal(result.structuredContent?.exitCodeKnown, true);
    assert.equal(result.structuredContent?.exitCode, 0);
    assert.ok(result.structuredContent?.commandId);
  });

  const listed = await client.callTool({ name: "terminal_list_sessions", arguments: {} });
  assert.ok(!listed.isError, textOf(listed));
  assert.equal(listed.structuredContent.sessions.length, 3);
  assert.equal(listed.structuredContent.activeSessionId, sessionIds[2]);

  for (let index = 0; index < sessionIds.length; index += 1) {
    const read = await client.callTool({
      name: "terminal_read",
      arguments: { sessionId: sessionIds[index], raw: false },
    });
    assert.ok(!read.isError, textOf(read));
    assert.match(read.structuredContent.output, new RegExp(markers[index]));
    for (let other = 0; other < markers.length; other += 1) {
      if (other !== index) {
        assert.doesNotMatch(read.structuredContent.output, new RegExp(markers[other]));
        assert.ok(!read.structuredContent.output.includes(commands[other]));
      }
    }
  }

  for (const sessionId of sessionIds) {
    const closed = await client.callTool({ name: "terminal_close_session", arguments: { sessionId } });
    assert.ok(!closed.isError, textOf(closed));
  }
  const empty = await client.callTool({ name: "terminal_list_sessions", arguments: {} });
  assert.equal(empty.structuredContent.sessions.length, 0);

  console.log("Terminal core MCP smoke test passed: portable tools, parallel sessions, isolated output, cleanup.");
} catch (error) {
  console.error(error);
  if (stderr) console.error(stderr);
  process.exitCode = 1;
} finally {
  await client.close().catch(() => undefined);
  clearTimeout(deadline);
  process.exit(process.exitCode || 0);
}
