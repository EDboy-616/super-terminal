import { resolve } from "node:path";
import { McpServer } from "@modelcontextprotocol/server";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { z } from "zod";
import { TerminalError, TerminalStore, type ReadSessionResult, type RunSessionResult, type TerminalSnapshot } from "./terminal-store.ts";

const VERSION = "0.1.0";

interface CliOptions {
  workspace?: string;
  shell?: string;
  maxSessions?: number;
  maxOutputBytes?: number;
  help: boolean;
  version: boolean;
}

function parseArgs(argv: string[]): CliOptions {
  const options: CliOptions = { help: false, version: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--help" || arg === "-h") {
      options.help = true;
    } else if (arg === "--version" || arg === "-v") {
      options.version = true;
    } else if (arg === "--workspace") {
      options.workspace = argv[++index];
    } else if (arg === "--shell") {
      options.shell = argv[++index];
    } else if (arg === "--max-sessions") {
      options.maxSessions = Number(argv[++index]);
    } else if (arg === "--max-output-bytes") {
      options.maxOutputBytes = Number(argv[++index]);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return options;
}

function helpText(): string {
  return `persistent-terminal-mcp ${VERSION}

Usage:
  persistent-terminal-mcp [options]

Options:
  --workspace <path>          Default working directory for new sessions
  --shell <path>              Shell executable (default: platform shell)
  --max-sessions <n>          Maximum concurrent sessions (default: 12)
  --max-output-bytes <n>      Output buffer per session (default: 1048576)
  --help, -h                  Show this help
  --version, -v               Show version

The server speaks MCP over stdio. Configure it as a stdio MCP server in your agent.
`;
}

function envInteger(name: string, fallback: number, min: number, max: number): number {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${name} must be an integer between ${min} and ${max}.`);
  }
  return value;
}

function boundedOption(value: number | undefined, fallback: number, min: number, max: number, label: string): number {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${label} must be an integer between ${min} and ${max}.`);
  }
  return value;
}

let cli: CliOptions;
try {
  cli = parseArgs(process.argv.slice(2));
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}

if (cli.help) {
  process.stdout.write(helpText());
  process.exit(0);
}
if (cli.version) {
  process.stdout.write(`${VERSION}\n`);
  process.exit(0);
}

const workspaceRoot = resolve(
  cli.workspace
    || process.env.TERMINAL_WORKSPACE_ROOT?.trim()
    || process.env.PERSISTENT_TERMINAL_WORKSPACE?.trim()
    || process.cwd(),
);
const store = new TerminalStore({
  cwd: workspaceRoot,
  shell: cli.shell || process.env.TERMINAL_SHELL?.trim() || process.env.PERSISTENT_TERMINAL_SHELL?.trim() || undefined,
  maxSessions: boundedOption(cli.maxSessions ?? envInteger("TERMINAL_MAX_SESSIONS", 12, 1, 64), 12, 1, 64, "--max-sessions"),
  maxOutputBytes: boundedOption(
    cli.maxOutputBytes ?? envInteger("TERMINAL_MAX_OUTPUT_BYTES", 1024 * 1024, 64 * 1024, 16 * 1024 * 1024),
    1024 * 1024,
    64 * 1024,
    16 * 1024 * 1024,
    "--max-output-bytes",
  ),
});

const server = new McpServer(
  { name: "persistent-terminal-mcp", version: VERSION },
  { capabilities: { logging: {} } },
);

interface ToolOutput {
  text: string;
  structured: object;
}

interface ToolConfig {
  title: string;
  description: string;
  inputSchema?: z.ZodTypeAny;
  readOnly?: boolean;
  destructive?: boolean;
  idempotent?: boolean;
  openWorld?: boolean;
  timeoutMs?: number;
}

function registerTool(
  name: string,
  config: ToolConfig,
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
      _meta: config.timeoutMs ? { timeoutMs: config.timeoutMs } : undefined,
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
        if (!(error instanceof TerminalError)) console.error(`[persistent-terminal-mcp] ${name} failed:`, error);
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
  "terminal_create_session",
  {
    title: "Create terminal session",
    description: "Create a new persistent PTY terminal session and make it active. Multiple sessions can run in parallel.",
    openWorld: true,
    inputSchema: z.object({
      name: z.string().max(60).optional().describe("Optional display name."),
      cwd: z.string().optional().describe("Optional working directory. Defaults to the configured workspace."),
      cols: z.number().int().min(20).max(500).optional(),
      rows: z.number().int().min(5).max(200).optional(),
    }),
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
    description: "Select the terminal session used by tools when sessionId is omitted.",
    inputSchema: z.object({ sessionId: z.string().min(1) }),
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
    description: "Write raw text or control characters to a terminal session. Set submit=true to press Enter after the text.",
    inputSchema: z.object({
      sessionId: z.string().optional(),
      input: z.string().max(1_000_000).describe("Text or control characters to write."),
      submit: z.boolean().default(true).describe("Append Enter after the text."),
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
    description: "Run a command in a persistent terminal session and wait until output is quiet or the timeout expires. Returns command lifecycle metadata and captures exit codes for PowerShell 7 and POSIX shells.",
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
    description: "Read terminal output. By default ANSI control sequences are removed; use raw=true for exact output.",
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
    description: "Resize a terminal PTY to the requested number of columns and rows.",
    inputSchema: z.object({
      sessionId: z.string().optional(),
      cols: z.number().int().min(20).max(500),
      rows: z.number().int().min(5).max(200),
    }),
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
    description: "Terminate a terminal session and remove it. Output is discarded.",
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
  console.error("[persistent-terminal-mcp] failed to start MCP server:", error);
  process.exit(1);
}
