# win_app — Windows 桌面工具

「视频发布助手」的 Windows 桌面端（Flutter），提供：

- 一键启动本地服务（`local-server`）
- 安装/释放 Chrome 扩展（从 `assets/chrome-extension/` 复制）
- 正式安装程序自带 Node.js 和服务依赖。普通 Flutter 构建可使用系统 Node.js 安装依赖。
- 系统托盘 + 开机自启
- 版本检查更新（GitHub Releases）

## 目录说明

| 路径 | 说明 |
|------|------|
| `lib/main.dart` | 主程序 |
| `assets/chrome-extension/` | 扩展打包副本（**发布时从根目录同步**，见 [docs/RELEASING.md](../docs/RELEASING.md)） |
| `assets/local-server/` | 本地服务打包副本（同上） |
| `test/widget_test.dart` | 测试 |

## 构建

```bash
flutter pub get
flutter build windows --release
```

## 版本

版本号在 `pubspec.yaml`（`X.Y.Z+1`），与扩展版本保持一致，发布时按 [docs/RELEASING.md](../docs/RELEASING.md) 同步。

## 维护注意

- 发布前在仓库根目录运行 `node scripts/check-assets.mjs --sync` 同步，使用 `node scripts/check-assets.mjs` 校验。
- 打包副本的清单：
  - `assets/chrome-extension/`：manifest.json、background.js、douyin.js、weixin.js、shared/pure.js、popup 三件套、icons
  - `assets/local-server/`：server.js、package.json
