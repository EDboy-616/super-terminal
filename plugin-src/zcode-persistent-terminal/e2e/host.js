const STATE_URI = "ui://zcode-persistent-terminal/state.json";
const options = new URLSearchParams(window.location.search);
let panel = null;

function getPanel() {
  if (!panel) {
    const candidate = document.getElementById("panel");
    if (!(candidate instanceof HTMLIFrameElement)) throw new Error("Missing #panel iframe");
    panel = candidate;
  }
  return panel;
}

const encoder = new TextEncoder();

function clone(value) {
  return structuredClone(value);
}

function makeSession({ id, name, cwd, shell, outputs = [], status = "running", exitCode = null, signal = null }) {
  const events = outputs.map((text) => ({ sequence: 0, text: String(text) }));
  let outputBytes = 0;
  events.forEach((event, index) => {
    event.sequence = index + 1;
    outputBytes += encoder.encode(event.text).byteLength;
  });

  return {
    id,
    name,
    cwd,
    shell,
    cols: 100,
    rows: 30,
    status,
    exitCode,
    signal,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:01.000Z",
    outputBytes,
    sequence: events.length,
    _events: events,
  };
}

const state = {
  generation: 0,
  initialized: false,
  subscribed: false,
  activeSessionId: "alpha",
  nextSessionNumber: 3,
  sessions: [
    makeSession({
      id: "alpha",
      name: "alpha",
      cwd: "D:\\work\\alpha",
      shell: "/usr/bin/pwsh",
      outputs: [
        "alpha session ready\r\n",
        "needle one\r\n",
        "needle two\r\n",
      ],
    }),
    makeSession({
      id: "beta",
      name: "beta",
      cwd: "D:\\work\\beta",
      shell: "/usr/bin/pwsh",
      outputs: [
        "beta session ready\r\n",
        "beta-only marker\r\n",
      ],
    }),
  ],
  failures: new Map(),
  messages: [],
  toolCalls: [],
  modelContexts: [],
};

function publicSession(session) {
  const { _events: _ignored, ...info } = session;
  return clone(info);
}

function requireSession(sessionId) {
  const session = state.sessions.find((candidate) => candidate.id === sessionId);
  if (!session) throw new Error(`Unknown session: ${sessionId}`);
  return session;
}

function snapshot() {
  return {
    version: 1,
    activeSessionId: state.activeSessionId,
    sessions: state.sessions.map(publicSession),
  };
}

function postToPanel(message) {
  getPanel().contentWindow?.postMessage(message, "*");
}

function notifyResourceUpdated() {
  if (!state.subscribed) return false;
  postToPanel({
    jsonrpc: "2.0",
    method: "notifications/resources/updated",
    params: { uri: STATE_URI },
  });
  return true;
}

function toolSuccess(structuredContent) {
  return {
    content: [{ type: "text", text: JSON.stringify(structuredContent) }],
    structuredContent: clone(structuredContent),
  };
}

function toolError(message) {
  return {
    content: [{ type: "text", text: message }],
    isError: true,
  };
}

function consumeFailure(name) {
  const queue = state.failures.get(name);
  if (!queue?.length) return null;
  const failure = queue.shift();
  if (!queue.length) state.failures.delete(name);
  return failure;
}

function appendOutput(sessionId, text) {
  const session = requireSession(sessionId);
  const output = String(text);
  session.sequence += 1;
  session._events.push({ sequence: session.sequence, text: output });
  session.outputBytes += encoder.encode(output).byteLength;
  session.updatedAt = new Date().toISOString();
  notifyResourceUpdated();
  return session.sequence;
}

function readSession(sessionId, args) {
  const session = requireSession(sessionId);
  const since = Number.isInteger(args.since) ? args.since : 0;
  const events = since > 0
    ? session._events.filter((event) => event.sequence > since)
    : session._events;
  let output = events.map((event) => event.text).join("");
  let truncated = false;

  if (Number.isInteger(args.tail) && args.tail >= 0 && output.length > args.tail) {
    output = output.slice(-args.tail);
    truncated = true;
  }

  return {
    session: publicSession(session),
    output,
    sequence: session.sequence,
    truncated,
  };
}

function createSession() {
  const number = state.nextSessionNumber;
  state.nextSessionNumber += 1;
  const id = `session-${String(number).padStart(2, "0")}`;
  const session = makeSession({
    id,
    name: id,
    cwd: `D:\\work\\${id}`,
    shell: "/usr/bin/pwsh",
    outputs: [`${id} ready\r\n`],
  });
  state.sessions.push(session);
  state.activeSessionId = id;
  return { session: publicSession(session) };
}

function closeSession(sessionId) {
  const index = state.sessions.findIndex((session) => session.id === sessionId);
  if (index < 0) throw new Error(`Unknown session: ${sessionId}`);
  state.sessions.splice(index, 1);
  if (state.activeSessionId === sessionId) {
    state.activeSessionId = state.sessions[0]?.id || null;
  }
  return { closedSessionId: sessionId, activeSessionId: state.activeSessionId };
}

function executeTool(name, args) {
  switch (name) {
    case "terminal_list_sessions":
      return snapshot();
    case "terminal_create_session":
      return createSession();
    case "terminal_activate_session": {
      const session = requireSession(args.sessionId);
      state.activeSessionId = session.id;
      return { sessionId: session.id, activeSessionId: session.id };
    }
    case "terminal_read":
      return readSession(args.sessionId, args);
    case "terminal_close_session":
      return closeSession(args.sessionId);
    case "terminal_resize": {
      const session = requireSession(args.sessionId);
      session.cols = Math.max(1, Math.trunc(Number(args.cols) || session.cols));
      session.rows = Math.max(1, Math.trunc(Number(args.rows) || session.rows));
      session.updatedAt = new Date().toISOString();
      return { session: publicSession(session) };
    }
    case "terminal_write":
      requireSession(args.sessionId);
      return { accepted: true, sessionId: args.sessionId };
    default:
      throw new Error(`Unknown terminal tool: ${name}`);
  }
}

function handleToolCall(params) {
  const name = params?.name;
  const args = params?.arguments && typeof params.arguments === "object" ? params.arguments : {};
  const call = {
    name,
    arguments: clone(args),
    generation: state.generation,
    at: new Date().toISOString(),
  };
  state.toolCalls.push(call);

  const failure = consumeFailure(name);
  if (failure) {
    call.error = failure;
    return toolError(failure);
  }

  try {
    const result = toolSuccess(executeTool(name, args));
    call.structuredContent = clone(result.structuredContent);
    return result;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    call.error = message;
    return toolError(message);
  }
}

class RpcError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

function hostCapabilities() {
  const capabilities = {
    serverResources: {},
    updateModelContext: {
      text: {},
      structuredContent: {},
    },
    experimental: {
      "zcode/surface": { panelId: "e2e-panel" },
    },
  };

  if (options.get("serverTools") !== "false") {
    capabilities.serverTools = {};
  }
  if (options.get("resourceSubscribe") !== "false") {
    capabilities.experimental["zcode/resourceSubscribe"] = {};
  }
  return capabilities;
}

async function handleRequest(message) {
  switch (message.method) {
    case "ui/initialize":
      return {
        protocolVersion: message.params?.protocolVersion || "2026-01-26",
        hostInfo: { name: "Persistent Terminal E2E Host", version: "1.0.0" },
        hostCapabilities: hostCapabilities(),
        hostContext: {
          theme: "dark",
          displayMode: "inline",
          platform: "desktop",
          containerDimensions: { width: 1440, height: 900 },
        },
      };
    case "tools/call":
      return handleToolCall(message.params);
    case "resources/subscribe":
      state.subscribed = true;
      return {};
    case "resources/unsubscribe":
      state.subscribed = false;
      return {};
    case "ui/update-model-context":
      state.modelContexts.push(clone(message.params || {}));
      return {};
    case "ping":
      return {};
    default:
      throw new RpcError(-32601, `Method not found: ${message.method}`);
  }
}

function handleNotification(message) {
  if (message.method === "ui/notifications/initialized") {
    state.initialized = true;
  }
}

window.addEventListener("message", (event) => {
  const currentPanel = panel || document.getElementById("panel");
  if (!(currentPanel instanceof HTMLIFrameElement) || event.source !== currentPanel.contentWindow) return;
  const message = event.data;
  if (!message || message.jsonrpc !== "2.0" || typeof message.method !== "string") return;

  state.messages.push({ direction: "in", message: clone(message) });

  if (!Object.prototype.hasOwnProperty.call(message, "id")) {
    handleNotification(message);
    return;
  }

  void handleRequest(message).then(
    (result) => {
      const response = { jsonrpc: "2.0", id: message.id, result };
      state.messages.push({ direction: "out", message: clone(response) });
      postToPanel(response);
    },
    (error) => {
      const response = {
        jsonrpc: "2.0",
        id: message.id,
        error: {
          code: error instanceof RpcError ? error.code : -32603,
          message: error instanceof Error ? error.message : String(error),
        },
      };
      state.messages.push({ direction: "out", message: clone(response) });
      postToPanel(response);
    },
  );
});

window.mockTerminalHost = Object.freeze({
  appendOutput,
  clearFailures() {
    state.failures.clear();
  },
  failNextTool(name, message, count = 1) {
    const queue = state.failures.get(name) || [];
    for (let index = 0; index < count; index += 1) queue.push(String(message));
    state.failures.set(name, queue);
  },
  getModelContexts() {
    return clone(state.modelContexts);
  },
  getMessages() {
    return clone(state.messages);
  },
  getState() {
    return {
      generation: state.generation,
      initialized: state.initialized,
      subscribed: state.subscribed,
      activeSessionId: state.activeSessionId,
      nextSessionNumber: state.nextSessionNumber,
      sessions: state.sessions.map(publicSession),
    };
  },
  getToolCalls(name) {
    const calls = name ? state.toolCalls.filter((call) => call.name === name) : state.toolCalls;
    return clone(calls);
  },
  reloadPanel() {
    state.generation += 1;
    state.initialized = false;
    state.subscribed = false;
    getPanel().src = `/panel.html?generation=${state.generation}`;
    return state.generation;
  },
});
