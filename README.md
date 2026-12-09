<div align="center">

# ⚡ Super Terminal

### 超级终端 · 协议无关的持久 PTY 终端

当前通过 **MCP stdio + TerminalStore 语义** 接入 Agent；ZCode 插件提供右侧面板的宿主参考实现。

**操作系统支持范围仅 Windows + ConPTY，默认 PowerShell 7；macOS/Linux 待开发（当前不支持）。** MCP stdio 与工具契约保持协议无关，宿主参考实现不改变这一边界。

**不是命令日志，也不是一次性 Shell——关闭面板、重连宿主，进程和输出都还在。**

> 新 Agent 接入、gateway 映射、工具契约和测试分层见 [Agent 集成契约](docs/agent-integration.md)。

![CI](https://github.com/EDboy-616/super-terminal/actions/workflows/ci.yml/badge.svg)
![Version](https://img.shields.io/badge/version-0.5.0--beta.1-2EA043)
![License](https://img.shields.io/badge/license-MIT-3DA639)
![Node](https://img.shields.io/badge/node-20%2B-339933?logo=node.js&logoColor=white)
![Platforms](https://img.shields.io/badge/Windows%20%7C%20ConPTY-555555)
![PowerShell](https://img.shields.io/badge/PowerShell-7-5391FE?logo=powershell&logoColor=white)
![MCP Apps](https://img.shields.io/badge/MCP-Apps-8B5CF6)

</div>

---

## ✨ 为什么做这个

Agent 可以执行命令，但普通工具调用通常缺少一个**持续存在、可见、可交互**的终端环境。

**Super Terminal** 把两者连接起来：

- 你在右侧面板输入，Agent 可以继续读取结果并执行下一步。
- Agent 在后台运行命令，你可以立刻在面板中看到完整输出。
- 长任务、交互式程序、环境变量和当前目录都留在同一个 PTY 会话里。

## 🖼️ 界面预览

![持久终端 Index 暗色面板](docs/images/terminal-index-dark.png)

真实 ZCode 面板：顶部会话标签、紧凑命令行、底部状态栏，以及与 Agent 共享的同一份 PTY 输出。

## 🚀 核心能力

| 能力 | 说明 |
| --- | --- |
| 🖥️ **右侧终端面板** | 基于 MCP Apps 与 xterm.js，可手动或由 Agent 自动激活 |
| ⚡ **真正 ConPTY** | 不是 `stdout` 管道模拟，支持 ANSI、光标和交互式程序 |
| 🧠 **Agent 可控** | 创建、切换、写入、执行、读取和关闭会话；面板视口同步 PTY 尺寸 |
| 🔁 **会话持久** | MCP 服务进程存活期间，面板重连后保留进程、工作目录与输出历史 |
| 🗂️ **多会话** | 每个会话拥有独立 PTY、目录和滚动缓冲区 |
| 📡 **增量读取** | 通过输出序号只拉取新内容，避免重复上下文 |
| 🗂️ **顶部会话标签** | Agent 多开终端后自动新增 01/02/03/04 标签并激活 |
| 🎨 **数字语义着色** | 正数红色、负数绿色、零中性，遵循 A 股颜色习惯 |
| 🧪 **完整终端渲染** | Truecolor、ANSI 属性、Unicode 15 grapheme clusters 与 emoji 组合字符 |
| 🖼️ **行内图片** | 支持 SIXEL 与 iTerm2 Inline Image Protocol，带内存上限与占位降级 |
| ⚡ **GPU 加速** | 优先使用 WebGL2 渲染，初始化失败或上下文丢失时自动回退 DOM |
| 🔗 **智能链接** | 自动识别普通 URL，并仅允许 http/https 外部链接 |
| 📋 **剪贴板与复制** | 支持 OSC 52 安全写入、普通复制粘贴，以及富文本/纯文本 COPY |
| 📊 **终端进度** | 支持 ConEmu OSC 9;4 进度状态并在底部状态栏显示 |
| 🔎 **输出搜索** | `Ctrl+F` 或 FIND 打开搜索，支持全部高亮、结果计数与 Esc 关闭 |
| 🪟 **PowerShell 7** | Windows 默认以 `pwsh -NoProfile -NoLogo` 启动，拒绝 Windows PowerShell 5.1 |
| 🐚 **Windows 自定义 Shell** | 通过 `--shell` 使用 Git Bash、MSYS2、Cygwin 等；保留 `bash/sh/zsh` 退出码包装与环境白名单 |
| 📦 **开箱即用** | 提交构建产物与 Windows node-pty 预编译文件，无需运行时下载 |

## 🧩 工作方式

```text
┌──────────────────────┐   MCP stdio / 未来 gateway   ┌──────────────────────┐
│ Agent / 宿主 / 插件   │ ───────────────────────────▶ │ Terminal MCP Server │
└──────────────────────┘                              │  + TerminalStore    │
                                                     └──────────┬───────────┘
                                                                │ node-pty
                                                     ┌──────────▼───────────┐
                                                     │ pwsh / 自定义 Shell     │
                                                     └──────────────────────┘

┌──────────────────────┐        ui://（仅 ZCode 参考实现）
│  右侧 xterm.js 面板  │ ◀──────────────────────────────┘
└──────────────────────┘
```

稳定边界是 **MCP stdio 工具契约 + `TerminalStore` 语义**。ZCode 面板与 Agent 操作的是同一个服务端会话所有者；其他 Agent 不需要面板，也不应复制 PTY 管理。多个 stdio 服务进程各自拥有独立 `TerminalStore`，跨 Agent、跨进程共享需要未来 Daemon。

## Agent 接入

- **通用 MCP stdio**：直接使用 `packages/terminal-core/`，当前稳定路径。
- **ZCode 插件**：增加右侧面板、`terminal_open_panel` 和 UI 资源，是宿主参考实现，不是唯一接入方式。
- **其他协议**：通过 gateway 映射同一工具契约；未来 Daemon/WebSocket/HTTP 是扩展点，当前未实现。

完整步骤、安全边界和测试分层见 [Agent 集成契约](docs/agent-integration.md)。

## 📦 ZCode 面板安装（可选参考实现）

### 从本仓库安装

1. 打开 ZCode 的 **插件市场 / Plugin Marketplace**。
2. 进入 **添加 / Add → 添加插件市场 / Add Plugin Marketplace**。
3. 选择本仓库的 `plugins` 目录。
4. 打开 **个人 / Personal → dev-chat-933412ac → 持久终端**。
5. 点击 **安装 / Install**。

安装后可在 **设置 → 插件 / Settings → Plugins** 中管理。

### 分享给他人

把整个 `plugins` 目录压缩后发送即可。对方解压后，将包含 `marketplace.json` 的目录添加为本地市场。

> 可以整体移动 `plugins` 目录，但不要只移动 `zcode-persistent-terminal` 子目录；`marketplace.json` 与插件目录必须保持同级。

## 🎮 ZCode 面板第一次使用

新建一个 ZCode 任务，发送：

```text
打开持久终端，创建会话并运行 Write-Output 'ZCODE_TERMINAL_OK'，
然后读取输出确认标记存在。
```

预期结果：

- 右侧自动打开“持久终端”面板
- Agent 创建一个 PowerShell 7 会话
- 命令输出包含 `ZCODE_TERMINAL_OK`
- Agent 读取并确认结果

也可以直接在右侧栏的 **「＋」→ 持久终端** 中手动打开。

### 多会话并行示例

```text
再开三个终端，分别命名为 server、logs、worker。
在 worker 中输出 +1.25、-2.50、0，并读取其他两个会话确认输出隔离。
```

顶部会自动出现 `01 / 02 / 03 / 04` 标签，新会话自动激活。正数显示红色，负数显示绿色，零保持中性；版本号、时间、路径和普通计数不会被误着色。

## 🛠️ Agent 工具

核心稳定契约是下表除 `terminal_open_panel` 外的 8 个工具；完整参数、结果和错误形态见 [Agent 集成契约](docs/agent-integration.md#2-mcp-工具契约)。

| 工具 | 用途 |
| --- | --- |
| `terminal_open_panel` | ZCode 插件专属：打开或聚焦右侧终端面板 |
| `terminal_create_session` | 创建并激活新的终端会话 |
| `terminal_list_sessions` | 列出会话、目录、状态与当前会话 |
| `terminal_activate_session` | 切换面板与工具默认使用的会话 |
| `terminal_write` | 写入文本或控制字符，可附加回车 |
| `terminal_run` | 串行执行命令，返回 `quiet/timeout/cancelled` 生命周期；默认 Shell 捕获退出码 |
| `terminal_read` | 读取已有会话输出，支持增量与 ANSI 过滤；无会话时报错，不隐式创建 |
| `terminal_resize` | 将 PTY 尺寸同步到面板视口 |
| `terminal_close_session` | 终止进程树并移除会话 |

## 🧱 项目结构

```text
.
├── .github/workflows/
│   ├── ci.yml                  # Windows × Node 20/22/24 CI 门禁
│   └── release.yml             # v* tag Windows x64 构建与 Release
├── docs/
│   ├── agent-integration.md    # 协议无关 Agent 集成契约
│   ├── release.md              # 发布、校验与回滚流程
│   └── images/terminal-index-dark.png
├── adapters/                   # 可选参考适配器，不是唯一接入方式
│   ├── claude-code/
│   ├── deep-harness/
│   └── qoder/
├── scripts/
│   ├── setup-claude-code.mjs
│   ├── setup-deep-harness.mjs
│   ├── setup-qoder.mjs
│   ├── verify-integration-contract.mjs
│   ├── verify-clean-install.mjs
│   └── release/                # 版本、构建、归档与发布校验
├── plugin-src/zcode-persistent-terminal/
│   ├── src/                    # TypeScript 服务端、PTY 会话与面板 UI
│   ├── scripts/                # 构建与 Windows 运行时打包
│   ├── test/                   # PTY、颜色与 MCP smoke 测试
│   ├── e2e/                    # Playwright 浏览器 E2E 与 mock host
│   └── package-lock.json
├── packages/terminal-core/
│   ├── src/                    # Windows MCP stdio 服务与多会话 ConPTY 核心
│   ├── test/                   # 并发、隔离、生命周期与 stdio smoke
│   ├── scripts/                # 构建与 Windows 运行时打包
│   └── README.md               # 通用 MCP stdio 接入
├── plugins/
│   ├── marketplace.json        # 本地 ZCode 插件市场
│   └── zcode-persistent-terminal/
│       ├── .zcode-plugin/      # 插件清单与右侧面板声明
│       ├── runtime/            # MCP 服务与 node-pty 运行时
│       ├── ui/panel.html       # 自包含 xterm.js 面板
│       ├── BUILD.json          # 可复现构建元数据与文件哈希
│       └── licenses/           # 第三方许可
├── CHANGELOG.md
├── LICENSE
└── README.md
```

> `runtime/node_modules/` 是刻意提交的**运行时分发依赖**，不是开发依赖。它保证安装后不需要执行 `npm install`。

## 🧭 MCP stdio 核心

`packages/terminal-core/` 是 Windows 上不依赖 ZCode UI 的 MCP stdio 服务。它拥有唯一的 `TerminalStore`，管理多个并行 ConPTY 会话；当前稳定边界就是这套工具和会话语义，与具体 Agent 宿主无关。

```pwsh
npm install -g .\packages\terminal-core
persistent-terminal-mcp --workspace "D:\Projects\demo" --max-sessions 12
```

Claude Code 配置示例：

```pwsh
claude mcp add persistent-terminal -- persistent-terminal-mcp --workspace "D:\Projects\demo"
```

其他支持 MCP stdio 的 Agent 使用相同服务，不需要 ZCode 插件。只支持其他协议的 Agent 应通过 gateway 映射同一契约，不要复制 PTY 管理。Terminal Daemon、WebSocket 和 HTTP 当前未实现。

### 可选参考适配器

| 适配器 | 说明 |
| --- | --- |
| [Claude Code](adapters/claude-code/README.md) | stdio MCP 注册与可选真实 Agent E2E |
| [DeepSeek Harness](adapters/deep-harness/README.md) | MCP Client 插件注册与可选真实 Agent E2E |
| [Qoder](adapters/qoder/README.md) | stdio MCP 注册与可选真实 Agent E2E |

```pwsh
node scripts/setup-claude-code.mjs --workspace "D:\Projects\demo"
node scripts/setup-deep-harness.mjs --workspace "D:\Projects\demo" --profile headless
node scripts/setup-qoder.mjs --workspace "D:\Projects\demo" --scope local
```

三个适配器都是可选参考，不是唯一接入方式。真实认证 E2E 需要对应 runtime 和凭据，缺少时会跳过；**真实登录成功不是发布门禁**。契约 smoke 和分层测试要求见 [Agent 集成契约](docs/agent-integration.md#6-测试分层与发布门禁)。

## 💻 开发与构建

需要 **Windows + PowerShell 7 + Node.js 20+**。macOS/Linux 待开发（当前不支持）。

```pwsh
Set-Location plugin-src/zcode-persistent-terminal
npm ci
npm run check
```

仓库根目录还可执行核心契约校验：

```pwsh
npm --prefix packages/terminal-core run check
node scripts/verify-integration-contract.mjs
node scripts/verify-clean-install.mjs
npm --prefix plugin-src/zcode-persistent-terminal/e2e ci
Push-Location plugin-src/zcode-persistent-terminal/e2e
npx --no-install playwright install chromium
Pop-Location
npm --prefix plugin-src/zcode-persistent-terminal/e2e test
```

`packages/terminal-core` 的 `npm run check` 会依次执行 TypeScript 类型检查、真实 Windows ConPTY 单元测试、构建和 MCP stdio 端到端冒烟测试。ZCode 插件的 `npm run check` 额外覆盖面板构建与宿主相关测试。Windows-only CI 全量通过前，这些检查的状态均为 **待重新验证**。

真实 Qoder / Claude Code / DSH Agent E2E 是可选验证，不是核心契约 smoke 的替代品，也不是发布门禁；跳过表示未验证。

构建结果输出到：

```text
plugins/zcode-persistent-terminal/
```

## 🚀 发布

推送 `v*` tag 后，GitHub Actions 会在 **Windows x64** 上执行完整检查、构建和打包，并创建或更新 GitHub Release。发布产物包含 terminal-core tarball、ZCode 插件 zip、`windows-build.json`、聚合清单和 `SHA256SUMS`。macOS/Linux 待开发（当前不支持）。

版本同步、来源校验、BUILD 哈希、Windows 归档校验和回滚步骤见 [发布工程](docs/release.md)。

## 🧪 验证状态

Windows-only CI 全量通过前，验证状态统一为 **待重新验证**；旧验证记录不作为当前验收依据。

| 检查项 | 状态 |
| --- | --- |
| Windows x64 + PowerShell 7 + ConPTY | 🟡 待重新验证 |
| `package`：terminal-core / 插件 × Node 20/22/24（6 个 check） | 🟡 待重新验证 |
| `verify-clean-install`（Windows） | 🟡 待重新验证 |
| `adapter-e2e`（Windows） | 🟡 待重新验证 |
| `browser-e2e`（Windows + Chromium） | 🟡 待重新验证 |
| 真实 Agent E2E（需 runtime + 凭据） | 🟡 可选；跳过不记通过，也不是发布门禁 |
| `main` required checks | 🟡 待核对远端配置；目标为上述 9 个 Windows check |
| macOS / Linux | ⚪ 待开发（当前不支持） |

## ⚠️ 边界与安全

### 持久性边界

终端会话在拥有它的 MCP 服务进程存活期间持续存在：

- ✅ 关闭 / 重开面板不会销毁会话
- ✅ Agent 轮次切换不会销毁会话
- ✅ 宿主重连后仍保留进程与输出
- ❌ MCP 服务进程重启后不会保留
- ❌ 多个独立 stdio 服务进程不会自动共享会话

### 会话与执行边界

- 同一会话的写入、执行、缩放和关闭操作按调用顺序串行；不同会话仍可并行。
- `terminal_run` 的 `quiet` 只表示输出暂时稳定，不代表命令已经完成；`timeout` 只停止等待，不会自动终止命令。PowerShell 7 与受支持的 Windows 自定义 Shell 会返回 `exitCode/exitCodeKnown`，不支持的 Shell 明确返回未知。
- 仅支持 Windows + ConPTY，默认使用 PowerShell 7，并明确拒绝 `powershell.exe` / Windows PowerShell 5.1；`--shell` 可用于 Git Bash、MSYS2、Cygwin 等 Windows 自定义 Shell。
- `bash/sh/zsh` 退出码包装是 Windows 自定义 Shell 兼容能力，不扩展当前 Windows-only 支持范围。
- PTY 只继承系统必要环境变量白名单，不默认继承 API Key、Token 等宿主变量；`HOME/USER/LOGNAME/SHELL/LANG/LANGUAGE/LC_ALL/LC_CTYPE/TMPDIR/DISPLAY/WAYLAND_DISPLAY/SSH_AUTH_SOCK` 等键为 Windows 自定义 Shell 与 SSH agent 保留，程序化接入可通过 `env` 显式追加。
- 非 Windows 启动会在 MCP 工具注册前以 stderr 和退出码 1 报告 `unsupported_platform`，不会进入已连接客户端的 `structuredContent` 错误包装。
- 关闭会话会等待 Windows 进程树清理：枚举后代进程并使用 `taskkill /T /F`，保留宽限期和 `pty.kill` 兜底。清理为尽力而为；若 Shell 先退出而后代仍存活，当前实现可能遗漏，集成方需监控遗留进程。

### 安全提醒

终端工具等价于在运行终端服务的用户权限下执行命令。写入、执行和关闭会话的工具已标记为 `destructive`，会创建或操作 PTY 的工具标记为 open world。注解是宿主提示，不是授权或沙箱；`cwd` 也不是目录隔离。

其他协议必须通过 gateway/daemon 映射同一契约，不得复制 PTY 管理。未来 gateway/daemon 还需要自行实现鉴权、会话 ACL、限流、审计和密钥治理；当前核心不提供这些能力。

请只安装可信来源的插件或适配器，并在分享或部署前审查源码与构建产物。

---

<div align="center">

**Super Terminal / 超级终端**

让 Agent 不只“执行命令”，而是真正进入你的终端。

</div>
