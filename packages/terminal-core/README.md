# @super-terminal/terminal-core

便携式 MCP 终端核心。它不依赖 ZCode，可让任何支持 MCP stdio 的 Agent 创建、写入、读取和关闭多个并行 PTY 会话。

当前阶段目标：**通用 MCP 工具 + 多会话并行**。右侧面板、Web UI 和跨 Agent 共享 Daemon 属于后续阶段。

Claude Code 适配器见 `adapters/claude-code/`，提供一键注册和真实 Agent E2E 脚本。

当前还提供：

- `adapters/deep-harness/`：DeepSeek Harness MCP Client 适配
- `adapters/qoder/`：Qoder stdio MCP 适配

## 能力

- 标准 MCP stdio 服务，无 ZCode UI、Surface 或插件市场依赖。
- 多会话并行：每个会话拥有独立 PTY、工作目录、输出缓冲和序号。
- Windows 默认使用 PowerShell 7，其他平台使用系统 Shell。
- 支持增量读取、ANSI 原始输出、静默等待、超时和会话限制。
- 提供 CLI 参数和环境变量配置。

## 本地安装

在仓库根目录执行：

```powershell
npm install -g .\packages\terminal-core
```

然后检查：

```powershell
persistent-terminal-mcp --version
persistent-terminal-mcp --help
```

也可以不全局安装，直接在 MCP 配置里使用：

```text
node D:\AI\GitHub-cc-ds\super-terminal\packages\terminal-core\dist\server.mjs --workspace D:\Projects\demo
```

## Claude Code

添加 MCP 服务：

```powershell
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

| 工具 | 用途 |
| --- | --- |
| `terminal_create_session` | 创建并激活新的 PTY 会话 |
| `terminal_list_sessions` | 列出会话、目录、状态和当前会话 |
| `terminal_activate_session` | 切换默认会话 |
| `terminal_write` | 写入文本或控制字符 |
| `terminal_run` | 执行命令并等待输出稳定或超时 |
| `terminal_read` | 读取输出，支持增量和原始 ANSI |
| `terminal_resize` | 调整 PTY 尺寸 |
| `terminal_close_session` | 终止并移除会话 |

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

## 配置

### CLI

```text
--workspace <path>          新会话默认工作目录
--shell <path>              Shell 可执行文件
--max-sessions <n>          最大并发会话数，默认 12
--max-output-bytes <n>      每会话输出上限，默认 1048576
```

### 环境变量

```text
TERMINAL_WORKSPACE_ROOT
TERMINAL_SHELL
TERMINAL_MAX_SESSIONS
TERMINAL_MAX_OUTPUT_BYTES
```

同时兼容 `PERSISTENT_TERMINAL_WORKSPACE` 和 `PERSISTENT_TERMINAL_SHELL`。

## 持久性边界

当前核心的生命周期与 MCP 服务进程一致：

- 会话可跨工具调用、Agent 轮次和并发任务保留。
- MCP 服务进程退出后，PTY 会话和输出缓冲不会保留。
- 跨 Agent、跨进程共享需要后续的 Terminal Daemon。

## 开发校验

```powershell
npm install
npm run check
```

`npm run check` 会执行：

1. TypeScript 类型检查
2. 真实 PTY 单元测试，包括四会话并发隔离
3. esbuild 打包
4. MCP stdio 端到端冒烟测试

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
