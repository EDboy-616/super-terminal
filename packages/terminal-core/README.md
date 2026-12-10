# @super-terminal/terminal-core

Windows 专属的 MCP stdio 终端核心。它不依赖 ZCode，可让任何支持 MCP stdio 的 Agent 创建、写入、读取和关闭多个并行 ConPTY 会话。

**操作系统支持范围仅 Windows + ConPTY，默认 PowerShell 7；macOS/Linux 待开发（当前不支持）。** 当前稳定边界是 **MCP stdio 工具契约 + `TerminalStore` 会话语义**，与 Agent 宿主无关。ZCode 插件只是 UI/宿主参考实现；其他协议应通过 gateway/daemon 映射同一契约，不应复制 PTY 管理。完整规范见 [Agent 集成契约](../../docs/agent-integration.md)。

当前提供三个可选参考适配器：

- `adapters/claude-code/`：Claude Code stdio 注册与可选真实 Agent E2E。
- `adapters/deep-harness/`：DeepSeek Harness MCP Client 适配与可选真实 Agent E2E。
- `adapters/qoder/`：Qoder stdio 注册与可选真实 Agent E2E。

这些适配器不是唯一接入方式，真实认证 E2E 不是发布门禁。Terminal Daemon、WebSocket 和 HTTP 当前未实现。

## 能力

- 标准 MCP stdio 服务，无 ZCode UI、Surface 或插件市场依赖。
- 多会话并行：每个会话拥有独立 PTY、工作目录、输出缓冲和序号。
- Windows 默认使用 PowerShell 7（`pwsh -NoProfile -NoLogo`），拒绝 Windows PowerShell 5.1。
- 支持 `--shell` 指定 Windows 自定义 Shell，包括 Git Bash、MSYS2、Cygwin 等。
- 支持增量读取、ANSI 原始输出、静默等待、超时和会话限制。
- 提供 CLI 参数和环境变量配置。

## 架构与协议边界

```text
Agent / 宿主插件 / gateway
            |
            | MCP stdio
            v
      terminal-core
            |
        TerminalStore
            |
        ConPTY
```

- 核心服务拥有唯一的 `TerminalStore`，不依赖 ZCode UI、Surface 或插件市场。
- ZCode 插件增加 `terminal_open_panel`、`ui://` 资源和面板元数据；这些不是核心契约。
- 其他协议应由 gateway 映射 8 个核心工具、结构化结果和错误，不另建 Shell 或 PTY 管理器。
- 每个 stdio 服务进程拥有独立会话；跨进程、跨 Agent 共享需要未来 Daemon。

## 本地安装

前置条件：Windows、PowerShell 7 和 Node.js 20+。macOS/Linux 待开发（当前不支持）。

在仓库根目录执行：

```pwsh
npm install -g .\packages\terminal-core
```

然后检查：

```pwsh
persistent-terminal-mcp --version
persistent-terminal-mcp --help
```

也可以不全局安装，直接在 MCP 配置里使用：

```text
node D:\AI\GitHub-cc-ds\super-terminal\packages\terminal-core\dist\server.mjs --workspace D:\Projects\demo
```

## Claude Code

添加 MCP 服务：

```pwsh
claude mcp add persistent-terminal -- persistent-terminal-mcp --workspace "D:\Projects\demo" --max-sessions 12
```

或在项目的 `.mcp.json` 中配置：

```json
{
  "mcpServers": {
    "persistent-terminal": {
      "command": "persistent-terminal-mcp",
      "args": [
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

## Cursor / Windsurf / 其他 MCP 客户端

在客户端的 MCP 配置中添加 stdio 服务：

```json
{
  "mcpServers": {
    "persistent-terminal": {
      "command": "node",
      "args": [
        "D:\\AI\\GitHub-cc-ds\\super-terminal\\packages\\terminal-core\\dist\\server.mjs",
        "--workspace",
        "D:\\Projects\\demo"
      ],
      "env": {}
    }
  }
}
```

## 工具

核心稳定契约是以下 8 个工具。程序化客户端应消费 `structuredContent`，保留 `error.code`，不要解析文本结果。完整参数、结果字段和错误形态见 [Agent 集成契约](../../docs/agent-integration.md#2-mcp-工具契约)。

| 工具 | 用途 |
| --- | --- |
| `terminal_create_session` | 创建并激活新的 PTY 会话 |
| `terminal_list_sessions` | 列出会话、目录、状态和当前会话 |
| `terminal_activate_session` | 切换默认会话 |
| `terminal_write` | 写入文本或控制字符 |
| `terminal_run` | 串行执行命令，返回生命周期状态；PowerShell 7 / Windows 自定义 Shell 捕获退出码 |
| `terminal_read` | 读取已有会话输出，支持增量和原始 ANSI；不隐式创建会话 |
| `terminal_resize` | 调整 PTY 尺寸 |
| `terminal_close_session` | 终止进程树并移除会话 |

## 多并行示例

给 Agent 这样的提示：

```text
同时开三个终端，分别运行：
1. alpha：输出 ALPHA_OK
2. beta：输出 BETA_OK
3. gamma：输出 GAMMA_OK
然后逐个读取，确认输出互相隔离。
```

Agent 可以并行调用三个 `terminal_run`，核心会为每个会话维持独立 PTY 和输出缓冲。

## 输出序号与命令生命周期

- 每个会话的 `sequence` 从 0 开始，每收到一个 PTY 数据块加 1；它是数据块序号，不是字节偏移。
- `terminal_read({ since })` 只返回序号大于 `since` 的保留数据；返回的 `sequence` 可作为下一次游标。
- `truncated=true` 表示旧输出已被缓冲上限丢弃，不能把结果当作连续完整日志。
- `terminal_run` 的 `completion` 为 `quiet/timeout/session_exited/cancelled`。`quiet` 不是完成信号，`timeout` 不会终止命令。
- `exitCodeKnown=false` 时 `exitCode=null`，不得当作 0。
- 同一会话的 `write/run/resize/close` 串行，不同会话并行；`read` 可观察执行中的输出。

## 配置

### CLI

```text
--workspace <path>          新会话默认工作目录
--shell <path>              Windows 自定义 Shell 可执行文件
--max-sessions <n>          最大并发会话数，默认 12
--max-output-bytes <n>      每会话输出上限，默认 1048576
```

`--shell`（或 `TERMINAL_SHELL`）可指向 Windows 自定义 Shell，例如 Git Bash、MSYS2 或 Cygwin。`terminal_run` 对 PowerShell 7 与 `bash/sh/zsh` 的单行命令使用退出码包装；多行命令和其他 Shell 返回 `exitCodeKnown=false`。该兼容仅适用于 Windows 自定义 Shell，不扩展当前 Windows-only 支持范围。

### 环境变量

```text
TERMINAL_WORKSPACE_ROOT
TERMINAL_SHELL
TERMINAL_MAX_SESSIONS
TERMINAL_MAX_OUTPUT_BYTES
```

同时兼容 `PERSISTENT_TERMINAL_WORKSPACE` 和 `PERSISTENT_TERMINAL_SHELL`。

## 执行与安全边界

- 同一会话的 `write/run/resize/close` 串行执行，避免命令和输出交叉；不同会话保持并行。
- `terminal_run` 返回 `commandId`、`startedAt`、`finishedAt`、`completion`、`timedOut`、`cancelled`、`exitCode` 和 `exitCodeKnown`。`quiet` 不是命令完成信号，`timeout` 不会终止命令；PowerShell 7 与受支持的 Windows 自定义 Shell 可捕获退出码，其他 Shell 返回 `exitCodeKnown=false`。
- 仅支持 Windows + ConPTY，默认 PowerShell 7；配置为 `powershell.exe` 时直接拒绝。`--shell` 保留给 Windows 自定义 Shell 使用。
- 非 Windows 启动会在 MCP 工具注册前以 stderr 和退出码 1 报告 `unsupported_platform`，不会返回已连接客户端的 `structuredContent` 工具错误。
- PTY 环境变量使用白名单，宿主 API Key/Token 不会默认进入 Shell；`HOME/USER/LOGNAME/SHELL/LANG/LANGUAGE/LC_ALL/LC_CTYPE/TMPDIR/DISPLAY/WAYLAND_DISPLAY/SSH_AUTH_SOCK` 等键为 Windows 自定义 Shell 与 SSH agent 保留。嵌入方可通过 `TerminalStoreOptions.env` 显式追加变量。
- 每会话默认限制 1 MiB 输出、4096 个输出块、10 分钟输出年龄；待写入数据默认上限 1 MiB。
- 关闭会话会清理 Windows 进程树：枚举后代进程并使用 `taskkill /T /F`，保留宽限期和 `pty.kill` 兜底。清理为尽力而为；Shell 先退出后的后代清理仍为已知限制。

终端工具等价于让 Agent 以服务进程的用户权限执行任意命令。`cwd` 不是沙箱，MCP 注解不是授权，环境白名单也不是秘密管理。当前核心没有多租户隔离、鉴权、会话 ACL 或审计；需要这些能力时，应由 gateway/未来 daemon 在核心之外实现，且不得复制 PTY 管理层。

## 持久性边界

当前核心的生命周期与 MCP 服务进程一致：

- 会话可跨工具调用、Agent 轮次和并发任务保留。
- MCP 服务进程退出后，PTY 会话和输出缓冲不会保留。
- 跨 Agent、跨进程共享需要后续的 Terminal Daemon；Daemon、WebSocket 和 HTTP 当前均未实现。

## 开发校验

```pwsh
npm ci
npm run check
```

`npm run check` 会执行：

1. TypeScript 类型检查
2. 真实 Windows ConPTY 单元测试，包括四会话并发隔离
3. esbuild 打包
4. MCP stdio 端到端冒烟测试

这套 `check` 是核心契约 smoke，也是 Agent 集成的发布门禁。Windows-only CI 全量通过前，验证状态为 **待重新验证**。新协议适配还应增加无登录的 gateway 契约测试，覆盖参数、错误、序号、生命周期、环境变量和进程清理。

Qoder、Claude Code、DSH 的真实 Agent E2E 只在 runtime 和凭据可用时运行；缺少时会输出 `*_E2E_SKIP` 并以退出码 0 结束。跳过表示未验证，不能记成通过，**真实认证 E2E 不是发布门禁**。新 Agent 的完整接入步骤见 [Agent 集成契约](../../docs/agent-integration.md#5-新-agent-接入步骤)。

## 目录

```text
packages/terminal-core/
  src/
    server.ts          # 通用 MCP 工具与 CLI
    terminal-store.ts  # PTY 会话、输出缓冲与并发管理
  test/
    terminal-store.test.ts
    mcp-smoke.mjs
  scripts/
    build.mjs
  dist/
    server.mjs
```
