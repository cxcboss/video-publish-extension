# 版本发布准则

本文档定义本项目的版本号规则、发布流程与检查清单。发布前**必须**完整执行。

## 版本号规则

采用语义化版本 `主版本.次版本.修订版本`（X.Y.Z）：

| 变更类型 | 版本变化 | 示例 |
|----------|----------|------|
| 不兼容的重大改动 / 架构重构 | 主版本 +1 | 3.0.0 |
| 新功能 / 功能重构 | 次版本 +1 | 2.9.0 → 2.10.0 |
| Bug 修复 / 微小调整 | 修订版本 +1 | 2.9.0 → 2.9.1 |

发布前必须给对应版本写一条 `CHANGELOG.md` 记录，格式见 [CHANGELOG.md](../CHANGELOG.md)。

## 发布前检查

1. 将 `chrome-extension/manifest.json` 的 `version` 更新为 `X.Y.Z`，`win_app/pubspec.yaml` 更新为 `X.Y.Z+1`。Mac 的 Info.plist、安装包名和侧边栏均从 manifest 获取版本。
2. 在根目录执行下面的命令。同步脚本只复制 pubspec 声明的扩展和服务文件，包括 `shared/pure.js`。核对 diff 后提交源码与副本。
3. 确认 `CHANGELOG.md` 已记录本版变更，提交不包含密钥、运行时数据或本地路径。在 Chrome 中检查插件加载，在桌面端检查服务启动、停止、打开插件目录和检查更新。

```bash
npm ci --prefix local-server
npm test --prefix local-server
node scripts/check-assets.mjs --sync
node scripts/check-assets.mjs
git diff --check
git status
```

## 新版本

桌面端通过 GitHub 的最新 Release 获取插件。插件文件名为 `chrome-extension-vX.Y.Z.zip`，根目录包含 `manifest.json`。旧版启动器读取第一个附件，因此插件 ZIP 必须最先上传。

在检查通过、已推送的提交上准备草稿。将草稿的目标固定在该提交，确保整个发布使用同一份源码。先确认远端没有同名标签或 Release。

```bash
set -e
version=$(node -p "require('./chrome-extension/manifest.json').version")
tag="v$version"
node scripts/check-assets.mjs
test -z "$(git status --porcelain)"
branch=$(git branch --show-current)
test "$(git ls-remote origin "refs/heads/$branch" | cut -f1)" = "$(git rev-parse HEAD)"
test -z "$(git ls-remote origin "refs/tags/$tag")"
gh release create "$tag" --draft --target "$(git rev-parse HEAD)" --title "$tag" --generate-notes
gh workflow run test.yml --ref "$branch" -f tag="$tag"
```

等工作流成功后，检查草稿中的版本、更新说明、三个附件及 SHA-256，然后在 Releases 页面发布。草稿阶段不会触发用户的更新提醒。

## 桌面安装包

`Test and release` 比对版本和 Windows 资源，执行 Node.js 测试、Chromium 加载解压后的插件 ZIP、两端更新器测试和原生构建。安装包内置 Node.js 和锁定的生产依赖。Windows 还附带 VC++ 运行库。构建会从挂载的 DMG 和静默安装的 Windows 目录读取服务，运行接口测试。

所有检查通过后，只有上传任务获得 `contents: write` 权限。对目标提交匹配的空草稿先上传插件 ZIP，然后补充以下两个附件。

| 附件 | 适用平台 |
|---|---|
| `video-publisher-vX.Y.Z-windows-x64-setup.exe` | Windows x64，按用户安装 |
| `video-publisher-vX.Y.Z-mac-arm64.dmg` | macOS 13+，仅 Apple 芯片 |

- 普通分支构建、单独运行 `Build Mac App` 或 `Build Windows App` 只会创建保留 7 天的测试产物。单独推送标签不会创建 Release。
- 如需补发，选择 Actions → Test and release → Run workflow，选择构建源码所在分支或标签，并填入**已有** Release 标签。两者版本号必须一致。原插件 ZIP 必须已存在，上传脚本不会替换任何已有附件，也不会改动版本说明或标签。
- 若构建失败，可在 Actions 查看失败步骤并重跑。更新 Node.js 时应同时核对 `scripts/package-runtime.sh` 中的版本和两个官方归档的 SHA-256。
- 目前使用 macOS 本地签名（ad hoc），没有 Developer ID 公证或 Windows 发布者签名。升级 App 前先停止服务并退出旧版本，插件、发布历史和重发队列存放在用户目录。

```bash
gh run list --workflow test.yml --limit 3
gh release view "$tag" --json url,assets --jq '.url, .assets[].name'
```

## 图标与成品验证

- 图标源文件为 `desktop-icons/app.svg`。仅修改图标时才需要 ImageMagick 7 和 `@resvg/resvg-js@2.6.2`，在仓库根目录运行 `node scripts/render-icons.cjs`，提交生成的 `mac-app/AppIcon.icns` 和 `win_app/windows/runner/resources/app_icon.ico`。日常打包直接使用成品。
- 工作流从 ZIP、只读 DMG 和静默安装后的 Windows 目录读取插件，逐个文件比对同一提交。Mac 交叉编译时会校验三个可执行文件均仅为 arm64，并在构建机上用同版本 Node.js 运行映像内的服务测试。
- 系统目录选择器与内置 Node.js 放在同一个目录。成品验证只初始化选择器，不实际弹窗。手动验收时还应分别试选中文目录、取消、切换至内置浏览及后台运行中停止。

## 回滚

- **代码回滚**：`git revert <commit>`（不要 amend 已推送的提交）
- **版本回滚**：发布新修订版本（如 2.9.1）修复，不删除已发布的 tag/Release
