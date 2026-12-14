#!/usr/bin/env bash
# 参加者に配るアプリのコードを、運営用リポジトリから切り出す（docs/participant-code.md）。
#   bash ops/participant/export.sh <出力フォルダ>
# 1. 運営用リポジトリの「コミット済みの」HEAD から、配るものだけを取り出す（作業中の変更・.env・node_modules は入らない）
# 2. 運営向けのコメントを置き換え表（strip-rules.json）で落とす／書き換える（動作は変えない。strip.ts が確かめる）
# 3. 参加者向けの README・test.yml・deploy.yml・.env.example 等（template/）を重ねる
# 4. 元の履歴を持たない新しい git にして、1回だけコミットする
# 5. check.sh（漏れの検査）を流す。1つでも見つかれば失敗で終わる（そのフォルダは配らない）
# 出力フォルダは GitHub に push しない（置き場所・配るタイミングは人が決める）。AWS には触らない
# 配るときは、このフォルダの .git を渡さず、参加者のリポジトリへ main を1回 push するだけにする（docs/participant-code.md）
# 検査用の差し替え: TP_EXPORT_SRC（取り出し元の git。既定はこのリポジトリ）・TP_STRIP_RULES・TP_ALLOW・TP_TS_DIR
set -u

# 配るもの（取り出し元の根からのパス）と、その中で配らないもの
INCLUDE=(app/api app/web app/local app/docker-compose.yml)
EXCLUDE=(app/web/scripts/screen-check)   # 運営の画面点検の道具（AWS の入口・運営の手順を含む）
# app/loadtest は INCLUDE に入れていない（配るかは要決定。docs/participant-code.md）
# app/.env.example は運営のものを配らず、template/app/.env.example（架空の値だけ）を使う

main() {
  local here; here=$(cd "$(dirname "$0")" && pwd)
  local root; root=$(cd "$here/../.." && pwd)
  local src=${TP_EXPORT_SRC:-$root}
  local rules=${TP_STRIP_RULES:-$here/strip-rules.json}
  local out=${1:-}
  [ -n "$out" ] || { echo "使い方: bash ops/participant/export.sh <出力フォルダ>" >&2; return 2; }
  if [ -e "$out" ] && [ -n "$(ls -A "$out" 2>/dev/null)" ]; then
    echo "NG 出力フォルダが空でない: $out（上書きしない。消してから流す）" >&2; return 2
  fi
  mkdir -p "$out" || return 2
  out=$(cd "$out" && pwd)
  local srcabs; srcabs=$(cd "$src" && pwd)
  case "$out/" in "$srcabs"/*) echo "NG 出力フォルダが取り出し元のリポジトリの中にある: $out" >&2; return 2 ;; esac
  git -C "$src" rev-parse --verify -q HEAD > /dev/null || { echo "NG 取り出し元が git ではない／コミットが無い: $src" >&2; return 2; }

  # 1. 取り出し（コミット済みの中身だけ）
  local p
  for p in "${INCLUDE[@]}"; do
    git -C "$src" cat-file -e "HEAD:$p" 2>/dev/null || { echo "NG 配るはずのものが取り出し元に無い: $p" >&2; return 1; }
  done
  git -C "$src" -c core.autocrlf=false archive --format=tar HEAD -- "${INCLUDE[@]}" | tar -x -C "$out" || { echo "NG 取り出しに失敗" >&2; return 1; }
  for p in "${EXCLUDE[@]}"; do rm -rf "${out:?}/$p"; done
  local rev; rev=$(git -C "$src" rev-parse --short HEAD)

  # 2. 運営向けのコメントを落とす（動作は変えない）
  node "$here/strip.ts" "$out" "$rules" || { echo "NG コメントの置き換えに失敗（上の理由を見る）。このフォルダは配らない: $out" >&2; return 1; }

  # 3. 参加者向けのファイルを重ねる
  cp -R "$here/template/." "$out/" || return 1

  # 4. 元の履歴を持たない新しい git（作者は固定の名前。運営の人の名前・メールを入れない）
  # 改行は LF のまま（Windows の autocrlf で取り出し・コミットの中身を変えない。.gitattributes も eol=lf）
  # 作者・コミッター・日時は環境変数で明示する（GIT_AUTHOR_NAME 等が運営の PC に設定されていると -c user.name より優先されるため）。
  # 日時は切り出した時刻（UTC）。作者・コミッターの実値は check.sh が確かめる
  git -C "$out" init -q -b main && git -C "$out" config core.autocrlf false || return 1
  git -C "$out" add -A || return 1
  local now; now=$(date -u +%Y-%m-%dT%H:%M:%SZ)
  GIT_AUTHOR_NAME=travel-pulse GIT_AUTHOR_EMAIL=travel-pulse@example.invalid GIT_AUTHOR_DATE=$now \
  GIT_COMMITTER_NAME=travel-pulse GIT_COMMITTER_EMAIL=travel-pulse@example.invalid GIT_COMMITTER_DATE=$now \
    git -C "$out" -c commit.gpgsign=false commit -q -m "題材アプリ（初版）" || return 1
  echo "切り出し: $out（運営用リポジトリ $rev から。$(git -C "$out" ls-files | wc -l | tr -d ' ') ファイル）"

  # 5. 漏れの検査
  if ! bash "$here/check.sh" "$out"; then
    echo "NG 漏れの検査で止まった。このフォルダは配らない: $out" >&2
    return 1
  fi
}
main "$@"
