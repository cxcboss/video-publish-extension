#!/usr/bin/env bash
set -euo pipefail
version=$(node -p "require('./chrome-extension/manifest.json').version")
stage="$RUNNER_TEMP/dmg"
app="$stage/AI视频发布助手.app"
bin="$app/Contents/MacOS"
resources="$app/Contents/Resources"
mkdir -p "$bin" "$resources/chrome-extension" dist
swift build --package-path mac-app -c release --arch arm64
output=$(swift build --package-path mac-app -c release --arch arm64 --show-bin-path)
cp "$output/AIVideoPublisher" "$bin/"
strip -x "$bin/AIVideoPublisher"
test "$(lipo -archs "$bin/AIVideoPublisher")" = arm64

git archive HEAD:chrome-extension | tar -x -C "$resources/chrome-extension"
bash scripts/package-runtime.sh "$bin" "$resources/local-server"
cat > "$app/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleName</key><string>AI视频发布助手</string>
  <key>CFBundleDisplayName</key><string>AI视频发布助手</string>
  <key>CFBundleIdentifier</key><string>com.cxcboss.video-publisher</string>
  <key>CFBundleVersion</key><string>$version</string>
  <key>CFBundleShortVersionString</key><string>$version</string>
  <key>CFBundleExecutable</key><string>AIVideoPublisher</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>LSMinimumSystemVersion</key><string>13.0</string>
  <key>NSHighResolutionCapable</key><true/>
</dict>
</plist>
PLIST
plutil -lint "$app/Contents/Info.plist"
codesign --force --sign - "$app"
codesign --verify --deep --strict "$app"
ln -s /Applications "$stage/Applications"
dmg="dist/video-publisher-v$version-mac-arm64.dmg"
hdiutil create -volname "AI视频发布助手" -srcfolder "$stage" -ov -format ULMO "$dmg"
hdiutil verify "$dmg"

# 从打包好的只读映像运行服务测试，确保不依赖仓库或本机 npm。
mount="$RUNNER_TEMP/mounted"
hdiutil attach -nobrowse -readonly -mountpoint "$mount" "$dmg"
trap 'hdiutil detach "$mount"' EXIT
contents="$mount/AI视频发布助手.app/Contents"
test -x "$contents/MacOS/AIVideoPublisher"
for executable in AIVideoPublisher node; do
  arch=$(lipo -archs "$contents/MacOS/$executable")
  echo "$executable: $arch"
  test "$arch" = arm64
done
cmp chrome-extension/manifest.json "$contents/Resources/chrome-extension/manifest.json"
VPE_TEST_SERVER_DIR="$contents/Resources/local-server" "$contents/MacOS/node" --test tests/server.test.js
