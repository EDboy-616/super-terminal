import nodePty from "node-pty";
import { execFileSync, spawn } from "node:child_process";
import { accessSync, constants, existsSync } from "node:fs";
import { delimiter, isAbsolute, join, resolve } from "node:path";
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
  env?: Record<string, string>;
  maxOutputBytes?: number;
  maxOutputChunks?: number;
  maxOutputAgeMs?: number;
  maxPendingWriteBytes?: number;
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
  outputChunks: number;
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

export type RunCompletion = "quiet" | "timeout" | "session_exited" | "cancelled";

export interface RunSessionResult extends ReadSessionResult {
  commandId: string;
  startedAt: string;
  finishedAt: string;
  completion: RunCompletion;
  timedOut: boolean;
  cancelled: boolean;
  exitCode: number | null;
  exitCodeKnown: boolean;
}

export interface TerminalSnapshot {
  version: number;
  activeSessionId: string | null;
  sessions: SessionInfo[];
}

interface InternalChunk extends OutputChunk {
  receivedAt: number;
}

interface InternalSession extends SessionInfo {
  pty: import("node-pty").IPty;
  chunks: InternalChunk[];
  ready: Promise<void>;
  isReady: boolean;
  pendingWrites: string[];
  pendingWriteBytes: number;
  markReady: () => void;
  operationTail: Promise<void>;
  closing: boolean;
  closePromise?: Promise<void>;
  exited: Promise<void>;
  resolveExited: () => void;
  discardedHistory: boolean;
}

const DEFAULT_MAX_OUTPUT_BYTES = 1024 * 1024;
const DEFAULT_MAX_OUTPUT_CHUNKS = 4096;
const DEFAULT_MAX_OUTPUT_AGE_MS = 10 * 60 * 1000;
const DEFAULT_MAX_PENDING_WRITE_BYTES = 1024 * 1024;
const DEFAULT_MAX_SESSIONS = 12;
const MIN_COLS = 20;
const MAX_COLS = 500;
const MIN_ROWS = 5;
const MAX_ROWS = 200;
const CLOSE_GRACE_MS = 1_500;
const CLOSE_FORCE_MS = 1_000;
const KILL_TIMEOUT_MS = 5_000;

const ENV_ALLOWLIST = new Set([
  "path",
  "pathext",
  "systemroot",
  "systemdrive",
  "comspec",
  "windir",
  "temp",
  "tmp",
  "userprofile",
  "homedrive",
  "homepath",
  "appdata",
  "localappdata",
  "programdata",
  "programfiles",
  "programfiles(x86)",
  "commonprogramfiles",
  "commonprogramfiles(x86)",
  "os",
  "processor_architecture",
  "number_of_processors",
  "username",
  "userdomain",
  "home",
  "user",
  "logname",
  "shell",
  "lang",
  "language",
  "lc_all",
  "lc_ctype",
  "tmpdir",
  "display",
  "wayland_display",
  "ssh_auth_sock",
]);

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

function shellName(shell: string): string {
  return shell.split(/[\\/]/).pop()?.toLowerCase() || "";
}

function isExecutable(path: string): boolean {
  try {
    accessSync(path, process.platform === "win32" ? constants.F_OK : constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Windows spawns the shell through `CreateProcess`, which never expands a bare
 * command name into an executable: `pwsh` fails with "File not found" while
 * `pwsh.exe` resolves. Resolve bare commands to a concrete executable before
 * spawning, and reject missing shells consistently on every platform.
 */
function findShellExecutable(shell: string): string | null {
  const command = shell.trim();
  if (!command) return null;
  if (command.includes("\\") || command.includes("/")) {
    const absolute = isAbsolute(command) ? command : resolve(process.cwd(), command);
    return isExecutable(absolute) ? absolute : null;
  }
  const extensions = process.platform === "win32"
    ? (process.env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean)
    : [];
  const names = [command, ...extensions.map((extension) => `${command}${extension.toLowerCase()}`)];
  for (const directory of (process.env.PATH ?? "").split(delimiter).filter(Boolean)) {
    for (const name of names) {
      const candidate = join(directory, name);
      if (isExecutable(candidate)) return candidate;
    }
  }
  return null;
}

function resolveShellExecutable(shell: string): string {
  return findShellExecutable(shell) || shell;
}

function validateShell(shell: string): void {
  if (process.platform === "win32" && (shellName(shell) === "powershell" || shellName(shell) === "powershell.exe")) {
    throw new TerminalError("unsupported_shell", "Windows PowerShell 5.1 is not supported. Use PowerShell 7 (pwsh.exe).");
  }
}

function defaultArgs(shell: string): string[] {
  const name = shellName(shell);
  if (name === "pwsh" || name === "pwsh.exe") return ["-NoProfile", "-NoLogo"];
  return [];
}

function terminalEnvironment(extra: Record<string, string> | undefined): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && ENV_ALLOWLIST.has(key.toLowerCase())) env[key] = value;
  }
  return {
    ...env,
    ...extra,
    TERM: "xterm-256color",
    COLORTERM: "truecolor",
  };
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

function wrapCommand(shell: string, command: string, marker: string): { text: string; capturesExitCode: boolean } {
  if (command.includes("\n") || command.includes("\r")) return { text: command, capturesExitCode: false };
  const name = shellName(shell);
  if (name === "pwsh" || name === "pwsh.exe") {
    return {
      capturesExitCode: true,
      text: `$__superTerminalPreviousExitCode = $LASTEXITCODE; $global:LASTEXITCODE = $null; ${command}; $__superTerminalCode = if ($null -ne $LASTEXITCODE) { $LASTEXITCODE } elseif ($?) { 0 } else { 1 }; Write-Output ([Environment]::NewLine + "${marker}:" + $__superTerminalCode); $global:LASTEXITCODE = $__superTerminalPreviousExitCode; Remove-Variable __superTerminalPreviousExitCode,__superTerminalCode -ErrorAction SilentlyContinue`,
    };
  }
  if (name === "bash" || name === "sh" || name === "zsh") {
    return {
      capturesExitCode: true,
      text: `${command}; __super_terminal_code=$?; printf '\\n${marker}:%s\\n' "$__super_terminal_code"; unset __super_terminal_code`,
    };
  }
  return { text: command, capturesExitCode: false };
}

function stripInternalCommandEcho(text: string, marker: string): string {
  return text
    .split(/(?<=\n)/)
    .filter((line) => !line.includes(marker) && !line.includes("__superTerminal") && !line.includes("__super_terminal_code"))
    .join("");
}

function extractExitCode(
  output: string,
  marker: string,
  echoedCommand: string,
): { output: string; exitCode: number | null; known: boolean } {
  const clean = stripVTControlCharacters(output).split(echoedCommand).join("");
  const match = new RegExp(`\\n?${marker}:(-?\\d+)\\r?\\n?`).exec(clean);
  if (!match) return { output: stripInternalCommandEcho(clean, marker), exitCode: null, known: false };
  return {
    output: stripInternalCommandEcho(clean.replace(new RegExp(`\\n?${marker}:-?\\d+\\r?\\n?`), ""), marker),
    exitCode: Number(match[1]),
    known: true,
  };
}

function signalProcessTree(pid: number, signal: NodeJS.Signals): boolean {
  if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) return false;
  let signaled = false;
  try {
    process.kill(-pid, signal);
    signaled = true;
  } catch {
    // The shell may not be a process-group leader on every Unix platform.
  }
  try {
    process.kill(pid, signal);
    return true;
  } catch {
    return signaled;
  }
}

function listUnixDescendants(pid: number): number[] {
  if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) return [];
  try {
    const output = execFileSync("ps", ["-A", "-o", "pid=,ppid="], {
      encoding: "utf8",
      windowsHide: true,
      stdio: ["ignore", "pipe", "ignore"],
    });
    const children = new Map<number, number[]>();
    for (const line of output.split(/\r?\n/)) {
      const match = /^\s*(\d+)\s+(\d+)\s*$/.exec(line);
      if (!match) continue;
      const childPid = Number(match[1]);
      const parentPid = Number(match[2]);
      const siblings = children.get(parentPid) || [];
      siblings.push(childPid);
      children.set(parentPid, siblings);
    }
    const descendants: number[] = [];
    const queue = [pid];
    while (queue.length) {
      const parent = queue.shift()!;
      for (const child of children.get(parent) || []) {
        descendants.push(child);
        queue.push(child);
      }
    }
    return descendants;
  } catch {
    return [];
  }
}

function signalUnixTree(pid: number, signal: NodeJS.Signals, descendants: number[]): void {
  for (const child of [...descendants].reverse()) {
    try {
      process.kill(child, signal);
    } catch {
      // The child may already have exited.
    }
  }
  signalProcessTree(pid, signal);
}

function listWindowsDescendants(pid: number): number[] {
  if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) return [];
  const pwsh = findShellExecutable("pwsh");
  if (!pwsh) return [];
  try {
    const output = execFileSync(
      pwsh,
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        "Get-Process | ForEach-Object { try { $p = $_; if ($p.Parent) { [pscustomobject]@{ ProcessId = $p.Id; ParentProcessId = $p.Parent.Id } } } catch {} } | ConvertTo-Json -Compress",
      ],
      {
        encoding: "utf8",
        windowsHide: true,
        stdio: ["ignore", "pipe", "ignore"],
        timeout: 5_000,
      },
    ).trim();
    if (!output) return [];
    const parsed = JSON.parse(output);
    const rows: Array<{ ProcessId: number; ParentProcessId: number }> = Array.isArray(parsed) ? parsed : [parsed];
    const children = new Map<number, number[]>();
    for (const row of rows) {
      const childPid = Number(row.ProcessId);
      const parentPid = Number(row.ParentProcessId);
      const siblings = children.get(parentPid) || [];
      siblings.push(childPid);
      children.set(parentPid, siblings);
    }
    const descendants: number[] = [];
    const queue = [pid];
    while (queue.length) {
      const parent = queue.shift()!;
      for (const child of children.get(parent) || []) {
        descendants.push(child);
        queue.push(child);
      }
    }
    return descendants;
  } catch {
    return [];
  }
}

function killWindowsTree(pid: number, descendants: number[] = []): Promise<void> {
  if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) return Promise.resolve();
  for (const child of [...descendants].reverse()) {
    try {
      process.kill(child);
    } catch {
      // The child may already have exited.
    }
  }
  return new Promise((resolve) => {
    const child = spawn("taskkill", ["/pid", String(pid), "/T", "/F"], {
      windowsHide: true,
      stdio: "ignore",
    });
    const timer = setTimeout(() => {
      child.kill();
      resolve();
    }, KILL_TIMEOUT_MS);
    timer.unref?.();
    const finish = () => {
      clearTimeout(timer);
      resolve();
    };
    child.once("error", finish);
    child.once("exit", finish);
  });
}

export class TerminalStore {
  private readonly options: Required<TerminalStoreOptions>;
  private readonly sessions = new Map<string, InternalSession>();
  private readonly listeners = new Set<() => void>();
  private activeId: string | null = null;
  private version = 0;
  private nextSessionNumber = 1;

  constructor(options: TerminalStoreOptions) {
    const shell = resolveShellExecutable(options.shell || defaultShell());
    validateShell(shell);
    this.options = {
      cwd: options.cwd,
      shell,
      args: options.args ?? defaultArgs(shell),
      env: options.env || {},
      maxOutputBytes: boundedInteger(options.maxOutputBytes, DEFAULT_MAX_OUTPUT_BYTES, 1, 16 * 1024 * 1024, "maxOutputBytes"),
      maxOutputChunks: boundedInteger(options.maxOutputChunks, DEFAULT_MAX_OUTPUT_CHUNKS, 1, 65_536, "maxOutputChunks"),
      maxOutputAgeMs: boundedInteger(options.maxOutputAgeMs, DEFAULT_MAX_OUTPUT_AGE_MS, 1, 24 * 60 * 60 * 1000, "maxOutputAgeMs"),
      maxPendingWriteBytes: boundedInteger(
        options.maxPendingWriteBytes,
        DEFAULT_MAX_PENDING_WRITE_BYTES,
        1,
        16 * 1024 * 1024,
        "maxPendingWriteBytes",
      ),
      maxSessions: boundedInteger(options.maxSessions, DEFAULT_MAX_SESSIONS, 1, 64, "maxSessions"),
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
      if (oldestExited) {
        this.sessions.delete(oldestExited.id);
        oldestExited.resolveExited();
        this.changed();
      } else {
        throw new TerminalError("session_limit", `At most ${this.options.maxSessions} terminal sessions can be open.`);
      }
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
    if (!findShellExecutable(this.options.shell)) {
      throw new TerminalError("spawn_failed", `Could not resolve shell executable: ${this.options.shell}`);
    }
    let pty: import("node-pty").IPty;
    try {
      pty = nodePty.spawn(this.options.shell, this.options.args, {
        name: "xterm-256color",
        cols,
        rows,
        cwd,
        env: terminalEnvironment(this.options.env),
        useConpty: process.platform === "win32",
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new TerminalError("spawn_failed", `Could not start ${this.options.shell}: ${message}`);
    }

    let resolveReady!: () => void;
    const ready = new Promise<void>((resolve) => {
      resolveReady = resolve;
    });
    let resolveExited!: () => void;
    const exited = new Promise<void>((resolve) => {
      resolveExited = resolve;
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
      outputChunks: 0,
      sequence: 0,
      pty,
      chunks: [],
      ready,
      isReady: false,
      pendingWrites: [],
      pendingWriteBytes: 0,
      markReady: () => undefined,
      operationTail: Promise.resolve(),
      closing: false,
      exited,
      resolveExited,
      discardedHistory: false,
    };

    this.sessions.set(id, session);
    this.activeId = id;
    let readyTimer: NodeJS.Timeout | undefined;
    const markReady = () => {
      if (session.isReady) return;
      session.isReady = true;
      if (readyTimer) clearTimeout(readyTimer);
      if (this.sessions.has(id) && !session.closing) {
        for (const pending of session.pendingWrites) session.pty.write(pending);
      }
      session.pendingWrites.length = 0;
      session.pendingWriteBytes = 0;
      if (this.sessions.has(id)) this.changed();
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
      if (current) {
        current.status = "exited";
        current.exitCode = exitCode ?? null;
        current.signal = signal ?? null;
        current.updatedAt = new Date().toISOString();
        this.changed();
      }
      markReady();
      resolveExited();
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

  resolveSessionId(sessionId?: string, createIfMissing = true): string {
    if (sessionId) return this.require(sessionId).id;
    if (this.activeId && this.sessions.has(this.activeId)) return this.activeId;
    const first = this.list()[0];
    if (first) {
      this.activeId = first.id;
      this.changed();
      return first.id;
    }
    if (!createIfMissing) {
      throw new TerminalError("session_not_found", "No terminal session is open. Create one before reading or resizing.");
    }
    return this.create().id;
  }

  write(sessionId: string, input: string, submit = false): Promise<SessionInfo> {
    const session = this.require(sessionId);
    return this.enqueue(session, () => this.writeNow(session, input, submit));
  }

  resize(sessionId: string, cols: number, rows: number): Promise<SessionInfo> {
    const session = this.require(sessionId);
    return this.enqueue(session, () => this.resizeNow(session, cols, rows));
  }

  read(sessionId: string, input: ReadSessionInput = {}): ReadSessionResult {
    const session = this.require(sessionId);
    let chunks: OutputChunk[];
    let truncated = session.discardedHistory;
    if (input.since !== undefined) {
      chunks = session.chunks.filter((chunk) => chunk.sequence > input.since!);
      const oldest = session.chunks[0];
      truncated = Boolean(oldest && input.since < oldest.sequence - 1)
        || (session.discardedHistory && Boolean(oldest && input.since < oldest.sequence));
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

  run(sessionId: string, command: string, timeoutMs = 30_000, quietMs = 400): Promise<RunSessionResult> {
    const session = this.require(sessionId);
    return this.enqueue(session, async () => {
      if (session.closing) throw new TerminalError("session_closing", `Terminal session ${session.name} is closing.`);
      await session.ready;
      const commandId = crypto.randomUUID();
      const marker = `__SUPER_TERMINAL_${commandId.replaceAll("-", "_")}__`;
      const wrapped = wrapCommand(session.shell, command, marker);
      const startedAt = new Date().toISOString();
      const since = session.sequence;
      this.writeNow(session, wrapped.text, true);
      const { result, completion: waitedCompletion } = await this.waitForQuietState(sessionId, { since, timeoutMs, quietMs });
      const captured = wrapped.capturesExitCode
        ? extractExitCode(this.read(sessionId, { since, raw: true }).output, marker, wrapped.text)
        : { output: result.output, exitCode: null, known: false };
      const completion: RunCompletion = captured.known ? "quiet" : waitedCompletion;
      return {
        ...result,
        output: captured.output,
        commandId,
        startedAt,
        finishedAt: new Date().toISOString(),
        completion,
        timedOut: completion === "timeout",
        cancelled: completion === "cancelled",
        exitCode: captured.exitCode,
        exitCodeKnown: captured.known,
      };
    });
  }

  waitForQuiet(
    sessionId: string,
    options: { since?: number; timeoutMs: number; quietMs: number },
  ): Promise<ReadSessionResult> {
    return this.waitForQuietState(sessionId, options).then(({ result }) => result);
  }

  close(sessionId: string): Promise<void> {
    const session = this.sessions.get(sessionId);
    if (!session) return Promise.resolve();
    return this.closeSession(session);
  }

  closeAll(): Promise<void> {
    const sessions = [...this.sessions.values()];
    for (const session of sessions) session.closing = true;
    return Promise.all(sessions.map((session) => this.closeSession(session))).then(() => {
      this.activeId = null;
      this.changed();
    });
  }

  private enqueue<T>(session: InternalSession, operation: () => T | Promise<T>): Promise<T> {
    const result = session.operationTail.then(operation);
    session.operationTail = result.then(() => undefined, () => undefined);
    return result;
  }

  private writeNow(session: InternalSession, input: string, submit: boolean): SessionInfo {
    if (session.closing) throw new TerminalError("session_closing", `Terminal session ${session.name} is closing.`);
    if (session.status !== "running") {
      throw new TerminalError("session_exited", `Terminal session ${session.name} has exited.`);
    }
    const data = submit ? `${input}\r` : input;
    const bytes = Buffer.byteLength(data, "utf8");
    if (bytes > this.options.maxPendingWriteBytes) {
      throw new TerminalError("write_too_large", `Write exceeds the ${this.options.maxPendingWriteBytes} byte limit.`);
    }
    if (!session.isReady && session.pendingWriteBytes + bytes > this.options.maxPendingWriteBytes) {
      throw new TerminalError("write_queue_limit", "Pending terminal writes exceed the configured byte limit.");
    }
    if (session.isReady) session.pty.write(data);
    else {
      session.pendingWrites.push(data);
      session.pendingWriteBytes += bytes;
    }
    session.updatedAt = new Date().toISOString();
    this.changed();
    return this.info(session);
  }

  private resizeNow(session: InternalSession, cols: number, rows: number): SessionInfo {
    if (session.closing) throw new TerminalError("session_closing", `Terminal session ${session.name} is closing.`);
    const nextCols = boundedInteger(cols, session.cols, MIN_COLS, MAX_COLS, "cols");
    const nextRows = boundedInteger(rows, session.rows, MIN_ROWS, MAX_ROWS, "rows");
    if (session.status === "running") session.pty.resize(nextCols, nextRows);
    session.cols = nextCols;
    session.rows = nextRows;
    session.updatedAt = new Date().toISOString();
    this.changed();
    return this.info(session);
  }

  private async waitForQuietState(
    sessionId: string,
    options: { since?: number; timeoutMs: number; quietMs: number },
  ): Promise<{ result: ReadSessionResult; completion: RunCompletion }> {
    const session = this.require(sessionId);
    await session.ready;
    const timeoutMs = boundedInteger(options.timeoutMs, 30_000, 0, 120_000, "timeoutMs");
    const quietMs = boundedInteger(options.quietMs, 400, 50, 10_000, "quietMs");
    const since = options.since ?? session.sequence;
    let lastSequence = since;
    let lastChange = Date.now();
    const deadline = Date.now() + timeoutMs;
    let completion: RunCompletion = "timeout";

    while (Date.now() < deadline) {
      await delay(Math.min(50, Math.max(1, deadline - Date.now())));
      const current = this.sessions.get(sessionId);
      if (!current || current.closing) {
        completion = "cancelled";
        break;
      }
      if (current.status === "exited") {
        completion = "session_exited";
        break;
      }
      if (current.sequence !== lastSequence) {
        lastSequence = current.sequence;
        lastChange = Date.now();
      }
      if (Date.now() - lastChange >= quietMs) {
        completion = "quiet";
        break;
      }
    }

    return { result: this.read(sessionId, { since, raw: false }), completion };
  }

  private closeSession(session: InternalSession): Promise<void> {
    if (session.closePromise) return session.closePromise;
    session.closing = true;
    session.closePromise = this.enqueue(session, () => this.closeNow(session));
    return session.closePromise;
  }

  private async closeNow(session: InternalSession): Promise<void> {
    session.markReady();
    if (session.status === "running") {
      const descendants = process.platform === "win32"
        ? listWindowsDescendants(session.pty.pid)
        : listUnixDescendants(session.pty.pid);
      if (process.platform === "win32") {
        await killWindowsTree(session.pty.pid, descendants);
      } else {
        signalUnixTree(session.pty.pid, "SIGTERM", descendants);
      }
      try {
        session.pty.kill();
      } catch {
        // The process may already have exited between the status check and kill.
      }
      const exited = await Promise.race([
        session.exited.then(() => true),
        delay(CLOSE_GRACE_MS).then(() => false),
      ]);
      if (!exited) {
        if (process.platform === "win32") await killWindowsTree(session.pty.pid, descendants);
        else signalUnixTree(session.pty.pid, "SIGKILL", descendants);
        try {
          session.pty.kill();
        } catch {
          // Best-effort forced shutdown.
        }
        await Promise.race([session.exited, delay(CLOSE_FORCE_MS)]);
      }
    }
    session.resolveExited();
    if (this.sessions.get(session.id) === session) this.sessions.delete(session.id);
    if (this.activeId === session.id) this.activeId = this.list()[0]?.id || null;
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
      outputChunks: session.chunks.length,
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
    const receivedAt = Date.now();
    session.sequence += 1;
    session.chunks.push({ sequence: session.sequence, text, receivedAt });
    session.outputBytes += Buffer.byteLength(text, "utf8");
    session.updatedAt = new Date().toISOString();

    while (session.chunks.length > 1) {
      const oldest = session.chunks[0];
      const overBytes = session.outputBytes > this.options.maxOutputBytes;
      const overChunks = session.chunks.length > this.options.maxOutputChunks;
      const expired = receivedAt - oldest.receivedAt > this.options.maxOutputAgeMs;
      if (!overBytes && !overChunks && !expired) break;
      session.chunks.shift();
      session.outputBytes -= Buffer.byteLength(oldest.text, "utf8");
      session.discardedHistory = true;
    }
    if (session.outputBytes > this.options.maxOutputBytes && session.chunks.length === 1) {
      const chunk = session.chunks[0];
      const buffer = Buffer.from(chunk.text, "utf8");
      chunk.text = buffer.subarray(buffer.length - this.options.maxOutputBytes).toString("utf8");
      session.outputBytes = Buffer.byteLength(chunk.text, "utf8");
      session.discardedHistory = true;
    }
    this.changed();
  }

  private changed(): void {
    this.version += 1;
    for (const listener of this.listeners) listener();
  }
}
