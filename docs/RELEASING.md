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

## 桌面版独立发布

本分支用于 App v2.10.1，内置插件沿用上次补发桌面版的 v2.10.0。插件来源为提交 `c3f07419d83453600ba354697b90c1fa75c6082c` 的 `chrome-extension` 目录。`desktop-release.json` 保存 App 版本、插件版本和整个插件目录的 Git 树标识。Mac、Windows 和验证脚本共用这一份配置。

1. 更新 `desktop-release.json` 的桌面版本和 `win_app/pubspec.yaml`，保留已批准插件的版本与目录标识。
2. 运行 `npm ci --prefix local-server`、`npm test --prefix local-server`、`node scripts/check-assets.mjs` 和 `git diff --check`。更新日志并推送该分支。
3. 新建以 `app-v` 开头、目标为准确提交 SHA 的 GitHub Release 草稿。手动运行 `Test and release`，选择同一分支并填入草稿标签。
4. 工作流验证内置插件、原生更新器、图标、系统选择器和服务。Mac 交叉编译时仅打包 arm64 产物，在构建机上用同版本的 Node.js 测试映像中的服务。Windows 静默安装后使用内置 Node.js 测试。两端还会逐字节核对所有插件文件。
5. 验证草稿中仅有 Windows x64 EXE 和 Apple 芯片 DMG，确认文件名、大小及 SHA-256 后发布。独立桌面版本使用 `--latest=false`，保留插件更新器使用的最新插件 Release，无需上传插件 ZIP。
6. 图标源稿为 `desktop-icons/app.svg`。仅在设计变化时安装 `@resvg/resvg-js@2.6.2` 和 ImageMagick 7，运行 `node scripts/render-icons.cjs`。常规构建直接使用提交的 ICO 和 ICNS。

## 回滚

- **代码回滚**：`git revert <commit>`（不要 amend 已推送的提交）
- **版本回滚**：发布新修订版本（如 2.9.1）修复，不删除已发布的 tag/Release
