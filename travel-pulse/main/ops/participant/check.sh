#!/usr/bin/env bash
# 参加者に配るフォルダの漏れの検査（export.sh の最後に必ず流れる）。1つでも見つかれば終了コード 1。
#   bash ops/participant/check.sh <切り出したフォルダ>
# 見るもの:
#   1. 元の履歴が無い（コミットがちょうど1件・枝は1本・タグなし）、コミットしていない変更が無い
#   2. 配らないファイル（運営の資料・道具・台帳・答え・秘密・依存・負荷の道具）が入っていない
#   3. 中身に答え・運営の手がかりが無い：台帳の番号（L-数字）・運営の語・運営のファイル名・
#      AWS のアカウント ID（ops/envs.conf・ops/acct-confirmed.conf にあるもの）・運営の URL・秘密らしいもの
#   4. test.yml と deploy.yml を検査し、配布雛形と一致する deploy.yml にだけ OIDC の設定を許す
#   5. バイナリ（画像など。3の文字検査では読めない）は、確かめた一覧（binary-allow.tsv）にパスと sha256 が一致するものだけ
#   6. コミットの作者・コミッターが固定の名前（運営の人の名前・メールが入っていない）
#   7. 配るコミットの中身は通常のファイル（100644・100755）だけ。シンボリックリンク・サブモジュールは、3の文字検査にも
#      5のバイナリの照合にも入らないので配らない（12/9 GPT の再レビュー⑩）
# バイナリの sha256 は、作業フォルダのファイルではなく配るコミットの中身（Git の blob）から取る（検査と配るものを揃える）。
# アカウント ID の対応表が読めない・ID が1つも無いときは合格にしない（秘密を探すための入力が欠けている）。
# 検索（git grep）が失敗したら、合格にせず止める（読めなかったものを「無かった」にしない）。
# 誤検知は許可リスト（allow.tsv。ファイル1つ＋文字列＋理由）で1つずつ許す。許した文字列を行から除いても語が残れば NG。
# 秘密らしいものは、見つかった場所（ファイル:行）だけを出し、中身は出さない
# 検査用の差し替え: TP_ALLOW（許可リスト）・TP_BINARY_ALLOW（バイナリの一覧）・TP_ACCT_FILES（アカウント ID を読むファイル。空白区切り）
set -u
export LC_ALL=C   # 日本語の語はバイト列のまま照合する（環境の言語設定で結果を変えない）

main() {
  local here; here=$(cd "$(dirname "$0")" && pwd)
  local root; root=$(cd "$here/../.." && pwd)
  local out=${1:-}
  local test_wf=.github/workflows/test.yml deploy_wf=.github/workflows/deploy.yml
  [ -n "$out" ] && [ -d "$out" ] || { echo "使い方: bash ops/participant/check.sh <切り出したフォルダ>" >&2; return 2; }
  local allow=${TP_ALLOW:-$here/allow.tsv}
  local acct_files=${TP_ACCT_FILES:-"$root/ops/envs.conf $root/ops/acct-confirmed.conf"}
  local binallow=${TP_BINARY_ALLOW:-$here/binary-allow.tsv}
  [ -f "$allow" ] || { echo "NG 許可リストが無い: $allow" >&2; return 2; }
  [ -f "$binallow" ] || { echo "NG バイナリの一覧が無い: $binallow" >&2; return 2; }
  local tmp; tmp=$(mktemp) || return 2
  local ng=0
  bad() { echo "NG $*"; ng=$((ng + 1)); }

  # ---------- 1. 履歴 ----------
  if ! git -C "$out" rev-parse --verify -q HEAD > /dev/null 2>&1; then
    bad "git のフォルダではない（export.sh で作る）"; echo "検査: NG $ng 件"; return 1
  fi
  local top; top=$(cd "$out" && git rev-parse --show-toplevel)
  [ "$(cd "$top" && pwd)" = "$(cd "$out" && pwd)" ] || bad "フォルダが別の git の中にある（運営用リポジトリの中に作らない）"
  local n; n=$(git -C "$out" rev-list --all --count)
  [ "$n" = 1 ] || bad "コミットが $n 件ある（元の履歴を持ち込まない。1件だけのはず）"
  [ "$(git -C "$out" for-each-ref --format=x refs/heads | wc -l | tr -d ' ')" = 1 ] || bad "枝が1本ではない"
  [ -z "$(git -C "$out" for-each-ref refs/tags)" ] || bad "タグがある"
  [ -z "$(git -C "$out" status --porcelain)" ] || bad "コミットしていない変更・ファイルがある（検査はコミットした中身を見るので、ずれを残さない）"

  # ---------- 2. 配らないファイル ----------
  # 配るコミットの各エントリ（モード・blob・パス）。通常のファイル以外は止める（7）。5のバイナリの照合もこの blob を使う
  local tree=$tmp.tree lrc=0
  git -C "$out" -c core.quotepath=false ls-tree -rz --full-tree HEAD > "$tree" 2> "$tmp.err" || lrc=$?
  [ "$lrc" -eq 0 ] && [ -s "$tree" ] || { bad "配るコミットの中身を列挙できなかった（終了コード $lrc）"; : > "$tree"; }
  local -a files=()
  local -A BLOB=()
  local entry meta emode f
  while IFS= read -r -d '' entry; do
    meta=${entry%%$'\t'*}
    f=${entry#*$'\t'}
    # 後段の行単位の検査でパスと検索結果の区切りを取り違えないようにする
    if [[ $f =~ [[:cntrl:]:] ]]; then
      bad "配布ファイルのパスに制御文字またはコロンがある"
      continue
    fi
    files+=("$f")
    emode=${meta%% *}
    case "$emode" in
      100644|100755) BLOB[$f]=${meta##* } ;;
      *) bad "通常のファイルではない（$emode）: $f（シンボリックリンク・サブモジュールは中身の検査ができないので配らない）" ;;
    esac
  done < "$tree"
  local -a FORBID_PATH=(
    '(^|/)(docs|ops|infra)/|運営の資料・道具・構成'
    '(^|/)(AGENTS|CLAUDE|DEV_MEMO|STATUS|MEMORY|TASK_BOARD)\.md$|運営の指示書・記録'
    '(^|/)answer\.md$|contest-ledger|ledger|演習の答え・課題台帳'
    '(^|/)loadtest/|負荷の道具（配るかは要決定）'
    '(^|/)screen-check/|運営の画面点検の道具'
    '(^|/)\.env$|秘密の設定ファイル'
    '\.(pem|key|tfstate|tfvars|tfplan)$|(^|/)\.terraform/|秘密・Terraform の状態'
    '(^|/)node_modules/|(^|/)dist/|依存・ビルドの結果'
  )
  local spec re why
  for spec in "${FORBID_PATH[@]}"; do
    re=${spec%|*}; why=${spec##*|}
    for f in "${files[@]}"; do
      [[ $f =~ $re ]] && bad "配らないファイル（$why）: $f"
    done
  done
  for f in "${files[@]}"; do
    [[ $f =~ (^|/)\.env\. ]] && [[ ! $f =~ (^|/)\.env\.example$ ]] && bad "配らないファイル（秘密の設定ファイル）: $f"
    if [[ $f == .github/workflows/* && $f != "$test_wf" && $f != "$deploy_wf" ]]; then
      bad "参加者用（test.yml・deploy.yml）以外のワークフロー: $f"
    fi
  done

  # ---------- 3. 中身 ----------
  # 許可リスト: パスの glob<TAB>許す文字列<TAB>理由
  local -a AG=() AS=() AU=()
  local g s r
  while IFS=$'\t' read -r g s r; do
    case "$g" in ''|'#'*) continue ;; esac
    [ -n "$s" ] && [ -n "$r" ] || { bad "許可リストの行に許す文字列か理由が無い: $g"; continue; }
    case "$g" in *'*'*|*'?'*|*'['*) bad "許可リストのパスは1ファイルずつ書く（glob で広げない）: $g"; continue ;; esac
    AG+=("$g"); AS+=("$s"); AU+=(0)
  done < <(tr -d '\r' < "$allow")

  # アカウント ID（12桁。運営の対応表にあるもの）。偽の 000000000000 は手元の ElasticMQ が使うので除く
  # 対応表は必須（読めない・ID が無いと、その表の ID を探せないまま合格しうる）
  local ids="" af got
  for af in $acct_files; do
    if [ ! -f "$af" ] || [ ! -r "$af" ]; then bad "アカウント ID の対応表を読めない: $af"; continue; fi
    got=$(grep -v '^[[:space:]]*#' "$af" | grep -oE '(^|[^0-9])[0-9]{12}([^0-9]|$)' | grep -oE '[0-9]{12}' | grep -v '^000000000000$')
    [ -n "$got" ] || { bad "アカウント ID の対応表に ID が無い: $af"; continue; }
    ids="$ids $got"
  done
  ids=$(printf '%s\n' 481116707014 $ids | grep -v '^000000000000$' | sort -u | paste -sd'|' -)

  # ラベル|大小区別なし(i)か区別(c)|秘密なら中身を出さない(s)|正規表現
  local -a PAT=(
    "台帳の番号|c|-|L-[0-9]{2}"
    "運営・答えの語|c|-|台帳|課題|障害|採点|運営|大会|答え合わせ|正解|要決定|小鷹|藤原"
    "答え（answer）|i|-|answer"
    "運営のファイル名・道具|i|-|contest-ledger|ops-watch|travel-pulse-watch|AGENTS\.md|CLAUDE\.md|DEV_MEMO|STATUS\.md|teams\.sh|envs\.conf|acct-confirmed|reset\.sh|score\.sh|(^|[^A-Za-z0-9_.-])(ops|infra|docs)/"
    "運営の環境の名前|i|-|tp-(team[0-9]|master)|techcon"
    "運営の URL|i|-|elb\.amazonaws\.com"
    "AWS のアカウント ID|c|s|${ids}"
    "秘密らしいもの|c|s|PRIVATE KEY|AKIA[0-9A-Z]{16}|ASIA[0-9A-Z]{16}|aws_secret_access_key|ghp_[A-Za-z0-9]{20,}|github_pat_"
    "パスワードらしい値（引用符つき）|i|s|pass(word|wd)[\"']?[[:space:]]*[:=][[:space:]]*[\"'][^\"'$]{4,}"
    "パスワードらしい値（設定ファイルの形）|c|s|^[[:space:]]*[A-Z_]*PASS(WORD|WD)?[A-Z_]*[[:space:]]*[=:][[:space:]]*[^\$[:space:]{]"
  )
  local spec2 label mode sec pat hit file line content rest i
  for spec2 in "${PAT[@]}"; do
    label=${spec2%%|*}; rest=${spec2#*|}; mode=${rest%%|*}; rest=${rest#*|}; sec=${rest%%|*}; pat=${rest#*|}
    local gflags=(-n -I -E); [ "$mode" = i ] && gflags+=(-i)
    # 終了コード 0＝見つかった・1＝無い・それ以外＝検索の失敗（正規表現の誤り等）→ 合格にしない
    local grc=0; git -C "$out" grep "${gflags[@]}" -e "$pat" HEAD -- > "$tmp" 2> "$tmp.err" || grc=$?
    if [ "$grc" -gt 1 ]; then bad "検索に失敗した（$label。終了コード $grc）: $(head -1 "$tmp.err" | cut -c1-120)"; : > "$tmp"; fi
    while IFS= read -r hit; do
      [ -n "$hit" ] || continue
      hit=${hit#HEAD:}
      file=${hit%%:*}; rest=${hit#*:}; line=${rest%%:*}; content=${rest#*:}
      # 許可リストの文字列を除いても、まだ語が残るかを見る
      for i in "${!AG[@]}"; do
        if [[ $file == "${AG[$i]}" ]] && [[ $content == *"${AS[$i]}"* ]]; then
          content=${content//"${AS[$i]}"/}; AU[$i]=1
        fi
      done
      if [ "$mode" = i ]; then shopt -s nocasematch; fi
      if [[ $content =~ $pat ]]; then
        if [[ $sec == s || $file == .github/workflows/* ]]; then bad "$label: $file:$line（中身は出さない）"
        else bad "$label: $file:$line: $(printf '%s' "${hit#*:*:}" | cut -c1-160)"; fi
      fi
      shopt -u nocasematch
    done < "$tmp"
  done
  # ファイル名にも同じ語が無いか（中身の検査はファイル名を見ないため）
  for f in "${files[@]}"; do
    [[ $f =~ L-[0-9]{2}|台帳|課題|障害|採点|運営|answer|ledger ]] && bad "ファイル名に運営・答えの語: $f"
  done

  # ---------- 4. 参加者用のワークフロー ----------
  local workflow_auth='(^|[^[:alnum:]_])secrets([^[:alnum:]_]|$)|id-token|configure-aws-credentials|role-to-assume|aws-access-key|AWS_(ACCESS_KEY_ID|SECRET|SESSION_TOKEN|PROFILE)'
  local deploy_oidc='^[[:space:]]+(id-token: write|- uses: aws-actions/configure-aws-credentials@[0-9a-f]{40}( # v[0-9.]+)?|role-to-assume: \$\{\{ env\.ROLE \}\})$'
  local deploy_matches=0 expected_deploy_blob
  # 比べるのは配るコミットの blob と配布雛形のファイルそのもの。作業フォルダの内容や Git のフィルターによる変換は使わない。
  if ! expected_deploy_blob=$(git -C "$out" hash-object --no-filters -- "$here/template/$deploy_wf"); then
    bad "配布雛形を読めない: $deploy_wf"
  elif [[ ${BLOB[$deploy_wf]:-} == "$expected_deploy_blob" ]]; then
    deploy_matches=1
  elif [[ -n ${BLOB[$deploy_wf]+x} ]]; then
    bad "配布雛形と一致しない: $deploy_wf"
  fi
  local wf
  for wf in "$test_wf" "$deploy_wf"; do
    if [[ -z ${BLOB[$wf]+x} ]]; then
      bad "必須のワークフローが無い、または通常のファイルではない: $wf"
      continue
    fi
    local wrc=0
    git -C "$out" grep -n -a -E -i -e "$workflow_auth" HEAD -- "$wf" > "$tmp" 2> "$tmp.err" || wrc=$?
    if [ "$wrc" -gt 1 ]; then bad "検索に失敗した（ワークフロー $wf。終了コード $wrc）"; continue; fi
    while IFS= read -r hit; do
      rest=${hit#HEAD:"$wf":}; line=${rest%%:*}; content=${rest#*:}
      if [[ $wf == "$deploy_wf" && $deploy_matches == 1 && $content =~ $deploy_oidc ]]; then continue; fi
      bad "ワークフローに AWS の認証・秘密の書き方: $wf:$line（中身は出さない）"
    done < "$tmp"
  done

  # ---------- 5. バイナリ（文字の検査で読めないもの） ----------
  # バイナリ（Git の分類・一覧に載っているもの・中身に NUL があるもの）を、確かめた一覧のパスと sha256 で照合する
  local empty; empty=$(git -C "$out" hash-object -t tree /dev/null)
  local -A BH=() BU=()
  local bp bh br
  while IFS=$'\t' read -r bp bh br; do
    case "$bp" in ''|'#'*) continue ;; esac
    [[ $bh =~ ^[0-9a-f]{64}$ ]] && [ -n "$br" ] || { bad "バイナリの一覧の行の形が違う（パス・sha256・理由）: $bp"; continue; }
    BH[$bp]=$bh
  done < <(tr -d '\r' < "$binallow")
  local -a bins=()
  local -A BSEEN=()
  local nrc=0; git -C "$out" -c core.quotepath=false diff --numstat "$empty" HEAD > "$tmp" 2> "$tmp.err" || nrc=$?
  if [ "$nrc" -ne 0 ]; then bad "バイナリの一覧を作れなかった（終了コード $nrc）"; : > "$tmp"; fi
  while IFS=$'\t' read -r a d f; do [ "$a" = - ] && [ "$d" = - ] && [ -z "${BSEEN[$f]+x}" ] && { bins+=("$f"); BSEEN[$f]=1; }; done < "$tmp"
  # 12/9 GPT の再レビュー⑪：Git の分類（.gitattributes の diff 属性など）は設定で変わるので、それだけに頼らない。
  # ①一覧（binary-allow.tsv）に載っていて配るコミットにあるファイルは、分類によらず必ず照合する
  for bp in "${!BH[@]}"; do [ -n "${BLOB[$bp]+x}" ] && [ -z "${BSEEN[$bp]+x}" ] && { bins+=("$bp"); BSEEN[$bp]=1; }; done
  # ②配るコミットの中身（blob）を自分で読み、先頭 8000 バイトに NUL があればバイナリとみなす（Git の既定の目安と同じ。属性は見ない）
  local -A BYID=()
  for bp in "${!BLOB[@]}"; do BYID[${BLOB[$bp]}]+="$bp"$'\n'; done
  local prc=0
  ( set -o pipefail; printf '%s\n' "${!BYID[@]}" | git -C "$out" cat-file --batch | perl -e '
    binmode STDIN; binmode STDOUT;
    while (defined(my $h = <STDIN>)) {
      chomp $h; my ($id, $type, $size) = split / /, $h;
      if (!defined $size || $type ne "blob") { print "MISSING $id\n"; next; }
      my $buf = ""; my $n = $size;
      while ($n > 0) { my $r = read(STDIN, my $c, $n); die "short read\n" unless $r; $buf .= $c; $n -= $r; }
      read(STDIN, my $nl, 1);
      print "NUL $id\n" if index(substr($buf, 0, 8000), "\0") >= 0;
    }' ) > "$tmp" 2> "$tmp.err" || prc=$?
  if [ "$prc" -ne 0 ]; then bad "配るコミットの中身を読んでバイナリを見分けられなかった（終了コード $prc）"; : > "$tmp"; fi
  local kind bid
  while read -r kind bid; do
    case "$kind" in
      MISSING) bad "配るコミットの中身（blob $bid）を読めない" ;;
      NUL) while IFS= read -r bp; do [ -n "$bp" ] && [ -z "${BSEEN[$bp]+x}" ] && { bins+=("$bp"); BSEEN[$bp]=1; }; done <<< "${BYID[$bid]}" ;;
    esac
  done < "$tmp"
  # ③文字の検査（git grep -I）や Git の分類を変える属性（diff・binary）は、配るものに付けない（付いていれば止める）
  local arc=0 aline
  printf '%s\n' "${!BLOB[@]}" | git -C "$out" -c core.quotepath=false check-attr --cached --stdin diff binary > "$tmp" 2> "$tmp.err" || arc=$?
  if [ "$arc" -ne 0 ]; then bad "Git の属性を確かめられなかった（終了コード $arc）"; : > "$tmp"; fi
  while IFS= read -r aline; do
    case "$aline" in *': unspecified') ;; *) bad "Git の属性で扱いを変えている（diff・binary は文字の検査やバイナリの判定を変えうる。.gitattributes から外す）: $aline" ;; esac
  done < "$tmp"
  if [ "${#bins[@]}" -gt 0 ]; then
    # 配るコミットの blob から計算する（作業フォルダのファイルは、コミットの中身と違っていても検査をすり抜けうる）
    local name
    for name in "${bins[@]}"; do
      if [ -z "${BLOB[$name]+x}" ]; then bad "バイナリの blob が見つからない（中身を確かめられない）: $name"; continue; fi
      got=$(set -o pipefail; git -C "$out" cat-file blob "${BLOB[$name]}" | sha256sum) || { bad "バイナリの sha256 を計算できなかった: $name"; continue; }
      got=${got%% *}
      [[ $got =~ ^[0-9a-f]{64}$ ]] || { bad "バイナリの sha256 を計算できなかった: $name"; continue; }
      if [ -z "${BH[$name]+x}" ]; then bad "確かめた一覧に無いバイナリ（中身の文字検査ができない。確かめて binary-allow.tsv に足す）: $name"
      elif [ "${BH[$name]}" != "$got" ]; then bad "バイナリの中身が一覧と違う（作り直したなら確かめて binary-allow.tsv を直す）: $name"
      else BU[$name]=1; fi
    done
  fi

  for bp in "${!BH[@]}"; do
    [ -n "${BU[$bp]+x}" ] || echo "注意 バイナリの一覧の行が使われていない（消してよいか確かめる）: $bp"
  done

  # ---------- 6. コミットの作者・コミッター ----------
  local who; who=$(git -C "$out" log -1 --format='%an|%ae|%cn|%ce')
  [ "$who" = 'travel-pulse|travel-pulse@example.invalid|travel-pulse|travel-pulse@example.invalid' ] \
    || bad "コミットの作者・コミッターが固定の名前ではない（運営の人の名前・メールが入る。export.sh で作り直す）: $who"
  rm -f "$tmp" "$tmp.err" "$tree"

  for i in "${!AG[@]}"; do
    [ "${AU[$i]}" = 1 ] || echo "注意 許可リストの行が使われていない（消してよいか確かめる）: ${AG[$i]}	${AS[$i]}"
  done
  if [ "$ng" -gt 0 ]; then echo "検査: NG $ng 件（このフォルダは配らない）"; return 1; fi
  echo "検査: 合格（履歴1件・作者は固定・通常のファイルだけ・配らないファイルなし・許可済みの例外を除き、検査する語・秘密らしいものの型に該当なし・バイナリ ${#bins[@]} 個は確かめた一覧と一致・deploy.yml は配布雛形と一致し、OIDC の設定は deploy.yml に限定。検査する型に無い漏れまでは保証しない）"
}
main "$@"
