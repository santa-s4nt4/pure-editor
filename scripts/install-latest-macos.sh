#!/bin/bash
set -euo pipefail

fail() { echo "$*" >&2; exit 1; }
check_closed() {
  if pgrep -x pure-editor >/dev/null; then
    fail 'pure を終了してから、もう一度実行してください。'
  fi
}
is_pure() {
  [[ ! -L "$1" && -d "$1" && $(plutil -extract CFBundleIdentifier raw "$1/Contents/Info.plist") == jp.pure.editor ]]
}

[[ $(uname -s) == Darwin && $(sysctl -n hw.optional.arm64) == 1 ]] || fail 'Apple Silicon 搭載の Mac が必要です。'
check_closed
app="$HOME/Desktop/pure.app"
work=$(mktemp -d "$HOME/Desktop/.pure-install.XXXXXX")
trap 'rm -r "$work"' EXIT
info="$work/build-info.json"
archive="$work/pure-macos.zip"
releases=https://github.com/santa-s4nt4/pure-editor/releases
download() { curl -q -fsSL --proto '=https' --retry 3 "$1" -o "$2"; }

# ダウンロード中に最新版が変わっても、検証用の情報と同じタグから取得する。
download "$releases/latest/download/build-info.json" "$info"
version=$(plutil -extract appVersion raw "$info")
[[ $version =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || fail 'バージョンを確認できません。'
count=$(plutil -extract packages raw -expect array "$info")
expected=''
for ((i=0; i<count; i++)); do
  if [[ $(plutil -extract "packages.$i.asset" raw "$info") == pure-macos.zip ]]; then
    expected=$(plutil -extract "packages.$i.sha256" raw "$info")
    break
  fi
done
[[ $expected =~ ^[0-9a-f]{64}$ ]] || fail 'macOS 版の SHA-256 が見つかりません。'
echo "pure v$version をダウンロードしています…"
download "$releases/download/v$version/pure-macos.zip" "$archive"
digest=$(shasum -a 256 "$archive")
[[ ${digest%% *} == "$expected" ]] || fail 'ダウンロードした ZIP の SHA-256 が一致しません。'

ditto -xk "$archive" "$work"
new="$work/pure.app"
is_pure "$new" || fail 'アプリの識別子が一致しません。'
[[ $(plutil -extract CFBundleShortVersionString raw "$new/Contents/Info.plist") == "$version" ]] || fail 'アプリのバージョンが一致しません。'
codesign --verify --deep --strict "$new"

check_closed
backup=''
if [[ -e "$app" || -L "$app" ]]; then
  is_pure "$app" || fail "既存の $app は置き換えられません。"
  backups="$HOME/Library/Application Support/pure-app-backups"
  mkdir -p "$backups"
  backup=$(mktemp -d "$backups/$(date +%Y-%m-%d_%H%M%S).XXXXXX")
  mv "$app" "$backup/"
  echo "更新前のアプリを $backup に保存しました。"
fi
if ! mv "$new" "$app"; then
  if [[ -n $backup && ! -e "$app" ]]; then mv "$backup/pure.app" "$app"; fi
  fail 'pure をインストールできませんでした。'
fi
open "$app"
