import assert from "node:assert/strict";
import test from "node:test";
import { TerminalError, TerminalStore } from "../src/terminal-store.ts";

const isWindows = process.platform === "win32";
const shellOptions = isWindows
  ? {}
  : { shell: process.env.SHELL || "/bin/bash", args: [] as string[] };

function quote(value: string): string {
  return isWindows ? `'${value.replaceAll("'", "''")}'` : `'${value.replaceAll("'", `'\\''`)}'`;
}

function outputCommand(marker: string): string {
  return isWindows ? `Write-Output ${quote(marker)}` : `printf '%s\\n' ${quote(marker)}`;
}

function sleepCommand(milliseconds: number): string {
  return isWindows ? `Start-Sleep -Milliseconds ${milliseconds}` : `sleep ${(milliseconds / 1000).toFixed(3)}`;
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function isProcessRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

test("runs commands in a persistent PTY and supports incremental reads", async (t) => {
  const store = new TerminalStore({ cwd: process.cwd(), ...shellOptions });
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
  const store = new TerminalStore({ cwd: process.cwd(), ...shellOptions });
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
  const store = new TerminalStore({ cwd: process.cwd(), ...shellOptions });
  t.after(() => store.closeAll());
  const session = store.create({ name: "timeout" });

  const timedOut = await store.run(session.id, sleepCommand(500), 100, 300);
  assert.equal(timedOut.completion, "timeout");
  assert.equal(timedOut.timedOut, true);
  assert.equal(timedOut.exitCodeKnown, false);
});

test("reports cancellation in command lifecycle metadata", async (t) => {
  const store = new TerminalStore({ cwd: process.cwd(), ...shellOptions });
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
  const store = new TerminalStore({ cwd: process.cwd(), ...shellOptions });
  t.after(() => store.closeAll());
  const session = store.create({ name: "exit-code" });
  const command = isWindows ? "cmd /c exit 7" : "sh -c 'exit 7'";
  const result = await store.run(session.id, command, 15_000, 1_000);
  assert.equal(result.completion, "quiet");
  assert.equal(result.exitCodeKnown, true);
  assert.equal(result.exitCode, 7);
  assert.doesNotMatch(result.output, /__SUPER_TERMINAL_/);
});

test("runs four sessions in parallel with isolated output", async (t) => {
  const store = new TerminalStore({ cwd: process.cwd(), ...shellOptions });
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
    ...shellOptions,
    env: { TERMINAL_TEST_CUSTOM: "explicit-ok" },
  });
  t.after(() => store.closeAll());
  const session = store.create({ name: "env" });
  const command = isWindows
    ? "if (Test-Path Env:TERMINAL_TEST_SECRET) { Write-Output 'SECRET_LEAK' } else { Write-Output 'SECRET_CLEAN' }; Write-Output $env:TERMINAL_TEST_CUSTOM"
    : "if [ -n \"$TERMINAL_TEST_SECRET\" ]; then echo SECRET_LEAK; else echo SECRET_CLEAN; fi; printf '%s\\n' \"$TERMINAL_TEST_CUSTOM\"";
  const result = await store.run(session.id, command, 15_000, 1_000);

  assert.match(result.output, /SECRET_CLEAN/);
  assert.doesNotMatch(result.output, /^SECRET_LEAK$/m);
  assert.match(result.output, /explicit-ok/);
});

test("bounds retained output chunks", async (t) => {
  const store = new TerminalStore({
    cwd: process.cwd(),
    ...shellOptions,
    maxOutputChunks: 2,
  });
  t.after(() => store.closeAll());
  const session = store.create({ name: "bounded" });

  const command = isWindows
    ? "1..10 | ForEach-Object { Write-Output $_; Start-Sleep -Milliseconds 20 }"
    : "for i in 1 2 3 4 5 6 7 8 9 10; do echo $i; sleep 0.02; done";
  await store.run(session.id, command, 15_000, 1_000);
  assert.ok(store.read(session.id).session.outputChunks <= 2);
});

test("rejects writes larger than the pending write limit", async (t) => {
  const store = new TerminalStore({
    cwd: process.cwd(),
    ...shellOptions,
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
  const store = new TerminalStore({ cwd: process.cwd(), ...shellOptions });
  const session = store.create({ name: "process-tree" });
  let childPid: number | undefined;
  t.after(async () => {
    if (childPid && isProcessRunning(childPid)) {
      try {
        process.kill(childPid, "SIGKILL");
      } catch {
        // Already gone.
      }
    }
    await store.closeAll();
  });

  const command = isWindows
    ? "$p = Start-Process -FilePath (Get-Process -Id $PID).Path -ArgumentList '-NoProfile','-NoLogo','-Command','Start-Sleep -Seconds 60' -PassThru; Write-Output ('CHILD_PID=' + $p.Id)"
    : "sleep 60 & echo 'CHILD_PID='$!";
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

test("enforces the configured session limit", (t) => {
  const store = new TerminalStore({ cwd: process.cwd(), ...shellOptions, maxSessions: 2 });
  t.after(() => store.closeAll());
  store.create({ name: "one" });
  store.create({ name: "two" });
  assert.throws(
    () => store.create({ name: "three" }),
    (error: unknown) => error instanceof TerminalError && error.code === "session_limit",
  );
});

test("does not create a session when resolving for read-only operations", (t) => {
  const store = new TerminalStore({ cwd: process.cwd(), ...shellOptions });
  t.after(() => store.closeAll());
  assert.throws(
    () => store.resolveSessionId(undefined, false),
    (error: unknown) => error instanceof TerminalError && error.code === "session_not_found",
  );
  assert.equal(store.list().length, 0);
});

test("returns a structured error for unknown sessions", (t) => {
  const store = new TerminalStore({ cwd: process.cwd(), ...shellOptions });
  t.after(() => store.closeAll());
  assert.throws(
    () => store.read("term_missing"),
    (error: unknown) => error instanceof TerminalError && error.code === "session_not_found",
  );
});

test("rejects Windows PowerShell 5.1", { skip: !isWindows }, () => {
  assert.throws(
    () => new TerminalStore({ cwd: process.cwd(), shell: "powershell.exe" }),
    (error: unknown) => error instanceof TerminalError && error.code === "unsupported_shell",
  );
});

test("resolves a bare shell command name to an executable", { skip: !isWindows }, async (t) => {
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
