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
  const first = await store.run(session.id, "Write-Output 'ZCODE_TERMINAL_OK'", 15_000, 500);
  assert.match(first.output, /ZCODE_TERMINAL_OK/);
  assert.equal(first.session.status, "running");

  store.write(session.id, "Write-Output 'ZCODE_SECOND_OK'", true);
  const second = await store.waitForQuiet(session.id, {
    since: first.sequence,
    timeoutMs: 15_000,
    quietMs: 500,
  });
  assert.match(second.output, /ZCODE_SECOND_OK/);
  assert.ok(second.sequence > first.sequence);
  assert.equal(store.snapshot().activeSessionId, session.id);
});

test("keeps earlier sessions alive when another session is created", async (t) => {
  const store = new TerminalStore({ cwd: process.cwd(), ...powershell });
  t.after(() => store.closeAll());

  const first = store.create({ name: "first" });
  await store.run(first.id, "Write-Output 'FIRST_SESSION_MARKER'", 15_000, 250);
  const second = store.create({ name: "second" });

  assert.equal(store.list().length, 2);
  assert.equal(store.snapshot().activeSessionId, second.id);
  store.activate(first.id);
  const restored = store.read(first.id, { raw: false });
  assert.match(restored.output, /FIRST_SESSION_MARKER/, JSON.stringify(restored));
  assert.equal(restored.session.status, "running");
});

test("bounds retained output and reports truncated history", async (t) => {
  const store = new TerminalStore({
    cwd: process.cwd(),
    ...powershell,
    maxOutputBytes: 512,
  });
  t.after(() => store.closeAll());

  const session = store.create({ name: "bounded" });
  await store.run(session.id, "Write-Output ('x' * 5000)", 15_000, 250);
  const result = store.read(session.id, { since: 0, raw: false });

  assert.ok(result.session.outputBytes <= 512);
  assert.equal(result.truncated, true);
  assert.match(result.output, /x{20,}/);
});

test("returns a structured error for unknown sessions", (t) => {
  const store = new TerminalStore({ cwd: process.cwd(), ...powershell });
  t.after(() => store.closeAll());
  assert.throws(
    () => store.read("term_missing"),
    (error: unknown) => error instanceof TerminalError && error.code === "session_not_found",
  );
});
