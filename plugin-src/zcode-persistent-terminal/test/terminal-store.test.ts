import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { delimiter, resolve } from "node:path";
import { Writable } from "node:stream";
import test, { type TestContext } from "node:test";
import { TerminalError, TerminalStore } from "../src/terminal-store.ts";

const require = createRequire(import.meta.url);
const nodePty = require("node-pty") as typeof import("node-pty");

function quote(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

function outputCommand(marker: string): string {
  return `Write-Output ${quote(marker)}`;
}

function sleepCommand(milliseconds: number): string {
  return `Start-Sleep -Milliseconds ${milliseconds}`;
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolveDelay) => setTimeout(resolveDelay, milliseconds));
}

function isProcessRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

function internalSession(store: TerminalStore, sessionId: string): any {
  return (store as unknown as { sessions: Map<string, any> }).sessions.get(sessionId);
}

function createFakePty(socket: unknown): import("node-pty").IPty & { emitData: (data: string) => void } {
  let exited = false;
  let exitListener: ((event: { exitCode: number; signal?: number }) => void) | undefined;
  let dataListener: ((data: string) => void) | undefined;
  return {
    pid: 0,
    onData: (listener: (data: string) => void) => {
      dataListener = listener;
      return { dispose: () => undefined };
    },
    onExit: (listener: (event: { exitCode: number; signal?: number }) => void) => {
      exitListener = listener;
      return { dispose: () => undefined };
    },
    resize: () => undefined,
    clear: () => undefined,
    write: () => {
      throw new Error("IPty.write must not be used when the ConPTY input socket is available.");
    },
    kill: () => {
      if (exited) return;
      exited = true;
      exitListener?.({ exitCode: 0 });
    },
    pause: () => undefined,
    resume: () => undefined,
    _agent: { inSocket: socket },
    emitData: (data: string) => dataListener?.(data),
  } as unknown as import("node-pty").IPty & { emitData: (data: string) => void };
}

function installFakePty(
  t: TestContext,
  socket: unknown,
): { spawnCalls: () => number; emitData: (data: string) => void } {
  const originalSpawn = nodePty.spawn;
  let spawnCalls = 0;
  let fakePty: ReturnType<typeof createFakePty> | undefined;
  nodePty.spawn = (() => {
    spawnCalls += 1;
    fakePty = createFakePty(socket);
    return fakePty;
  }) as typeof nodePty.spawn;
  t.after(() => {
    nodePty.spawn = originalSpawn;
  });
  return {
    spawnCalls: () => spawnCalls,
    emitData: (data: string) => fakePty?.emitData(data),
  };
}

function createSyntheticSocket(): {
  socket: Writable;
  setWrite: (write: (data: string, callback?: (error?: Error | null) => void) => boolean) => void;
} {
  const socket = new Writable({
    write(_chunk, _encoding, callback) {
      callback();
    },
  });
  let writeImplementation: (data: string, callback?: (error?: Error | null) => void) => boolean = (
    _data,
    callback,
  ) => {
    callback?.();
    return true;
  };
  socket.write = ((data: string | Buffer, encodingOrCallback?: unknown, maybeCallback?: unknown) => {
    const callback = typeof encodingOrCallback === "function"
      ? encodingOrCallback as (error?: Error | null) => void
      : maybeCallback as ((error?: Error | null) => void) | undefined;
    return writeImplementation(data.toString(), callback);
  }) as typeof socket.write;
  return {
    socket,
    setWrite: (write) => {
      writeImplementation = write;
    },
  };
}

function createReadyStoreWithSocket(
  t: TestContext,
  socket: Writable,
  options: Omit<ConstructorParameters<typeof TerminalStore>[0], "cwd"> & { cwd?: string } = {},
): { store: TerminalStore; sessionId: string; session: any; emitData: (data: string) => void } {
  const fakePty = installFakePty(t, socket);
  const store = new TerminalStore({ cwd: process.cwd(), shell: "pwsh", ...options });
  const session = store.create({ name: "synthetic" });
  const internal = internalSession(store, session.id);
  internal.markReady();
  t.after(() => store.closeAll());
  return { store, sessionId: session.id, session: internal, emitData: fakePty.emitData };
}

function findGitBash(): string | null {
  const candidates = [
    process.env.ProgramFiles ? resolve(process.env.ProgramFiles, "Git", "bin", "bash.exe") : "",
    "C:\\Program Files\\Git\\bin\\bash.exe",
    "C:\\Program Files (x86)\\Git\\bin\\bash.exe",
    ...(process.env.PATH ?? "").split(delimiter).filter(Boolean).map((directory) => resolve(directory, "bash.exe")),
  ].filter(Boolean);
  return candidates.find((candidate) => existsSync(candidate)) || null;
}

test("runs commands in a persistent PTY and supports incremental reads", async (t) => {
  const store = new TerminalStore({ cwd: process.cwd() });
  t.after(() => store.closeAll());

  const session = store.create({ name: "smoke" });
  const first = await store.run(session.id, outputCommand("TERMINAL_CORE_OK"), 15_000, 1_500);
  assert.match(first.output, /TERMINAL_CORE_OK/);
  assert.equal(first.session.status, "running");
  assert.equal(first.completion, "quiet");
  assert.equal(first.timedOut, false);
  assert.equal(first.exitCodeKnown, true);
  assert.equal(first.exitCode, 0);
  assert.doesNotMatch(first.output, /__SUPER_TERMINAL_/);
  assert.ok(first.commandId);
  assert.ok(first.startedAt <= first.finishedAt);

  await store.write(session.id, outputCommand("TERMINAL_CORE_SECOND_OK"), true);
  const second = await store.waitForQuiet(session.id, {
    since: first.sequence,
    timeoutMs: 15_000,
    quietMs: 1_500,
  });
  assert.match(second.output, /TERMINAL_CORE_SECOND_OK/);
  assert.ok(second.sequence > first.sequence);
  assert.equal(store.snapshot().activeSessionId, session.id);
});

test("serializes concurrent runs on the same session without mixing output", async (t) => {
  const store = new TerminalStore({ cwd: process.cwd() });
  t.after(() => store.closeAll());
  const session = store.create({ name: "serialized" });

  const [first, second] = await Promise.all([
    store.run(session.id, `${outputCommand("SERIAL_FIRST")}; ${sleepCommand(100)}`, 15_000, 1_000),
    store.run(session.id, outputCommand("SERIAL_SECOND"), 15_000, 1_000),
  ]);

  assert.match(first.output, /SERIAL_FIRST/);
  assert.doesNotMatch(first.output, /SERIAL_SECOND/);
  assert.match(second.output, /SERIAL_SECOND/);
  assert.doesNotMatch(second.output, /SERIAL_FIRST/);
  assert.notEqual(first.commandId, second.commandId);
});

test("reports timeout in command lifecycle metadata", async (t) => {
  const store = new TerminalStore({ cwd: process.cwd() });
  t.after(() => store.closeAll());
  const session = store.create({ name: "timeout" });

  const timedOut = await store.run(session.id, sleepCommand(500), 100, 300);
  assert.equal(timedOut.completion, "timeout");
  assert.equal(timedOut.timedOut, true);
  assert.equal(timedOut.exitCodeKnown, false);
});

test("reports cancellation in command lifecycle metadata", async (t) => {
  const store = new TerminalStore({ cwd: process.cwd() });
  t.after(() => store.closeAll());
  const session = store.create({ name: "cancel" });
  const running = store.run(
    session.id,
    `${outputCommand("CANCEL_START")}; ${sleepCommand(5_000)}`,
    5_000,
    10_000,
  );
  for (let attempt = 0; attempt < 40; attempt += 1) {
    await delay(50);
    if (store.read(session.id, { raw: false }).output.includes("CANCEL_START")) break;
  }
  await store.close(session.id);
  const cancelled = await running;
  assert.equal(cancelled.completion, "cancelled");
  assert.equal(cancelled.timedOut, false);
  assert.equal(cancelled.cancelled, true);
  assert.equal(cancelled.exitCodeKnown, false);
});

test("captures nonzero exit codes without leaking the internal marker", async (t) => {
  const store = new TerminalStore({ cwd: process.cwd() });
  t.after(() => store.closeAll());
  const session = store.create({ name: "exit-code" });
  const result = await store.run(session.id, "cmd /c exit 7", 15_000, 1_000);
  assert.equal(result.completion, "quiet");
  assert.equal(result.exitCodeKnown, true);
  assert.equal(result.exitCode, 7);
  assert.doesNotMatch(result.output, /__SUPER_TERMINAL_/);
});

test("ignores PSReadLine history predictions and redraws around command output", async (t) => {
  const { socket, setWrite } = createSyntheticSocket();
  const fakePty = installFakePty(t, socket);
  const store = new TerminalStore({ cwd: process.cwd(), shell: "pwsh" });
  t.after(() => store.closeAll());
  const session = store.create({ name: "history-prediction" });
  internalSession(store, session.id).markReady();

  setWrite((data, callback) => {
    const wrapped = data.replace(/\r$/, "");
    const beginMarker = /__SUPER_TERMINAL_BEGIN_[0-9a-f_]+__/.exec(wrapped)?.[0];
    const marker = /__SUPER_TERMINAL_[0-9a-f_]+__/.exec(wrapped)?.[0];
    assert.ok(beginMarker);
    assert.ok(marker);
    const prediction = "$__superTerminalPreviousExitCode = $LASTEXITCODE; Write-Output 'CANCEL_START'; __SUPER_TERMINAL_deadbeef__:0; Remove-Variable __superTerminalPreviousExitCode -ErrorAction SilentlyContinue";
    const raw = [
      `\x1b[?25l${wrapped}\x1b[1;80H\x1b[?25h`,
      `\x1b[?25l${prediction}\x1b[?25h`,
      `\x1b[m\r\n${beginMarker}\r\nHISTORY_PREDICTION_CLEAN\r\n`,
      `\x1b[16;1H${marker}:0\r\nPS> `,
    ].join("");
    queueMicrotask(() => fakePty.emitData(raw));
    callback?.();
    return true;
  });

  const result = await store.run(session.id, "Write-Output 'HISTORY_PREDICTION_CLEAN'", 1_000, 50);
  assert.match(result.output, /HISTORY_PREDICTION_CLEAN/);
  assert.doesNotMatch(result.output, /__SUPER_TERMINAL_/);
  assert.doesNotMatch(result.output, /CANCEL_START/);
});

test("runs four sessions in parallel with isolated output", async (t) => {
  const store = new TerminalStore({ cwd: process.cwd() });
  t.after(() => store.closeAll());

  const names = ["alpha", "beta", "gamma", "delta"];
  const sessions = names.map((name) => store.create({ name }));
  const results = await Promise.all(
    sessions.map((session, index) => store.run(session.id, outputCommand(`PARALLEL_${index}_${names[index]}`), 15_000, 1_500)),
  );

  results.forEach((result, index) => {
    assert.match(result.output, new RegExp(`PARALLEL_${index}_${names[index]}`));
    assert.equal(result.session.id, sessions[index].id);
  });
  assert.equal(store.list().length, 4);
  assert.equal(store.snapshot().activeSessionId, sessions[3].id);

  store.activate(sessions[0].id);
  const restored = store.read(sessions[0].id, { raw: false });
  assert.match(restored.output, /PARALLEL_0_alpha/);
  assert.doesNotMatch(restored.output, /PARALLEL_1_beta/);

  await store.close(sessions[1].id);
  assert.equal(store.list().length, 3);
  assert.equal(store.read(sessions[2].id, { raw: false }).session.status, "running");
});

test("uses an environment allowlist and supports explicit extra variables", async (t) => {
  const previousSecret = process.env.TERMINAL_TEST_SECRET;
  process.env.TERMINAL_TEST_SECRET = "must-not-leak";
  t.after(() => {
    if (previousSecret === undefined) delete process.env.TERMINAL_TEST_SECRET;
    else process.env.TERMINAL_TEST_SECRET = previousSecret;
  });

  const store = new TerminalStore({
    cwd: process.cwd(),
    env: { TERMINAL_TEST_CUSTOM: "explicit-ok" },
  });
  t.after(() => store.closeAll());
  const session = store.create({ name: "env" });
  const command = "if (Test-Path Env:TERMINAL_TEST_SECRET) { Write-Output 'SECRET_LEAK' } else { Write-Output 'SECRET_CLEAN' }; Write-Output $env:TERMINAL_TEST_CUSTOM; Write-Output $env:TERM; Write-Output $env:COLORTERM";
  const result = await store.run(session.id, command, 15_000, 1_000);

  assert.match(result.output, /SECRET_CLEAN/);
  assert.doesNotMatch(result.output, /^SECRET_LEAK$/m);
  assert.match(result.output, /explicit-ok/);
  assert.match(result.output, /xterm-256color/);
  assert.match(result.output, /truecolor/);
});

test("preserves real output that contains internal wrapper names", async (t) => {
  const store = new TerminalStore({ cwd: process.cwd() });
  t.after(() => store.closeAll());
  const session = store.create({ name: "echo-filter" });
  const result = await store.run(
    session.id,
    "Write-Output 'KEEP __superTerminal OUTPUT'; Write-Output 'KEEP __super_terminal_code OUTPUT'; Write-Output 'KEEP $__superTerminalPreviousExitCode = $LASTEXITCODE; payload; Remove-Variable __superTerminalPreviousExitCode,__superTerminalCode -ErrorAction SilentlyContinue OUTPUT'",
    15_000,
    1_000,
  );

  assert.match(result.output, /KEEP __superTerminal OUTPUT/);
  assert.match(result.output, /KEEP __super_terminal_code OUTPUT/);
  assert.ok(
    result.output.includes("KEEP $__superTerminalPreviousExitCode = $LASTEXITCODE; payload; Remove-Variable __superTerminalPreviousExitCode,__superTerminalCode -ErrorAction SilentlyContinue OUTPUT"),
    result.output,
  );
  assert.doesNotMatch(result.output, /__SUPER_TERMINAL_/);
});

test("bounds retained output chunks", async (t) => {
  const store = new TerminalStore({
    cwd: process.cwd(),
    maxOutputChunks: 2,
  });
  t.after(() => store.closeAll());
  const session = store.create({ name: "bounded" });

  await store.run(session.id, "1..10 | ForEach-Object { Write-Output $_; Start-Sleep -Milliseconds 20 }", 15_000, 1_000);
  assert.ok(store.read(session.id).session.outputChunks <= 2);
});

test("rejects writes larger than the pending write limit", async (t) => {
  const store = new TerminalStore({
    cwd: process.cwd(),
    maxPendingWriteBytes: 8,
  });
  t.after(() => store.closeAll());
  const session = store.create({ name: "write-limit" });
  await assert.rejects(
    store.write(session.id, "123456789"),
    (error: unknown) => error instanceof TerminalError && error.code === "write_too_large",
  );
});

test("kills child processes when a session is closed", { timeout: 30_000 }, async (t) => {
  const store = new TerminalStore({ cwd: process.cwd() });
  const session = store.create({ name: "process-tree" });
  let childPid: number | undefined;
  t.after(async () => {
    if (childPid && isProcessRunning(childPid)) {
      try {
        process.kill(childPid);
      } catch {
        // Already gone.
      }
    }
    await store.closeAll();
  });

  const command = "$p = Start-Process -FilePath (Get-Process -Id $PID).Path -ArgumentList '-NoProfile','-NoLogo','-Command','Start-Sleep -Seconds 60' -PassThru; Write-Output ('CHILD_PID=' + $p.Id)";
  await store.write(session.id, command, true);
  let output = "";
  for (let attempt = 0; attempt < 100; attempt += 1) {
    await delay(100);
    output = store.read(session.id, { raw: false }).output;
    const match = /CHILD_PID=(\d+)/.exec(output);
    childPid = match ? Number(match[1]) : undefined;
    if (childPid) break;
  }
  assert.ok(childPid && Number.isInteger(childPid), output);
  assert.equal(isProcessRunning(childPid!), true);

  await store.close(session.id);
  for (let attempt = 0; attempt < 30 && isProcessRunning(childPid!); attempt += 1) {
    await delay(100);
  }
  assert.equal(isProcessRunning(childPid!), false, `child process ${childPid} survived session close`);
});

test("kills child processes that outlive an exited shell", { timeout: 30_000 }, async (t) => {
  const store = new TerminalStore({ cwd: process.cwd() });
  const session = store.create({ name: "orphaned-process-tree" });
  let childPid: number | undefined;
  t.after(async () => {
    if (childPid && isProcessRunning(childPid)) {
      try {
        process.kill(childPid);
      } catch {
        // Already gone.
      }
    }
    await store.closeAll();
  });

  const command = "$p = Start-Process -FilePath (Get-Process -Id $PID).Path -ArgumentList '-NoProfile','-NoLogo','-Command','Start-Sleep -Seconds 60' -PassThru; Write-Output ('CHILD_PID=' + $p.Id); exit";
  await store.write(session.id, command, true);
  for (let attempt = 0; attempt < 100; attempt += 1) {
    await delay(100);
    const output = store.read(session.id, { raw: false }).output;
    const match = /CHILD_PID=(\d+)/.exec(output);
    childPid = match ? Number(match[1]) : undefined;
    if (childPid && store.read(session.id).session.status === "exited") break;
  }
  assert.ok(childPid && Number.isInteger(childPid), store.read(session.id, { raw: false }).output);
  assert.equal(store.read(session.id).session.status, "exited");
  assert.equal(isProcessRunning(childPid!), true);

  await store.close(session.id);
  for (let attempt = 0; attempt < 30 && isProcessRunning(childPid!); attempt += 1) {
    await delay(100);
  }
  assert.equal(isProcessRunning(childPid!), false, `orphaned child process ${childPid} survived session close`);
});

test("enforces the configured session limit", (t) => {
  const store = new TerminalStore({ cwd: process.cwd(), maxSessions: 2 });
  t.after(() => store.closeAll());
  store.create({ name: "one" });
  store.create({ name: "two" });
  assert.throws(
    () => store.create({ name: "three" }),
    (error: unknown) => error instanceof TerminalError && error.code === "session_limit",
  );
});

test("cleans recorded descendants when recycling an exited session", (t) => {
  const { store, session } = createReadyStoreWithSocket(t, createSyntheticSocket().socket, {
    maxSessions: 1,
  });
  const originalKill = process.kill;
  const killed: number[] = [];
  process.kill = ((pid: number) => {
    killed.push(pid);
    return true;
  }) as typeof process.kill;
  t.after(() => {
    process.kill = originalKill;
  });

  const descendantPid = 123_456_789;
  session.status = "exited";
  session.knownDescendants = [descendantPid];
  const replacement = store.create({ name: "replacement" });

  assert.deepEqual(store.list().map((entry) => entry.id), [replacement.id]);
  assert.ok(killed.includes(descendantPid), "recycling an exited session must clean its recorded descendants");
});

test("does not create a session when resolving for read-only operations", (t) => {
  const store = new TerminalStore({ cwd: process.cwd() });
  t.after(() => store.closeAll());
  assert.throws(
    () => store.resolveSessionId(undefined, false),
    (error: unknown) => error instanceof TerminalError && error.code === "session_not_found",
  );
  assert.equal(store.list().length, 0);
});

test("returns a structured error for unknown sessions", (t) => {
  const store = new TerminalStore({ cwd: process.cwd() });
  t.after(() => store.closeAll());
  assert.throws(
    () => store.read("term_missing"),
    (error: unknown) => error instanceof TerminalError && error.code === "session_not_found",
  );
});

test("rejects non-Windows platforms with unsupported_platform", (t) => {
  const descriptor = Object.getOwnPropertyDescriptor(process, "platform");
  assert.ok(descriptor);
  const fakePty = installFakePty(t, createSyntheticSocket().socket);
  Object.defineProperty(process, "platform", { value: "linux" });
  try {
    assert.throws(
      () => new TerminalStore({ cwd: process.cwd() }),
      (error: unknown) => error instanceof TerminalError && error.code === "unsupported_platform",
    );
    assert.equal(fakePty.spawnCalls(), 0, "non-Windows startup must not spawn a child process");
  } finally {
    Object.defineProperty(process, "platform", descriptor);
  }
});

test("rejects Windows PowerShell 5.1", () => {
  assert.throws(
    () => new TerminalStore({ cwd: process.cwd(), shell: "powershell.exe" }),
    (error: unknown) => error instanceof TerminalError && error.code === "unsupported_shell",
  );
});

test("resolves a bare shell command name to an executable", async (t) => {
  const store = new TerminalStore({ cwd: process.cwd(), shell: "pwsh" });
  t.after(() => store.closeAll());
  const session = store.create({ name: "bare-shell" });
  assert.notEqual(session.shell, "pwsh");
  assert.match(session.shell, /pwsh\.exe$/i);
  await store.write(session.id, outputCommand("BARE_SHELL_OK"), true);
  let output = "";
  for (let attempt = 0; attempt < 100; attempt += 1) {
    await delay(100);
    output = store.read(session.id, { raw: false }).output;
    if (output.includes("BARE_SHELL_OK")) break;
  }
  assert.match(output, /BARE_SHELL_OK/);
});

test("reports spawn_failed when the shell executable cannot be resolved", async (t) => {
  const store = new TerminalStore({ cwd: process.cwd(), shell: "super-terminal-missing-shell" });
  t.after(() => store.closeAll());
  assert.throws(
    () => store.create({ name: "missing-shell" }),
    (error: unknown) => error instanceof TerminalError && error.code === "spawn_failed",
  );
});

test("fails fast when the pinned ConPTY input socket shape is unavailable", (t) => {
  installFakePty(t, undefined);
  const store = new TerminalStore({ cwd: process.cwd(), shell: "pwsh" });
  t.after(() => store.closeAll());
  assert.throws(
    () => store.create({ name: "unsupported-backend" }),
    (error: unknown) => error instanceof TerminalError && error.code === "unsupported_pty_backend",
  );
});

for (const code of ["EAGAIN", "EWOULDBLOCK"] as const) {
  test(`retries ${code} write callbacks without treating false as completion`, async (t) => {
    const { socket, setWrite } = createSyntheticSocket();
    const payloads: string[] = [];
    let attempts = 0;
    setWrite((data, callback) => {
      attempts += 1;
      payloads.push(data);
      queueMicrotask(() => {
        if (attempts === 1) {
          callback?.(Object.assign(new Error("try again"), { code }));
        } else {
          callback?.();
        }
      });
      return false;
    });
    const { store, sessionId } = createReadyStoreWithSocket(t, socket);

    await store.write(sessionId, "payload");
    assert.equal(attempts, 2);
    assert.deepEqual(payloads, ["payload", "payload"], "retry must resend the complete unaccepted payload");
  });
}

test("retries write-returned:false plus error-event:EAGAIN", async (t) => {
  const { socket, setWrite } = createSyntheticSocket();
  let attempts = 0;
  setWrite((_data, callback) => {
    attempts += 1;
    if (attempts === 1) {
      queueMicrotask(() => socket.emit("error", Object.assign(new Error("try again"), { code: "EAGAIN" })));
    } else {
      queueMicrotask(() => callback?.());
    }
    return false;
  });
  const { store, sessionId } = createReadyStoreWithSocket(t, socket);

  await store.write(sessionId, "payload");
  assert.equal(attempts, 2);
});

test("does not retry write-returned:false when the callback succeeds", async (t) => {
  const { socket, setWrite } = createSyntheticSocket();
  let attempts = 0;
  setWrite((_data, callback) => {
    attempts += 1;
    queueMicrotask(() => callback?.());
    return false;
  });
  const { store, sessionId } = createReadyStoreWithSocket(t, socket);

  await store.write(sessionId, "payload");
  assert.equal(attempts, 1);
});

test("retries synchronous EAGAIN throws from the ConPTY socket", async (t) => {
  const { socket, setWrite } = createSyntheticSocket();
  let attempts = 0;
  setWrite((_data, callback) => {
    attempts += 1;
    if (attempts === 1) throw Object.assign(new Error("try again"), { code: "EAGAIN" });
    queueMicrotask(() => callback?.());
    return false;
  });
  const { store, sessionId } = createReadyStoreWithSocket(t, socket);

  await store.write(sessionId, "payload");
  assert.equal(attempts, 2);
});

test("rejects synchronous fatal throws from the ConPTY socket", async (t) => {
  const { socket, setWrite } = createSyntheticSocket();
  setWrite(() => {
    throw Object.assign(new Error("sync failure"), { code: "EIO" });
  });
  const { store, sessionId } = createReadyStoreWithSocket(t, socket);

  await assert.rejects(
    store.write(sessionId, "payload"),
    (error: unknown) => error instanceof TerminalError && error.code === "write_failed",
  );
});

test("ignores duplicate callbacks for a completed write", async (t) => {
  const { socket, setWrite } = createSyntheticSocket();
  let attempts = 0;
  setWrite((_data, callback) => {
    attempts += 1;
    queueMicrotask(() => {
      callback?.();
      callback?.();
    });
    return true;
  });
  const { store, sessionId, session } = createReadyStoreWithSocket(t, socket);

  const first = (store as any).writeNow(session, "first", false) as Promise<unknown>;
  const second = (store as any).writeNow(session, "second", false) as Promise<unknown>;
  await Promise.all([first, second]);
  assert.equal(attempts, 2);
  assert.equal(session.pendingWrites.length, 0);
  assert.equal(session.pendingWriteBytes, 0);
});

test("times out a ConPTY write when the socket never calls back", async (t) => {
  const { socket, setWrite } = createSyntheticSocket();
  setWrite((_data, callback) => {
    void callback;
    return false;
  });
  const { store, sessionId, session } = createReadyStoreWithSocket(t, socket, {
    writeTimeoutMs: 20,
  });

  await assert.rejects(
    store.write(sessionId, "payload"),
    (error: unknown) => error instanceof TerminalError && error.code === "write_timeout",
  );
  assert.equal(session.writeDeadlineTimer, undefined);
  await assert.rejects(
    store.write(sessionId, "future"),
    (error: unknown) => error instanceof TerminalError && error.code === "write_timeout",
  );
});

test("times out a ConPTY write after continuous EAGAIN retries", async (t) => {
  const { socket, setWrite } = createSyntheticSocket();
  let attempts = 0;
  setWrite((_data, callback) => {
    attempts += 1;
    queueMicrotask(() => callback?.(Object.assign(new Error("try again"), { code: "EAGAIN" })));
    return false;
  });
  const { store, sessionId, session } = createReadyStoreWithSocket(t, socket, {
    writeTimeoutMs: 60,
  });

  const startedAt = Date.now();
  await assert.rejects(
    store.write(sessionId, "payload"),
    (error: unknown) => error instanceof TerminalError && error.code === "write_timeout",
  );
  assert.ok(Date.now() - startedAt < 1_000, "writeTimeoutMs must bound the complete retry sequence");
  assert.ok(attempts >= 2, "expected at least one EAGAIN retry before the deadline");
  assert.equal(session.pendingWrites.length, 0);
  assert.equal(session.pendingWriteBytes, 0);
  assert.equal(session.writeFlushTimer, undefined);
  assert.equal(session.writeDeadlineTimer, undefined);
  await assert.rejects(
    store.write(sessionId, "future"),
    (error: unknown) => error instanceof TerminalError && error.code === "write_timeout",
  );
});

test("clears a pending EAGAIN retry timer when the session closes", async (t) => {
  const { socket, setWrite } = createSyntheticSocket();
  let attempts = 0;
  setWrite((_data, callback) => {
    attempts += 1;
    queueMicrotask(() => callback?.(Object.assign(new Error("try again"), { code: "EAGAIN" })));
    return false;
  });
  const { store, sessionId, session } = createReadyStoreWithSocket(t, socket);

  const write = store.write(sessionId, "payload");
  const rejected = assert.rejects(
    write,
    (error: unknown) => error instanceof TerminalError && error.code === "session_closing",
  );
  for (let attempt = 0; attempt < 100 && !session.writeFlushTimer; attempt += 1) await delay(1);
  assert.ok(session.writeFlushTimer);

  await store.close(sessionId);
  await rejected;
  await delay(30);
  assert.equal(attempts, 1);
  assert.equal(session.writeFlushTimer, undefined);
  assert.equal(session.writeDeadlineTimer, undefined);
});

test("rejects in-flight and future writes after a fatal ConPTY socket error", async (t) => {
  const { socket, setWrite } = createSyntheticSocket();
  let attempts = 0;
  setWrite(() => {
    attempts += 1;
    queueMicrotask(() => socket.emit("error", Object.assign(new Error("broken pipe"), { code: "EIO" })));
    return false;
  });
  const { store, sessionId } = createReadyStoreWithSocket(t, socket);

  const first = store.write(sessionId, "first");
  const second = store.write(sessionId, "second");
  await assert.rejects(first, (error: unknown) => error instanceof TerminalError && error.code === "write_failed");
  await assert.rejects(second, (error: unknown) => error instanceof TerminalError && error.code === "write_failed");
  assert.equal(attempts, 1);
});

test("cancels in-flight and queued deferred writes before close", async (t) => {
  const { socket, setWrite } = createSyntheticSocket();
  setWrite((_data, callback) => {
    void callback;
    return false;
  });
  const { store, sessionId, session } = createReadyStoreWithSocket(t, socket, {
    cwd: process.cwd(),
    maxPendingWriteBytes: 16,
  });

  const first = (store as any).writeNow(session, "first", false) as Promise<unknown>;
  const second = (store as any).writeNow(session, "second", false) as Promise<unknown>;
  const lateFinish = session.activeWrite.finish;
  assert.equal(session.pendingWrites.length, 2);
  assert.equal(session.pendingWriteBytes, 11);

  const firstRejected = assert.rejects(
    first,
    (error: unknown) => error instanceof TerminalError && error.code === "session_closing",
  );
  const secondRejected = assert.rejects(
    second,
    (error: unknown) => error instanceof TerminalError && error.code === "session_closing",
  );
  await store.close(sessionId);
  await Promise.all([firstRejected, secondRejected]);
  assert.equal(session.pendingWrites.length, 0);
  assert.equal(session.pendingWriteBytes, 0);
  assert.equal(session.writeFlushTimer, undefined);
  assert.equal(session.writeDeadlineTimer, undefined);
  assert.doesNotThrow(() => lateFinish());
  assert.doesNotThrow(() => lateFinish(new Error("late EOF")));
});

test("counts in-flight bytes toward the pending write limit", async (t) => {
  const { socket, setWrite } = createSyntheticSocket();
  setWrite((_data, callback) => {
    void callback;
    return false;
  });
  const { store, sessionId, session } = createReadyStoreWithSocket(t, socket, {
    cwd: process.cwd(),
    maxPendingWriteBytes: 8,
  });

  const first = (store as any).writeNow(session, "123456", false) as Promise<unknown>;
  assert.equal(session.pendingWriteBytes, 6);
  await assert.rejects(
    (store as any).writeNow(session, "789", false) as Promise<unknown>,
    (error: unknown) => error instanceof TerminalError && error.code === "write_queue_limit",
  );
  session.activeWrite.finish();
  await first;
  assert.equal(session.pendingWriteBytes, 0);
  assert.ok(sessionId);
});

test("run waits for the ConPTY write callback before waiting for quiet", async (t) => {
  const { socket, setWrite } = createSyntheticSocket();
  let written = "";
  setWrite((data, callback) => {
    written = data;
    void callback;
    return false;
  });
  const { store, sessionId, session, emitData } = createReadyStoreWithSocket(t, socket);

  let settled = false;
  const running = store.run(sessionId, "Write-Output 'RUN_FLUSH'", 100, 50).then((result) => {
    settled = true;
    return result;
  });
  for (let attempt = 0; attempt < 100 && !session.activeWrite; attempt += 1) await delay(1);
  assert.ok(session.activeWrite);
  await delay(30);
  assert.equal(settled, false);
  session.activeWrite.finish();
  const beginMarker = /__SUPER_TERMINAL_BEGIN_[0-9a-f_]+__/.exec(written)?.[0];
  const marker = /__SUPER_TERMINAL_[0-9a-f_]+__/.exec(written)?.[0];
  assert.ok(beginMarker);
  assert.ok(marker);
  emitData(`\x1b[m\r\n${beginMarker}\r\nRUN_FLUSH\r\n${marker}:0\r\n`);
  const result = await running;
  assert.equal(result.completion, "quiet");
});

test("run waits for the completion marker instead of returning on an early quiet gap", async (t) => {
  const { socket, setWrite } = createSyntheticSocket();
  const fakePty = installFakePty(t, socket);
  const store = new TerminalStore({ cwd: process.cwd(), shell: "pwsh" });
  t.after(() => store.closeAll());
  const session = store.create({ name: "late-command" });
  internalSession(store, session.id).markReady();

  setWrite((data, callback) => {
    const wrapped = data.replace(/\r$/, "");
    const beginMarker = /__SUPER_TERMINAL_BEGIN_[0-9a-f_]+__/.exec(wrapped)?.[0];
    const marker = /__SUPER_TERMINAL_[0-9a-f_]+__/.exec(wrapped)?.[0];
    assert.ok(beginMarker);
    assert.ok(marker);
    queueMicrotask(() => fakePty.emitData(`\x1b[?25l${wrapped}\x1b[?25h`));
    setTimeout(() => {
      fakePty.emitData(`\x1b[m\r\n${beginMarker}\r\nLATE_COMMAND_OK\r\n${marker}:0\r\n`);
    }, 150);
    callback?.();
    return true;
  });

  const startedAt = Date.now();
  const result = await store.run(session.id, "Write-Output 'LATE_COMMAND_OK'", 1_000, 50);
  assert.ok(Date.now() - startedAt >= 120, "run returned before the command completion marker");
  assert.match(result.output, /LATE_COMMAND_OK/);
  assert.equal(result.exitCodeKnown, true);
  assert.equal(result.exitCode, 0);
});

test("applies real ConPTY callback backpressure while preserving FIFO output", { timeout: 30_000 }, async (t) => {
  const store = new TerminalStore({
    cwd: process.cwd(),
    maxPendingWriteBytes: 8 * 1024 * 1024,
    maxOutputBytes: 16 * 1024 * 1024,
    maxOutputChunks: 65_536,
  });
  t.after(() => store.closeAll());
  const session = store.create({ name: "conpty-stress" });
  const internal = internalSession(store, session.id);
  const socket = internal.inputSocket;
  assert.ok(socket);

  const originalWrite = socket.write;
  let falseWrites = 0;
  socket.write = function (this: unknown, ...args: any[]) {
    const result = originalWrite.apply(this, args as any);
    if (!result) falseWrites += 1;
    return result;
  } as typeof socket.write;

  await store.write(session.id, "Remove-Module PSReadLine -ErrorAction SilentlyContinue; Write-Output 'STRESS_SLEEP'; Start-Sleep -Seconds 2", true);
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (store.read(session.id, { raw: true }).output.includes("STRESS_SLEEP")) break;
    await delay(20);
  }

  const chunkCount = 24;
  const chunkBytes = 64 * 1024;
  let maxWritableLength = 0;
  const sampler = setInterval(() => {
    maxWritableLength = Math.max(maxWritableLength, socket.writableLength || 0);
  }, 1);
  try {
    await Promise.all(Array.from({ length: chunkCount }, (_, index) => store.write(
      session.id,
      `Write-Output ('STRESS_' + ${index}); #${"x".repeat(chunkBytes)}`,
      true,
    )));
  } finally {
    clearInterval(sampler);
  }

  const completed = await store.run(session.id, "Write-Output 'STRESS_DONE'", 15_000, 1_000);
  assert.match(completed.output, /STRESS_DONE/);
  const output = store.read(session.id, { raw: true }).output;
  const sequence = [...output.matchAll(/STRESS_(\d+)/g)].map((match) => Number(match[1]));
  assert.deepEqual(sequence, Array.from({ length: chunkCount }, (_, index) => index));
  assert.ok(falseWrites > 0, "expected ConPTY backpressure to return false at least once");
  assert.ok(maxWritableLength < chunkCount * chunkBytes, "writableLength grew with the number of write calls");
  assert.ok(maxWritableLength <= 256 * 1024, `unexpected ConPTY buffering: ${maxWritableLength} bytes`);
});

test("cancels a blocked 8 MiB ConPTY write before closing", { timeout: 10_000 }, async (t) => {
  const store = new TerminalStore({
    cwd: process.cwd(),
    maxPendingWriteBytes: 16 * 1024 * 1024,
    maxOutputBytes: 16 * 1024 * 1024,
  });
  t.after(() => store.closeAll());
  const session = store.create({ name: "blocked-close" });
  await store.write(session.id, "Start-Sleep -Seconds 10", true);
  const internal = internalSession(store, session.id);

  const write = store.write(session.id, "x".repeat(8 * 1024 * 1024));
  const rejected = assert.rejects(
    write,
    (error: unknown) => error instanceof TerminalError && error.code === "session_closing",
  );
  for (let attempt = 0; attempt < 100 && !internal.activeWrite; attempt += 1) await delay(10);
  assert.ok(internal.activeWrite, "the large write never reached the ConPTY socket");

  const startedAt = Date.now();
  await store.close(session.id);
  await rejected;
  assert.ok(Date.now() - startedAt < 3_000, "close waited for the blocked write callback");
  await delay(100);
});

test("supports Windows Git Bash custom shell exit codes and allowlisted environment", { skip: !findGitBash(), timeout: 30_000 }, async (t) => {
  const bash = findGitBash();
  assert.ok(bash);
  const values: Record<string, string> = {
    HOME: "/c/TerminalTest/home",
    USER: "terminal-test",
    LANG: "en_US.UTF-8",
    TMPDIR: "/c/TerminalTest/tmp",
    SSH_AUTH_SOCK: "C:/TerminalTest/agent.sock",
  };
  const previous = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries(values)) {
    previous.set(key, process.env[key]);
    process.env[key] = value;
  }
  t.after(() => {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  const store = new TerminalStore({
    cwd: process.cwd(),
    shell: bash,
    args: ["--noprofile", "--norc"],
  });
  t.after(() => store.closeAll());
  const session = store.create({ name: "git-bash" });

  const exit = await store.run(session.id, "bash -c 'exit 7'", 15_000, 1_000);
  assert.equal(exit.completion, "quiet");
  assert.equal(exit.exitCodeKnown, true);
  assert.equal(exit.exitCode, 7);

  const env = await store.run(
    session.id,
    "printf '%s\\n' \"$HOME\" \"$USER\" \"$LANG\" \"$TMPDIR\" \"$SSH_AUTH_SOCK\"",
    15_000,
    1_000,
  );
  for (const value of Object.values(values)) assert.ok(env.output.includes(value), env.output);
});
