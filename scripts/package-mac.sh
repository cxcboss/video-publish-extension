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
swiftc -Osize -target arm64-apple-macosx13.0 mac-app/FolderPicker.swift -o "$bin/video-folder-picker"
codesign --force --sign - "$bin/video-folder-picker"
strip -x "$bin/AIVideoPublisher"
test "$(lipo -archs "$bin/AIVideoPublisher")" = arm64
cp mac-app/AppIcon.icns "$resources/"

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
  <key>CFBundleIconFile</key><string>AppIcon.icns</string>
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
# 构建机有时暂时占用新生成的卷，只在 Resource busy 时有限重试。
for attempt in 1 2 3; do
  if hdiutil create -volname "AI视频发布助手" -srcfolder "$stage" -ov -format ULMO "$dmg" \
       >"$RUNNER_TEMP/create-dmg.log" 2>&1; then
    cat "$RUNNER_TEMP/create-dmg.log"
    break
  fi
  cat "$RUNNER_TEMP/create-dmg.log" >&2
  if [[ "$attempt" == 3 ]] || ! grep -qi 'resource busy' "$RUNNER_TEMP/create-dmg.log"; then exit 1; fi
  sleep "$((attempt * 5))"
done
hdiutil verify "$dmg"

# 从打包好的只读映像运行服务测试，确保不依赖仓库或本机 npm。
mount="$RUNNER_TEMP/mounted"
hdiutil attach -nobrowse -readonly -mountpoint "$mount" "$dmg"
trap 'hdiutil detach "$mount"' EXIT
contents="$mount/AI视频发布助手.app/Contents"
test -x "$contents/MacOS/AIVideoPublisher"
codesign --verify --deep --strict "$mount/AI视频发布助手.app"
icon=$(plutil -extract CFBundleIconFile raw "$contents/Info.plist")
iconset="$RUNNER_TEMP/AppIcon.iconset"
iconutil -c iconset "$contents/Resources/$icon" -o "$iconset"
for size in 16 32 128 256 512; do
  for scale in 1 2; do
    suffix=""
    if [[ $scale == 2 ]]; then suffix="@2x"; fi
    png="$iconset/icon_${size}x${size}$suffix.png"
    test "$(sips -g pixelWidth "$png" | awk '/pixelWidth:/{print $2}')" = "$((size * scale))"
  done
done
echo "已检查 ICNS 的 10 个尺寸（含 Retina 1024px）"
for executable in AIVideoPublisher node video-folder-picker; do
  arch=$(lipo -archs "$contents/MacOS/$executable")
  echo "$executable: $arch"
  test "$arch" = arm64
done
node scripts/check-assets.mjs --installed "$contents/Resources/chrome-extension"
cmp "$bin/node" "$contents/MacOS/node"
runtime="$contents/MacOS/node"
picker="$contents/MacOS/video-folder-picker"
if [[ $(uname -m) != arm64 ]]; then
  # 交叉编译时以构建机上相同版本的 Node.js 测试映像内的纯 JS 服务。
  runtime=$(command -v node)
  picker="$RUNNER_TEMP/check-picker"
  swiftc mac-app/FolderPicker.swift -o "$picker"
  echo "Cross-build service tests on $(uname -m) with $("$runtime" --version)"
fi
"$picker" --check
test -f "$contents/Resources/local-server/agent.js"
test -f "$contents/Resources/local-server/mcp-server.js"
VPE_TEST_SERVER_DIR="$contents/Resources/local-server" "$runtime" --test tests/server.test.js tests/agent.test.js
