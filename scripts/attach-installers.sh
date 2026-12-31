#!/usr/bin/env bash
# 只给已存在的 Release 补充缺失附件，不创建/移动标签，不覆盖任何同名附件。
set -euo pipefail
tag=$1
repo=${GITHUB_REPOSITORY:-cxcboss/video-publish-extension}
version=$(node -p "require('./chrome-extension/manifest.json').version")
[[ $tag =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ && $tag == "v$version" ]] || {
  echo "Release $tag 与插件版本 v$version 不一致" >&2; exit 1;
}
zip="chrome-extension-$tag.zip"
mac="video-publisher-$tag-mac-arm64.dmg"
win="video-publisher-$tag-windows-x64-setup.exe"
for name in "$mac" "$win"; do
  [[ -s "dist/$name" ]] || { echo "缺少 dist/$name" >&2; exit 1; }
done
# 已发布版本和草稿均使用 Release 的固定 ID，避免误写到其他版本。
api_url=$(gh release view "$tag" --repo "$repo" --json apiUrl --jq .apiUrl)
release() { gh api "$api_url"; }
before=$(release)
if jq -e '.draft' <<<"$before" >/dev/null; then
  # 仅当草稿明确指向本次构建的提交时，才允许为它生成插件。
  jq -e --arg sha "$(git rev-parse HEAD)" --arg tag "$tag" \
    '.target_commitish == $sha and .tag_name == $tag' <<<"$before" >/dev/null
  if jq -e '.assets | length == 0' <<<"$before" >/dev/null; then
    git archive --format=zip --output="dist/$zip" HEAD:chrome-extension
    unzip -tq "dist/$zip"
    test "$(unzip -p "dist/$zip" manifest.json | jq -r .version)" = "$version"
    gh release upload "$tag" --repo "$repo" "dist/$zip"
    before=$(release)
    hash="sha256:$(sha256sum "dist/$zip" | cut -d' ' -f1)"
    jq -e --arg zip "$zip" --arg hash "$hash" \
      '.assets[0].name == $zip and .assets[0].digest == $hash' <<<"$before" >/dev/null
  fi
fi
zip_id=$(jq -er --arg zip "$zip" '.assets[] | select(.name == $zip and .state == "uploaded" and .size > 0) | .id' <<<"$before") || {
  echo "缺少 $zip，请先上传插件 ZIP" >&2; exit 1;
}

# 两个成品都齐全才上传。重跑时安装包时间戳可能变化，保留已发布的附件。
pending=()
for name in "$mac" "$win"; do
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
