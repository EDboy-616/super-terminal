# Qoder adapter

把 `@super-terminal/terminal-core` 注册为 Qoder 的 stdio MCP 服务。

## 前置条件

- Node.js 20+
- Qoder CLI runtime 可用
- terminal-core 已构建：

```powershell
npm --prefix packages/terminal-core run build
```

## 一键注册

```powershell
node scripts/setup-qoder.mjs --workspace "D:\Projects\demo" --scope local
```

脚本会自动定位 Qoder 自带的 `qoder-worker-runtime.obf.mjs`，也可以显式指定：

```powershell
node scripts/setup-qoder.mjs --qoder "D:\path\qoder-worker-runtime.obf.mjs" --workspace "D:\Projects\demo"
```

参数：

```text
--workspace <path>     终端默认工作目录
--scope <scope>        local / user / project
--name <name>          MCP 名称，默认 persistent-terminal
--max-sessions <n>     最大会话数，默认 12
--qoder <path>         显式指定 Qoder CLI runtime
--force                覆盖同名 MCP 配置
--dry-run              只打印 MCP 配置
```

## 验证注册

```powershell
qodercli mcp get persistent-terminal
qodercli mcp list
```

本机没有全局 `qodercli` 时，可直接使用 Qoder 自带 runtime：

```powershell
node "D:\APPplus\Qoder\.qoder-versions\0.6.2\resources\app.asar.unpacked\node_modules\@qoder-ai\qoder-agent-sdk\dist\_worker\qoder-worker-runtime.obf.mjs" mcp get persistent-terminal
```

## 真实 Agent E2E

```powershell
node adapters/qoder/test/e2e.mjs
```

测试会让 Qoder：

1. 创建 `alpha`、`beta`、`gamma`
2. 并行运行三条命令
3. 读取并验证输出隔离
4. 关闭全部会话
5. 返回 `QODER_E2E_OK ALPHA_OK BETA_OK GAMMA_OK`

如果 Qoder 未登录，测试会返回登录提示。先在 Qoder 中执行 `/login`，再重跑。

## 边界

- 当前适配器只桥接 MCP 工具，不提供 Qoder 右侧终端面板。
- 多 Agent 共享同一组会话仍需要后续 Terminal Daemon。
