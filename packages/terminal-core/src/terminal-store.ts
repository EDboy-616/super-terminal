import { createRequire } from "node:module";
import type { IPty } from "node-pty";
import { execFileSync, spawn } from "node:child_process";
import { accessSync, constants, existsSync } from "node:fs";
import { delimiter, isAbsolute, join, resolve } from "node:path";
import { stripVTControlCharacters } from "node:util";

const require = createRequire(import.meta.url);
type NodePty = typeof import("node-pty");
let nodePtyModule: NodePty | undefined;

function loadNodePty(): NodePty {
  if (!nodePtyModule) nodePtyModule = require("node-pty") as NodePty;
  return nodePtyModule;
}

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
  writeTimeoutMs?: number;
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

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

interface PendingWrite {
  text: string;
  bytes: number;
  deadline: number;
  deferred: Deferred<void>;
  settled: boolean;
}

interface ConPtyInputSocket {
  write(data: string, callback?: (error?: Error | null) => void): boolean;
  on(event: "error", listener: (error: unknown) => void): unknown;
  removeListener(event: "error", listener: (error: unknown) => void): unknown;
  readonly writableLength?: number;
}

interface ActiveWriteAttempt {
  pending: PendingWrite;
  finish: (error?: unknown) => void;
}

interface InternalSession extends SessionInfo {
  pty: IPty;
  inputSocket?: ConPtyInputSocket;
  removeInputSocketErrorListener?: () => void;
  chunks: InternalChunk[];
  ready: Promise<void>;
  isReady: boolean;
  pendingWrites: PendingWrite[];
  pendingWriteBytes: number;
  writeFlushTimer?: NodeJS.Timeout;
  writeDeadlineTimer?: NodeJS.Timeout;
  writeFlushing: boolean;
  activeWrite?: ActiveWriteAttempt;
  writeError?: TerminalError;
  knownDescendants: number[];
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
const DEFAULT_WRITE_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_SESSIONS = 12;
const MIN_COLS = 20;
const MAX_COLS = 500;
const MIN_ROWS = 5;
const MAX_ROWS = 200;
const CLOSE_GRACE_MS = 1_500;
const CLOSE_FORCE_MS = 1_000;
const KILL_TIMEOUT_MS = 5_000;
const WRITE_RETRY_MS = 10;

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

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

function assertWindowsPlatform(): void {
  if (process.platform !== "win32") {
    throw new TerminalError(
      "unsupported_platform",
      "unsupported_platform: Persistent terminal sessions are supported only on Windows (win32) with ConPTY.",
    );
  }
}

function isRetryableWriteError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === "EAGAIN" || code === "EWOULDBLOCK";
}

function asWriteError(error: unknown): TerminalError {
  if (error instanceof TerminalError) return error;
  const message = error instanceof Error ? error.message : String(error);
  return new TerminalError("write_failed", `ConPTY input write failed: ${message}`);
}

function getConPtyInputSocket(pty: IPty): ConPtyInputSocket {
  const candidate = (pty as unknown as { _agent?: { inSocket?: unknown } })._agent?.inSocket as
    | Partial<ConPtyInputSocket>
    | undefined;
  if (
    !candidate
    || typeof candidate.write !== "function"
    || typeof candidate.on !== "function"
    || typeof candidate.removeListener !== "function"
  ) {
    throw new TerminalError(
      "unsupported_pty_backend",
      "node-pty 1.1.0 ConPTY input socket is unavailable; refusing to fall back to IPty.write.",
    );
  }
  return candidate as ConPtyInputSocket;
}

function defaultShell(): string {
  const configured = process.env.ZCODE_TERMINAL_SHELL?.trim();
  if (configured) return configured;
  const pwshPath = "C:\\Program Files\\PowerShell\\7\\pwsh.exe";
  return existsSync(pwshPath) ? pwshPath : "pwsh";
}

function shellName(shell: string): string {
  return shell.split(/[\\/]/).pop()?.toLowerCase() || "";
}

function isExecutable(path: string): boolean {
  try {
    accessSync(path, constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Windows spawns the shell through `CreateProcess`, which never expands a bare
 * command name into an executable: `pwsh` fails with "File not found" while
 * `pwsh.exe` resolves. Resolve bare commands to a concrete executable before
 * spawning.
 */
function findShellExecutable(shell: string): string | null {
  const command = shell.trim();
  if (!command) return null;
  if (command.includes("\\") || command.includes("/")) {
    const absolute = isAbsolute(command) ? command : resolve(process.cwd(), command);
    return isExecutable(absolute) ? absolute : null;
  }
  const extensions = (process.env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean);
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
  if (shellName(shell) === "powershell" || shellName(shell) === "powershell.exe") {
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

function wrapCommand(
  shell: string,
  command: string,
  beginMarker: string,
  marker: string,
): { text: string; capturesExitCode: boolean } {
  if (command.includes("\n") || command.includes("\r")) return { text: command, capturesExitCode: false };
  const name = shellName(shell);
  if (name === "pwsh" || name === "pwsh.exe") {
    return {
      capturesExitCode: true,
      text: `$__superTerminalPreviousExitCode = $LASTEXITCODE; $global:LASTEXITCODE = $null; Write-Output ([Environment]::NewLine + "${beginMarker}"); ${command}; $__superTerminalCode = if ($null -ne $LASTEXITCODE) { $LASTEXITCODE } elseif ($?) { 0 } else { 1 }; Write-Output ([Environment]::NewLine + "${marker}:" + $__superTerminalCode); $global:LASTEXITCODE = $__superTerminalPreviousExitCode; Remove-Variable __superTerminalPreviousExitCode,__superTerminalCode -ErrorAction SilentlyContinue`,
    };
  }
  if (
    name === "bash" || name === "bash.exe"
    || name === "sh" || name === "sh.exe"
    || name === "zsh" || name === "zsh.exe"
  ) {
    return {
      capturesExitCode: true,
      text: `__super_terminal_previous_status=$?; printf '\\n%s\\n' "${beginMarker}"; (exit "$__super_terminal_previous_status"); ${command}; __super_terminal_code=$?; printf '\\n${marker}:%s\\n' "$__super_terminal_code"; unset __super_terminal_code __super_terminal_previous_status`,
    };
  }
  return { text: command, capturesExitCode: false };
}

function stripInternalMarker(text: string, marker: string): string {
  return text
    .split(/(?<=\n)/)
    .filter((line) => !line.includes(marker))
    .join("");
}

function extractExitCode(
  output: string,
  marker: string,
  beginMarker: string,
  echoedCommand: string,
): { output: string; exitCode: number | null; known: boolean } {
  const clean = stripVTControlCharacters(output);
  const markerPattern = `\\n?${marker}:(-?\\d+)\\r?\\n?`;
  const match = new RegExp(markerPattern).exec(clean);
  if (match) {
    // PSReadLine can redraw the current command and predictions from history
    // after the first complete echo. The shell-written begin marker is the
    // stable boundary between all terminal echo and the real command output.
    const beginIndex = clean.lastIndexOf(beginMarker, match.index);
    if (beginIndex >= 0) {
      const commandOutput = clean
        .slice(beginIndex + beginMarker.length)
        .replace(/^\r?\n/, "");
      return {
        output: stripInternalMarker(commandOutput.replace(new RegExp(markerPattern), ""), marker),
        exitCode: Number(match[1]),
        known: true,
      };
    }
  }

  // Fallback for shells or output shapes that do not emit the begin marker.
  const echoIndex = clean.lastIndexOf(echoedCommand);
  const commandOutput = echoIndex >= 0 ? clean.slice(echoIndex + echoedCommand.length) : clean;
  const fallbackMatch = new RegExp(markerPattern).exec(commandOutput);
  if (!fallbackMatch) return { output: stripInternalMarker(commandOutput, marker), exitCode: null, known: false };
  return {
    output: stripInternalMarker(commandOutput.replace(new RegExp(markerPattern), ""), marker),
    exitCode: Number(fallbackMatch[1]),
    known: true,
  };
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
        "$parentIds = @{}; Get-CimInstance Win32_Process | ForEach-Object { $parentIds[[int]$_.ProcessId] = [int]$_.ParentProcessId }; Get-Process | ForEach-Object { if ($parentIds.ContainsKey([int]$_.Id)) { [pscustomobject]@{ ProcessId = $_.Id; ParentProcessId = $parentIds[[int]$_.Id] } } } | ConvertTo-Json -Compress",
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

function collectWindowsDescendants(roots: number[]): number[] {
  const descendants = new Set<number>();
  for (const root of roots) {
    for (const pid of listWindowsDescendants(root)) descendants.add(pid);
  }
  return [...descendants];
}

function killWindowsDescendants(descendants: number[]): void {
  for (const child of [...descendants].reverse()) {
    try {
      process.kill(child);
    } catch {
      // The child may already have exited.
    }
  }
}

function isProcessRunning(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

function killWindowsTree(pid: number, descendants: number[] = []): Promise<void> {
  if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) {
    killWindowsDescendants(descendants);
    return Promise.resolve();
  }
  killWindowsDescendants(descendants);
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
    assertWindowsPlatform();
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
      writeTimeoutMs: boundedInteger(options.writeTimeoutMs, DEFAULT_WRITE_TIMEOUT_MS, 1, 120_000, "writeTimeoutMs"),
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
    assertWindowsPlatform();
    if (this.sessions.size >= this.options.maxSessions) {
      const oldestExited = [...this.sessions.values()]
        .filter((session) => session.status === "exited")
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt))[0];
      if (oldestExited) {
        this.disposeExitedSession(oldestExited);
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
    let pty: IPty;
    try {
      pty = loadNodePty().spawn(this.options.shell, this.options.args, {
        name: "xterm-256color",
        cols,
        rows,
        cwd,
        env: terminalEnvironment(this.options.env),
        useConpty: true,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new TerminalError("spawn_failed", `Could not start ${this.options.shell}: ${message}`);
    }

    let inputSocket: ConPtyInputSocket;
    try {
      inputSocket = getConPtyInputSocket(pty);
    } catch (error) {
      try {
        pty.kill();
      } catch {
        // Best-effort cleanup for an unsupported node-pty backend.
      }
      throw error;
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
      inputSocket,
      chunks: [],
      ready,
      isReady: false,
      pendingWrites: [],
      pendingWriteBytes: 0,
      writeFlushing: false,
      knownDescendants: [],
      markReady: () => undefined,
      operationTail: Promise.resolve(),
      closing: false,
      exited,
      resolveExited,
      discardedHistory: false,
    };

    this.sessions.set(id, session);
    this.activeId = id;
    const onInputSocketError = (error: unknown) => {
      const current = this.sessions.get(id);
      if (!current || current.closing) return;
      if (current.activeWrite) {
        current.activeWrite.finish(error);
      } else if (isRetryableWriteError(error)) {
        if (current.pendingWrites.length > 0) this.scheduleWriteRetry(current);
      } else {
        this.failPendingWrites(current, asWriteError(error));
      }
    };
    inputSocket.on("error", onInputSocketError);
    session.removeInputSocketErrorListener = () => inputSocket.removeListener("error", onInputSocketError);
    let readyTimer: NodeJS.Timeout | undefined;
    const markReady = () => {
      if (session.isReady) return;
      session.isReady = true;
      if (readyTimer) clearTimeout(readyTimer);
      if (this.sessions.has(id) && !session.closing && session.status === "running") {
        this.flushPendingWrites(session);
      } else {
        this.rejectPendingWrites(
          session,
          session.closing
            ? new TerminalError("session_closing", `Terminal session ${session.name} is closing.`)
            : new TerminalError("session_exited", `Terminal session ${session.name} has exited.`),
        );
      }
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
        current.knownDescendants = [
          ...new Set([...current.knownDescendants, ...listWindowsDescendants(current.pty.pid)]),
        ];
        current.status = "exited";
        current.exitCode = exitCode ?? null;
        current.signal = signal ?? null;
        current.updatedAt = new Date().toISOString();
        this.rejectPendingWrites(
          current,
          new TerminalError("session_exited", `Terminal session ${current.name} has exited.`),
        );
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
      const markerId = commandId.replaceAll("-", "_");
      const marker = `__SUPER_TERMINAL_${markerId}__`;
      const beginMarker = `__SUPER_TERMINAL_BEGIN_${markerId}__`;
      const wrapped = wrapCommand(session.shell, command, beginMarker, marker);
      const startedAt = new Date().toISOString();
      const since = session.sequence;
      await this.writeNow(session, wrapped.text, true);
      const { result, completion: waitedCompletion } = await this.waitForQuietState(sessionId, {
        since,
        timeoutMs,
        quietMs,
        marker: wrapped.capturesExitCode ? marker : undefined,
      });
      const captured = wrapped.capturesExitCode
        ? extractExitCode(this.read(sessionId, { since, raw: true }).output, marker, beginMarker, wrapped.text)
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

  private async writeNow(session: InternalSession, input: string, submit: boolean): Promise<SessionInfo> {
    if (session.closing) throw new TerminalError("session_closing", `Terminal session ${session.name} is closing.`);
    if (session.status !== "running") {
      throw new TerminalError("session_exited", `Terminal session ${session.name} has exited.`);
    }
    if (session.writeError) throw session.writeError;
    const data = submit ? `${input}\r` : input;
    const bytes = Buffer.byteLength(data, "utf8");
    if (bytes > this.options.maxPendingWriteBytes) {
      throw new TerminalError("write_too_large", `Write exceeds the ${this.options.maxPendingWriteBytes} byte limit.`);
    }
    if (session.pendingWriteBytes + bytes > this.options.maxPendingWriteBytes) {
      throw new TerminalError("write_queue_limit", "Pending terminal writes exceed the configured byte limit.");
    }

    const pending: PendingWrite = {
      text: data,
      bytes,
      deadline: Date.now() + this.options.writeTimeoutMs,
      deferred: createDeferred<void>(),
      settled: false,
    };
    session.pendingWrites.push(pending);
    session.pendingWriteBytes += bytes;
    session.updatedAt = new Date().toISOString();
    this.changed();
    this.scheduleWriteDeadline(session);
    this.flushPendingWrites(session);
    await pending.deferred.promise;
    return this.info(session);
  }

  private flushPendingWrites(session: InternalSession): void {
    if (
      session.writeFlushing
      || session.closing
      || session.writeError
      || !session.isReady
      || session.status !== "running"
      || !session.inputSocket
    ) {
      return;
    }
    const pending = session.pendingWrites[0];
    if (!pending || pending.settled) return;
    if (Date.now() >= pending.deadline) {
      this.failPendingWrites(session, this.writeTimeoutError());
      return;
    }
    if (session.writeFlushTimer) {
      clearTimeout(session.writeFlushTimer);
      session.writeFlushTimer = undefined;
    }

    session.writeFlushing = true;
    let finished = false;
    const attempt: ActiveWriteAttempt = {
      pending,
      finish: (error?: unknown) => {
        if (finished) return;
        finished = true;
        if (session.activeWrite === attempt) session.activeWrite = undefined;
        session.writeFlushing = false;
        if (pending.settled || session.pendingWrites[0] !== pending) return;
        if (session.closing) {
          this.cancelPendingWrites(session);
          return;
        }
        if (error !== undefined && error !== null) {
          if (isRetryableWriteError(error)) {
            // ConPTY reports EAGAIN/EWOULDBLOCK before accepting the chunk, so
            // retrying the complete payload does not duplicate a partial write.
            this.scheduleWriteRetry(session);
            return;
          }
          this.failPendingWrites(session, asWriteError(error));
          return;
        }
        this.completePendingWrite(session, pending);
        queueMicrotask(() => this.flushPendingWrites(session));
      },
    };
    session.activeWrite = attempt;
    try {
      session.inputSocket.write(pending.text, (error) => attempt.finish(error));
    } catch (error) {
      attempt.finish(error);
    }
  }

  private scheduleWriteRetry(session: InternalSession): void {
    if (session.writeFlushTimer) clearTimeout(session.writeFlushTimer);
    session.writeFlushTimer = setTimeout(() => {
      session.writeFlushTimer = undefined;
      if (session.closing || session.writeError) return;
      if (session.status !== "running") {
        this.rejectPendingWrites(
          session,
          new TerminalError("session_exited", `Terminal session ${session.name} has exited.`),
        );
        return;
      }
      this.flushPendingWrites(session);
    }, WRITE_RETRY_MS);
  }

  private writeTimeoutError(): TerminalError {
    return new TerminalError(
      "write_timeout",
      `ConPTY input write timed out after ${this.options.writeTimeoutMs} ms.`,
    );
  }

  private scheduleWriteDeadline(session: InternalSession): void {
    if (session.writeDeadlineTimer) {
      clearTimeout(session.writeDeadlineTimer);
      session.writeDeadlineTimer = undefined;
    }
    const pending = session.pendingWrites[0];
    if (!pending || pending.settled || session.closing || session.writeError || session.status !== "running") return;
    const remaining = pending.deadline - Date.now();
    if (remaining <= 0) {
      this.failPendingWrites(session, this.writeTimeoutError());
      return;
    }
    session.writeDeadlineTimer = setTimeout(() => {
      session.writeDeadlineTimer = undefined;
      const current = session.pendingWrites[0];
      if (!current || current.settled) return;
      this.failPendingWrites(session, this.writeTimeoutError());
    }, remaining);
    session.writeDeadlineTimer.unref?.();
  }

  private completePendingWrite(session: InternalSession, pending: PendingWrite): void {
    if (pending.settled) return;
    pending.settled = true;
    session.pendingWrites.shift();
    session.pendingWriteBytes -= pending.bytes;
    pending.deferred.resolve();
    session.updatedAt = new Date().toISOString();
    this.scheduleWriteDeadline(session);
    this.changed();
  }

  private rejectPendingWrites(session: InternalSession, error: Error): void {
    if (session.writeFlushTimer) {
      clearTimeout(session.writeFlushTimer);
      session.writeFlushTimer = undefined;
    }
    if (session.writeDeadlineTimer) {
      clearTimeout(session.writeDeadlineTimer);
      session.writeDeadlineTimer = undefined;
    }
    session.activeWrite = undefined;
    session.writeFlushing = false;
    const pendingWrites = session.pendingWrites;
    session.pendingWrites = [];
    session.pendingWriteBytes = 0;
    for (const pending of pendingWrites) {
      if (pending.settled) continue;
      pending.settled = true;
      pending.deferred.reject(error);
    }
  }

  private failPendingWrites(session: InternalSession, error: TerminalError): void {
    if (session.writeError) return;
    session.writeError = error;
    this.rejectPendingWrites(session, error);
    this.changed();
  }

  private cancelPendingWrites(session: InternalSession): void {
    this.rejectPendingWrites(
      session,
      new TerminalError("session_closing", `Terminal session ${session.name} is closing.`),
    );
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
    options: { since?: number; timeoutMs: number; quietMs: number; marker?: string },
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
      if (options.marker) {
        const output = this.read(sessionId, { since, raw: true }).output;
        if (new RegExp(`${options.marker}:-?\\d+`).test(output)) {
          completion = "quiet";
          break;
        }
      } else if (Date.now() - lastChange >= quietMs) {
        completion = "quiet";
        break;
      }
    }

    return { result: this.read(sessionId, { since, raw: false }), completion };
  }

  private closeSession(session: InternalSession): Promise<void> {
    if (session.closePromise) return session.closePromise;
    session.closing = true;
    this.cancelPendingWrites(session);
    session.closePromise = this.enqueue(session, () => this.closeNow(session));
    return session.closePromise;
  }

  private async closeNow(session: InternalSession): Promise<void> {
    session.markReady();
    const shellWasRunning = session.status === "running";
    const descendants = shellWasRunning
      ? [...new Set([...session.knownDescendants, ...listWindowsDescendants(session.pty.pid)])]
      : [...new Set([...session.knownDescendants, ...collectWindowsDescendants(session.knownDescendants)])];
    session.knownDescendants = descendants;
    if (shellWasRunning) {
      await killWindowsTree(session.pty.pid, descendants);
      // taskkill normally terminates the shell already. Calling IPty.kill()
      // afterward makes node-pty fork a console-list agent for a dead PID,
      // which fails with AttachConsole on Windows.
      if (session.pty.pid <= 0 || isProcessRunning(session.pty.pid)) {
        try {
          session.pty.kill();
        } catch {
          // The process may already have exited between the status check and kill.
        }
      }
      const exited = await Promise.race([
        session.exited.then(() => true),
        delay(CLOSE_GRACE_MS).then(() => false),
      ]);
      if (!exited) {
        const refreshed = [
          ...new Set([
            ...descendants,
            ...listWindowsDescendants(session.pty.pid),
            ...collectWindowsDescendants(descendants),
          ]),
        ];
        session.knownDescendants = refreshed;
        await killWindowsTree(session.pty.pid, refreshed);
        if (session.pty.pid <= 0 || isProcessRunning(session.pty.pid)) {
          try {
            session.pty.kill();
          } catch {
            // Best-effort forced shutdown.
          }
        }
        await Promise.race([session.exited, delay(CLOSE_FORCE_MS)]);
      }
    } else {
      this.disposeExitedSession(session, descendants);
      return;
    }
    session.removeInputSocketErrorListener?.();
    session.removeInputSocketErrorListener = undefined;
    session.inputSocket = undefined;
    session.resolveExited();
    if (this.sessions.get(session.id) === session) this.sessions.delete(session.id);
    if (this.activeId === session.id) this.activeId = this.list()[0]?.id || null;
    this.changed();
  }

  private disposeExitedSession(
    session: InternalSession,
    descendants = [
      ...new Set([...session.knownDescendants, ...collectWindowsDescendants(session.knownDescendants)]),
    ],
  ): void {
    if (this.sessions.get(session.id) !== session) return;
    session.markReady();
    session.closing = true;
    this.rejectPendingWrites(
      session,
      new TerminalError("session_exited", `Terminal session ${session.name} has exited.`),
    );
    session.knownDescendants = descendants;
    killWindowsDescendants(descendants);
    session.removeInputSocketErrorListener?.();
    session.removeInputSocketErrorListener = undefined;
    session.inputSocket = undefined;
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
