#!/usr/bin/env bash
# 从仓库根目录运行。仅复制服务代码与锁定的生产依赖，历史、重发队列留在用户目录。
set -euo pipefail
bin=$1
service=$2
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
mkdir -p "$bin" "$service"
cp local-server/{server.js,package.json,package-lock.json} "$service/"
(cd "$service" && npm ci --omit=dev --ignore-scripts --no-fund --no-audit)

# SHA-256 对应 https://nodejs.org/dist/v22.24.0/SHASUMS256.txt
version=v22.24.0
download() {
  local file="node-$version-$1"
  curl --fail --silent --show-error --location --retry 3 "https://nodejs.org/dist/$version/$file" -o "$work/$file"
  node -e '
    const [file, hash] = process.argv.slice(1);
    const actual = require("crypto").createHash("sha256").update(require("fs").readFileSync(file)).digest("hex");
    if (actual !== hash) throw Error("Invalid SHA-256: " + file);
  ' "$work/$file" "$2"
}

case "$RUNNER_OS" in
  Windows)
    download win-x64.zip 4263b6f719b291ceec663d4416100e745429f3981e76eb97d362409e635e3366
    name="node-$version-win-x64"
    # Windows 自带的 bsdtar 支持 ZIP，Git Bash 不一定提供 unzip。
    /c/Windows/System32/tar.exe -xf "$work/$name.zip" -C "$work" "$name/node.exe" "$name/LICENSE"
    cp "$work/$name/node.exe" "$bin/"
    cp "$work/$name/LICENSE" "$service/NODE-LICENSE.txt"
    ;;
  macOS)
    download darwin-arm64.tar.gz 3c50870c74752340f1413be9b5005f1b1d71dbbe8e1a890a9425568614a75b5b
    download darwin-x64.tar.gz c31d8e8e0312aa534472f9bbc08745cc00df11ec32038a29a52c34a486478741
    for cpu in arm64 x64; do
      name="node-$version-darwin-$cpu"
      tar -xzf "$work/$name.tar.gz" -C "$work" "$name/bin/node" "$name/LICENSE"
    done
    cp "$work/node-$version-darwin-arm64/LICENSE" "$service/NODE-LICENSE.txt"
    lipo -create "$work"/node-*-darwin-*/bin/node -output "$bin/node"
    lipo "$bin/node" -verify_arch x86_64 arm64
    codesign --force --sign - "$bin/node"
    ;;
  *) echo "Unsupported target: $RUNNER_OS" >&2; exit 1 ;;
esac
