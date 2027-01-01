#!/usr/bin/env bash
# 从仓库根目录运行。仅复制服务代码与锁定的生产依赖，历史、重发队列留在用户目录。
set -euo pipefail
bin=$1
service=$2
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
mkdir -p "$bin" "$service"
cp local-server/{server.js,agent.js,mcp-server.js,desktop.js,history.html,history.css,history.js,insights.js,package.json,package-lock.json} "$service/"
(cd "$service" && npm ci --omit=dev --ignore-scripts --no-fund --no-audit)

# 只清理打包副本中的文档、类型声明和测试。保留许可证、运行代码及数据表。
find "$service/node_modules" -type f \( \
  -iname 'readme.md' -o -iname 'history.md' -o -iname 'changelog.md' -o \
  -name '*.d.ts' -o -name 'tsconfig.json' -o -name '.package-lock.json' -o \
  -path '*/.github/*' -o -path '*/test/*' -o -path '*/tests/*' \
\) -delete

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
    name="node-$version-darwin-arm64"
    tar -xzf "$work/$name.tar.gz" -C "$work" "$name/bin/node" "$name/LICENSE"
    cp "$work/$name/LICENSE" "$service/NODE-LICENSE.txt"
    cp "$work/$name/bin/node" "$bin/node"
    test "$(lipo -archs "$bin/node")" = arm64
    codesign --verify --strict "$bin/node"
    ;;
  *) echo "Unsupported target: $RUNNER_OS" >&2; exit 1 ;;
esac
