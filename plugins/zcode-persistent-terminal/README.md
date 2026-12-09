# ZCode 持久终端

在 ZCode 右侧打开一个真正的持久终端面板，并让 Agent 通过 MCP 工具操作同一个 PTY 会话。

## 界面预览

![持久终端 Index 暗色面板](../../docs/images/terminal-index-dark.png)

顶部会话标签、紧凑命令行和底部状态栏都来自实际 ZCode 面板。

## 能力

- 右侧手动激活，也可由 Agent 调用 `terminal_open_panel` 自动激活。
- Windows 默认使用 PowerShell 7（`pwsh -NoProfile -NoLogo`）。
- 关闭/重开面板、切换 Agent 任务轮次不会销毁终端进程。
- 支持多个会话、工作目录、增量输出读取和实时面板刷新。
- Index 暗色界面，顶部会话标签显示 01/02/03/04，Agent 新建会话后自动新增并激活。
- 面板使用 xterm.js 渲染，支持 Truecolor、ANSI 属性、光标、交互式程序、Unicode 15 grapheme clusters 与 emoji 组合字符。
- 支持 SIXEL / iTerm2 行内图片、OSC 8 智能链接、ConEmu OSC 9;4 进度显示、OSC 52 安全剪贴板写入和富文本 COPY。
- 支持 `Ctrl+F` 输出搜索、全部匹配高亮、结果计数、会话切换清理；WebGL2 初始化失败或上下文丢失时自动回退 DOM 渲染。
- 自动区分数字语义：正数红色、负数绿色、零和普通计数保持中性；遵循 A 股颜色习惯。
- 输出按会话保存在插件进程内，默认每个会话最多 1 MiB，最多 12 个会话。

## Agent 工具

| 工具 | 用途 |
| --- | --- |
| `terminal_open_panel` | 打开/聚焦右侧终端，必要时创建默认会话 |
| `terminal_create_session` | 创建并激活新会话 |
| `terminal_list_sessions` | 列出会话、目录、状态和当前会话 |
| `terminal_activate_session` | 切换面板和工具默认使用的会话 |
| `terminal_write` | 写入文本或控制字符；`submit=true` 表示回车 |
| `terminal_run` | 串行执行命令，返回生命周期状态；默认 Shell 捕获退出码 |
| `terminal_read` | 读取已有会话输出；默认去除 ANSI，面板使用 `raw=true` |
| `terminal_resize` | 面板尺寸变化时同步 PTY 大小 |
| `terminal_close_session` | 终止进程树并移除会话 |

示例：让 Agent 在默认会话执行 `Write-Output 'ZCODE_TERMINAL_OK'`，然后读取输出并确认标记存在。

多开示例：`再开三个终端，分别命名为 server、logs、worker，并在 logs 会话输出 +1.25、-2.50、0。` 顶部会依次出现 01–04 标签，正负数字分别显示为红色和绿色。

## 持久性边界

“持久”指插件 MCP 服务进程存活期间，终端会话持续存在。它可跨面板关闭/重开和 Agent 轮次保留，但 **不会跨 ZCode 重启或插件 MCP 服务重启保留**。输出历史也只保存在内存中。

## 执行与安全

- 同一会话的写入、执行、缩放和关闭操作串行执行；不同会话可并行。
- `terminal_run` 的 `quiet` 只表示输出稳定，`timeout` 只停止等待，都不会自动终止命令；默认 Shell 返回退出码，其他 Shell 返回 `exitCodeKnown=false`。
- Windows 默认且仅支持 PowerShell 7；`powershell.exe` / Windows PowerShell 5.1 会被拒绝。
- PTY 只继承必要环境变量白名单，不默认继承宿主 API Key/Token。
- 关闭会话会等待进程树清理，避免后台子进程残留。

终端工具等价于在运行 ZCode 的机器上执行命令。写入、执行和关闭会话的工具标记为 destructive；请只让可信的 Agent 工作流使用，不要在执行来源不明的命令时开启自动确认绕过。

## 本地安装

1. 在 ZCode 打开 **插件市场 → 添加 → 添加插件市场**。
2. 添加包含 `marketplace.json` 的本地市场目录（本仓库中为 `plugins/`）。
3. 在 **个人 → dev-chat-933412ac** 中找到“持久终端”，点击 **安装**。
4. 新建任务，发送：`打开持久终端，创建会话并运行 Write-Output 'ZCODE_TERMINAL_OK'，然后读取输出确认。`

安装后可在 **设置 → 插件** 中管理。

## 开发校验

源码位于 `plugin-src/zcode-persistent-terminal/`。

```text
npm install
npm run check
```

`npm run check` 会执行 TypeScript 检查、真实 PTY 单元测试、构建和 MCP stdio 端到端冒烟测试。
