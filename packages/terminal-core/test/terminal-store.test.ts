import assert from "node:assert/strict";
import test from "node:test";
import { TerminalError, TerminalStore } from "../src/terminal-store.ts";

const powershell = process.platform === "win32"
  ? {}
  : { shell: process.env.SHELL || "/bin/bash", args: [] as string[] };

test("runs commands in a persistent PTY and supports incremental reads", async (t) => {
  const store = new TerminalStore({ cwd: process.cwd(), ...powershell });
  t.after(() => store.closeAll());

  const session = store.create({ name: "smoke" });
  const first = await store.run(session.id, "Write-Output 'TERMINAL_CORE_OK'", 15_000, 500);
  assert.match(first.output, /TERMINAL_CORE_OK/);
  assert.equal(first.session.status, "running");

  store.write(session.id, "Write-Output 'TERMINAL_CORE_SECOND_OK'", true);
  const second = await store.waitForQuiet(session.id, {
    since: first.sequence,
    timeoutMs: 15_000,
    quietMs: 500,
  });
  assert.match(second.output, /TERMINAL_CORE_SECOND_OK/);
  assert.ok(second.sequence > first.sequence);
  assert.equal(store.snapshot().activeSessionId, session.id);
});

test("runs four sessions in parallel with isolated output", async (t) => {
  const store = new TerminalStore({ cwd: process.cwd(), ...powershell });
  t.after(() => store.closeAll());

  const names = ["alpha", "beta", "gamma", "delta"];
  const sessions = names.map((name) => store.create({ name }));
  const results = await Promise.all(
    sessions.map((session, index) => store.run(session.id, `Write-Output 'PARALLEL_${index}_${names[index]}'`, 15_000, 500)),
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

  store.close(sessions[1].id);
  assert.equal(store.list().length, 3);
  assert.equal(store.read(sessions[2].id, { raw: false }).session.status, "running");
});

test("enforces the configured session limit", (t) => {
  const store = new TerminalStore({ cwd: process.cwd(), ...powershell, maxSessions: 2 });
  t.after(() => store.closeAll());
  store.create({ name: "one" });
  store.create({ name: "two" });
  assert.throws(
    () => store.create({ name: "three" }),
    (error: unknown) => error instanceof TerminalError && error.code === "session_limit",
  );
});

test("returns a structured error for unknown sessions", (t) => {
  const store = new TerminalStore({ cwd: process.cwd(), ...powershell });
  t.after(() => store.closeAll());
  assert.throws(
    () => store.read("term_missing"),
    (error: unknown) => error instanceof TerminalError && error.code === "session_not_found",
  );
});
