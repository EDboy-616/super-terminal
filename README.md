<div align="center">

# ⚡ Super Terminal

### 超级终端 · 为 ZCode 打造的持久 PTY 终端插件

在右侧打开一个真正可交互的终端，让 Agent 与你共享同一个会话。  
**不是命令日志，也不是一次性 Shell——关闭面板、重连宿主，进程和输出都还在。**

![ZCode Plugin](https://img.shields.io/badge/ZCode-Plugin-0A84FF)
![Version](https://img.shields.io/badge/version-0.5.0--beta.1-2EA043)
![Windows](https://img.shields.io/badge/Windows-x64%20%7C%20arm64-0078D6?logo=windows&logoColor=white)
![PowerShell](https://img.shields.io/badge/PowerShell-7-5391FE?logo=powershell&logoColor=white)
![MCP Apps](https://img.shields.io/badge/MCP-Apps-8B5CF6)

</div>

---

## ✨ 为什么做这个

ZCode 的 Agent 可以执行命令，但普通工具调用通常缺少一个**持续存在、可见、可交互**的终端环境。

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
| ⚡ **真正 PTY** | 不是 `stdout` 管道模拟，支持 ANSI、光标和交互式程序 |
| 🧠 **Agent 可控** | 创建、切换、写入、执行、读取和关闭会话；面板视口同步 PTY 尺寸 |
| 🔁 **会话持久** | 面板重连后保留进程、工作目录与输出历史 |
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
| 🪟 **PowerShell 7** | Windows 默认以 `pwsh -NoProfile -NoLogo` 启动 |
| 📦 **开箱即用** | 提交构建产物与 node-pty 预编译文件，无需运行时下载 |

## 🧩 工作方式

```text
┌──────────────────────┐        MCP Tools        ┌──────────────────────┐
│  ZCode Chat / Agent  │ ──────────────────────▶ │  Terminal MCP Server │
└──────────────────────┘                         └──────────┬───────────┘
                                                            │
                                      ui://.../panel.html    │ node-pty
                                                            ▼
┌──────────────────────┐                         ┌──────────────────────┐
│  右侧 xterm.js 面板  │ ◀────── 输出 / 状态 ─────│  PowerShell 7 PTY    │
└──────────────────────┘                         └──────────────────────┘
```

面板与 Agent 操作的是**同一个服务端会话所有者**，不会出现“面板一个 Shell、Agent 另一个 Shell”的状态分裂。

## 📦 安装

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

## 🎮 第一次使用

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

| 工具 | 用途 |
| --- | --- |
| `terminal_open_panel` | 打开或聚焦右侧终端面板 |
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
├── docs/
│   └── images/
│       └── terminal-index-dark.png
├── adapters/
│   ├── claude-code/           # Claude Code 注册与真实 Agent E2E
│   ├── deep-harness/          # DeepSeek Harness MCP Client 适配
│   └── qoder/                 # Qoder stdio MCP 适配
├── scripts/
│   ├── setup-claude-code.mjs
│   ├── setup-deep-harness.mjs
│   └── setup-qoder.mjs
├── plugin-src/
│   └── zcode-persistent-terminal/
│       ├── src/                 # TypeScript 服务端、PTY 会话与面板 UI
│       ├── scripts/build.mjs    # 打包服务端、内联面板、整理运行时依赖
│       ├── test/                # PTY 单元测试与 MCP 端到端冒烟测试
│       └── package-lock.json
├── packages/
│   └── terminal-core/
│       ├── src/                 # 便携 MCP 服务与多会话 PTY 核心
│       ├── test/                # 四会话并发与 stdio 冒烟测试
│       ├── scripts/build.mjs
│       └── README.md            # Claude Code / Cursor / 通用 MCP 接入
├── plugins/
│   ├── marketplace.json         # 本地 ZCode 插件市场
│   └── zcode-persistent-terminal/
│       ├── .zcode-plugin/       # 插件清单与右侧面板声明
│       ├── runtime/             # MCP 服务与 node-pty 运行时
│       ├── ui/panel.html        # 自包含 xterm.js 面板
│       └── licenses/            # 第三方许可
└── README.md
```

> `runtime/node_modules/` 是刻意提交的**运行时分发依赖**，不是开发依赖。它保证安装后不需要执行 `npm install`。

## 🧭 便携 MCP 核心

`packages/terminal-core/` 是不依赖 ZCode UI 的通用 MCP 服务，支持多个 Agent 客户端通过 stdio 接入，并可并行管理多个 PTY 会话。

```powershell
npm install -g .\packages\terminal-core
persistent-terminal-mcp --workspace "D:\Projects\demo" --max-sessions 12
```

Claude Code 示例：

```powershell
claude mcp add persistent-terminal -- persistent-terminal-mcp --workspace "D:\Projects\demo"
```

当前阶段已完成：通用工具、四会话并发隔离、MCP stdio 冒烟测试。Web UI 与跨 Agent 共享 Daemon 属于后续阶段。

Claude Code 适配器位于 `adapters/claude-code/`：

```powershell
node scripts/setup-claude-code.mjs --workspace "D:\Projects\demo"
node adapters/claude-code/test/e2e.mjs
```

DeepSeek Harness：

```powershell
node scripts/setup-deep-harness.mjs --workspace "D:\Projects\demo" --profile headless
node adapters/deep-harness/test/e2e.mjs
```

Qoder：

```powershell
node scripts/setup-qoder.mjs --workspace "D:\Projects\demo" --scope local
node adapters/qoder/test/e2e.mjs
```

## 💻 开发与构建

需要 **Node.js 20+**。

```bash
cd plugin-src/zcode-persistent-terminal
npm ci
npm run check
```

仓库根目录还可执行：

```bash
node scripts/verify-clean-install.mjs
npm --prefix plugin-src/zcode-persistent-terminal/e2e ci
npm --prefix plugin-src/zcode-persistent-terminal/e2e test
```

`npm run check` 会依次执行：

1. TypeScript 类型检查
2. 真实 PowerShell PTY 单元测试
3. 服务端与面板构建
4. MCP stdio 端到端冒烟测试

构建结果输出到：

```text
plugins/zcode-persistent-terminal/
```

## 🧪 验证状态

| 检查项 | 状态 |
| --- | --- |
| TypeScript 类型检查 | ✅ 通过 |
| 三平台 CI 矩阵 | ✅ 已配置，首次 GitHub Runner 结果待确认 |
| 干净安装与打包验证 | ✅ 本地通过 |
| 浏览器 E2E（Playwright/Chromium） | ✅ 8/8 通过 |
| PTY 创建、执行、增量读取 | ✅ 通过 |
| 多会话隔离与输出上限 | ✅ 通过 |
| 便携 MCP 四会话并发 | ✅ 通过 |
| Claude Code 注册与真实 Agent E2E | ✅ 通过 |
| DeepSeek Harness 注册与真实 Agent E2E | ✅ 通过 |
| Qoder MCP 注册与连接 | ✅ 通过 |
| Qoder 真实 Agent E2E | 🟡 等待 Qoder 登录 |
| MCP 工具与 HTML 资源加载 | ✅ 通过 |
| ZCode 实际安装与右侧面板 | ✅ 已验证 |
| 面板重连后的会话持久性 | ✅ 已验证 |
| Windows x64 + PowerShell 7.6.10 | ✅ 已测试 |
| macOS | 🟡 已打包，未实测 |
| Linux | 🟠 需要重新构建 node-pty |

## ⚠️ 边界与安全

### 持久性边界

终端会话在插件 MCP 服务进程存活期间持续存在：

- ✅ 关闭 / 重开面板不会销毁会话
- ✅ Agent 轮次切换不会销毁会话
- ✅ 宿主重连后仍保留进程与输出
- ❌ ZCode 或插件服务重启后不会保留

### 会话与执行边界

- 同一会话的写入、执行、缩放和关闭操作按调用顺序串行；不同会话仍可并行。
- `terminal_run` 的 `quiet` 只表示输出暂时稳定，不代表命令已经完成；`timeout` 只停止等待，不会自动终止命令。默认 Shell 会返回 `exitCode/exitCodeKnown`，不支持的 Shell 明确返回未知。
- Windows 默认使用 PowerShell 7，并明确拒绝 `powershell.exe` / Windows PowerShell 5.1。
- PTY 只继承系统必要环境变量白名单，不默认继承 API Key、Token 等宿主变量；程序化接入可通过 `env` 显式追加。
- 关闭会话会等待进程树清理：Windows 使用 `taskkill /T /F`，Unix 使用进程组 `SIGTERM`，超时后 `SIGKILL`。

### 安全提醒

终端工具等价于在运行 ZCode 的机器上执行命令。写入、执行和关闭会话的工具已标记为 `destructive`，会创建或操作 PTY 的工具标记为 open world。

请只安装可信来源的插件，并在分享或部署前审查源码与构建产物。

---

<div align="center">

**Super Terminal / 超级终端**

让 Agent 不只“执行命令”，而是真正进入你的终端。

</div>
