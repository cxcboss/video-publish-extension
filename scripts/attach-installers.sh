#!/usr/bin/env bash
# 只给已存在的 Release 补装缺失附件，不创建/移动标签，不覆盖任何同名附件。
set -euo pipefail
tag=$1
repo=${GITHUB_REPOSITORY:-cxcboss/video-publish-extension}
version=$(node -p "require('./chrome-extension/manifest.json').version")
[[ $tag =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ && $tag == "v$version" ]] || {
  echo "Release $tag 与插件版本 v$version 不一致" >&2; exit 1;
}
zip="chrome-extension-$tag.zip"
mac="video-publisher-$tag-mac-universal.dmg"
win="video-publisher-$tag-windows-x64-setup.exe"
release() { gh api "repos/$repo/releases/tags/$tag"; }
before=$(release)
zip_id=$(jq -er --arg zip "$zip" '.assets[] | select(.name == $zip and .state == "uploaded" and .size > 0) | .id' <<<"$before") || {
  echo "缺少 $zip，请先上传插件 ZIP" >&2; exit 1;
}

# 两个成品都齐全才上传。重跑时安装包时间戳可能变化，保留已发布的附件。
pending=()
for name in "$mac" "$win"; do
  [[ -s "dist/$name" ]] || { echo "缺少 dist/$name" >&2; exit 1; }
  if jq -e --arg name "$name" 'any(.assets[]; .name == $name)' <<<"$before" >/dev/null; then
    echo "保留已有附件 $name"
  else
    pending+=("dist/$name")
  fi
done
if (( ${#pending[@]} )); then
  gh release upload "$tag" --repo "$repo" "${pending[@]}"
fi
after=$(release)
for file in "${pending[@]}"; do
  hash="sha256:$(sha256sum "$file" | cut -d' ' -f1)"
  jq -e --arg name "${file##*/}" --arg hash "$hash" \
    'any(.assets[]; .name == $name and .digest == $hash)' <<<"$after" >/dev/null
done
jq -e --argjson id "$zip_id" --arg zip "$zip" --arg mac "$mac" --arg win "$win" '
  any(.assets[]; .id == $id and .name == $zip) and
  ([.assets[] | select((.name == $mac or .name == $win) and .state == "uploaded" and .size > 0)] | length == 2)
' <<<"$after" >/dev/null
jq -r '.html_url, (.assets[] | [.name, .digest] | @tsv)' <<<"$after"
