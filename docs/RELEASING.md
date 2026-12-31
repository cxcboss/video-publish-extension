# 版本发布准则

本文档定义本项目的版本号规则、发布流程与检查清单。发布前**必须**完整执行。

## 版本号规则

采用语义化版本 `主版本.次版本.修订版本`（X.Y.Z）：

| 变更类型 | 版本变化 | 示例 |
|----------|----------|------|
| 不兼容的重大改动 / 架构重构 | 主版本 +1 | 3.0.0 |
| 新功能 / 功能重构 / 桌面 APP 升级 | 次版本 +1 | 2.11.2 → 2.12.0 |
| 仅插件 Bug 修复 / 微小调整 | 修订版本 +1 | 2.12.0 → 2.12.1 |

发布前必须给对应版本写一条 `CHANGELOG.md` 记录，格式见 [CHANGELOG.md](../CHANGELOG.md)。

## 发布前检查

1. 将 `chrome-extension/manifest.json` 的 `version` 更新为 `X.Y.Z`，`win_app/pubspec.yaml` 更新为 `X.Y.Z+1`。Mac 的 `Info.plist`、安装包名和侧边栏均从 `manifest.json` 获取版本。
2. 在根目录执行下面的命令。同步脚本只复制 `pubspec.yaml` 声明的扩展和服务文件（含 `shared/pure.js`）。核对 diff 后提交源码与副本。
3. 确认 `CHANGELOG.md` 已记录本版变更，提交不包含密钥、运行时数据或本地路径。本地运行 Node.js 测试、Mac Swift 单测及 Windows Flutter 静态检查与单测。

```bash
npm ci --prefix local-server
npm test --prefix local-server
node scripts/check-assets.mjs --sync
node scripts/check-assets.mjs
swift test --package-path mac-app
(cd win_app && flutter analyze && flutter test)
git diff --check
git status
```

## 发布模式（已解耦）

从 `v2.12.0` 起，`.github/workflows/test.yml` 已将**纯插件发版**与**桌面端构建**彻底解耦：发布普通 Release 不会自动拉起 Mac/Windows 编译，仅在显式通过 `workflow_dispatch` 传入 `tag` 时才构建并上传双端安装包。

桌面端通过 GitHub 的最新 Release 获取插件。插件文件名为 `chrome-extension-vX.Y.Z.zip`，根目录包含 `manifest.json`。旧版启动器读取第一个附件，因此**插件 ZIP 必须最先上传**。

### 模式 A：全量版本发布（插件 + Mac/Windows 桌面 APP）

在检查通过并已推送至 `main` 的提交上创建草稿 Release，触发 CI 完成测试、双端原生编译、成品验证及三附件上传：

```bash
set -e
version=$(node -p "require('./chrome-extension/manifest.json').version")
tag="v$version"
node scripts/check-assets.mjs
test -z "$(git status --porcelain)"
test "$(git branch --show-current)" = "main"
test "$(git ls-remote origin refs/heads/main | cut -f1)" = "$(git rev-parse HEAD)"
test -z "$(git ls-remote origin "refs/tags/$tag")"
gh release create "$tag" --draft --target "$(git rev-parse HEAD)" --title "$tag" --generate-notes
gh workflow run test.yml --ref main -f tag="$tag"
```

等 `Test and release` 工作流全绿成功后，核对草稿中的更新说明、三个附件及 SHA-256，再执行 `gh release edit "$tag" --draft=false` 正式发布。草稿阶段不会触发用户的更新提醒。

### 模式 B：纯插件小版本发布（仅更新 Chrome 扩展，不重打桌面端）

仅修改 `chrome-extension/` 时，无需触发 Mac/Windows 编译，直接打包插件 ZIP 并发布 Release：

```bash
set -e
version=$(node -p "require('./chrome-extension/manifest.json').version")
tag="v$version"
node scripts/check-assets.mjs
test -z "$(git status --porcelain)"
git archive --format=zip --output="/tmp/chrome-extension-$tag.zip" HEAD:chrome-extension
unzip -tq "/tmp/chrome-extension-$tag.zip"
gh release create "$tag" "/tmp/chrome-extension-$tag.zip" --target "$(git rev-parse HEAD)" --title "$tag" --notes-file <说明文件>
```

桌面端用户点击「检测更新 → 更新插件」即可直接拉取最新插件 ZIP，完成后按提示到 `chrome://extensions` 点刷新生效。

## 桌面安装包产物

`Test and release` 会校验版本和 Windows 资源、执行 Node.js 测试、Chromium 真实加载解压后的插件 ZIP、两端更新器单测与原生构建。安装包内置 Node.js 和锁定的生产依赖，Windows 还附带 VC++ 运行库，并在构建机从挂载的 DMG 和静默安装目录运行真实接口测试。

所有检查通过后，只有上传任务获得 `contents: write` 权限。对目标提交匹配的空草稿先上传插件 ZIP，然后补充以下两个附件：

| 附件 | 适用平台 |
|---|---|
| `chrome-extension-vX.Y.Z.zip` | Chrome 浏览器扩展（跨平台在线/离线更新包） |
| `video-publisher-vX.Y.Z-windows-x64-setup.exe` | Windows x64，按用户安装 |
| `video-publisher-vX.Y.Z-mac-arm64.dmg` | macOS 13+，Apple Silicon（M 系列芯片） |

- 普通分支推送、单独运行 `Build Mac App` 或 `Build Windows App` 只生成保留 7 天的构建测试产物，不会改动任何 Release。
- 如需为已有 Release 补发桌面安装包，可在 Actions → `Test and release` → `Run workflow` 中传入已有 `tag`（原插件 ZIP 必须已存在，上传脚本不会覆盖已有附件）。
- 更新内置 Node.js 时须同时核对 `scripts/package-runtime.sh` 中的版本和两个官方归档的 SHA-256。
- 目前 macOS 采用本地签名（ad hoc，未公证），Windows 未做发布者签名。升级 App 前请先停止服务并退出旧版本，用户插件、历史记录、日志和重发队列均独立保存在用户目录，升级不丢失。

```bash
gh run list --workflow test.yml --limit 3
gh release view "$tag" --json url,assets --jq '.url, .assets[].name'
```

## 图标与成品验证

- 图标源文件为 `desktop-icons/app.svg`。仅修改图标时才需要 ImageMagick 7 和 `@resvg/resvg-js@2.6.2`，在仓库根目录运行 `node scripts/render-icons.cjs`，提交生成的 `mac-app/AppIcon.icns` 和 `win_app/windows/runner/resources/app_icon.ico`。日常打包直接使用成品。
- 工作流从 ZIP、只读 DMG 和静默安装后的 Windows 目录逐字节比对同一提交的插件文件。Mac 交叉编译时会校验三个可执行文件均为 `arm64`。

## 回滚

- **代码回滚**：`git revert <commit>`（不要 amend 已推送的提交）
- **版本回滚**：发布新修订版本（如 `2.12.1`）修复，不删除已发布的 tag/Release
