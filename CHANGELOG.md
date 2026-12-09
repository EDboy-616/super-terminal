# Changelog

本文件记录 `super-terminal` 的对外变化。版本号遵循 Semantic Versioning；预发布版本使用 `-beta.N`。

## [0.5.0-beta.1] - 计划中

### Added

- 新增 Windows-only CI 矩阵：Windows × Node 20/22/24 × terminal-core/插件，并断言 PowerShell 7。
- 新增 Windows 干净安装验证：临时工作树、锁定依赖安装、完整检查、core tarball consumer 安装和 BUILD 哈希校验。
- 新增 Windows Playwright 浏览器 E2E：面板加载、会话切换、新建/关闭、搜索、重连回放、错误状态和剪贴板。
- 新增协议无关的 Agent 集成契约文档与机器校验脚本；真实认证适配器 E2E 改为可选验证。
- 完善 Qoder、Claude Code、DeepSeek Harness E2E 的临时配置隔离、认证预检和 Windows PowerShell 7 链路。
- 新增 `v*` tag 触发的 GitHub Release 工作流，仅在 Windows x64 上构建并执行完整校验。
- 发布产物包含 terminal-core tarball、ZCode 插件 zip、`windows-build.json`、`release-manifest.json` 与 `SHA256SUMS`。
- 构建元数据记录 Git commit、Node.js、Windows 平台、x64 架构、ConPTY 后端、esbuild 与 node-pty 版本。
- 新增版本同步、来源校验、BUILD 文件哈希校验、归档内容校验和 CHANGELOG 发布说明生成工具。
- 新增 MIT LICENSE，并在 terminal-core 与插件发布包中保留项目许可证及第三方许可证。

### Changed

- 运行时仅支持 Windows + ConPTY，默认使用 PowerShell 7，并拒绝 Windows PowerShell 5.1；macOS/Linux 待开发（当前不支持）。
- 保留 `--shell` 入口和 Windows 自定义 Shell 兼容：Git Bash、MSYS2、Cygwin 等可使用 `bash/sh/zsh` 退出码包装，不扩展当前 Windows-only 支持范围。
- `terminal_run` 返回命令 ID、起止时间、`quiet/timeout/cancelled` 状态、退出码和 `exitCodeKnown`。
- 同一会话的写入、执行、缩放和关闭操作串行化，不同会话保持并行。
- PTY 只继承必要环境变量白名单，不默认继承宿主 API Key/Token；保留 Windows 自定义 Shell 与 SSH agent 所需的环境键。
- 每会话增加输出字节数、chunk 数、输出年龄和待写字节数上限；UI ANSI 未闭合缓冲增加上限。

### Fixed

- `terminal_run` 等待命令完成 marker，避免并发积压时在早期安静窗口提前返回空输出。
- 修复 PSReadLine 历史预测和命令重绘污染 `terminal_run` 输出、导致内部 marker 泄漏的问题。
- ConPTY 写入超时覆盖包含 EAGAIN/EWOULDBLOCK 重试的完整写操作，持续重试不再无限挂起。
- 会话达到上限并回收已退出会话时，同步清理已记录的后代进程。
- 发布校验保留 `windows-build.json` 并将其纳入 `SHA256SUMS`，与发布产物文档一致。
- 完善关闭会话时的 Windows 进程树清理，保留宽限期、二次清理和 `pty.kill` 兜底。
- 修复同一会话并发执行导致输出交叉的问题。
- 修正 MCP 只读/open-world 注解，`terminal_read` 不再隐式创建会话。
- BUILD 后端元数据收敛为 Windows/ConPTY，分发包移除非 Windows node-pty 文件。

### Planned

- Windows-only CI 全量通过后更新验证状态；macOS/Linux 待开发（当前不支持）。
- 在不改变 terminal-core 独立包版本策略的前提下，完善 Windows 安装说明和已知限制。

## [0.4.9] - 2026-12-09

### Added

- 完整终端显示栈：Truecolor、ANSI 属性、Unicode 15 grapheme clusters、emoji 组合字符、SIXEL 与 iTerm2 行内图片。
- WebGL2 优先渲染，初始化失败或上下文丢失时回退 DOM。
- OSC 8 智能链接、ConEmu OSC 9;4 进度状态、OSC 52 安全剪贴板写入和富文本/纯文本 COPY。
- `Ctrl+F` 输出搜索、全部匹配高亮、结果计数和 Esc 关闭。
- 顶部会话标签、会话切换、面板尺寸同步和多会话输出隔离。
- terminal-core MCP 包，以及 Claude Code、DeepSeek Harness、Qoder 适配入口。
- 插件运行时内置 node-pty 预编译文件、第三方许可证与 notices，安装后无需运行时下载。

### Changed

- 数字语义着色遵循 A 股习惯：正数红色、负数绿色、零和普通计数中性。
