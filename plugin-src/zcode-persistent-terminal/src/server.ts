import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/server";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { z } from "zod";
import { TerminalError, TerminalStore, type ReadSessionResult, type RunSessionResult, type TerminalSnapshot } from "./terminal-store.ts";

const PLUGIN_VERSION = "0.5.0-beta.1";
const SURFACE_ID = "terminal";
const PANEL_URI = `ui://zcode-persistent-terminal/panel-${PLUGIN_VERSION}.html`;
const STATE_URI = "ui://zcode-persistent-terminal/state.json";
const HTML_MIME = "text/html;profile=mcp-app";
const JSON_MIME = "application/json";
const BOTH = ["model", "app"] as const;

function envInteger(name: string, fallback: number, min: number, max: number): number {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${name} must be an integer between ${min} and ${max}.`);
  }
  return value;
}

const workspaceRoot = process.env.ZCODE_WORKSPACE_ROOT?.trim() || process.cwd();
const store = new TerminalStore({
  cwd: workspaceRoot,
  shell: process.env.ZCODE_TERMINAL_SHELL?.trim() || undefined,
  maxOutputBytes: envInteger("ZCODE_TERMINAL_MAX_OUTPUT_BYTES", 1024 * 1024, 64 * 1024, 16 * 1024 * 1024),
  maxSessions: envInteger("ZCODE_TERMINAL_MAX_SESSIONS", 12, 1, 64),
});

const server = new McpServer(
  { name: "zcode-persistent-terminal", version: PLUGIN_VERSION },
  { capabilities: { resources: { subscribe: true, listChanged: true }, logging: {} } },
);

const subscribed = new Set<string>();
const notificationTimers = new Map<string, NodeJS.Timeout>();

function notify(uri: string, delayMs = 100): void {
  if (!subscribed.has(uri) || notificationTimers.has(uri)) return;
  const timer = setTimeout(() => {
    notificationTimers.delete(uri);
    void server.server.sendResourceUpdated({ uri }).catch(() => undefined);
  }, delayMs);
  timer.unref?.();
  notificationTimers.set(uri, timer);
}

store.onChange(() => notify(STATE_URI));

server.server.setRequestHandler("resources/subscribe", async ({ params }) => {
  subscribed.add(params.uri);
  return {};
});

server.server.setRequestHandler("resources/unsubscribe", async ({ params }) => {
  subscribed.delete(params.uri);
  return {};
});

interface ToolOutput {
  text: string;
  structured: object;
}

interface RegisterConfig {
  title: string;
  description: string;
  inputSchema?: z.ZodTypeAny;
  visibility?: readonly ("model" | "app")[];
  openPanel?: boolean;
  readOnly?: boolean;
  destructive?: boolean;
  idempotent?: boolean;
  openWorld?: boolean;
  timeoutMs?: number;
}

function registerTool(
  name: string,
  config: RegisterConfig,
  handler: (input: any) => ToolOutput | Promise<ToolOutput>,
): void {
  server.registerTool(
    name,
    {
      title: config.title,
      description: config.description,
      inputSchema: config.inputSchema,
      annotations: {
        readOnlyHint: config.readOnly ?? false,
        destructiveHint: config.destructive ?? false,
        idempotentHint: config.idempotent ?? false,
        openWorldHint: config.openWorld ?? false,
      },
      _meta: {
        ui: {
          resourceUri: PANEL_URI,
          surface: SURFACE_ID,
          visibility: config.visibility || BOTH,
        },
        ...(config.openPanel ? { "openai/ui": { preferredModelDisplayMode: "fullscreen" } } : {}),
        ...(config.timeoutMs ? { timeoutMs: config.timeoutMs } : {}),
      },
    },
    async (input) => {
      try {
        const output = await handler(input);
        return {
          content: [{ type: "text" as const, text: output.text }],
          structuredContent: output.structured as Record<string, unknown>,
        };
      } catch (error) {
        const code = error instanceof TerminalError ? error.code : "terminal_error";
        const message = error instanceof Error ? error.message : String(error);
        if (!(error instanceof TerminalError)) console.error(`[zcode-persistent-terminal] ${name} failed:`, error);
        return {
          isError: true,
          content: [{ type: "text" as const, text: `[${code}] ${message}` }],
          structuredContent: { error: { code, message } },
        };
      }
    },
  );
}

function snapshotText(snapshot: TerminalSnapshot): string {
  if (!snapshot.sessions.length) return "No terminal sessions are open.";
  return snapshot.sessions
    .map((session) => `${session.id === snapshot.activeSessionId ? "*" : "-"} ${session.name} (${session.id}) [${session.status}] ${session.cwd}`)
    .join("\n");
}

function readText(result: ReadSessionResult | RunSessionResult): string {
  const header = `[${result.session.name}] ${result.session.id}`;
  const body = result.output || "[no new output]";
  const lifecycle = "commandId" in result
    ? `\n[command ${result.commandId} ${result.completion}${result.timedOut ? " (timed out)" : ""} exit=${result.exitCodeKnown ? result.exitCode : "unknown"}]`
    : "";
  return `${header}\n${body}${result.truncated ? "\n[older output was truncated]" : ""}${lifecycle}`;
}

registerTool(
  "terminal_open_panel",
  {
    title: "Open persistent terminal",
    description: "Open or focus the right-side persistent terminal panel. Creates a default PowerShell 7 session when none exists.",
    inputSchema: z.object({ sessionId: z.string().optional().describe("Optional terminal session id.") }),
    openPanel: true,
    openWorld: true,
  },
  (input) => {
    const id = store.resolveSessionId(input.sessionId);
    store.activate(id);
    const snapshot = store.snapshot();
    return { text: `Terminal panel opened.\n${snapshotText(snapshot)}`, structured: snapshot };
  },
);

registerTool(
  "terminal_create_session",
  {
    title: "Create terminal session",
    description: "Create a new persistent terminal session and make it active. On Windows the default shell is PowerShell 7 (pwsh).",
    inputSchema: z.object({
      name: z.string().max(60).optional().describe("Optional display name."),
      cwd: z.string().optional().describe("Optional working directory. Defaults to the ZCode workspace."),
      cols: z.number().int().min(20).max(500).optional(),
      rows: z.number().int().min(5).max(200).optional(),
    }),
    openPanel: true,
    openWorld: true,
  },
  (input) => {
    const session = store.create(input);
    return {
      text: `Created terminal session ${session.name} (${session.id}) in ${session.cwd}.`,
      structured: { session, snapshot: store.snapshot() },
    };
  },
);

registerTool(
  "terminal_list_sessions",
  {
    title: "List terminal sessions",
    description: "List persistent terminal sessions, their working directories, status, and the active session.",
    inputSchema: z.object({}),
    readOnly: true,
  },
  () => {
    const snapshot = store.snapshot();
    return { text: snapshotText(snapshot), structured: snapshot };
  },
);

registerTool(
  "terminal_activate_session",
  {
    title: "Activate terminal session",
    description: "Select the terminal session shown in the right-side panel and used by tools when sessionId is omitted.",
    inputSchema: z.object({ sessionId: z.string().min(1) }),
    openPanel: true,
  },
  (input) => {
    const session = store.activate(input.sessionId);
    return { text: `Activated ${session.name} (${session.id}).`, structured: { session, snapshot: store.snapshot() } };
  },
);

registerTool(
  "terminal_write",
  {
    title: "Write to terminal",
    description: "Write raw text or control characters to a terminal session. Set submit=true to press Enter after the text. For Ctrl-C, send input=\"\\u0003\" with submit=false.",
    inputSchema: z.object({
      sessionId: z.string().optional(),
      input: z.string().max(1_000_000).describe("Text or control characters to write."),
      submit: z.boolean().default(true).describe("Append Enter after the input."),
    }),
    destructive: true,
    openWorld: true,
  },
  async (input) => {
    const id = store.resolveSessionId(input.sessionId);
    const session = await store.write(id, input.input, input.submit);
    return { text: `Wrote ${input.input.length} character(s) to ${session.name} (${session.id}).`, structured: { session } };
  },
);

registerTool(
  "terminal_run",
  {
    title: "Run terminal command",
    description: "Run a command in a persistent terminal session and wait until output is quiet or the timeout expires. Returns output since the command started and captures the exit code on supported shells.",
    inputSchema: z.object({
      sessionId: z.string().optional(),
      command: z.string().min(1).max(100_000),
      timeoutMs: z.number().int().min(0).max(120_000).default(30_000),
      quietMs: z.number().int().min(50).max(10_000).default(400),
    }),
    destructive: true,
    openWorld: true,
    timeoutMs: 130_000,
  },
  async (input) => {
    const id = store.resolveSessionId(input.sessionId);
    const result = await store.run(id, input.command, input.timeoutMs, input.quietMs);
    return { text: readText(result), structured: result };
  },
);

registerTool(
  "terminal_read",
  {
    title: "Read terminal output",
    description: "Read terminal output. By default ANSI control sequences are removed for the model; the panel uses raw=true. Use since with the previous sequence to fetch only new output.",
    inputSchema: z.object({
      sessionId: z.string().optional(),
      since: z.number().int().min(0).optional(),
      tail: z.number().int().min(1).max(10_000).optional().describe("Maximum trailing lines for an initial read."),
      raw: z.boolean().default(false),
      waitMs: z.number().int().min(0).max(120_000).default(0),
      quietMs: z.number().int().min(50).max(10_000).default(300),
    }),
    readOnly: true,
    timeoutMs: 130_000,
  },
  async (input) => {
    const id = store.resolveSessionId(input.sessionId, false);
    if (input.waitMs > 0) await store.waitForQuiet(id, { since: input.since, timeoutMs: input.waitMs, quietMs: input.quietMs });
    const result = store.read(id, { since: input.since, tail: input.tail, raw: input.raw });
    return { text: readText(result), structured: result };
  },
);

registerTool(
  "terminal_resize",
  {
    title: "Resize terminal",
    description: "Resize the terminal PTY to match the side-panel viewport.",
    inputSchema: z.object({
      sessionId: z.string().optional(),
      cols: z.number().int().min(20).max(500),
      rows: z.number().int().min(5).max(200),
    }),
    visibility: ["app"],
  },
  async (input) => {
    const id = store.resolveSessionId(input.sessionId, false);
    const session = await store.resize(id, input.cols, input.rows);
    return { text: `Resized ${session.name} to ${session.cols}x${session.rows}.`, structured: { session } };
  },
);

registerTool(
  "terminal_close_session",
  {
    title: "Close terminal session",
    description: "Terminate a terminal session and remove it from the panel. Output is discarded.",
    inputSchema: z.object({ sessionId: z.string().min(1) }),
    destructive: true,
    idempotent: true,
  },
  async (input) => {
    await store.close(input.sessionId);
    const snapshot = store.snapshot();
    return { text: `Closed terminal session ${input.sessionId}.\n${snapshotText(snapshot)}`, structured: snapshot };
  },
);

const panelPath = fileURLToPath(new URL("../ui/panel.html", import.meta.url));

server.registerResource("panel", PANEL_URI, { mimeType: HTML_MIME }, async () => ({
  contents: [{ uri: PANEL_URI, mimeType: HTML_MIME, text: await readFile(panelPath, "utf8") }],
}));

server.registerResource("state", STATE_URI, { mimeType: JSON_MIME }, async () => ({
  contents: [{ uri: STATE_URI, mimeType: JSON_MIME, text: JSON.stringify(store.snapshot()) }],
}));

let stopping = false;
async function shutdown(): Promise<void> {
  if (stopping) return;
  stopping = true;
  await store.closeAll();
  await server.close().catch(() => undefined);
  process.exit(0);
}

process.once("SIGTERM", () => void shutdown());
process.once("SIGINT", () => void shutdown());
process.stdin.once("end", () => void shutdown());

try {
  await server.connect(new StdioServerTransport());
} catch (error) {
  console.error("[zcode-persistent-terminal] failed to start MCP server:", error);
  process.exit(1);
}
