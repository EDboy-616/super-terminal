import nodePty from "node-pty";
import { existsSync } from "node:fs";
import { stripVTControlCharacters } from "node:util";

export class TerminalError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "TerminalError";
    this.code = code;
  }
}

export interface TerminalStoreOptions {
  cwd: string;
  shell?: string;
  args?: string[];
  maxOutputBytes?: number;
  maxSessions?: number;
}

export interface CreateSessionInput {
  name?: string;
  cwd?: string;
  cols?: number;
  rows?: number;
}

export interface SessionInfo {
  id: string;
  name: string;
  cwd: string;
  shell: string;
  cols: number;
  rows: number;
  status: "running" | "exited";
  exitCode: number | null;
  signal: number | null;
  createdAt: string;
  updatedAt: string;
  outputBytes: number;
  sequence: number;
}

export interface OutputChunk {
  sequence: number;
  text: string;
}

export interface ReadSessionInput {
  since?: number;
  tail?: number;
  raw?: boolean;
}

export interface ReadSessionResult {
  session: SessionInfo;
  output: string;
  sequence: number;
  truncated: boolean;
}

export interface TerminalSnapshot {
  version: number;
  activeSessionId: string | null;
  sessions: SessionInfo[];
}

interface InternalSession extends SessionInfo {
  pty: import("node-pty").IPty;
  chunks: OutputChunk[];
  ready: Promise<void>;
  isReady: boolean;
  pendingWrites: string[];
  markReady: () => void;
}

const DEFAULT_MAX_OUTPUT_BYTES = 1024 * 1024;
const DEFAULT_MAX_SESSIONS = 12;
const MIN_COLS = 20;
const MAX_COLS = 500;
const MIN_ROWS = 5;
const MAX_ROWS = 200;

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function defaultShell(): string {
  if (process.platform === "win32") {
    const configured = process.env.ZCODE_TERMINAL_SHELL?.trim();
    if (configured) return configured;
    const pwshPath = "C:\\Program Files\\PowerShell\\7\\pwsh.exe";
    return existsSync(pwshPath) ? pwshPath : "pwsh";
  }
  return process.env.SHELL || "/bin/bash";
}

function defaultArgs(shell: string): string[] {
  const name = shell.split(/[\\/]/).pop()?.toLowerCase() || "";
  if (name === "pwsh" || name === "pwsh.exe") return ["-NoProfile", "-NoLogo"];
  if (name === "powershell" || name === "powershell.exe") return ["-NoProfile", "-NoLogo"];
  return [];
}

function boundedInteger(value: number | undefined, fallback: number, min: number, max: number, label: string): number {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new TerminalError("invalid_size", `${label} must be an integer between ${min} and ${max}.`);
  }
  return value;
}

function cleanName(value: string | undefined, fallback: string): string {
  const name = (value || fallback).trim().replace(/[\u0000-\u001f\u007f]/g, "").slice(0, 60);
  return name || fallback;
}

function tailLines(text: string, count: number): string {
  if (count < 1) return "";
  const lines = text.split(/(?<=\n)/);
  return lines.slice(-count).join("");
}

export class TerminalStore {
  private readonly options: Required<TerminalStoreOptions>;
  private readonly sessions = new Map<string, InternalSession>();
  private readonly listeners = new Set<() => void>();
  private activeId: string | null = null;
  private version = 0;
  private nextSessionNumber = 1;

  constructor(options: TerminalStoreOptions) {
    this.options = {
      cwd: options.cwd,
      shell: options.shell || defaultShell(),
      args: options.args || defaultArgs(options.shell || defaultShell()),
      maxOutputBytes: options.maxOutputBytes || DEFAULT_MAX_OUTPUT_BYTES,
      maxSessions: options.maxSessions || DEFAULT_MAX_SESSIONS,
    };
  }

  get activeSessionId(): string | null {
    return this.activeId;
  }

  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  create(input: CreateSessionInput = {}): SessionInfo {
    if (this.sessions.size >= this.options.maxSessions) {
      const oldestExited = [...this.sessions.values()]
        .filter((session) => session.status === "exited")
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt))[0];
      if (oldestExited) this.close(oldestExited.id);
      else throw new TerminalError("session_limit", `At most ${this.options.maxSessions} terminal sessions can be open.`);
    }

    const cols = boundedInteger(input.cols, 80, MIN_COLS, MAX_COLS, "cols");
    const rows = boundedInteger(input.rows, 24, MIN_ROWS, MAX_ROWS, "rows");
    const cwd = input.cwd?.trim() || this.options.cwd;
    const name = cleanName(input.name, this.nextName());
    if (name.startsWith("terminal-")) {
      const match = /^terminal-(\d+)$/.exec(name);
      if (match) this.nextSessionNumber = Math.max(this.nextSessionNumber, Number(match[1]) + 1);
    }

    const id = `term_${crypto.randomUUID()}`;
    const now = new Date().toISOString();
    let pty: import("node-pty").IPty;
    try {
      pty = nodePty.spawn(this.options.shell, this.options.args, {
        name: "xterm-256color",
        cols,
        rows,
        cwd,
        env: {
          ...process.env,
          TERM: "xterm-256color",
          COLORTERM: "truecolor",
        },
        useConpty: false,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new TerminalError("spawn_failed", `Could not start ${this.options.shell}: ${message}`);
    }

    let resolveReady!: () => void;
    const ready = new Promise<void>((resolve) => {
      resolveReady = resolve;
    });
    const session: InternalSession = {
      id,
      name,
      cwd,
      shell: this.options.shell,
      cols,
      rows,
      status: "running",
      exitCode: null,
      signal: null,
      createdAt: now,
      updatedAt: now,
      outputBytes: 0,
      sequence: 0,
      pty,
      chunks: [],
      ready,
      isReady: false,
      pendingWrites: [],
      markReady: () => undefined,
    };

    this.sessions.set(id, session);
    this.activeId = id;
    let readyTimer: NodeJS.Timeout | undefined;
    const markReady = () => {
      if (session.isReady) return;
      session.isReady = true;
      if (readyTimer) clearTimeout(readyTimer);
      if (this.sessions.has(id)) {
        for (const pending of session.pendingWrites) session.pty.write(pending);
        session.pendingWrites.length = 0;
        this.changed();
      }
      resolveReady();
    };
    const scheduleReady = () => {
      if (session.isReady) return;
      if (readyTimer) clearTimeout(readyTimer);
      readyTimer = setTimeout(markReady, 500);
      readyTimer.unref?.();
    };
    session.markReady = markReady;
    const readyFallback = setTimeout(markReady, 5_000);
    readyFallback.unref?.();

    pty.onData((data) => {
      this.appendOutput(id, data);
      scheduleReady();
    });
    pty.onExit(({ exitCode, signal }) => {
      const current = this.sessions.get(id);
      if (!current) return;
      current.status = "exited";
      current.exitCode = exitCode ?? null;
      current.signal = signal ?? null;
      current.updatedAt = new Date().toISOString();
      markReady();
      this.changed();
    });
    this.changed();
    return this.info(session);
  }

  list(): SessionInfo[] {
    return [...this.sessions.values()]
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
      .map((session) => this.info(session));
  }

  snapshot(): TerminalSnapshot {
    return {
      version: this.version,
      activeSessionId: this.activeId,
      sessions: this.list(),
    };
  }

  activate(sessionId: string): SessionInfo {
    const session = this.require(sessionId);
    if (this.activeId !== sessionId) {
      this.activeId = sessionId;
      this.changed();
    }
    return this.info(session);
  }

  resolveSessionId(sessionId?: string): string {
    if (sessionId) return this.require(sessionId).id;
    if (this.activeId && this.sessions.has(this.activeId)) return this.activeId;
    const first = this.list()[0];
    if (first) {
      this.activeId = first.id;
      this.changed();
      return first.id;
    }
    return this.create().id;
  }

  write(sessionId: string, input: string, submit = false): SessionInfo {
    const session = this.require(sessionId);
    if (session.status !== "running") {
      throw new TerminalError("session_exited", `Terminal session ${session.name} has exited.`);
    }
    const data = submit ? `${input}\r` : input;
    if (session.isReady) session.pty.write(data);
    else session.pendingWrites.push(data);
    session.updatedAt = new Date().toISOString();
    this.changed();
    return this.info(session);
  }

  resize(sessionId: string, cols: number, rows: number): SessionInfo {
    const session = this.require(sessionId);
    const nextCols = boundedInteger(cols, session.cols, MIN_COLS, MAX_COLS, "cols");
    const nextRows = boundedInteger(rows, session.rows, MIN_ROWS, MAX_ROWS, "rows");
    if (session.status === "running") session.pty.resize(nextCols, nextRows);
    session.cols = nextCols;
    session.rows = nextRows;
    session.updatedAt = new Date().toISOString();
    this.changed();
    return this.info(session);
  }

  read(sessionId: string, input: ReadSessionInput = {}): ReadSessionResult {
    const session = this.require(sessionId);
    let chunks: OutputChunk[];
    let truncated = false;
    if (input.since !== undefined) {
      chunks = session.chunks.filter((chunk) => chunk.sequence > input.since!);
      const oldest = session.chunks[0];
      truncated = Boolean(oldest && input.since < oldest.sequence - 1);
    } else {
      chunks = session.chunks;
    }

    let output = chunks.map((chunk) => chunk.text).join("");
    if (input.since === undefined && input.tail !== undefined) output = tailLines(output, input.tail);
    if (!input.raw) output = stripVTControlCharacters(output);
    return {
      session: this.info(session),
      output,
      sequence: session.sequence,
      truncated,
    };
  }

  async run(sessionId: string, command: string, timeoutMs = 30_000, quietMs = 400): Promise<ReadSessionResult> {
    const session = this.require(sessionId);
    await session.ready;
    const since = session.sequence;
    this.write(sessionId, command, true);
    await this.waitForQuiet(sessionId, { since, timeoutMs, quietMs });
    return this.read(sessionId, { since, raw: false });
  }

  async waitForQuiet(
    sessionId: string,
    options: { since?: number; timeoutMs: number; quietMs: number },
  ): Promise<ReadSessionResult> {
    const session = this.require(sessionId);
    await session.ready;
    const timeoutMs = boundedInteger(options.timeoutMs, 30_000, 0, 120_000, "timeoutMs");
    const quietMs = boundedInteger(options.quietMs, 400, 50, 10_000, "quietMs");
    const since = options.since ?? session.sequence;
    let lastSequence = since;
    let lastChange = Date.now();
    const deadline = Date.now() + timeoutMs;

    while (Date.now() < deadline) {
      await delay(Math.min(50, Math.max(1, deadline - Date.now())));
      const current = this.require(sessionId);
      if (current.sequence !== lastSequence) {
        lastSequence = current.sequence;
        lastChange = Date.now();
      }
      if (Date.now() - lastChange >= quietMs) break;
    }

    return this.read(sessionId, { since, raw: false });
  }

  close(sessionId: string): void {
    const session = this.sessions.get(sessionId);
    if (!session) return;
    this.sessions.delete(sessionId);
    session.markReady();
    try {
      session.pty.kill();
    } catch {
      // The process may already have exited between the status check and kill.
    }
    if (this.activeId === sessionId) this.activeId = this.list()[0]?.id || null;
    this.changed();
  }

  closeAll(): void {
    for (const session of [...this.sessions.values()]) {
      this.sessions.delete(session.id);
      session.markReady();
      try {
        session.pty.kill();
      } catch {
        // Best-effort shutdown.
      }
    }
    this.activeId = null;
    this.changed();
  }

  private require(sessionId: string): InternalSession {
    const session = this.sessions.get(sessionId);
    if (!session) throw new TerminalError("session_not_found", `Terminal session not found: ${sessionId}`);
    return session;
  }

  private info(session: InternalSession): SessionInfo {
    return {
      id: session.id,
      name: session.name,
      cwd: session.cwd,
      shell: session.shell,
      cols: session.cols,
      rows: session.rows,
      status: session.status,
      exitCode: session.exitCode,
      signal: session.signal,
      createdAt: session.createdAt,
      updatedAt: session.updatedAt,
      outputBytes: session.outputBytes,
      sequence: session.sequence,
    };
  }

  private nextName(): string {
    let name = `terminal-${this.nextSessionNumber}`;
    while ([...this.sessions.values()].some((session) => session.name === name)) {
      this.nextSessionNumber += 1;
      name = `terminal-${this.nextSessionNumber}`;
    }
    this.nextSessionNumber += 1;
    return name;
  }

  private appendOutput(sessionId: string, text: string): void {
    const session = this.sessions.get(sessionId);
    if (!session || !text) return;
    session.sequence += 1;
    session.chunks.push({ sequence: session.sequence, text });
    session.outputBytes += Buffer.byteLength(text, "utf8");
    session.updatedAt = new Date().toISOString();

    while (session.outputBytes > this.options.maxOutputBytes && session.chunks.length > 1) {
      const removed = session.chunks.shift();
      if (removed) session.outputBytes -= Buffer.byteLength(removed.text, "utf8");
    }
    if (session.outputBytes > this.options.maxOutputBytes && session.chunks.length === 1) {
      const chunk = session.chunks[0];
      const buffer = Buffer.from(chunk.text, "utf8");
      chunk.text = buffer.subarray(buffer.length - this.options.maxOutputBytes).toString("utf8");
      session.outputBytes = Buffer.byteLength(chunk.text, "utf8");
    }
    this.changed();
  }

  private changed(): void {
    this.version += 1;
    for (const listener of this.listeners) listener();
  }
}
