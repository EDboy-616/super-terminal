# Qoder adapter

把 `@super-terminal/terminal-core` 注册为 Qoder 的 stdio MCP 服务。

> 这是可选的 Qoder 参考适配器，不是唯一接入方式。稳定边界仍是 MCP stdio + `TerminalStore` 语义；其他协议应通过 gateway 映射同一契约。完整规范见 [Agent 集成契约](../../docs/agent-integration.md)。

## 前置条件

- Windows + PowerShell 7；terminal-core 仅支持 Windows ConPTY，macOS/Linux 待开发（当前不支持）
- Node.js 20+
- Qoder CLI runtime 可用（仅注册此适配器或运行其测试时需要）
- terminal-core 已构建：

```pwsh
npm --prefix packages/terminal-core run build
```

## 一键注册

```pwsh
node scripts/setup-qoder.mjs --workspace "D:\Projects\demo" --scope local
```

脚本会自动定位 Qoder 自带的 `qoder-worker-runtime.obf.mjs`，也可以显式指定：

```pwsh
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

```pwsh
qodercli mcp get persistent-terminal
qodercli mcp list
```

本机没有全局 `qodercli` 时，可直接使用 Qoder 自带 runtime：

```pwsh
node "D:\APPplus\Qoder\.qoder-versions\0.6.2\resources\app.asar.unpacked\node_modules\@qoder-ai\qoder-agent-sdk\dist\_worker\qoder-worker-runtime.obf.mjs" mcp get persistent-terminal
```

## 真实 Agent E2E（可选）

以下测试需要 Qoder runtime 和可用凭据；它不是注册前置条件，也不是发布门禁。

```pwsh
node adapters/qoder/test/e2e.mjs
```

测试会让 Qoder：

1. 创建 `alpha`、`beta`、`gamma`
2. 并行运行三条命令
3. 读取并验证输出隔离
4. 关闭全部会话
5. 返回 `QODER_E2E_OK ALPHA_OK BETA_OK GAMMA_OK`

E2E 固定使用临时 `--config-dir` 和临时 MCP 配置，并关闭会话持久化；只复制 Qoder 的认证材料，不读取或写入用户真实 MCP 配置。E2E 固定使用 Windows `pwsh`，并断言 Agent 实际创建了三个会话、执行了对应命令。

未登录或缺少凭据时不会失败，而是输出可识别标记并以退出码 `0` 结束：

```text
QODER_E2E_SKIP: no_credential
Qoder is not logged in. Run /login in Qoder, then rerun this E2E test.
```

未找到 Qoder runtime 时输出 `QODER_E2E_SKIP: runtime_not_found`。先用 `QODER_BIN` 或 `QODERCLI_PATH` 指定 runtime；已在 Qoder 中完成 `/login` 后，重跑上述命令即可执行真实 Agent 调用。可用 `QODER_E2E_WORKSPACE` 覆盖终端工作目录，用 `QODER_E2E_MODEL` 覆盖模型。

Skip 表示本次未验证，不能记成真实 Agent E2E 通过。**Qoder 真实认证 E2E 不是发布门禁**；核心契约 smoke 通过即可验证终端边界，不需要为了发布强制登录 Qoder。

## 边界

- 当前适配器只桥接 MCP 工具，不提供 Qoder 右侧终端面板。
- 多 Agent 共享同一组会话仍需要后续 Terminal Daemon；Daemon、WebSocket 和 HTTP 当前未实现。
- 新 Agent 不需要复刻 Qoder 配置或 PTY 管理，只需映射核心工具契约。
