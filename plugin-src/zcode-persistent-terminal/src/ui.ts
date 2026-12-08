import "@xterm/xterm/css/xterm.css";
import "./styles.css";
import { EmptyResultSchema, ResourceUpdatedNotificationSchema } from "@modelcontextprotocol/core";
import { App } from "@modelcontextprotocol/ext-apps";
import { FitAddon } from "@xterm/addon-fit";
import { Terminal } from "@xterm/xterm";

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

const app = new App({ name: "zcode-persistent-terminal", version: "0.1.0" }, {}, { autoResize: false });

function element<T extends HTMLElement>(id: string): T {
  const value = document.getElementById(id);
  if (!value) throw new Error(`Missing required element: ${id}`);
  return value as T;
}

const sessionSelect = element<HTMLSelectElement>("session-select");
const sessionStatus = element<HTMLSpanElement>("session-status");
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
  const theme = app.getHostContext()?.theme === "light" ? "light" : "dark";
  document.documentElement.dataset.theme = theme;
  if (!terminal) return;
  terminal.options.theme = theme === "light"
    ? {
        background: "#ffffff",
        foreground: "#24292f",
        cursor: "#0969da",
        selectionBackground: "#b6d7ff",
        black: "#24292f",
        red: "#cf222e",
        green: "#116329",
        yellow: "#9a6700",
        blue: "#0969da",
        magenta: "#8250df",
        cyan: "#1b7c83",
        white: "#6e7781",
        brightBlack: "#57606a",
        brightRed: "#a40e26",
        brightGreen: "#1a7f37",
        brightYellow: "#bf8700",
        brightBlue: "#218bff",
        brightMagenta: "#a475f9",
        brightCyan: "#3192aa",
        brightWhite: "#8c959f",
      }
    : {
        background: "#0d1117",
        foreground: "#c9d1d9",
        cursor: "#58a6ff",
        selectionBackground: "#264f78",
        black: "#484f58",
        red: "#ff7b72",
        green: "#3fb950",
        yellow: "#d29922",
        blue: "#58a6ff",
        magenta: "#bc8cff",
        cyan: "#39c5cf",
        white: "#b1bac4",
        brightBlack: "#6e7681",
        brightRed: "#ffa198",
        brightGreen: "#56d364",
        brightYellow: "#e3b341",
        brightBlue: "#79c0ff",
        brightMagenta: "#d2a8ff",
        brightCyan: "#56d4dd",
        brightWhite: "#f0f6fc",
      };
}

function scheduleRefresh(): void {
  if (disposed) return;
  refreshQueue = refreshQueue.then(() => refreshSessions()).catch((error) => showError(error));
}

function renderSessions(sessions: SessionInfo[], activeId: string): void {
  const signature = sessions.map((session) => `${session.id}:${session.name}:${session.status}`).join("|");
  if (sessionSelect.dataset.signature !== signature) {
    sessionSelect.replaceChildren();
    for (const session of sessions) {
      const option = document.createElement("option");
      option.value = session.id;
      option.textContent = `${session.name}${session.status === "exited" ? " (已退出)" : ""}`;
      sessionSelect.append(option);
    }
    sessionSelect.dataset.signature = signature;
  }
  sessionSelect.value = activeId;
  sessionSelect.disabled = sessions.length === 0;
  closeSessionButton.disabled = sessions.length === 0;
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
      terminal.reset();
      renderSessions([], "");
      sessionStatus.textContent = "没有终端会话";
      setLoading("没有终端会话，点击 ＋ 新建");
      return;
    }
    await callTool<{ session: SessionInfo }>("terminal_create_session", {});
    snapshot = await callTool<Snapshot>("terminal_list_sessions");
  }

  const activeId = snapshot.activeSessionId && snapshot.sessions.some((session) => session.id === snapshot.activeSessionId)
    ? snapshot.activeSessionId
    : snapshot.sessions[0].id;

  if (currentSessionId !== activeId) {
    await callTool("terminal_activate_session", { sessionId: activeId });
    currentSessionId = activeId;
    lastSequence = 0;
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
  if (result.output) terminal.write(result.output);
  lastSequence = result.sequence;
  sessionStatus.textContent = `${result.session.name} · ${result.session.cwd}`;
  sessionStatus.dataset.status = result.session.status;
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

async function activateSelectedSession(): Promise<void> {
  if (!terminal || !sessionSelect.value) return;
  try {
    await callTool("terminal_activate_session", { sessionId: sessionSelect.value });
    currentSessionId = null;
    lastSequence = 0;
    terminal.reset();
    await refreshSessions();
    terminal.focus();
  } catch (error) {
    showError(error);
  }
}

async function closeSelectedSession(): Promise<void> {
  if (!currentSessionId || !terminal) return;
  const session = sessionSelect.selectedOptions[0]?.textContent || currentSessionId;
  if (!window.confirm(`关闭终端会话“${session}”？其中的进程会被终止。`)) return;
  closeSessionButton.disabled = true;
  try {
    await callTool("terminal_close_session", { sessionId: currentSessionId });
    currentSessionId = null;
    lastSequence = 0;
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

function cleanup(): void {
  if (disposed) return;
  disposed = true;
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
app.onhostcontextchanged = () => applyTheme();
app.onteardown = async () => {
  cleanup();
  return {};
};

newSessionButton.addEventListener("click", () => void createSession());
closeSessionButton.addEventListener("click", () => void closeSelectedSession());
clearScreenButton.addEventListener("click", () => {
  terminal?.clear();
  terminal?.focus();
});
sessionSelect.addEventListener("change", () => void activateSelectedSession());
errorBanner.addEventListener("click", () => clearError());

async function bootstrap(): Promise<void> {
  try {
    setLoading("正在连接持久终端…");
    await app.connect();
    if (!app.getHostCapabilities()?.serverTools) {
      throw new Error("当前 ZCode 宿主不支持 MCP App 工具调用，无法打开持久终端。");
    }

    terminal = new Terminal({
      cursorBlink: true,
      fontFamily: '"Cascadia Code", "Cascadia Mono", Consolas, "Courier New", monospace',
      fontSize: 13,
      lineHeight: 1.15,
      scrollback: 5_000,
      convertEol: false,
      theme: { background: "#0d1117", foreground: "#c9d1d9", cursor: "#58a6ff" },
    });
    fitAddon = new FitAddon();
    terminal.loadAddon(fitAddon);
    terminal.open(terminalContainer);
    terminal.onData((data) => {
      if (!currentSessionId) return;
      void callTool("terminal_write", { sessionId: currentSessionId, input: data, submit: false }).catch((error) => showError(error));
    });
    terminal.onResize(() => scheduleResize());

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
