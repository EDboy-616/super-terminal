# DeepSeek Harness adapter

把 `@super-terminal/terminal-core` 接入 DeepSeek Harness 的 MCP 客户端插件。

## 前置条件

- Node.js 20+
- DeepSeek Harness CLI 可用
- terminal-core 已构建：

```powershell
npm --prefix packages/terminal-core run build
```

## 一键注册

```powershell
node scripts/setup-deep-harness.mjs --workspace "D:\Projects\demo" --profile headless
```

脚本会：

1. 在目标 profile 安装 `@deepseek-ai/dsh-mcp-client@0.2.2-rc.5`
2. 在 `cordis.patch.yml` 中插入 `mcp-persistent-terminal`
3. 使用 `insert` patch，避免覆盖已有配置
4. 保留标记块，后续重复执行会更新同一块

参数：

```text
--workspace <path>     终端默认工作目录
--profile <name>        DSH profile，默认 headless
--server-name <name>    MCP namespace，默认 persistent-terminal
--max-sessions <n>      最大会话数，默认 12
--dsh <path>            显式指定 dsh launcher
--skip-install          跳过 dsh plugin add
--dry-run               只打印 Cordis patch
```

## 验证配置

```powershell
dsh --profile headless --dump-config
```

应看到：

```yaml
- id: mcp-persistent-terminal
  name: '@deepseek-ai/dsh-mcp-client'
  config:
    serverName: persistent-terminal
    transport: stdio
```

## 真实 Agent E2E

```powershell
$env:MAGPIE_GATEWAY_KEY = "<gateway-key>"
node adapters/deep-harness/test/e2e.mjs
```

测试会让 DeepSeek Harness：

1. 创建 `alpha`、`beta`、`gamma`
2. 并行运行三条命令
3. 读取并验证输出隔离
4. 关闭全部会话
5. 返回 `DSH_E2E_OK ALPHA_OK BETA_OK GAMMA_OK`

E2E 会把 `DSH_E2E_PROFILE`（默认 `headless`）复制到临时 `DSH_HOME`，只在该副本中注入或更新 `persistent-terminal` MCP 配置；认证文件也会复制到临时目录。用户真实 profile 和 MCP 配置不会被修改。Windows 使用 `pwsh`，Unix 使用 `/bin/bash`。

未找到 launcher 时输出 `DSH_E2E_SKIP: runtime_not_found`；源 profile 不存在时输出 `DSH_E2E_SKIP: profile_not_found`；缺少凭据时输出 `DSH_E2E_SKIP: no_credential`。这些 skip 均以退出码 `0` 结束。可用 `DSH_BIN` 指定 launcher，用 `DSH_E2E_WORKSPACE` 覆盖终端工作目录，用 `DSH_E2E_TIMEOUT_MS` 调整超时；真实 Agent 调用需要源 profile 已配置可用的模型凭据。

## 边界

- 当前适配器只桥接 MCP 工具，不提供 DeepSeek Harness 右侧终端面板。
- 多 Agent 共享同一组会话仍需要后续 Terminal Daemon。
