# Agent 集成契约

本文定义 Super Terminal 的协议无关接入方式。当前稳定边界是 **MCP stdio 工具契约 + `TerminalStore` 会话语义**；Agent 是 ZCode、Claude Code、Qoder、DeepSeek Harness，还是其他宿主，不影响这个边界。

> **操作系统支持范围仅 Windows + ConPTY，默认 PowerShell 7；macOS/Linux 待开发（当前不支持）。** MCP stdio、8 个核心工具、gateway 映射和 UI 参考实现保持协议/宿主无关，不构成非 Windows 支持承诺。

> 当前未实现 Terminal Daemon、WebSocket 服务和 HTTP 服务。它们是扩展点，不是现有能力。任何新协议都应通过 gateway/daemon 映射同一契约，不应另建一套 PTY 管理。

## 1. 架构边界

### 1.1 当前稳定边界

`packages/terminal-core` 提供不依赖 ZCode UI 的 MCP stdio 服务。它拥有唯一的 `TerminalStore`，由后者管理全部 PTY、会话状态、输出缓冲和进程清理。

```text
Agent / 宿主插件 / 其他协议客户端
              |
              | MCP stdio（当前稳定传输）
              v
   persistent-terminal-mcp / terminal-core
              |
              | 8 个 terminal_* 工具
              v
          TerminalStore
              |
              | node-pty
              v
     PowerShell 7 / Windows 自定义 Shell（ConPTY）
```

稳定内容包括：

- 8 个核心工具的名称、参数、结构化结果和错误形态。
- 会话创建、激活、默认会话解析和生命周期。
- 同会话串行、不同会话并行的执行规则。
- 每会话输出序号、增量读取、截断和缓冲上限。
- `terminal_run` 的命令状态与退出码语义。
- 环境变量白名单、进程树清理和服务退出行为。
- 工具注解所表达的安全提示。

以下内容不属于稳定边界：

- ZCode 右侧面板、`ui://` 资源、MCP Apps 元数据。
- 特定 Agent 的登录方式、模型、提示词或 CLI 参数。
- 适配器目录名、安装脚本和真实 Agent E2E。
- 尚未实现的 Daemon、WebSocket、HTTP、跨进程共享和持久化格式。

### 1.2 ZCode 插件只是参考实现

ZCode 插件展示了一种完整的宿主集成方式：Agent 通过 MCP 调用工具，右侧 xterm.js 面板与 Agent 共享同一个 `TerminalStore`。但它不是唯一接入方式。

插件相对核心增加的宿主能力包括：

- `terminal_open_panel`：打开或聚焦右侧面板。
- `ui://...` 面板和状态资源。
- MCP Apps UI 元数据、资源订阅和面板视口同步。
- 插件市场清单和 ZCode 安装流程。

这些能力不应成为其他 Agent 的接入条件。核心 stdio 服务没有 `terminal_open_panel`，也没有 `_meta.ui`；核心 smoke 测试明确断言了这一点。新 Agent 不需要模拟 ZCode 面板，也不需要依赖 ZCode 的插件 API。

### 1.3 其他协议的位置

新协议应放在核心之外做映射：

```text
其他 Agent 协议
      |
      v
gateway / 未来 daemon
  - 协议与鉴权
  - 参数、结果、错误映射
  - 流式输出与背压
  - 会话归属和审计
      |
      | MCP stdio（当前）；未来 daemon 内部契约
      v
terminal-core / TerminalStore
      |
      v
    PTY
```

在 Daemon 尚未实现时，gateway 可以启动或连接现有 stdio 服务，但必须保持薄层：**不要复制 `TerminalStore`，不要直接调用另一份 `node-pty`，不要在 gateway 内另建 Shell 会话所有者。**

## 2. MCP 工具契约

### 2.1 通用返回形态

核心工具同时返回：

- `content`：供人和模型阅读的文本。
- `structuredContent`：供程序消费的结构化结果。

程序化客户端应依赖 `structuredContent`，不要解析文本中的会话名、状态或退出码。失败时返回：

```json
{
  "isError": true,
  "content": [
    { "type": "text", "text": "[session_not_found] No terminal session is open. Create one before reading or resizing." }
  ],
  "structuredContent": {
    "error": {
      "code": "session_not_found",
      "message": "No terminal session is open. Create one before reading or resizing."
    }
  }
}
```

常见工具错误码包括 `session_not_found`、`session_limit`、`session_closing`、`session_exited`、`unsupported_shell`、`spawn_failed`、`invalid_size`、`write_too_large`、`write_queue_limit` 和 `terminal_error`。gateway 应保留 `code` 和 `message`，不要把全部错误压成一个无类型的字符串。

`unsupported_platform` 是**启动期错误**：非 Windows 上 `TerminalStore` 在模块顶层构造，服务会在 `registerTool` 之前向 stderr 报告错误并以退出码 1 结束。它不会进入已连接 MCP 客户端的 `structuredContent` 包装，gateway 应将其作为服务启动失败处理。启动测试应断言 stderr 与退出码 1，而不是已连接 MCP 的工具错误。

### 2.2 工具总表

| 工具 | 主要参数 | 结构化结果 | 核心语义 |
| --- | --- | --- | --- |
| `terminal_create_session` | `name?`、`cwd?`、`cols?`、`rows?` | `{ session, snapshot }` | 创建 PTY，并设为当前会话 |
| `terminal_list_sessions` | 无 | `TerminalSnapshot` | 列出会话、状态和当前会话 |
| `terminal_activate_session` | `sessionId` | `{ session, snapshot }` | 切换省略 `sessionId` 时使用的默认会话 |
| `terminal_write` | `sessionId?`、`input`、`submit=true` | `{ session }` | 写入文本或控制字符；`submit` 追加回车 |
| `terminal_run` | `sessionId?`、`command`、`timeoutMs=30000`、`quietMs=400` | `RunSessionResult` | 串行执行并等待输出稳定、超时、退出或取消 |
| `terminal_read` | `sessionId?`、`since?`、`tail?`、`raw=false`、`waitMs=0`、`quietMs=300` | `ReadSessionResult` | 读取已有输出；不隐式创建会话 |
| `terminal_resize` | `sessionId?`、`cols`、`rows` | `{ session }` | 调整 PTY 尺寸；不隐式创建会话 |
| `terminal_close_session` | `sessionId` | `TerminalSnapshot` | 终止进程树、移除会话并丢弃输出；幂等 |

ZCode 插件还提供 `terminal_open_panel`，但该工具不是核心契约。插件中的 `terminal_resize` 默认只对 app 可见；核心 stdio 中它是普通工具。

### 2.3 创建、列出和激活

`terminal_create_session` 参数范围：

- `name`：可选，最多 60 个字符；控制字符会被清理。
- `cwd`：可选，默认使用服务配置的工作目录。它不是目录沙箱。
- `cols`：20–500，默认 80。
- `rows`：5–200，默认 24。

创建成功后返回 `SessionInfo` 和最新 `TerminalSnapshot`。达到会话上限时，核心会优先移除最早的已退出会话；如果没有可移除的已退出会话，返回 `session_limit`。

`terminal_list_sessions` 返回：

```ts
interface TerminalSnapshot {
  version: number;
  activeSessionId: string | null;
  sessions: SessionInfo[];
}
```

`version` 随存储状态变化递增，用于宿主判断快照是否更新；它不是输出序号。`terminal_activate_session` 只改变默认会话，不创建、不终止会话。

### 2.4 写入

`terminal_write` 的 `input` 最多 1,000,000 个字符，`submit` 默认 `true`。写入字节上限另由 `maxPendingWriteBytes` 约束，默认 1 MiB；非 ASCII 文本可能先触及字节上限。

控制字符必须使用 `submit=false`，例如 Ctrl-C：

```json
{
  "sessionId": "term_...",
  "input": "\u0003",
  "submit": false
}
```

省略 `sessionId` 时，`write` 和 `run` 按“当前会话 → 最早会话 → 新建默认会话”解析；`read` 和 `resize` 不会新建会话。多 Agent 或并发工作流应显式传递 `sessionId`，不要依赖默认会话。

### 2.5 执行命令

`terminal_run` 会先等待同会话此前排队的操作完成，记录开始时的输出序号，再写入命令并等待：

- `quiet`：输出连续 `quietMs` 没有变化。
- `timeout`：等待达到 `timeoutMs`。
- `session_exited`：Shell 会话退出。
- `cancelled`：会话被关闭或正在关闭。

返回字段：

```ts
interface RunSessionResult {
  session: SessionInfo;
  output: string;
  sequence: number;
  truncated: boolean;
  commandId: string;
  startedAt: string;
  finishedAt: string;
  completion: "quiet" | "timeout" | "session_exited" | "cancelled";
  timedOut: boolean;
  cancelled: boolean;
  exitCode: number | null;
  exitCodeKnown: boolean;
}
```

必须遵守以下语义：

- `quiet` 只表示输出暂时稳定，不表示命令已经完成。
- `timeout` 只停止等待，不会自动终止命令。
- 当前没有独立的“取消命令”工具；关闭会话会取消等待并终止进程树。
- PowerShell 7 与 Windows 自定义 Shell（如 Git Bash/MSYS2/Cygwin）的 `bash`、`sh`、`zsh` 单行命令可以捕获退出码；多行命令和其他 Shell 返回 `exitCodeKnown=false`。该退出码包装仅用于 Windows 自定义 Shell 兼容，不扩展当前 Windows-only 支持范围。
- `exitCodeKnown=false` 时，`exitCode=null`，不得把它当作 0。
- `timedOut` 和 `cancelled` 是对应 lifecycle 的布尔标记，不应替代 `completion`。

### 2.6 读取输出与输出序号

`terminal_read` 默认去除 ANSI 控制序列；`raw=true` 返回原始 PTY 文本。`tail` 仅在没有传 `since` 时生效，用于首次读取末尾若干行。`waitMs>0` 时先等待安静或超时，再执行读取。

每个会话有独立、单调递增的 `sequence`：

- 初始为 0。
- 每收到一个 PTY 数据块加 1。
- 它是数据块序号，不是字节偏移，也不是全局序号。
- `read({ since })` 只返回 `sequence > since` 的保留数据块。
- 返回的 `sequence` 是读取时的最新序号，可直接作为下一次增量读取的游标。
- 会话关闭后序号失效；新会话从 0 开始。

输出缓冲有上限，旧数据可能被丢弃。`truncated=true` 表示本次结果不能保证覆盖请求起点之后的完整历史。客户端不得把 `truncated=true` 的结果当作连续完整日志；应降低游标、重新读取，或明确记录日志缺口。

### 2.7 缩放和关闭

`terminal_resize` 的 `cols` 范围为 20–500，`rows` 范围为 5–200。省略 `sessionId` 时使用当前会话或最早会话，但不会创建会话。

`terminal_close_session` 是幂等操作：会话不存在时也返回成功快照。关闭会丢弃该会话的输出，并返回剩余会话快照。宿主断线或任务结束时，应调用关闭或触发服务退出清理，不能只销毁协议连接而遗留 PTY。

## 3. `TerminalStore` 生命周期与并发语义

### 3.1 会话生命周期

```text
create -> running -> exited
             |
             +-> closing -> removed
```

- 新会话创建后自动成为当前会话。
- Shell 退出后，会话以 `exited` 状态保留，仍可读取输出。
- 已退出会话在关闭、达到上限被回收，或服务退出时移除。
- 关闭当前会话后，默认会话回退到最早的剩余会话；没有剩余会话时为 `null`。
- 会话和输出只存在于服务进程内存中。跨工具调用、Agent 轮次和面板重连保留；服务进程退出后不保留。

每个 stdio 服务进程拥有自己的 `TerminalStore`。多个 Agent 各自启动一个 stdio 服务时，不会自动共享会话。跨 Agent、跨进程共享需要未来 Daemon。

### 3.2 并发规则

- 同一会话的 `write`、`run`、`resize`、`close` 按调用顺序串行。
- 不同会话可以并行。
- `read` 不进入写操作队列，可能观察到正在执行命令的输出。
- `terminal_run` 的输出从该命令实际开始执行前的序号截取，避免把同会话前一条命令的输出混入结果。

gateway 应保留这种每会话顺序，不能把同一会话的写入并发下发到 PTY，也不能把不同会话强行全局串行。

### 3.3 输出缓冲

默认限制：

- 每会话 1 MiB 输出。
- 每会话 4096 个输出块。
- 每会话输出块最长 10 分钟。
- 待写入数据 1 MiB。

达到限制时保留较新的数据，并标记历史已丢弃。适配器可以调整配置，但不能改变“序号 + 截断标记”的契约。

### 3.4 环境变量白名单

PTY 不默认继承宿主全部环境变量。默认白名单覆盖：

- Windows 路径与系统：`PATH`、`PATHEXT`、`SYSTEMROOT`、`SYSTEMDRIVE`、`COMSPEC`、`WINDIR`。
- Windows 临时与用户目录：`TEMP`、`TMP`、`USERPROFILE`、`HOMEDRIVE`、`HOMEPATH`、`APPDATA`、`LOCALAPPDATA`、`PROGRAMDATA`、`PROGRAMFILES`、`PROGRAMFILES(X86)`、`COMMONPROGRAMFILES`、`COMMONPROGRAMFILES(X86)`。
- Windows 系统信息：`OS`、`PROCESSOR_ARCHITECTURE`、`NUMBER_OF_PROCESSORS`、`USERNAME`、`USERDOMAIN`。
- Windows 自定义 Shell：`HOME`、`USER`、`LOGNAME`、`SHELL`。
- 自定义 Shell、显示与 SSH agent 兼容：`LANG`、`LANGUAGE`、`LC_ALL`、`LC_CTYPE`、`TMPDIR`、`DISPLAY`、`WAYLAND_DISPLAY`、`SSH_AUTH_SOCK`。

这些键为 Windows 自定义 Shell 和 SSH agent 保留，不扩展当前 Windows-only 支持范围。`TERM=xterm-256color` 和 `COLORTERM=truecolor` 由核心强制设置。API Key、Token 和其他宿主密钥不会默认进入 Shell。

嵌入方可通过 `TerminalStoreOptions.env` 显式追加变量；当前 MCP 工具没有逐次调用传入任意环境变量的参数。gateway 不得为了“兼容宿主”把全部宿主环境变量转发给 PTY。需要密钥时，应按最小权限显式注入，并避免写入输出和审计日志。

### 3.5 进程清理

关闭会话时，核心在 Windows 上清理进程树：

- 使用 PowerShell 7 `Get-Process` 枚举后代进程。
- 使用 `taskkill /pid <pid> /T /F` 终止进程树。
- 保留宽限期、直接终止和 `pty.kill` 兜底。
- 服务收到 `SIGTERM`、`SIGINT` 或 stdio 结束时，调用 `closeAll()` 后再退出；这些是 Node 服务生命周期信号，不代表非 Windows Shell 支持。

清理是尽力而为，不是安全隔离。若 Shell 先退出而后代进程仍存活，当前实现可能遗漏；受限账户、逃逸进程或系统级服务也可能无法被完全清理。集成方仍需限制服务权限，并监控遗留进程。

## 4. 安全边界

终端工具等价于让 Agent 在运行服务的用户权限下执行任意命令。必须明确：

- `cwd` 不是沙箱，命令可以访问该用户有权访问的其他路径和网络。
- 环境白名单减少密钥泄露面，但不是秘密管理系统。
- `destructive`、`openWorld`、`readOnly` 等 MCP 注解是宿主提示，不是强制授权。
- 终端输出是不可信输入，可能包含提示注入；不得把输出直接当成新的执行授权。
- stdio 适用于受信任的本地父子进程，不应把核心进程直接暴露成网络服务。
- 当前没有多租户隔离、用户鉴权、会话 ACL 或审计后端。需要这些能力时，应由未来 daemon/gateway 在核心之外实现，且不能复制 PTY 管理层。

ZCode 面板和其他 UI 也应只连接受信任的宿主。UI 能读取的输出可能包含敏感信息；`terminal_read` 的只读注解不代表输出无敏感性。

## 5. 新 Agent 接入步骤

### 步骤 1：选择接入形态

- 支持 MCP stdio：直接注册 `terminal-core`，这是当前最短路径。
- 需要自定义面板：可参考 ZCode 插件增加 UI/资源层，但核心工具和 `TerminalStore` 语义不变。
- 只支持其他协议：实现 gateway，把协议映射到上述 8 个工具；不要另建 PTY 管理。

### 步骤 2：构建并启动核心

在仓库根目录使用 PowerShell 7：

```pwsh
npm --prefix packages/terminal-core install
npm --prefix packages/terminal-core run build
node packages/terminal-core/dist/server.mjs --workspace "D:\Projects\demo" --max-sessions 12
```

也可以全局安装后使用 `persistent-terminal-mcp`。核心 CLI 支持：

```text
--workspace <path>          新会话默认工作目录
--shell <path>              Windows 自定义 Shell 可执行文件
--max-sessions <n>          最大会话数，默认 12，范围 1–64
--max-output-bytes <n>      每会话输出上限，默认 1048576
```

Windows 默认使用 PowerShell 7（`pwsh -NoProfile -NoLogo`），并拒绝 `powershell.exe` / Windows PowerShell 5.1。`--shell` 可指定 Git Bash、MSYS2、Cygwin 等 Windows 自定义 Shell；macOS/Linux 待开发（当前不支持）。

### 步骤 3：注册 MCP stdio 服务

通用配置示例：

```json
{
  "mcpServers": {
    "persistent-terminal": {
      "command": "node",
      "args": [
        "D:\\AI\\GitHub-cc-ds\\super-terminal\\packages\\terminal-core\\dist\\server.mjs",
        "--workspace",
        "D:\\Projects\\demo",
        "--max-sessions",
        "12"
      ],
      "env": {}
    }
  }
}
```

全局安装后可把 `command` 改为 `persistent-terminal-mcp`，并相应调整 `args`。配置字段名因 Agent 而异；Qoder、Claude Code、DSH 的配置只是参考，不是统一协议。

### 步骤 4：发现并校验工具

连接后至少断言：

- 8 个核心工具全部存在。
- 不依赖 `terminal_open_panel` 或任何 `_meta.ui`。
- `terminal_read` 有 `readOnlyHint=true`。
- `terminal_write`、`terminal_run` 有 `destructiveHint=true` 和 `openWorldHint=true`。
- 错误结果保留 `structuredContent.error.code`。

### 步骤 5：实现标准会话流程

推荐流程：

```text
create_session -> 保存 session.id
run(sessionId)  -> 保存返回的 sequence
read(sessionId, since=sequence) -> 消费新输出并更新 sequence
close_session(sessionId)
```

不要用会话名、数组下标或文本 header 作为会话标识。并发任务显式携带 `sessionId`，并分别维护输出游标。

### 步骤 6：处理生命周期和断线

- 把 `quiet`、`timeout`、`session_exited`、`cancelled` 原样映射为宿主状态。
- 不把 `timeout` 显示为“命令已终止”。
- 宿主取消等待时，不要假定后台命令已经结束。
- 断线时触发关闭或依赖服务退出清理；重连后重新发现会话，不假设旧 `sessionId` 仍有效。
- 如果协议支持流式输出，用 `sessionId + sequence` 做增量与去重，并处理 `truncated`。

### 步骤 7：做安全评审

确认 gateway/宿主具备：

- 受信任的进程启动路径和固定可执行文件。
- 最小权限运行账户。
- 工具调用授权和高风险操作确认。
- 密钥注入、输出脱敏和审计策略。
- 会话配额、输出上限和背压。
- 断线、超时和进程树清理策略。

### 步骤 8：按分层测试验收

先通过无登录的契约测试，再决定是否运行真实 Agent E2E。真实认证不是接入或发布的前置条件。

## 6. 测试分层与发布门禁

当前 Windows-only CI 尚未全量重新验证；在全量通过前，本节定义的门禁不能记为已通过。

| 层级 | 目的 | 是否需要真实 Agent 登录 | 门禁属性 |
| --- | --- | --- | --- |
| 核心契约 smoke | 验证工具、结构化结果、PTY、并发隔离、增量读取和清理 | 否 | 是 |
| 新协议适配测试 | 用假客户端验证 gateway 对参数、错误、序号、生命周期和清理的映射 | 否 | 新适配器必测 |
| 宿主 UI E2E | 验证面板与同一 `TerminalStore` 的交互 | 否 | 仅新增/修改 UI 时需要 |
| 真实 Agent E2E | 验证具体 Agent 的提示词、工具选择和真实运行链路 | 是 | 可选，不是发布门禁 |

### 6.1 必需的核心契约 smoke

```pwsh
npm --prefix packages/terminal-core run check
node scripts/verify-integration-contract.mjs
```

第一条命令执行 TypeScript 检查、真实 Windows ConPTY 单元测试、构建和 MCP stdio smoke；第二条额外校验插件源码/发布清单、核心工具注解、空会话读取，以及 `create/run/read/close` 的结构化结果和双会话输出隔离。Windows-only CI 目标为 9 个 check：terminal-core/插件 × Node 20/22/24 的 6 个 package check，加 `verify-clean-install`、`adapter-e2e`、`browser-e2e`。现有 smoke 覆盖：

- 8 个核心工具存在，核心不暴露面板工具或 UI 元数据。
- 无会话读取返回 `session_not_found`，且不会隐式创建。
- 多会话并行执行和输出隔离。
- `terminal_run` 的 `quiet`、退出码和 `commandId`。
- 会话关闭与最终清理。

TerminalStore 单元测试的验收范围还包括同会话串行、超时、取消、非零退出码、环境白名单、输出上限、ConPTY callback 背压与关闭取消、子进程清理、会话上限、Windows PowerShell 5.1 拒绝，以及 Windows Git Bash/MSYS2 自定义 Shell 的退出码和环境继承。

### 6.2 新协议适配测试

新 gateway 应至少验证：

- 8 个工具到新协议的完整映射，不只测试 `run`。
- `SessionInfo`、`TerminalSnapshot`、`ReadSessionResult`、`RunSessionResult` 字段不丢失。
- `isError` 与错误码不丢失。
- 输出序号递增、增量读取、`raw` 和 `truncated` 语义。
- `quiet` 不等于完成，`timeout` 不终止命令，关闭会取消等待。
- 同会话串行和不同会话并行。
- 环境变量不泄露，显式变量按配置注入。
- 断线和服务退出会清理进程树。
- gateway 自身没有第二套 PTY 会话状态。

### 6.3 可选的 Qoder / Claude Code / DSH E2E

以下脚本仅在 Windows 上运行，并固定使用 PowerShell 7；只在对应 runtime 和凭据可用时执行真实 Agent 调用：

```pwsh
node adapters/qoder/test/e2e.mjs
node adapters/claude-code/test/e2e.mjs
node adapters/deep-harness/test/e2e.mjs
```

缺少 runtime、profile 或凭据时，脚本输出可识别的 `*_E2E_SKIP` 标记并以退出码 0 结束。跳过表示“未验证”，不能记成真实 Agent E2E 通过。

**真实认证 E2E 不是发布门禁。** 发布判断不得要求 Qoder、Claude Code 或 DSH 真实登录成功。CI 中可以保留适配器作业来验证脚本和跳过策略，但缺少凭据的合法 skip 不应阻断发布。若主动运行真实 E2E 并发现适配器回归，应记录并修复；这不改变“无登录不是失败”的原则。

## 7. 可选参考适配器

| 适配器 | 当前接入方式 | 定位 |
| --- | --- | --- |
| ZCode 插件 | MCP stdio + MCP Apps UI 资源 | UI/宿主参考实现，不是唯一接入方式 |
| Qoder | stdio MCP 注册 | 可选参考适配器 |
| Claude Code | stdio MCP 注册 | 可选参考适配器 |
| DeepSeek Harness | MCP Client 插件，`transport: stdio` | 可选参考适配器 |

三个 CLI 适配器都不定义新的终端语义，也不提供跨 Agent 共享 Daemon。它们只负责把现有 MCP 服务注册到各自宿主，以及可选地验证真实 Agent 链路。

新 Agent 可以复用任意适配器的配置思路，但应直接面向核心契约实现，不要求自己是 Qoder、Claude Code 或 DSH，也不要求复制其安装脚本。

## 8. 未来扩展点

以下能力当前均未实现：

- **Terminal Daemon**：作为长期存活的唯一 `TerminalStore` 所有者，支持跨进程、跨 Agent 共享、重连、会话 ACL、审计和可选持久化。
- **WebSocket**：面向 UI 的会话状态和输出事件流，按 `sessionId + sequence` 恢复，并实现背压与订阅生命周期。
- **HTTP**：面向远程 gateway 的工具调用和流式输出，配套鉴权、限流、幂等和错误映射。

这些扩展必须映射同一工具和 `TerminalStore` 契约。它们可以增加传输、鉴权和生命周期能力，但不应创造第二套命令状态、输出序号或进程清理语义。Daemon 出现前，gateway 可以封装 stdio；Daemon 出现后，gateway 应转向 daemon，而不是继续自行管理 PTY。

## 9. 接入验收清单

- [ ] 在 Windows + PowerShell 7 + ConPTY 上运行；macOS/Linux 待开发（当前不支持）。
- [ ] 使用 8 个核心工具，不依赖 ZCode UI 工具或资源。
- [ ] 显式使用 `sessionId`，正确处理默认会话解析。
- [ ] 使用返回的 `sequence` 做增量读取，并处理 `truncated`。
- [ ] 正确处理 `quiet/timeout/session_exited/cancelled` 和 `exitCodeKnown`。
- [ ] 同会话串行、不同会话并行，不复制 PTY 管理。
- [ ] 环境变量按白名单和最小权限注入。
- [ ] 关闭、断线和退出时清理进程树。
- [ ] 核心契约 smoke 通过。
- [ ] 新协议适配测试通过。
- [ ] 真实 Agent E2E 按可用性运行；跳过不被记为通过，也不是发布失败。
