# 发布工程

发布工作流定义在 `.github/workflows/release.yml`。推送 `v*` tag 后自动执行 **Windows x64** 构建、测试、打包、归档校验和 GitHub Release 发布。`prepare`、`build`、`publish` 均使用 `windows-latest` 与 PowerShell 7（`pwsh`）。本文命令默认使用 PowerShell 7。

> 当前状态：Windows-only CI 尚未全量重新验证，Release tag 工作流也尚未经过首次真实 tag 推送确认。macOS/Linux 待开发（当前不支持）。

## 发布不变量

- tag 必须是 `v` 开头的 Semantic Version，例如 `v0.4.9`、`v0.5.0-beta.1`。
- 插件发布版本必须同时匹配 package、lockfile、源码/发布清单、marketplace、README 徽章和 `PLUGIN_VERSION`。
- `BUILD.json` 必须记录完整 Git commit、Node.js、Windows 平台、x64 架构、ConPTY 后端和构建时间，并覆盖除自身外的全部插件文件哈希。
- terminal-core 使用独立包版本。当前 package 版本为 `0.1.0`，它必须与 lockfile 和源码 `VERSION` 一致；发布 tag 不必等于这个包版本。
- 项目许可证为 MIT，版权信息为 `Copyright (c) 2026 EDboy-616`。terminal-core tarball 和插件 zip 都必须包含根目录 `LICENSE`。
- 平台与后端只允许 `win32` → `windows` → `conpty`；正式发布只接受 `windows-build.json`。
- 任何版本、清单、哈希、平台或归档内容不一致都会阻止 Release 发布。

## 平台矩阵

| 平台 | GitHub Runner | 架构 | 终端后端 | 默认 Shell | Node.js |
| --- | --- | --- | --- | --- | --- |
| Windows | `windows-latest` | x64 | ConPTY | PowerShell 7 | 22 |

Windows 作业执行：

1. 两个包的 `npm ci`，使用锁文件安装依赖。
2. terminal-core：TypeScript 检查、Windows ConPTY 单元测试、esbuild 构建、MCP stdio 冒烟测试。
3. ZCode 插件：TypeScript 检查、Windows ConPTY/颜色单元测试、服务端与面板构建、MCP stdio 冒烟测试。
4. `verify-build.mjs`：校验版本、commit、Windows/ConPTY 构建元数据和全部 BUILD 文件哈希。
5. `package.mjs`：生成 terminal-core tarball、插件 zip 和 `windows-build.json`。

源码或版本发生变化后，必须先重建 core dist、插件 runtime/UI/BUILD，再运行 `verify-build.mjs`；过期产物不得通过跳过校验来发布。

## 发布产物

发布时生成以下文件：

```text
terminal-core-<tag>-windows-x64.tar.gz
zcode-persistent-terminal-<tag>-windows-x64.zip
windows-build.json
release-manifest.json
SHA256SUMS
```

- terminal-core tarball 根目录为 `package/`，可用 `npm install -g ./terminal-core-....tar.gz` 安装；依赖由 npm 按 lockfile 安装。
- 插件 zip 包含 `marketplace.json` 和 `zcode-persistent-terminal/`，可整体解压后作为本地 ZCode 插件市场目录。
- 插件 zip 保留 Windows node-pty 预编译文件、ConPTY DLL/agent、第三方许可证和 `THIRD_PARTY_NOTICES.md`，不包含非 Windows node-pty 文件。
- `release-manifest.json` 记录归档的平台、Node、后端、大小和 SHA-256；`SHA256SUMS` 覆盖全部归档、平台构建元数据和聚合清单。
- 归档时间戳固定为 commit 时间，文件顺序稳定，gzip/zip 不使用当前时间。相同输入和 Windows 工具链下可重复生成相同结果。

归档校验固定使用 Windows 内置 `%SystemRoot%\System32\tar.exe`，不依赖 PATH 中的 `tar` 或 `unzip`：

- tar.gz 使用 `-tzf` 列表和 `-xzf` 解压。
- zip 使用 `-tf` 列表和 `-xf` 解压。
- 不使用 `--force-local`；内置 bsdtar 不支持该参数。

## 版本同步

新增版本时执行：

```pwsh
node scripts/release/set-version.mjs --version 0.5.0-beta.1
node scripts/release/set-version.mjs --check
```

脚本同步以下位置：

- `plugin-src/zcode-persistent-terminal/package.json`
- `plugin-src/zcode-persistent-terminal/package-lock.json` 的根版本
- 源码与发布目录的 `.zcode-plugin/plugin.json`，包括 UI resource URI
- `plugins/marketplace.json`
- 根 `README.md` 的版本徽章
- `plugin-src/zcode-persistent-terminal/src/server.ts` 的 `PLUGIN_VERSION`

脚本不会修改 `BUILD.json`、编译产物或 terminal-core 版本。版本变更后必须重新构建并审查生成的 tracked 产物。

只检查、不写入：

```pwsh
node scripts/release/set-version.mjs --check
node scripts/release/set-version.mjs --check --version 0.5.0-beta.1
```

## 发布步骤

### 1. 更新版本与 CHANGELOG

执行版本同步脚本，并在 `CHANGELOG.md` 增加对应章节。章节标题必须使用 `## [<version>]`，发布说明脚本从该章节提取内容。

### 2. 本地完整校验

```pwsh
$env:SOURCE_DATE_EPOCH = git show -s --format=%ct HEAD

npm --prefix packages/terminal-core ci
npm --prefix plugin-src/zcode-persistent-terminal ci

npm --prefix packages/terminal-core run check
npm --prefix plugin-src/zcode-persistent-terminal run check

node scripts/release/verify-source.mjs --tag v0.5.0-beta.1 --allow-untagged
node scripts/release/verify-build.mjs --tag v0.5.0-beta.1 --allow-untagged
node scripts/verify-integration-contract.mjs
node scripts/verify-clean-install.mjs

npm --prefix plugin-src/zcode-persistent-terminal/e2e ci
Push-Location plugin-src/zcode-persistent-terminal/e2e
npx --no-install playwright install chromium
npm test
Pop-Location

node adapters/qoder/test/e2e.mjs
node adapters/claude-code/test/e2e.mjs
node adapters/deep-harness/test/e2e.mjs
```

`--allow-untagged` 仅用于本地预检；CI 中 tag 必须存在且指向当前 commit。真实 Agent E2E 缺少 runtime 或凭据时会跳过；跳过不记通过，也不是发布门禁，但 `adapter-e2e` check 本身必须成功完成。

### 3. 提交并创建 tag

审查版本文件和重新生成的 tracked 构建产物，按正常代码评审流程提交。确认工作区干净后创建 annotated tag：

```pwsh
git tag -a v0.5.0-beta.1 -m "Super Terminal v0.5.0-beta.1"
git push origin v0.5.0-beta.1
```

不要移动或复用已发布的 tag。

### 4. 等待工作流

工作流依次执行：

1. `prepare`：在 Windows 上校验 tag、commit、版本引用、CHANGELOG 所需版本和 MIT LICENSE。
2. `build`：在 Windows x64 上构建、测试、校验 BUILD 并上传 Windows 产物。
3. `publish`：在 Windows 上校验归档内容、版本、`windows-build.json`、清单和 SHA-256，生成 `release-manifest.json`、`SHA256SUMS` 和发布说明。
4. 使用 `GITHUB_TOKEN` 创建 Release；semver 含预发布标识时自动标记为 prerelease。重复运行会更新已有 Release 资产，不会移动 tag。

### 5. 发布后核对

```pwsh
gh release view v0.5.0-beta.1
gh release download v0.5.0-beta.1 --dir release-download
```

在下载目录使用 `Get-FileHash` 核对归档、平台元数据和清单，并与 `SHA256SUMS` 及 `release-manifest.json` 中的值比较：

```pwsh
Get-FileHash -Algorithm SHA256 .\release-download\terminal-core-v0.5.0-beta.1-windows-x64.tar.gz
Get-FileHash -Algorithm SHA256 .\release-download\zcode-persistent-terminal-v0.5.0-beta.1-windows-x64.zip
Get-FileHash -Algorithm SHA256 .\release-download\windows-build.json
Get-FileHash -Algorithm SHA256 .\release-download\release-manifest.json
```

## 无 tag 本地打包

用于在创建 tag 前检查 Windows 归档生成和内容：

```pwsh
$env:SOURCE_DATE_EPOCH = git show -s --format=%ct HEAD

node scripts/release/package.mjs `
  --tag v0.5.0-beta.1 `
  --output release-assets `
  --allow-untagged `
  --platform windows `
  --arch x64

node scripts/release/verify-artifacts.mjs `
  --tag v0.5.0-beta.1 `
  --assets release-assets `
  --allow-untagged `
  --allow-partial
```

`--allow-partial` 只用于本地 Windows 单平台验证。正式发布必须提供 `windows-build.json`。

## 回滚

优先采用前向修复：恢复已知良好代码，提升 patch 或 beta 版本，重新走完整发布流程。不要复用旧 tag，否则会破坏已下载产物的版本与校验和信任。

如果错误版本已对外传播，先停止推荐并标记为预发布：

```pwsh
gh release edit v0.5.0-beta.1 --prerelease=true
```

同时把安装源、marketplace 或内部固定版本切回上一个已知良好 tag，并通知使用者不要继续安装问题版本。

仅在确认没有消费者、无需保留审计资产且获得明确授权时，才删除错误 Release 和远端 tag：

```pwsh
gh release delete v0.5.0-beta.1 --cleanup-tag
```

`--cleanup-tag` 会删除远端 tag，属于破坏性操作。正常回滚不应执行该命令。

## 分支保护

Windows-only CI 目标为以下 **9 个 check**：

- `package` 矩阵：terminal-core / 插件 × Node 20 / 22 / 24，共 6 个 check。
- `verify-clean-install`：1 个 Windows check。
- `adapter-e2e`：1 个 Windows check。
- `browser-e2e`：1 个 Windows check。

远端 `main` required checks 配置尚未验证，需同步为上述 9 项；不得沿用旧的 check 数量。规则应包含 strict up-to-date、管理员也必须遵守、线性历史、禁止强制推送和删除分支。当前为单人仓库，未强制 approving review；增加协作者后可再开启 PR 评审要求。

## 当前状态与未决项

- 文档口径已收敛为 Windows-only；Windows-only CI 全量通过前，验证状态为 **待重新验证**。
- 源码或构建发生变化后，必须重建 tracked core dist、插件 runtime/UI/BUILD，并重跑 `verify-build.mjs`；Windows-only CI 全量通过前，验证状态保持 **待重新验证**。
- Release tag 工作流仍需首次真实 tag 推送后确认。
- terminal-core 继续使用独立包版本 `0.1.0`；如需与插件版本对齐，应作为单独版本策略变更处理。
- 发布产物仅面向 Windows x64；macOS/Linux 待开发（当前不支持）。
