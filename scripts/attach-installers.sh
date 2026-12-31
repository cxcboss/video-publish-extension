#!/usr/bin/env bash
# 独立桌面版只给通过校验的同一提交草稿补充两个安装包。不上传或替换插件。
set -euo pipefail
tag=$1
repo=${GITHUB_REPOSITORY:-cxcboss/video-publish-extension}
version=$(node -p "require('./desktop-release.json').version")
[[ $version =~ ^[0-9]+\.[0-9]+\.[0-9]+$ && $tag == "app-v$version" ]]
node scripts/check-assets.mjs

mac="video-publisher-v$version-mac-arm64.dmg"
win="video-publisher-v$version-windows-x64-setup.exe"
[[ -s "dist/$mac" && -s "dist/$win" ]]
api_url=$(gh release view "$tag" --repo "$repo" --json apiUrl --jq .apiUrl)
release() { gh api "$api_url"; }
before=$(release)
jq -e --arg sha "$(git rev-parse HEAD)" --arg tag "$tag" --arg mac "$mac" --arg win "$win" '
  .draft and .target_commitish == $sha and .tag_name == $tag and
  all(.assets[]; .name == $mac or .name == $win)
' <<<"$before" >/dev/null

for name in "$mac" "$win"; do
  if ! jq -e --arg name "$name" 'any(.assets[]; .name == $name)' <<<"$before" >/dev/null; then
    gh release upload "$tag" --repo "$repo" "dist/$name"
    hash="sha256:$(sha256sum "dist/$name" | cut -d' ' -f1)"
    jq -e --arg name "$name" --arg hash "$hash" \
      'any(.assets[]; .name == $name and .digest == $hash)' <<<"$(release)" >/dev/null
  fi
done
after=$(release)
jq -e '.draft and (.assets | length == 2) and all(.assets[]; .state == "uploaded" and .size > 0)' <<<"$after" >/dev/null
jq -r '.assets[] | [.name, .size, .digest] | @tsv' <<<"$after"
