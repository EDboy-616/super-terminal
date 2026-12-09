# Changelog

本文件记录 `super-terminal` 的对外变化。版本号遵循 Semantic Versioning；预发布版本使用 `-beta.N`。

## [0.5.0-beta.1] - 计划中

### Added

- 新增三平台 CI 矩阵：Windows/macOS/Linux × Node 20/22/24 × terminal-core/插件。
- 新增干净安装验证：临时工作树、锁定依赖安装、完整检查、core tarball consumer 安装和 BUILD 哈希校验。
- 新增 Playwright 浏览器 E2E：面板加载、会话切换、新建/关闭、搜索、重连回放、错误状态和剪贴板。
- 新增协议无关的 Agent 集成契约文档与机器校验脚本；真实认证适配器 E2E 改为可选验证。
- 完善 Qoder、Claude Code、DeepSeek Harness E2E 的临时配置隔离、认证预检和跨平台 Shell。
- 新增 `v*` tag 触发的 GitHub Release 工作流，在 Windows、macOS、Linux 上构建并执行完整校验。
- 发布产物包含 terminal-core tarball、ZCode 插件 zip、`release-manifest.json` 与 `SHA256SUMS`。
- 构建元数据记录 Git commit、Node.js、平台、架构、终端后端、esbuild 与 node-pty 版本。
- 新增版本同步、来源校验、BUILD 文件哈希校验、归档内容校验和 CHANGELOG 发布说明生成工具。
- 新增 MIT LICENSE，并在 terminal-core 与插件发布包中保留项目许可证及第三方许可证。

### Changed

- Windows 默认且仅支持 PowerShell 7，core 与插件统一使用 ConPTY；拒绝 Windows PowerShell 5.1。
- `terminal_run` 返回命令 ID、起止时间、`quiet/timeout/cancelled` 状态、退出码和 `exitCodeKnown`。
- 同一会话的写入、执行、缩放和关闭操作串行化，不同会话保持并行。
- PTY 只继承必要环境变量白名单，不默认继承宿主 API Key/Token。
- 每会话增加输出字节数、chunk 数、输出年龄和待写字节数上限；UI ANSI 未闭合缓冲增加上限。

### Fixed

- 修复关闭会话时 Windows ConPTY 子进程清理竞态和 Unix 进程组清理问题。
- 修复同一会话并发执行导致输出交叉的问题。
- 修正 MCP 只读/open-world 注解，`terminal_read` 不再隐式创建会话。
- 修正 BUILD 后端元数据，补充 macOS helper 执行权限和 Linux node-pty 运行时归一化。

### Planned

- 根据三平台 CI 结果确认 macOS helper 权限、Linux PTY 行为和 Windows ConPTY 的发布门禁。
- 在不改变 terminal-core 独立包版本策略的前提下，完善跨平台安装说明和已知限制。

## [0.4.9] - 2026-12-09

### Added

- 完整终端显示栈：Truecolor、ANSI 属性、Unicode 15 grapheme clusters、emoji 组合字符、SIXEL 与 iTerm2 行内图片。
- WebGL2 优先渲染，初始化失败或上下文丢失时回退 DOM。
- OSC 8 智能链接、ConEmu OSC 9;4 进度状态、OSC 52 安全剪贴板写入和富文本/纯文本 COPY。
- `Ctrl+F` 输出搜索、全部匹配高亮、结果计数和 Esc 关闭。
- 顶部会话标签、会话切换、面板尺寸同步和多会话输出隔离。
- 便携 terminal-core MCP 包，以及 Claude Code、DeepSeek Harness、Qoder 适配入口。
- 插件运行时内置 node-pty 预编译文件、第三方许可证与 notices，安装后无需运行时下载。

### Changed

- 数字语义着色遵循 A 股习惯：正数红色、负数绿色、零和普通计数中性。
