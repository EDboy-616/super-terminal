import { expect, test } from "@playwright/test";

test.beforeEach(async ({ context }) => {
  await context.addInitScript(() => {
    window.__clipboardWrites = [];
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: async (text) => {
          window.__clipboardWrites.push(String(text));
        },
      },
    });
  });
});

async function waitForPanel(page, title = "alpha") {
  const frame = page.frameLocator("#panel");
  await expect(frame.locator("#session-title")).toHaveText(title);
  await expect(frame.locator("#loading-overlay")).toBeHidden();
  await expect(frame.locator("#terminal-container .xterm")).toBeVisible();
  await expect.poll(() => page.evaluate(() => window.mockTerminalHost?.getState().initialized)).toBe(true);
  await expect.poll(() => page.evaluate(() => window.mockTerminalHost?.getState().subscribed)).toBe(true);
  await expect.poll(() => page.evaluate(() => {
    const generation = window.mockTerminalHost?.getState().generation;
    return window.mockTerminalHost?.getToolCalls("terminal_read")
      .filter((call) => call.generation === generation).length;
  })).toBeGreaterThanOrEqual(2);
  return frame;
}

async function openPanel(page) {
  await page.goto("/");
  return waitForPanel(page);
}

async function getToolCalls(page, name) {
  return page.evaluate((toolName) => window.mockTerminalHost.getToolCalls(toolName), name);
}

test("loads the real panel through the MCP Apps bridge", async ({ page }) => {
  const frame = await openPanel(page);

  await expect(frame.locator(".terminal-brand strong")).toHaveText("PERSISTENT TERMINAL");
  await expect(frame.locator(".session-tab")).toHaveCount(2);
  await expect(frame.locator('[data-session-id="alpha"]')).toHaveAttribute("aria-selected", "true");
  await expect(frame.locator('[data-session-id="beta"]')).toHaveAttribute("aria-selected", "false");
  await expect(frame.locator("#session-index")).toHaveText("ACTIVE SESSION / 01");
  await expect(frame.locator("#session-state-text")).toHaveText("RUNNING");
  await expect(frame.locator("#session-shell")).toHaveText("PowerShell");
  await expect(frame.locator("#session-cwd")).toHaveText("D:\\work\\alpha");
  await expect(frame.locator("#status-size")).toHaveText(/^\d+ × \d+$/);
  await expect(frame.locator("#status-display")).toContainText("TRUECOLOR");
  await expect(frame.locator("#error-banner")).toBeHidden();

  const state = await page.evaluate(() => window.mockTerminalHost.getState());
  expect(state.activeSessionId).toBe("alpha");
  expect(state.sessions.map((session) => session.name)).toEqual(["alpha", "beta"]);
  expect(state.subscribed).toBe(true);

  const messages = await page.evaluate(() => window.mockTerminalHost.getMessages());
  const initialize = messages.find((entry) => entry.direction === "in" && entry.message.method === "ui/initialize");
  expect(initialize?.message.params.appInfo.name).toBe("zcode-persistent-terminal");
  expect(initialize?.message.params.protocolVersion).toBe("2026-01-26");
  expect(messages.some((entry) => entry.direction === "in" && entry.message.method === "resources/subscribe")).toBe(true);

  const reads = await getToolCalls(page, "terminal_read");
  expect(reads.length).toBeGreaterThan(0);
  expect(reads[0].arguments.sessionId).toBe("alpha");
  expect(reads[0].arguments.since).toBeUndefined();
  expect(reads[0].arguments.tail).toBe(10_000);
  expect(reads[0].arguments.raw).toBe(true);
  expect(reads[0].structuredContent.output).toContain("alpha session ready");
});

test("switches session tabs and loads the selected session buffer", async ({ page }) => {
  const frame = await openPanel(page);

  await frame.locator('[data-session-id="beta"]').click();
  await waitForPanel(page, "beta");

  await expect(frame.locator('[data-session-id="beta"]')).toHaveAttribute("aria-selected", "true");
  await expect(frame.locator('[data-session-id="alpha"]')).toHaveAttribute("aria-selected", "false");
  await expect(frame.locator("#session-cwd")).toHaveText("D:\\work\\beta");

  await frame.locator("#search-terminal").click();
  await frame.locator("#search-input").fill("beta-only marker");
  await expect(frame.locator("#search-status")).toHaveText("1/1");

  await frame.locator("#search-input").fill("alpha session ready");
  await expect(frame.locator("#search-status")).toHaveText("未找到");

  const state = await page.evaluate(() => window.mockTerminalHost.getState());
  expect(state.activeSessionId).toBe("beta");
  const activations = await getToolCalls(page, "terminal_activate_session");
  expect(activations.some((call) => call.arguments.sessionId === "beta")).toBe(true);
});

test("creates a session and closes it only after confirmation", async ({ page }) => {
  const frame = await openPanel(page);

  await frame.locator("#new-session").click();
  await waitForPanel(page, "session-03");
  await expect(frame.locator(".session-tab")).toHaveCount(3);
  await expect(frame.locator('[data-session-id="session-03"]')).toHaveAttribute("aria-selected", "true");

  await frame.locator("#close-session").click();
  await expect(frame.locator("#confirm-overlay")).toBeVisible();
  await expect(frame.locator("#confirm-message")).toContainText("session-03");
  await frame.locator("#confirm-cancel").click();
  await expect(frame.locator("#confirm-overlay")).toBeHidden();
  await expect(frame.locator(".session-tab")).toHaveCount(3);
  expect(await getToolCalls(page, "terminal_close_session")).toHaveLength(0);

  await frame.locator("#close-session").click();
  await frame.locator("#confirm-accept").click();
  await waitForPanel(page, "alpha");
  await expect(frame.locator(".session-tab")).toHaveCount(2);

  const state = await page.evaluate(() => window.mockTerminalHost.getState());
  expect(state.sessions.map((session) => session.id)).toEqual(["alpha", "beta"]);
  expect(state.activeSessionId).toBe("alpha");
  const closes = await getToolCalls(page, "terminal_close_session");
  expect(closes.some((call) => call.arguments.sessionId === "session-03")).toBe(true);
});

test("searches terminal output and navigates matches", async ({ page }) => {
  const frame = await openPanel(page);

  await frame.locator("#search-terminal").click();
  await expect(frame.locator("#search-bar")).toBeVisible();
  await expect(frame.locator("#search-input")).toBeFocused();

  await frame.locator("#search-input").fill("needle");
  await expect(frame.locator("#search-status")).toHaveText("1/2");

  await frame.locator("#search-next").click();
  await expect(frame.locator("#search-status")).toHaveText("2/2");

  await frame.locator("#search-prev").click();
  await expect(frame.locator("#search-status")).toHaveText("1/2");

  await frame.locator("#search-input").fill("missing-marker");
  await expect(frame.locator("#search-status")).toHaveText("未找到");

  await frame.locator("#search-input").fill("NEEDLE");
  await expect(frame.locator("#search-status")).toHaveText("1/2");

  await frame.locator("#search-input").press("Escape");
  await expect(frame.locator("#search-bar")).toBeHidden();
  await expect(frame.locator("#search-input")).toHaveValue("");
});

test("applies resource-update deltas and replays full output after reconnect", async ({ page }) => {
  const frame = await openPanel(page);

  await frame.locator("#search-terminal").click();
  await frame.locator("#search-input").fill("needle");
  await expect(frame.locator("#search-status")).toHaveText("1/2");
  await frame.locator("#search-input").press("Escape");

  await page.evaluate(() => window.mockTerminalHost.appendOutput("alpha", "needle three\r\n"));
  await expect.poll(async () => {
    const reads = await getToolCalls(page, "terminal_read");
    return reads.at(-1)?.arguments?.since;
  }).toBe(3);

  await frame.locator("#search-terminal").click();
  await frame.locator("#search-input").fill("needle");
  await expect(frame.locator("#search-status")).toHaveText("1/3");
  await frame.locator("#search-input").press("Escape");

  const callsBeforeReload = (await getToolCalls(page)).length;
  const generation = await page.evaluate(() => window.mockTerminalHost.reloadPanel());
  await waitForPanel(page, "alpha");

  const callsAfterReload = (await getToolCalls(page)).slice(callsBeforeReload);
  const replayRead = callsAfterReload.find((call) => call.name === "terminal_read" && call.generation === generation);
  expect(replayRead).toBeTruthy();
  expect(replayRead.generation).toBe(generation);
  expect(replayRead.arguments.since).toBeUndefined();
  expect(replayRead.arguments.tail).toBe(10_000);
  expect(replayRead.structuredContent.output.match(/needle one/g)).toHaveLength(1);
  expect(replayRead.structuredContent.output.match(/needle two/g)).toHaveLength(1);
  expect(replayRead.structuredContent.output.match(/needle three/g)).toHaveLength(1);

  await frame.locator("#search-terminal").click();
  await frame.locator("#search-input").fill("needle");
  await expect(frame.locator("#search-status")).toHaveText("1/3");
});

test("shows a recoverable tool error and keeps the panel usable", async ({ page }) => {
  const frame = await openPanel(page);

  await page.evaluate(() => {
    window.mockTerminalHost.failNextTool("terminal_create_session", "mock create failed: quota exceeded");
  });
  await frame.locator("#new-session").click();

  await expect(frame.locator("#error-banner")).toBeVisible();
  await expect(frame.locator("#error-banner")).toHaveText("mock create failed: quota exceeded");
  await expect(frame.locator("#new-session")).toBeEnabled();
  await expect(frame.locator("#session-title")).toHaveText("alpha");
  await expect(frame.locator(".session-tab")).toHaveCount(2);

  await frame.locator("#error-banner").click();
  await expect(frame.locator("#error-banner")).toBeHidden();

  await frame.locator("#new-session").click();
  await waitForPanel(page, "session-03");
  await expect(frame.locator("#error-banner")).toBeHidden();
});

test("writes serialized terminal output to the mocked clipboard", async ({ page }) => {
  const frame = await openPanel(page);

  await frame.locator("#copy-terminal").click();
  await expect(frame.locator("#copy-terminal")).toHaveText("COPIED");

  const writes = await frame.locator("body").evaluate(() => window.__clipboardWrites);
  expect(writes).toHaveLength(1);
  expect(writes[0]).toContain("alpha session ready");
  expect(writes[0]).toContain("needle one");
  expect(writes[0]).toContain("needle two");
  expect(writes[0]).toContain("\u001b[1B");

  await expect(frame.locator("#copy-terminal")).toHaveText("COPY", { timeout: 3_000 });
  await expect(frame.locator("#copy-terminal")).toBeEnabled();
});

test("reports a clear error when the host lacks server tool support", async ({ page }) => {
  await page.goto("/?serverTools=false");
  const frame = page.frameLocator("#panel");

  await expect(frame.locator("#error-banner")).toBeVisible();
  await expect(frame.locator("#error-banner")).toHaveText(
    "当前 ZCode 宿主不支持 MCP App 工具调用，无法打开持久终端。",
  );
  await expect(frame.locator("#loading-overlay")).toBeVisible();
  await expect(frame.locator("#loading-text")).toHaveText("持久终端连接失败");
  await expect(frame.locator("#terminal-container .xterm")).toHaveCount(0);
  expect(await getToolCalls(page)).toHaveLength(0);
});
