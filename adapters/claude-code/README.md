# Claude Code adapter

把 `@super-terminal/terminal-core` 注册为 Claude Code 的 stdio MCP 服务。

## 前置条件

- Node.js 20+
- Claude Code CLI 已安装
- Claude Code 已登录
- terminal-core 已构建：

```powershell
npm --prefix packages/terminal-core run build
```

## 一键注册

在仓库根目录执行：

```powershell
node scripts/setup-claude-code.mjs --workspace "D:\Projects\demo"
```

默认使用 `local` scope。也可以指定用户级或项目级：

```powershell
node scripts/setup-claude-code.mjs --workspace "D:\Projects\demo" --scope user
node scripts/setup-claude-code.mjs --workspace "D:\Projects\demo" --scope project
```

参数：

```text
--workspace <path>     终端默认工作目录
--scope <scope>        local / user / project
--name <name>          MCP 名称，默认 persistent-terminal
--max-sessions <n>     最大会话数，默认 12
--claude <path>        显式指定 Claude Code 可执行文件
--force                覆盖同名 MCP 配置
--dry-run              只打印配置，不写入 Claude Code
```

显式指定 Claude Code：

```powershell
node scripts/setup-claude-code.mjs --claude "C:\path\to\claude.exe" --workspace "D:\Projects\demo"
```

## 手动配置

参考 `.mcp.json.example`。核心是：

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

## 验证注册

```powershell
claude mcp get persistent-terminal
claude mcp list
```

## 真实 Agent E2E

```powershell
node adapters/claude-code/test/e2e.mjs
```

测试会让 Claude Code：

1. 创建 `alpha`、`beta`、`gamma` 三个会话
2. 并行执行三条命令
3. 逐个读取并确认输出隔离
4. 关闭三个会话
5. 返回 `CLAUDE_E2E_OK ALPHA_OK BETA_OK GAMMA_OK`

如果 Claude Code 未登录，测试会返回 `no_credential`。先在 Claude Code 中执行 `/login`，再重跑。

也可以使用本机 Anthropic 兼容网关：

```powershell
$env:ANTHROPIC_BASE_URL = "http://127.0.0.1:3425"
$env:ANTHROPIC_API_KEY = "<gateway-key>"
$env:CLAUDE_E2E_MODEL = "group/glm"
node adapters/claude-code/test/e2e.mjs
```

## 边界

- Claude Code 适配器只负责注册和验证 MCP 工具。
- 当前没有 Claude Code 右侧终端面板，Agent 通过 MCP 工具操作会话。
- 多 Agent 共享同一组会话需要后续 Terminal Daemon。
