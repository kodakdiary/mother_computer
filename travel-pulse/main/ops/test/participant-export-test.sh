#!/usr/bin/env bash
# 参加者に配るコードの切り出し（ops/participant/export.sh）と漏れの検査（ops/participant/check.sh）の検査。
# 偽物の運営用リポジトリで「漏れがあれば止まる・無ければ通る」を確かめ、最後に本物のリポジトリを切り出して合格することを見る
# （app/ に運営向けのコメントを足したのに置き換え表を直していない、を PR の時点で止める）。
# 要るもの: app/api の依存（TypeScript。npm ci --prefix app/api）。AWS・GitHub には触らない。切り出したものは push しない
set -u
main() {
  local ROOT; ROOT=$(cd "$(dirname "$0")/../.." && pwd)
  local P=$ROOT/ops/participant
  T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
  # 写しのコミットを作り直すときも作者・コミッターは切り出しと同じ固定の名前（check.sh が確かめるため）
  G=(git -c core.autocrlf=false -c user.name=travel-pulse -c user.email=travel-pulse@example.invalid -c commit.gpgsign=false -c init.defaultBranch=main)
  local ok=0 ng=0
  check() { if eval "$2"; then echo "OK  $1"; ok=$((ok+1)); else echo "NG  $1"; sed 's/^/      /' "$T/log" | tail -8; ng=$((ng+1)); fi; }

  # ---------- 偽物の運営用リポジトリ ----------
  local S=$T/src
  mkdir -p "$S/app/api/src" "$S/app/web/src" "$S/app/web/scripts/screen-check" "$S/app/local" "$S/app/loadtest" "$S/docs/exercises/q1" "$S/ops"
  cat > "$S/app/api/src/a.ts" <<'EOF'
// 予約の窓口
export const limit = 0; // 既定は0。採点のため運営が決める
export function f(x: number): number {
  return x + limit;
}
EOF
  echo 'export const page = "ホテル";' > "$S/app/web/src/b.ts"
  # JSX の中のコメントと、文字列の中の // （コメントではない）
  cat > "$S/app/web/src/c.tsx" <<'TSX'
export const u = "https://example.invalid/a // b";
export function C() {
  return (
    <div>
      {/* 見出し（仮） */}
      <h1>{u}</h1>
    </div>
  );
}
TSX
  printf 'RIFF\0\0\0\0WEBPVP8 \0\1\2' > "$S/app/web/src/p.webp"
  echo 'export const aws = "http://tp-master-1.ap-northeast-1.elb.amazonaws.com";' > "$S/app/web/scripts/screen-check/aws.cjs"
  echo 'queues {}' > "$S/app/local/elasticmq.conf"
  echo 'services: {}' > "$S/app/docker-compose.yml"
  echo 'export const run = 1;' > "$S/app/loadtest/run.ts"
  echo '正解はここ' > "$S/docs/exercises/q1/answer.md"
  echo 'echo ops' > "$S/ops/teams.sh"
  echo '# 指示書' > "$S/AGENTS.md"
  "${G[@]}" -C "$S" init -q && "${G[@]}" -C "$S" add -A && "${G[@]}" -C "$S" commit -q -m init
  # 偽物の置き換え表（コメントだけ）
  cat > "$T/rules.json" <<'EOF'
[{ "file": "app/api/src/a.ts", "from": "export const limit = 0; // 既定は0。採点のため運営が決める", "to": "export const limit = 0; // 既定は0", "why": "検査" }]
EOF
  echo '[]' > "$T/none.json"
  cat > "$T/code.json" <<'EOF'
[{ "file": "app/api/src/a.ts", "from": "export const limit = 0; // 既定は0。採点のため運営が決める", "to": "export const limit = 5; // 既定は0", "why": "動作を変える（止まるはず）" }]
EOF
  cat > "$T/stale.json" <<'EOF'
[{ "file": "app/api/src/a.ts", "from": "// もう無い行", "to": null, "why": "古い表（止まるはず）" }]
EOF
  cat > "$T/jsx.json" <<'JSON'
[{ "file": "app/api/src/a.ts", "from": "export const limit = 0; // 既定は0。採点のため運営が決める", "to": "export const limit = 0; // 既定は0", "why": "検査" },
 { "file": "app/web/src/c.tsx", "from": "      {/* 見出し（仮） */}", "to": "      {/* 見出し */}", "why": "JSX の中のコメント（通るはず）" }]
JSON
  cat > "$T/str.json" <<'JSON'
[{ "file": "app/web/src/c.tsx", "from": "export const u = \"https://example.invalid/a // b\";", "to": "export const u = \"https://example.invalid/a\";", "why": "文字列の中の // はコメントではない（止まるはず）" }]
JSON
  cat > "$T/dir.json" <<'JSON'
[{ "file": "app/api/src/a.ts", "from": "export const limit = 0; // 既定は0。採点のため運営が決める", "to": "export const limit = 0; // @ts-expect-error", "why": "道具に効くコメント（止まるはず）" }]
JSON
  printf 'team1 111122223333 ap-northeast-1 tp-team1\n' > "$T/envs.conf"
  export TP_ACCT_FILES="$T/envs.conf"
  # 偽物のバイナリの一覧（本物の写真の一覧 binary-allow.tsv は、最後の本物の切り出しで使う）
  printf '# 検査\napp/web/src/p.webp\t%s\t検査用\n' "$(sha256sum < "$S/app/web/src/p.webp" | cut -d' ' -f1)" > "$T/bin.tsv"
  export TP_BINARY_ALLOW="$T/bin.tsv"
  ex() { local rules=$1 out=$2; (TP_EXPORT_SRC=$S TP_STRIP_RULES=$rules bash "$P/export.sh" "$out") > "$T/log" 2>&1; echo $?; }
  has() { [ -e "$1" ]; }

  # ---------- export.sh ----------
  local rc O=$T/out1
  rc=$(ex "$T/rules.json" "$O")
  check "置き換え表どおりなら切り出せて検査に合格する" '[ "$rc" = 0 ] && grep -q "検査: 合格" "$T/log"'
  check "運営向けのコメントが書き換わり、コードは同じ" 'grep -qx "export const limit = 0; // 既定は0" "$O/app/api/src/a.ts" && ! grep -q 採点 "$O/app/api/src/a.ts"'
  check "配らないもの（loadtest・screen-check・docs・ops・AGENTS.md）が入らない" '! has "$O/app/loadtest" && ! has "$O/app/web/scripts/screen-check" && ! has "$O/docs" && ! has "$O/ops" && ! has "$O/AGENTS.md"'
  check "参加者向けの README・test.yml・deploy.yml・.env.example が入る" 'has "$O/README.md" && has "$O/.github/workflows/test.yml" && has "$O/.github/workflows/deploy.yml" && has "$O/app/.env.example"'
  check "配る deploy.yml のコミットが配布雛形と一致する" 'git -C "$O" show HEAD:.github/workflows/deploy.yml | cmp - "$P/template/.github/workflows/deploy.yml"'
  check "元の履歴が無い（コミット1件）" '[ "$(git -C "$O" rev-list --all --count)" = 1 ]'
  rc=$(GIT_AUTHOR_NAME=someone GIT_AUTHOR_EMAIL=someone@corp.example GIT_COMMITTER_NAME=someone GIT_COMMITTER_EMAIL=someone@corp.example ex "$T/rules.json" "$T/out-env")
  check "運営の PC に GIT_AUTHOR_NAME 等があっても、作者・コミッターは固定の名前になる" '[ "$rc" = 0 ] && [ "$(git -C "$T/out-env" log -1 --format="%an|%ae|%cn|%ce")" = "travel-pulse|travel-pulse@example.invalid|travel-pulse|travel-pulse@example.invalid" ]'
  rc=$(ex "$T/jsx.json" "$T/out-jsx")
  check "JSX の中のコメントの置き換えは通る" '[ "$rc" = 0 ] && grep -qF "{/* 見出し */}" "$T/out-jsx/app/web/src/c.tsx"'
  rc=$(ex "$T/str.json" "$T/out-str")
  check "文字列の中の // を消す置き換えは止まる（コメントではない）" '[ "$rc" = 1 ] && grep -q "コメント以外が変わる" "$T/log"'
  rc=$(ex "$T/dir.json" "$T/out-dir")
  check "道具に効くコメント（@ts-expect-error 等）を含む置き換えは止まる" '[ "$rc" = 1 ] && grep -q "道具に効くコメント（@ts-expect-error）" "$T/log"'
  rc=$(ex "$T/none.json" "$T/out2")
  check "運営向けのコメントを落とさないと検査で止まる（採点・運営）" '[ "$rc" = 1 ] && grep -q "NG 運営・答えの語: app/api/src/a.ts:2" "$T/log"'
  rc=$(ex "$T/code.json" "$T/out3")
  check "コメント以外を変える置き換えは止まる" '[ "$rc" = 1 ] && grep -q "コメント以外が変わる" "$T/log"'
  rc=$(ex "$T/stale.json" "$T/out4")
  check "置き換え元の行が無い（表が古い）と止まる" '[ "$rc" = 1 ] && grep -q "0 回見つかった" "$T/log"'
  rc=$(ex "$T/rules.json" "$O")
  check "空でない出力フォルダには上書きしない" '[ "$rc" = 2 ] && grep -q "空でない" "$T/log"'
  mkdir -p "$S/app/inside"; rc=$(ex "$T/rules.json" "$S/app/inside")
  check "取り出し元のリポジトリの中には作らない" '[ "$rc" = 2 ] && grep -q "リポジトリの中" "$T/log"'

  # ---------- check.sh（合格したフォルダを写して1つずつ壊す） ----------
  ck() { (bash "$P/check.sh" "$1") > "$T/log" 2>&1; echo $?; }
  mutate() {   # mutate 名前 ファイル 中身 → 写して1行足し、コミットを作り直す（履歴は1件のまま。.gitignore にあっても無理に入れる）
    local d=$T/m-$1; rm -rf "$d"; cp -R "$O" "$d"; mkdir -p "$(dirname "$d/$2")"; printf '%s\n' "$3" >> "$d/$2"
    "${G[@]}" -C "$d" add -f -- "$2" && "${G[@]}" -C "$d" commit -q --amend -m "題材アプリ（初版）"; echo "$d"
  }
  local d
  d=$(mutate id app/web/src/b.ts '// 111122223333'); rc=$(ck "$d")
  check "対応表のアカウント ID が入ると止まる（中身は出さない）" '[ "$rc" = 1 ] && grep -q "NG AWS のアカウント ID: app/web/src/b.ts:2（中身は出さない）" "$T/log" && ! grep -q 111122223333 "$T/log"'
  d=$(mutate id2 app/web/src/b.ts 'const a = "481116707014";'); rc=$(ck "$d")
  check "大会用アカウントの ID が入ると止まる" '[ "$rc" = 1 ] && grep -q "NG AWS のアカウント ID" "$T/log"'
  d=$(mutate elb app/web/src/b.ts 'const u = "http://x.ap-northeast-1.elb.amazonaws.com";'); rc=$(ck "$d")
  check "運営の URL（elb.amazonaws.com）が入ると止まる" '[ "$rc" = 1 ] && grep -q "NG 運営の URL" "$T/log"'
  d=$(mutate key app/web/src/b.ts "const k = \"AKIA""ABCDEFGHIJKLMNOP\";"); rc=$(ck "$d")
  check "アクセスキーらしいものが入ると止まる" '[ "$rc" = 1 ] && grep -q "NG 秘密らしいもの" "$T/log"'
  d=$(mutate pw app/api/src/c.ts "const password = 'hunter2hunter2';"); rc=$(ck "$d")
  check "パスワードらしい値が入ると止まる" '[ "$rc" = 1 ] && grep -q "NG パスワードらしい値" "$T/log"'
  d=$(mutate ledger app/api/src/c.ts '// L-38 の答え'); rc=$(ck "$d")
  check "台帳の番号が入ると止まる" '[ "$rc" = 1 ] && grep -q "NG 台帳の番号" "$T/log"'
  d=$(mutate ans docs/exercises/q1/answer.md 'x'); rc=$(ck "$d")
  check "答えのファイル・docs が入ると止まる" '[ "$rc" = 1 ] && grep -q "配らないファイル.*answer.md" "$T/log"'
  d=$(mutate env app/.env 'X=1'); rc=$(ck "$d")
  check ".env が入ると止まる" '[ "$rc" = 1 ] && grep -q "配らないファイル（秘密の設定ファイル）: app/.env" "$T/log"'
  d=$(mutate lt app/loadtest/run.ts 'x'); rc=$(ck "$d")
  check "負荷の道具（loadtest）が入ると止まる" '[ "$rc" = 1 ] && grep -q "loadtest" "$T/log"'
  local deploy=.github/workflows/deploy.yml test=.github/workflows/test.yml
  d=$(mutate wf .github/workflows/publish.yml 'name: publish'); rc=$(ck "$d")
  check "test.yml・deploy.yml 以外のワークフローが入ると止まる" '[ "$rc" = 1 ] && grep -Fq "参加者用（test.yml・deploy.yml）以外" "$T/log"'
  d=$(mutate changed "$deploy" '# 改変した行')
  cp "$O/$deploy" "$d/$deploy"; git -C "$d" update-index --assume-unchanged "$deploy"; rc=$(ck "$d")
  check "作業フォルダに雛形があっても、配るコミットの deploy.yml が違うと止まる" '[ "$rc" = 1 ] && grep -Fq "配布雛形と一致しない: $deploy" "$T/log"'
  d=$T/m-missing-deploy; cp -R "$O" "$d"
  "${G[@]}" -C "$d" rm -q -- "$deploy" && "${G[@]}" -C "$d" commit -q --amend --no-edit; rc=$(ck "$d")
  check "deploy.yml が欠けると止まる" '[ "$rc" = 1 ] && grep -Fq "必須のワークフローが無い、または通常のファイルではない: $deploy" "$T/log"'
  d=$(mutate wf2 "$test" '      - uses: aws-actions/configure-aws-credentials@v4'); rc=$(ck "$d")
  check "test.yml に AWS の認証を書くと止まる" '[ "$rc" = 1 ] && grep -Fq "ワークフローに AWS の認証・秘密の書き方: $test:" "$T/log"'
  d=$(mutate wf-secret "$test" 'env: { VALUE: "${{ secrets['"'"'EXAMPLE'"'"'] }}" }'); rc=$(ck "$d")
  check "test.yml で添字を使った secrets の参照も止まる" '[ "$rc" = 1 ] && grep -Fq "ワークフローに AWS の認証・秘密の書き方: $test:" "$T/log"'
  d=$(mutate wf-all-secrets "$test" 'env: { VALUE: "${{ toJSON(secrets) }}" }'); rc=$(ck "$d")
  check "test.yml から secrets 全体への参照も止まる" '[ "$rc" = 1 ] && grep -Fq "ワークフローに AWS の認証・秘密の書き方: $test:" "$T/log"'
  # 雛形と同じ deploy.yml に、誤って固定キーを追加した場合も検査する
  d=$(mutate deploy-key "$deploy" 'env: { AWS_ACCESS_KEY_ID: AKIAABCDEFGHIJKLMNOP } # 運営')
  local checker=$T/checker
  mkdir -p "$checker/template/.github/workflows"
  cp "$P/check.sh" "$checker/check.sh"; cp "$d/$deploy" "$checker/template/$deploy"
  rc=$( (TP_ALLOW="$P/allow.tsv" bash "$checker/check.sh" "$d") > "$T/log" 2>&1; echo $?)
  check "雛形と一致しても deploy.yml の固定キーは止まり、値は表示しない" '[ "$rc" = 1 ] && grep -Fq "ワークフローに AWS の認証・秘密の書き方: $deploy:" "$T/log" && ! grep -Fq "配布雛形と一致しない" "$T/log" && ! grep -Fq "AKIAABCDEFGHIJKLMNOP" "$T/log"'
  { cat "$P/allow.tsv"; printf 'app/web/src/b.ts	運営会社	検査（ファイル1つ＋文字列）
'; } > "$T/allow-b.tsv"; export TP_ALLOW="$T/allow-b.tsv"
  d=$(mutate allow1 app/web/src/b.ts '// 運営会社の一覧'); rc=$(ck "$d")
  check "許可リストの語（運営会社）だけなら通る" '[ "$rc" = 0 ]'
  d=$(mutate allow2 app/web/src/b.ts '// 運営会社の一覧は採点に使う'); rc=$(ck "$d")
  check "許可した語と同じ行に別の語（採点）があれば止まる" '[ "$rc" = 1 ] && grep -q "NG 運営・答えの語: app/web/src/b.ts" "$T/log"'
  d=$(mutate allow3 app/web/src/c.tsx '// 運営会社の一覧'); rc=$(ck "$d")
  check "許可リストに書いていない別のファイルの同じ語は止まる（許可はファイル単位）" '[ "$rc" = 1 ] && grep -q "NG 運営・答えの語: app/web/src/c.tsx" "$T/log"'
  unset TP_ALLOW
  d=$(mutate bin app/web/src/q.png "$(printf 'PNG\001\002')"); printf '\000' >> "$d/app/web/src/q.png"; "${G[@]}" -C "$d" add -f app/web/src/q.png && "${G[@]}" -C "$d" commit -q --amend -m "題材アプリ（初版）"; rc=$(ck "$d")
  check "確かめた一覧に無いバイナリが入ると止まる（文字の検査で読めないため）" '[ "$rc" = 1 ] && grep -q "確かめた一覧に無いバイナリ.*: app/web/src/q.png" "$T/log"'
  d=$(mutate bin2 app/web/src/p.webp "x"); rc=$(ck "$d")
  check "一覧にあるバイナリでも中身が変わると止まる" '[ "$rc" = 1 ] && grep -q "バイナリの中身が一覧と違う.*: app/web/src/p.webp" "$T/log"'
  # 12/9 GPT の再レビュー⑩：通常のファイル以外（シンボリックリンク・サブモジュール）は、文字の検査（git grep -I）にも
  # バイナリの照合にも入らない。作業フォルダに無い形で Git にだけ入れる（skip-worktree で「未コミットの変更」にしない）
  d=$T/m-link; rm -rf "$d"; cp -R "$O" "$d"
  local lb; lb=$(printf '../../../ops/teams.sh' | git -C "$d" hash-object -w --stdin)
  "${G[@]}" -C "$d" update-index --add --cacheinfo "120000,$lb,app/web/src/link.ts" && "${G[@]}" -C "$d" update-index --skip-worktree app/web/src/link.ts \
    && "${G[@]}" -C "$d" commit -q --amend -m "題材アプリ（初版）"; rc=$(ck "$d")
  check "シンボリックリンクが入ると止まる（通常のファイル以外は配らない）" '[ "$rc" = 1 ] && grep -q "通常のファイルではない（120000）: app/web/src/link.ts" "$T/log"'
  d=$T/m-sub; rm -rf "$d"; cp -R "$O" "$d"
  "${G[@]}" -C "$d" update-index --add --cacheinfo "160000,$(git -C "$d" rev-parse HEAD),app/sub" && "${G[@]}" -C "$d" update-index --skip-worktree app/sub \
    && "${G[@]}" -C "$d" commit -q --amend -m "題材アプリ（初版）"; rc=$(ck "$d")
  check "サブモジュールが入ると止まる" '[ "$rc" = 1 ] && grep -q "通常のファイルではない（160000）: app/sub" "$T/log"'
  # バイナリの sha256 は、配る Git の中身から取る（作業フォルダのファイルが一覧どおりでも、コミットの中身が違えば止まる）
  d=$T/m-blob; rm -rf "$d"; cp -R "$O" "$d"; printf 'x' >> "$d/app/web/src/p.webp"
  "${G[@]}" -C "$d" add -f app/web/src/p.webp && "${G[@]}" -C "$d" commit -q --amend -m "題材アプリ（初版）"
  cp "$O/app/web/src/p.webp" "$d/app/web/src/p.webp"; git -C "$d" update-index --assume-unchanged app/web/src/p.webp; rc=$(ck "$d")
  check "コミットの中のバイナリが一覧と違えば、作業フォルダが一覧どおりでも止まる" '[ "$rc" = 1 ] && grep -q "バイナリの中身が一覧と違う.*: app/web/src/p.webp" "$T/log"'
  # 12/9 GPT の再レビュー⑪：バイナリの照合が Git の分類（.gitattributes の diff 属性）に左右されない
  d=$(mutate battr .gitattributes '*.webp diff'); printf 'x' >> "$d/app/web/src/p.webp"
  "${G[@]}" -C "$d" add -f app/web/src/p.webp && "${G[@]}" -C "$d" commit -q --amend -m "題材アプリ（初版）"; rc=$(ck "$d")
  check "diff 属性で文字扱いにしても、一覧にあるバイナリは照合する（中身が違えば止まる）" '[ "$rc" = 1 ] && grep -q "バイナリの中身が一覧と違う.*: app/web/src/p.webp" "$T/log"'
  d=$(mutate battr2 .gitattributes '*.dat diff'); printf 'A\000B' > "$d/app/web/src/q.dat"
  "${G[@]}" -C "$d" add -f app/web/src/q.dat && "${G[@]}" -C "$d" commit -q --amend -m "題材アプリ（初版）"; rc=$(ck "$d")
  check "diff 属性で文字扱いにした未登録のバイナリ（NUL を含む）も止まる" '[ "$rc" = 1 ] && grep -q "確かめた一覧に無いバイナリ.*: app/web/src/q.dat" "$T/log"'
  d=$(mutate battr3 .gitattributes 'app/web/src/b.ts -diff'); rc=$(ck "$d")
  check "文字の検査（git grep）を飛ばさせる属性（diff・binary）を付けると止まる" '[ "$rc" = 1 ] && grep -q "Git の属性で扱いを変えている.*app/web/src/b.ts" "$T/log"'
  # アカウント ID の対応表が読めない・ID が無いときは、合格にしない（検査に要る入力が欠けている）
  rc=$( (TP_ACCT_FILES="$T/nope.conf" bash "$P/check.sh" "$O") > "$T/log" 2>&1; echo $?)
  check "アカウント ID の対応表が無いと止まる" '[ "$rc" = 1 ] && grep -q "アカウント ID の対応表を読めない: .*nope.conf" "$T/log"'
  printf '# 空\n' > "$T/empty.conf"
  rc=$( (TP_ACCT_FILES="$T/empty.conf" bash "$P/check.sh" "$O") > "$T/log" 2>&1; echo $?)
  check "アカウント ID の対応表に ID が1つも無いと止まる" '[ "$rc" = 1 ] && grep -q "アカウント ID の対応表に ID が無い: .*empty.conf" "$T/log"'
  d=$T/m-who; rm -rf "$d"; cp -R "$O" "$d"
  GIT_AUTHOR_NAME=someone GIT_AUTHOR_EMAIL=someone@corp.example "${G[@]}" -C "$d" commit -q --amend --reset-author -m "題材アプリ（初版）"; rc=$(ck "$d")
  check "コミットの作者が固定の名前でないと止まる" '[ "$rc" = 1 ] && grep -q "作者・コミッターが固定の名前ではない" "$T/log"'
  mkdir -p "$T/shim"
  printf '#!/usr/bin/env bash\nfor a in "$@"; do [ "$a" = grep ] && { echo "fatal: 検査用の失敗" >&2; exit 128; }; done\nexec %q "$@"\n' "$(command -v git)" > "$T/shim/git"; chmod +x "$T/shim/git"
  rc=$( (PATH="$T/shim:$PATH" bash "$P/check.sh" "$O") > "$T/log" 2>&1; echo $?)
  check "検索（git grep）が失敗したら合格にしない" '[ "$rc" = 1 ] && grep -q "検索に失敗した" "$T/log" && ! grep -q "検査: 合格" "$T/log"'
  printf '*\t運営会社\t広すぎる\n' > "$T/allow-glob.tsv"
  rc=$( (TP_ALLOW="$T/allow-glob.tsv" bash "$P/check.sh" "$O") > "$T/log" 2>&1; echo $?)
  check "許可リストのパスに glob（*）を書くと止まる" '[ "$rc" = 1 ] && grep -q "1ファイルずつ書く" "$T/log"'
  d=$T/m-two; rm -rf "$d"; cp -R "$O" "$d"; echo x >> "$d/README.md"; "${G[@]}" -C "$d" commit -q -am second; rc=$(ck "$d")
  check "コミットが2件以上（履歴を持ち込んだ）だと止まる" '[ "$rc" = 1 ] && grep -q "コミットが 2 件" "$T/log"'
  d=$T/m-dirty; rm -rf "$d"; cp -R "$O" "$d"; echo '// 採点' >> "$d/app/web/src/b.ts"; rc=$(ck "$d")
  check "コミットしていない変更があると止まる" '[ "$rc" = 1 ] && grep -q "コミットしていない変更" "$T/log"'
  d=$T/m-plain; rm -rf "$d"; mkdir -p "$d"; rc=$(ck "$d")
  check "git でないフォルダは止まる" '[ "$rc" = 1 ] && grep -q "git のフォルダではない" "$T/log"'

  # ---------- 参加者用 test.yml と、運営の CI でその代わりに流すジョブ（ledger-check.yml の participant-app）がずれていない ----------
  local tpl=$P/template/.github/workflows/test.yml lc=$ROOT/.github/workflows/ledger-check.yml
  pick() { grep -oE '(image|POSTGRES_[A-Z]+|LOCAL_DB_PASSWORD|ADMIN_DEV_TOKEN|node-version): .*|--health-cmd .*|npm (ci|run [a-z]+|test)$' "$1" | sed 's/^ *//' | sort -u; }
  pick "$tpl" > "$T/a"; sed -n '/^  participant-app:/,$p' "$lc" > "$T/lc"; pick "$T/lc" > "$T/b"
  diff "$T/a" "$T/b" > "$T/log" 2>&1
  check "参加者用 test.yml と運営の CI の代わりのジョブで、service の版・値・手順が同じ" '[ -s "$T/a" ] && diff -q "$T/a" "$T/b" > /dev/null'

  # ---------- 本物のリポジトリ（コミット済みの HEAD）を切り出して合格する ----------
  unset TP_ACCT_FILES TP_BINARY_ALLOW
  (bash "$P/export.sh" "$T/real") > "$T/log" 2>&1; rc=$?
  check "このリポジトリの HEAD を切り出すと検査に合格する（app に運営向けのコメントを足したら置き換え表を直す）" '[ "$rc" = 0 ] && grep -q "検査: 合格" "$T/log"'

  echo "結果: OK $ok / NG $ng"
  [ "$ng" = 0 ]
}
main "$@"
