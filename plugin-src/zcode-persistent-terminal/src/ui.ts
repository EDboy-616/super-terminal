import "@xterm/xterm/css/xterm.css";
import "./styles.css";
import { EmptyResultSchema, ResourceUpdatedNotificationSchema } from "@modelcontextprotocol/core";
import { App } from "@modelcontextprotocol/ext-apps";
import { FitAddon } from "@xterm/addon-fit";
import { ClipboardAddon, type IClipboardProvider } from "@xterm/addon-clipboard";
import { ImageAddon } from "@xterm/addon-image";
import { ProgressAddon } from "@xterm/addon-progress";
import { SearchAddon } from "@xterm/addon-search";
import { SerializeAddon } from "@xterm/addon-serialize";
import { UnicodeGraphemesAddon } from "@xterm/addon-unicode-graphemes";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { WebglAddon } from "@xterm/addon-webgl";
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

const app = new App({ name: "zcode-persistent-terminal", version: "0.4.9" }, {}, { autoResize: false });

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
const statusDisplay = element<HTMLSpanElement>("status-display");
const statusProgress = element<HTMLSpanElement>("status-progress");
const statusProgressBar = element<HTMLSpanElement>("status-progress-bar");
const terminalContainer = element<HTMLDivElement>("terminal-container");
const loadingOverlay = element<HTMLDivElement>("loading-overlay");
const loadingText = element<HTMLSpanElement>("loading-text");
const errorBanner = element<HTMLDivElement>("error-banner");
const newSessionButton = element<HTMLButtonElement>("new-session");
const closeSessionButton = element<HTMLButtonElement>("close-session");
const clearScreenButton = element<HTMLButtonElement>("clear-screen");
const copyButton = element<HTMLButtonElement>("copy-terminal");
const searchButton = element<HTMLButtonElement>("search-terminal");
const searchBar = element<HTMLDivElement>("search-bar");
const searchInput = element<HTMLInputElement>("search-input");
const searchStatus = element<HTMLSpanElement>("search-status");
const searchPrevButton = element<HTMLButtonElement>("search-prev");
const searchNextButton = element<HTMLButtonElement>("search-next");
const searchCloseButton = element<HTMLButtonElement>("search-close");
const confirmOverlay = element<HTMLDivElement>("confirm-overlay");
const confirmMessage = element<HTMLParagraphElement>("confirm-message");
const confirmCancelButton = element<HTMLButtonElement>("confirm-cancel");
const confirmAcceptButton = element<HTMLButtonElement>("confirm-accept");

let terminal: Terminal | null = null;
let fitAddon: FitAddon | null = null;
let searchAddon: SearchAddon | null = null;
let serializeAddon: SerializeAddon | null = null;
let progressAddon: ProgressAddon | null = null;
let webglAddon: WebglAddon | null = null;
let resizeObserver: ResizeObserver | null = null;
let pollTimer: number | null = null;
let resizeTimer: number | null = null;
let searchResultSubscription: { dispose(): void } | null = null;
let progressSubscription: { dispose(): void } | null = null;
let lastResizeKey = "";
let currentSessionId: string | null = null;
let lastSequence = 0;
let autoCreate = true;
let disposed = false;
let refreshQueue = Promise.resolve();
let terminalWriteChain: Promise<void> = Promise.resolve();
let pendingTerminalWrite: (() => void) | null = null;
let confirmResolver: ((confirmed: boolean) => void) | null = null;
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

function writeTerminal(data: string): Promise<void> {
  terminalWriteChain = terminalWriteChain.catch(() => undefined).then(() => new Promise<void>((resolve, reject) => {
    if (!terminal || disposed) {
      resolve();
      return;
    }
    pendingTerminalWrite = resolve;
    try {
      terminal.write(data, () => {
        pendingTerminalWrite = null;
        resolve();
      });
    } catch (error) {
      pendingTerminalWrite = null;
      reject(error);
    }
  }));
  return terminalWriteChain;
}

function updateDisplayStatus(): void {
  const features = [webglAddon ? "GPU" : "DOM", "TRUECOLOR", "U15G", "IMG", "LINK", "OSC52"];
  statusDisplay.textContent = features.join(" · ");
  statusDisplay.title = "Truecolor、Unicode 15 grapheme clusters、SIXEL/iTerm2 行内图片、OSC 8 链接与 OSC 52 剪贴板写入";
}

function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error ?? new Error("Failed to read image data."));
    reader.readAsDataURL(blob);
  });
}

function installImageBitmapFallback(): void {
  const nativeCreateImageBitmap = window.createImageBitmap?.bind(window);
  window.createImageBitmap = (async (blob: Blob, options?: ImageBitmapOptions) => {
    if (nativeCreateImageBitmap) {
      try {
        return await nativeCreateImageBitmap(blob, options);
      } catch {
        // The MCP App sandbox may reject blob-backed bitmap decoding.
      }
    }
    try {
      const image = new Image();
      image.src = await blobToDataUrl(blob);
      await image.decode();
      const canvas = document.createElement("canvas");
      canvas.width = options?.resizeWidth ?? image.naturalWidth;
      canvas.height = options?.resizeHeight ?? image.naturalHeight;
      const context = canvas.getContext("2d");
      if (!context) throw new Error("Canvas 2D is unavailable.");
      context.drawImage(image, 0, 0, canvas.width, canvas.height);
      return canvas;
    } catch (error) {
      showError(new Error(`行内图片解码失败：${error instanceof Error ? error.message : String(error)}`));
      throw error;
    }
  }) as typeof window.createImageBitmap;
}

function loadImageAddon(terminal: Terminal): void {
  installImageBitmapFallback();
  const imageAddon = new ImageAddon({
    enableSizeReports: true,
    pixelLimit: 8_388_608,
    sixelSupport: true,
    sixelScrolling: true,
    sixelPaletteLimit: 256,
    sixelSizeLimit: 10_000_000,
    storageLimit: 64,
    showPlaceholder: true,
    iipSupport: true,
    iipSizeLimit: 10_000_000,
  });
  terminal.loadAddon(imageAddon);

  // xterm 6 finalizes images asynchronously without scheduling another render.
  // Draw once the decoded image is in storage so it becomes visible immediately.
  const storage = (imageAddon as unknown as {
    _storage?: {
      addImage(image: HTMLCanvasElement | ImageBitmap): void;
      render(range: { start: number; end: number }): void;
    };
  })._storage;
  if (!storage) return;
  const addImage = storage.addImage.bind(storage);
  storage.addImage = (image) => {
    addImage(image);
    window.setTimeout(() => {
      if (!disposed) storage.render({ start: 0, end: terminal.rows - 1 });
    }, 0);
  };
}

const clipboardProvider: IClipboardProvider = {
  readText(selection) {
    if (String(selection) !== "c") {
      throw new Error("Only the system clipboard is supported.");
    }
    throw new Error("Terminal clipboard reads are disabled for safety.");
  },
  async writeText(selection, text) {
    if (String(selection) !== "c") {
      throw new Error("Only the system clipboard is supported.");
    }
    if (!navigator.clipboard?.writeText) {
      throw new Error("Clipboard writing is unavailable in this host.");
    }
    await navigator.clipboard.writeText(text);
  },
};

function openWebLink(event: MouseEvent, uri: string): void {
  event.preventDefault();
  let url: URL;
  try {
    url = new URL(uri);
  } catch {
    return;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return;
  const opened = window.open(url.href, "_blank", "noopener,noreferrer");
  if (!opened) showError(new Error("宿主阻止了外部链接打开，请手动复制链接。"));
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

function openSearch(): void {
  searchBar.hidden = false;
  searchInput.focus();
  searchInput.select();
}

function closeSearch(): void {
  searchBar.hidden = true;
  searchInput.value = "";
  searchStatus.textContent = "";
  searchAddon?.clearDecorations();
  terminal?.focus();
}

function runSearch(direction: 1 | -1): void {
  const query = searchInput.value;
  if (!query || !searchAddon) {
    searchStatus.textContent = "";
    searchAddon?.clearDecorations();
    return;
  }
  const options = {
    caseSensitive: false,
    regex: false,
    wholeWord: false,
    incremental: direction === 1,
    decorations: {
      matchBackground: "#5a4218",
      matchBorder: "#ffb86b",
      matchOverviewRuler: "#ffb86b",
      activeMatchBackground: "#7a2d22",
      activeMatchBorder: "#ff6b6b",
      activeMatchColorOverviewRuler: "#ff3b30",
    },
  };
  const found = direction === 1
    ? searchAddon.findNext(query, options)
    : searchAddon.findPrevious(query, options);
  if (!found) searchStatus.textContent = "未找到";
}

function requestCloseConfirmation(sessionName: string): Promise<boolean> {
  if (confirmResolver) return Promise.resolve(false);
  confirmMessage.textContent = `确定关闭“${sessionName}”？其中的进程会被终止。`;
  confirmOverlay.hidden = false;
  confirmCancelButton.focus();
  return new Promise((resolve) => {
    confirmResolver = resolve;
  });
}

function settleCloseConfirmation(confirmed: boolean): void {
  const resolve = confirmResolver;
  confirmResolver = null;
  confirmOverlay.hidden = true;
  resolve?.(confirmed);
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
  if (result.output) {
    await writeTerminal(colorizer.write(result.output));
    if (!searchBar.hidden && searchInput.value) runSearch(1);
  }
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
    const cols = Math.max(20, Math.min(500, Math.round(terminal.cols) || 80));
    const rows = Math.max(5, Math.min(200, Math.round(terminal.rows) || 24));
    const resizeKey = `${currentSessionId}:${cols}x${rows}`;
    if (resizeKey === lastResizeKey) return;
    lastResizeKey = resizeKey;
    void callTool("terminal_resize", {
      sessionId: currentSessionId,
      cols,
      rows,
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
  closeSearch();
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
  if (!await requestCloseConfirmation(session)) return;
  closeSearch();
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

async function copyTerminal(): Promise<void> {
  if (!terminal || !serializeAddon) return;
  copyButton.disabled = true;
  try {
    const text = serializeAddon.serialize({ scrollback: 5_000 });
    if (navigator.clipboard?.write && typeof ClipboardItem !== "undefined") {
      const html = serializeAddon.serializeAsHTML({
        scrollback: 5_000,
        onlySelection: false,
        includeGlobalBackground: true,
      });
      await navigator.clipboard.write([
        new ClipboardItem({
          "text/plain": new Blob([text], { type: "text/plain" }),
          "text/html": new Blob([html], { type: "text/html" }),
        }),
      ]);
    } else if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
    } else {
      throw new Error("当前宿主不支持剪贴板写入。");
    }
    copyButton.textContent = "COPIED";
    window.setTimeout(() => {
      copyButton.textContent = "COPY";
      copyButton.disabled = false;
    }, 1_200);
  } catch (error) {
    copyButton.disabled = false;
    showError(error);
  }
}

function cleanup(): void {
  if (disposed) return;
  disposed = true;
  settleCloseConfirmation(false);
  pendingTerminalWrite?.();
  pendingTerminalWrite = null;
  terminalWriteChain = Promise.resolve();
  colorizer.reset();
  if (pollTimer !== null) window.clearInterval(pollTimer);
  if (resizeTimer !== null) window.clearTimeout(resizeTimer);
  searchResultSubscription?.dispose();
  progressSubscription?.dispose();
  searchResultSubscription = null;
  progressSubscription = null;
  resizeObserver?.disconnect();
  terminal?.dispose();
  terminal = null;
  fitAddon = null;
  searchAddon = null;
  serializeAddon = null;
  progressAddon = null;
  webglAddon = null;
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
copyButton.addEventListener("click", () => void copyTerminal());
searchButton.addEventListener("click", openSearch);
searchCloseButton.addEventListener("click", closeSearch);
searchPrevButton.addEventListener("click", () => runSearch(-1));
searchNextButton.addEventListener("click", () => runSearch(1));
searchInput.addEventListener("input", () => runSearch(1));
searchInput.addEventListener("keydown", (event) => {
  if (event.key === "Enter") {
    event.preventDefault();
    runSearch(event.shiftKey ? -1 : 1);
  } else if (event.key === "Escape") {
    event.preventDefault();
    event.stopPropagation();
    closeSearch();
  }
});
confirmCancelButton.addEventListener("click", () => settleCloseConfirmation(false));
confirmAcceptButton.addEventListener("click", () => settleCloseConfirmation(true));
confirmOverlay.addEventListener("click", (event) => {
  if (event.target === confirmOverlay) settleCloseConfirmation(false);
});
window.addEventListener("keydown", (event) => {
  if (!confirmOverlay.hidden) {
    if (event.key === "Escape") {
      event.preventDefault();
      settleCloseConfirmation(false);
    }
    return;
  }
  if (!searchBar.hidden) {
    if (event.key === "Escape") {
      event.preventDefault();
      closeSearch();
    }
    return;
  }
  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "f") {
    event.preventDefault();
    openSearch();
  }
});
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
      allowProposedApi: true,
      theme: { background: "#0a0a0a", foreground: "#d8d8d8", cursor: "#ff3b30" },
    });
    terminal.loadAddon(new UnicodeGraphemesAddon());
    terminal.unicode.activeVersion = "15-graphemes";
    loadImageAddon(terminal);
    try {
      terminal.loadAddon(new ClipboardAddon(undefined, clipboardProvider));
    } catch {
      // Clipboard access is optional and may be blocked by the host sandbox.
    }
    terminal.loadAddon(new WebLinksAddon(openWebLink));
    searchAddon = new SearchAddon({ highlightLimit: 1_000 });
    terminal.loadAddon(searchAddon);
    searchResultSubscription = searchAddon.onDidChangeResults(({ resultIndex, resultCount }) => {
      if (resultCount === 0) {
        searchStatus.textContent = "未找到";
      } else if (resultIndex < 0) {
        searchStatus.textContent = `${resultCount}+`;
      } else {
        searchStatus.textContent = `${resultIndex + 1}/${resultCount}`;
      }
    });
    serializeAddon = new SerializeAddon();
    terminal.loadAddon(serializeAddon);
    progressAddon = new ProgressAddon();
    terminal.loadAddon(progressAddon);
    progressSubscription = progressAddon.onChange(({ state, value }) => {
      statusProgress.hidden = state === 0;
      statusProgress.dataset.state = String(state);
      statusProgressBar.style.width = state === 3 ? "35%" : `${state === 0 ? 0 : value}%`;
    });
    fitAddon = new FitAddon();
    terminal.loadAddon(fitAddon);
    terminal.open(terminalContainer);
    try {
      webglAddon = new WebglAddon();
      webglAddon.onContextLoss(() => {
        webglAddon?.dispose();
        webglAddon = null;
        updateDisplayStatus();
      });
      terminal.loadAddon(webglAddon);
    } catch {
      webglAddon?.dispose();
      webglAddon = null;
    }
    updateDisplayStatus();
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
