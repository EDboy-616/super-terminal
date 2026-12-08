# Super Terminal / 超级终端

一个为 ZCode 制作的持久终端插件：在右侧打开真正的 PTY 终端，并让 Agent 通过 MCP 工具创建、切换、执行、读取和关闭会话。

## 功能

- 右侧 MCP App 终端面板，支持手动或 Agent 自动激活
- Windows 默认使用 PowerShell 7（`pwsh -NoProfile -NoLogo`）
- 多会话、独立工作目录、增量输出读取
- xterm.js 渲染，支持 ANSI 颜色、光标和交互式程序
- 面板重连后保留 PTY 进程与输出历史
- 默认每个会话保留 1 MiB 输出，最多 12 个会话

## 项目结构

```text
.
├── plugin-src/
│   └── zcode-persistent-terminal/   # TypeScript 源码、测试、构建脚本、锁文件
├── plugins/
│   ├── marketplace.json             # 本地 ZCode 插件市场
│   └── zcode-persistent-terminal/   # 可直接安装的构建产物
└── README.md
```

`plugins/zcode-persistent-terminal/runtime/node_modules/` 是刻意提交的运行时分发依赖，不是开发依赖；它包含插件运行所需的 node-pty 预编译文件。

## 直接安装

1. 在 ZCode 打开 **插件市场 → 添加 → 添加插件市场**。
2. 选择本仓库的 `plugins` 目录。
3. 打开 **个人 → dev-chat-933412ac → 持久终端**。
4. 点击 **安装**。

也可以把整个 `plugins` 目录压缩后分享给他人。对方解压后，把包含 `marketplace.json` 的目录添加为本地市场即可。

## 开发与构建

需要 Node.js 20+。

```bash
cd plugin-src/zcode-persistent-terminal
npm install
npm run check
```

`npm run check` 会执行：

- TypeScript 类型检查
- 真实 PTY 单元测试
- 插件构建
- MCP stdio 端到端冒烟测试

构建结果会输出到 `plugins/zcode-persistent-terminal/`。

## 运行要求

- 支持 MCP Apps 右侧面板的 ZCode Desktop
- Node.js 20+，且 `node` 在 PATH 中
- Windows 需要 PowerShell 7
- 当前已在 Windows x64 + PowerShell 7.6.10 上测试
- macOS 运行时已打包但未实测；Linux 需要重新构建 node-pty

## 安全提醒

终端工具可以在运行 ZCode 的机器上执行任意命令。请只安装可信来源的插件，并在分享或部署前审查源码与构建产物。

## 持久性边界

终端会话在插件 MCP 服务进程存活期间持续存在，可跨面板重连和 Agent 轮次保留；ZCode 或插件服务重启后不会保留。
