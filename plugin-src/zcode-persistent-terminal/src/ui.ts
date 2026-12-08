import "@xterm/xterm/css/xterm.css";
import "./styles.css";
import { EmptyResultSchema, ResourceUpdatedNotificationSchema } from "@modelcontextprotocol/core";
import { App } from "@modelcontextprotocol/ext-apps";
import { FitAddon } from "@xterm/addon-fit";
import { Terminal } from "@xterm/xterm";
import { TerminalNumberColorizer } from "./terminal-colors.ts";

const STATE_URI = "ui://zcode-persistent-terminal/state.json";

interface SessionInfo {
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

interface Snapshot {
  version: number;
  activeSessionId: string | null;
  sessions: SessionInfo[];
}

interface ReadResult {
  session: SessionInfo;
  output: string;
  sequence: number;
  truncated: boolean;
}

const app = new App({ name: "zcode-persistent-terminal", version: "0.2.0" }, {}, { autoResize: false });

function element<T extends HTMLElement>(id: string): T {
  const value = document.getElementById(id);
  if (!value) throw new Error(`Missing required element: ${id}`);
  return value as T;
}

const sessionTabs = element<HTMLDivElement>("session-tabs");
const sessionIndex = element<HTMLSpanElement>("session-index");
const sessionTitle = element<HTMLHeadingElement>("session-title");
const sessionState = element<HTMLDivElement>("session-state");
const sessionStateText = element<HTMLSpanElement>("session-state-text");
const sessionShell = element<HTMLSpanElement>("session-shell");
const sessionCwd = element<HTMLSpanElement>("session-cwd");
const statusSize = element<HTMLSpanElement>("status-size");
const terminalContainer = element<HTMLDivElement>("terminal-container");
const loadingOverlay = element<HTMLDivElement>("loading-overlay");
const loadingText = element<HTMLSpanElement>("loading-text");
const errorBanner = element<HTMLDivElement>("error-banner");
const newSessionButton = element<HTMLButtonElement>("new-session");
const closeSessionButton = element<HTMLButtonElement>("close-session");
const clearScreenButton = element<HTMLButtonElement>("clear-screen");

let terminal: Terminal | null = null;
let fitAddon: FitAddon | null = null;
let resizeObserver: ResizeObserver | null = null;
let pollTimer: number | null = null;
let resizeTimer: number | null = null;
let currentSessionId: string | null = null;
let lastSequence = 0;
let autoCreate = true;
let disposed = false;
let refreshQueue = Promise.resolve();
const colorizer = new TerminalNumberColorizer();

function resultText(result: Awaited<ReturnType<App["callServerTool"]>>): string {
  for (const item of result.content || []) {
    if (item.type === "text") return item.text;
  }
  return "";
}

async function callTool<T>(name: string, args: Record<string, unknown> = {}): Promise<T> {
  const result = await app.callServerTool({ name, arguments: args });
  if (result.isError) throw new Error(resultText(result) || `${name} failed.`);
  if (!result.structuredContent || typeof result.structuredContent !== "object") {
    throw new Error(`${name} returned no structured content.`);
  }
  return result.structuredContent as T;
}

function showError(error: unknown): void {
  const message = error instanceof Error ? error.message : String(error);
  errorBanner.textContent = message;
  errorBanner.hidden = false;
}

function clearError(): void {
  errorBanner.hidden = true;
  errorBanner.textContent = "";
}

function setLoading(message: string): void {
  loadingText.textContent = message;
  loadingOverlay.hidden = false;
}

function hideLoading(): void {
  loadingOverlay.hidden = true;
}

function applyTheme(): void {
  document.documentElement.dataset.theme = "dark";
  if (!terminal) return;
  terminal.options.theme = {
    background: "#0a0a0a",
    foreground: "#d8d8d8",
    cursor: "#ff3b30",
    selectionBackground: "#3a2424",
    selectionForeground: "#f2f2f2",
    black: "#484f58",
    red: "#ff3b30",
    green: "#63d68b",
    yellow: "#ffb86b",
    blue: "#7aa2ff",
    magenta: "#bc8cff",
    cyan: "#56d4dd",
    white: "#b1bac4",
    brightBlack: "#6e7681",
    brightRed: "#ff6b6b",
    brightGreen: "#85e6a8",
    brightYellow: "#ffd08a",
    brightBlue: "#9dbaff",
    brightMagenta: "#d2a8ff",
    brightCyan: "#8be3ea",
    brightWhite: "#f0f6fc",
  };
}

function shellLabel(shell: string): string {
  const name = shell.split(/[\\/]/).pop()?.replace(/\.exe$/i, "").toLowerCase() || shell;
  if (name === "pwsh" || name === "powershell") return "PowerShell";
  if (name === "bash") return "Bash";
  if (name === "zsh") return "Zsh";
  if (name === "cmd") return "Command Prompt";
  return name;
}

function scheduleRefresh(): void {
  if (disposed) return;
  refreshQueue = refreshQueue.then(() => refreshSessions()).catch((error) => showError(error));
}

function renderSessions(sessions: SessionInfo[], activeId: string): void {
  const signature = sessions.map((session) => `${session.id}:${session.name}:${session.status}`).join("|");
  if (sessionTabs.dataset.signature !== signature) {
    sessionTabs.replaceChildren();
    sessions.forEach((session, index) => {
      const tab = document.createElement("button");
      tab.type = "button";
      tab.className = "session-tab";
      tab.dataset.sessionId = session.id;
      tab.setAttribute("role", "tab");
      tab.title = `${session.name} · ${session.cwd}`;

      const number = document.createElement("span");
      number.className = "tab-index";
      number.textContent = String(index + 1).padStart(2, "0");

      const dot = document.createElement("span");
      dot.className = `tab-dot${session.status === "exited" ? " is-exited" : ""}`;

      const name = document.createElement("span");
      name.className = "tab-name";
      name.textContent = session.name;

      tab.append(number, dot, name);
      tab.addEventListener("click", () => void activateSession(session.id));
      sessionTabs.append(tab);
    });
    sessionTabs.dataset.signature = signature;
  }

  for (const tab of sessionTabs.querySelectorAll<HTMLButtonElement>(".session-tab")) {
    const active = tab.dataset.sessionId === activeId;
    tab.classList.toggle("is-active", active);
    tab.setAttribute("aria-selected", String(active));
  }
  closeSessionButton.disabled = !activeId;
}

async function publishActiveContext(session: SessionInfo): Promise<void> {
  if (!app.getHostCapabilities()?.updateModelContext) return;
  try {
    await app.updateModelContext({
      content: [{ type: "text", text: `Active ZCode terminal session: ${session.name} (${session.id}), cwd=${session.cwd}.` }],
      structuredContent: { terminalSessionId: session.id, terminalSessionName: session.name, terminalCwd: session.cwd },
    });
  } catch {
    // Model context is advisory; terminal operation does not depend on it.
  }
}

async function refreshSessions(): Promise<void> {
  if (!terminal || disposed) return;
  let snapshot = await callTool<Snapshot>("terminal_list_sessions");

  if (!snapshot.sessions.length) {
    if (!autoCreate) {
      currentSessionId = null;
      lastSequence = 0;
      colorizer.reset();
      terminal.reset();
      renderSessions([], "");
      sessionIndex.textContent = "NO ACTIVE SESSION";
      sessionTitle.textContent = "No terminal sessions";
      sessionState.dataset.status = "exited";
      sessionStateText.textContent = "IDLE";
      sessionShell.textContent = "—";
      sessionCwd.textContent = "—";
      statusSize.textContent = "— × —";
      setLoading("没有终端会话，点击 + NEW 新建");
      return;
    }
    await callTool<{ session: SessionInfo }>("terminal_create_session", {});
    snapshot = await callTool<Snapshot>("terminal_list_sessions");
  }

  const activeId = snapshot.activeSessionId && snapshot.sessions.some((session) => session.id === snapshot.activeSessionId)
    ? snapshot.activeSessionId
    : snapshot.sessions[0].id;

  if (currentSessionId !== activeId) {
    if (snapshot.activeSessionId !== activeId) await callTool("terminal_activate_session", { sessionId: activeId });
    currentSessionId = activeId;
    lastSequence = 0;
    colorizer.reset();
    terminal.reset();
    const active = snapshot.sessions.find((session) => session.id === activeId);
    if (active) await publishActiveContext(active);
  }

  renderSessions(snapshot.sessions, activeId);
  const result = await callTool<ReadResult>("terminal_read", {
    sessionId: activeId,
    since: lastSequence || undefined,
    tail: lastSequence ? undefined : 10_000,
    raw: true,
  });
  if (disposed || currentSessionId !== activeId) return;
  if (result.output) terminal.write(colorizer.write(result.output));
  lastSequence = result.sequence;

  const activeIndex = snapshot.sessions.findIndex((session) => session.id === activeId);
  sessionIndex.textContent = `ACTIVE SESSION / ${String(activeIndex + 1).padStart(2, "0")}`;
  sessionTitle.textContent = result.session.name;
  sessionState.dataset.status = result.session.status;
  sessionStateText.textContent = result.session.status === "running"
    ? "RUNNING"
    : `EXITED${result.session.exitCode === null ? "" : ` ${result.session.exitCode}`}`;
  sessionShell.textContent = shellLabel(result.session.shell);
  sessionCwd.textContent = result.session.cwd;
  statusSize.textContent = `${result.session.cols} × ${result.session.rows}`;
  hideLoading();
  clearError();
}

function fitTerminal(): void {
  if (!terminal || !fitAddon || disposed) return;
  try {
    fitAddon.fit();
  } catch {
    // The panel may be hidden or too small during a host layout transition.
  }
}

function scheduleResize(): void {
  if (resizeTimer !== null) window.clearTimeout(resizeTimer);
  resizeTimer = window.setTimeout(() => {
    resizeTimer = null;
    if (!terminal || !currentSessionId) return;
    void callTool("terminal_resize", {
      sessionId: currentSessionId,
      cols: terminal.cols,
      rows: terminal.rows,
    }).catch((error) => showError(error));
  }, 120);
}

async function createSession(): Promise<void> {
  autoCreate = true;
  newSessionButton.disabled = true;
  try {
    await callTool<{ session: SessionInfo }>("terminal_create_session", {});
    await refreshSessions();
    fitTerminal();
    terminal?.focus();
  } catch (error) {
    showError(error);
  } finally {
    newSessionButton.disabled = false;
  }
}

async function activateSession(sessionId: string): Promise<void> {
  if (!terminal || sessionId === currentSessionId) return;
  try {
    await callTool("terminal_activate_session", { sessionId });
    currentSessionId = null;
    lastSequence = 0;
    colorizer.reset();
    terminal.reset();
    await refreshSessions();
    terminal.focus();
  } catch (error) {
    showError(error);
  }
}

async function closeSession(): Promise<void> {
  if (!currentSessionId || !terminal) return;
  const sessionId = currentSessionId;
  const session = sessionTabs.querySelector<HTMLButtonElement>(`[data-session-id="${sessionId}"] .tab-name`)?.textContent || sessionId;
  if (!window.confirm(`关闭终端会话“${session}”？其中的进程会被终止。`)) return;
  closeSessionButton.disabled = true;
  try {
    await callTool("terminal_close_session", { sessionId });
    currentSessionId = null;
    lastSequence = 0;
    colorizer.reset();
    terminal.reset();
    const remaining = await callTool<Snapshot>("terminal_list_sessions");
    autoCreate = remaining.sessions.length > 0;
    await refreshSessions();
  } catch (error) {
    showError(error);
  } finally {
    closeSessionButton.disabled = false;
  }
}

function clearScreen(): void {
  if (!terminal || !currentSessionId) return;
  terminal.clear();
  void callTool("terminal_write", { sessionId: currentSessionId, input: "\u000c", submit: false }).catch((error) => showError(error));
  terminal.focus();
}

function cleanup(): void {
  if (disposed) return;
  disposed = true;
  colorizer.reset();
  if (pollTimer !== null) window.clearInterval(pollTimer);
  if (resizeTimer !== null) window.clearTimeout(resizeTimer);
  resizeObserver?.disconnect();
  terminal?.dispose();
  terminal = null;
  fitAddon = null;
}

app.setNotificationHandler(ResourceUpdatedNotificationSchema, (notification) => {
  if (notification.params.uri === STATE_URI) scheduleRefresh();
});

app.onteardown = async () => {
  cleanup();
  return {};
};

newSessionButton.addEventListener("click", () => void createSession());
closeSessionButton.addEventListener("click", () => void closeSession());
clearScreenButton.addEventListener("click", clearScreen);
errorBanner.addEventListener("click", clearError);

async function bootstrap(): Promise<void> {
  try {
    setLoading("正在连接持久终端…");
    await app.connect();
    if (!app.getHostCapabilities()?.serverTools) {
      throw new Error("当前 ZCode 宿主不支持 MCP App 工具调用，无法打开持久终端。");
    }

    terminal = new Terminal({
      cursorBlink: true,
      fontFamily: '"Cascadia Code", "Cascadia Mono", "SFMono-Regular", Consolas, "Liberation Mono", monospace',
      fontSize: 13,
      lineHeight: 1.25,
      scrollback: 5_000,
      convertEol: false,
      theme: { background: "#0a0a0a", foreground: "#d8d8d8", cursor: "#ff3b30" },
    });
    fitAddon = new FitAddon();
    terminal.loadAddon(fitAddon);
    terminal.open(terminalContainer);
    terminal.onData((data) => {
      if (!currentSessionId) return;
      void callTool("terminal_write", { sessionId: currentSessionId, input: data, submit: false }).catch((error) => showError(error));
    });
    terminal.onResize(scheduleResize);

    applyTheme();
    resizeObserver = new ResizeObserver(() => {
      fitTerminal();
      scheduleResize();
    });
    resizeObserver.observe(terminalContainer);
    window.addEventListener("resize", () => {
      fitTerminal();
      scheduleResize();
    });

    await refreshSessions();
    fitTerminal();
    scheduleResize();

    if (app.getHostCapabilities()?.experimental?.["zcode/resourceSubscribe"]) {
      await app.request(
        { method: "resources/subscribe", params: { uri: STATE_URI } },
        EmptyResultSchema,
      );
    } else {
      pollTimer = window.setInterval(() => scheduleRefresh(), 750);
    }

    await refreshSessions();
    terminal.focus();
  } catch (error) {
    showError(error);
    setLoading("持久终端连接失败");
  }
}

void bootstrap();
