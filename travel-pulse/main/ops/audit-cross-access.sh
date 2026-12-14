#!/usr/bin/env bash
# 大会の間に、大会のアカウントへ「参加者の入り口でない道」で入った人がいないかを、大会の後に確かめる（運営専用・読むだけ。AWS を変えない）。
# 背景：岩田さん（team1 の参加者）は組織の管理者で、管理者の権限は外せない（team1 の参加者の許可セットだけを使うと約束）。
# ほかの参加者の管理アカウントへの権限は大会の間は外す（docs/sso-runbook.md「外せない人・ほかの道」）。その証拠を残す。
#
#   ops/audit-cross-access.sh [--from <時刻>] [--to <時刻>] [--region <リージョン>]… [--members <名簿>] [--allow-role <役割名の形>]…
#     --from / --to   既定 2026-12-13T18:00+09:00 〜 2026-12-18T18:00+09:00（形 YYYY-MM-DDTHH:MM[:SS] と Z か ±HH:MM）
#                     紐づけ（12/13 夜。この時から参加者の入り口が使える）の前から、採点の確定（12/18。採点は 4:00〔仮〕・その後に紐づけを外す）の後まで。
#                     参加者が入れるのは 12/14 9:00 からではない（紐づけた時から）・12/18 0:00 の拒否の後も外せない人の道は残る（GPT ⑮）。
#                     採点や外しが遅れたら --to で延ばす（docs/sso-runbook.md「大会の後の確かめ」）
#     --region        既定 ap-northeast-1 と us-east-1（IAM・STS のグローバルエンドポイント・コンソールのサインインは us-east-1 の
#                     Event history に入る。STS の地域のエンドポイントへの引き受けはそのリージョンに入る。両方を読み、同じ出来事は1つに数える）
#     --members       名簿（「ユーザー名 team1〜6」を1行ずつ。リポジトリに置かない＝ops/.out など）。あれば、参加者の役割で入った人が
#                     そのアカウントのチームの人かを名簿で確かめる。無ければ「同じ人が2つ以上のチームのアカウントに参加者として入った」で判定
#     --allow-role    許す役割を足す（* が使える。運営がほかの役割でチームのアカウントに入る場合など）
#
# 読むアカウント：ops/envs.conf の team1〜6 と運営アカウント（ops・master の行）。各アカウントは表のプロファイルで読む（ops/lib/envmap.sh の aws_in）。
# 読む前に、入っているアカウントが表の値か（運営の外は名前も）を確かめる（envmap_check）。
# 出すもの（アカウントごと）：
#   ① OrganizationAccountAccessRole への引き受け（AssumeRole）：時刻・呼んだ人・会社の管理アカウント（541867563184）からか・接続元の IP。1件でも見つかったもの
#   ② 許していない入り口：出来事の主体ごとに件数・最初と最後の時刻・IP。許すのは次だけ
#      - AWSReservedSSO_tp-participant_*（参加者）…チームのアカウントで、そのチームの人だけ。運営アカウント・ほかのチームのアカウントでは見つかったもの
#      - AWSReservedSSO_AdministratorAccess_*（運営＝TechContest-Admins）…ただし ops/sso-exceptions.conf の人（外せない人）・名簿の参加者が使えば見つかったもの
#      - tp-<環境>-ops-watch*（見張り）・tp-<環境>-ecs-execution / -ecs-task（アプリ）・participant-<環境>-deploy / -execution（参加者のコードの反映）…そのアカウントの環境のものだけ
#      - github-terraform-plan / github-terraform-apply（運営の CI。infra/bootstrap）…運営アカウントだけ
#      - AWS のサービス・サービスにつながった役割（AWSServiceRoleFor*）
#      大会のほかのアカウントからの呼び出し（AWSAccount。運営アカウントのアプリの置き場の読み出しなど）は「注意」（数えない・目で確かめる）
# 結果：表を出し、機械で読める JSON を ops/.out/audit/<時刻>.json に置く（取ってきたページそのものも <時刻>-raw/ に残す＝証拠）。
# 終わりの値：0＝見つからない（全アカウントを読めた）・1＝見つかった・2＝使い方の誤り・3＝読めないアカウントがある（見つかったものがあっても 3。
# 読めないところがあるのに「問題なし」とは言わない）
#
# 分かっている限界（この道具で見えないもの）：
#   - Event history は管理イベントだけ。S3 のオブジェクトの読み書き・DynamoDB の項目・Lambda の呼び出しなどのデータイベントは入らない
#     （例：他チームの S3 のファイルを読んだかはここでは分からない。証跡〔trail〕でデータイベントを取っていない）
#   - 会社の管理アカウント（541867563184）そのものの中の操作は見えない（そのアカウントを読めない）。見えるのは大会のアカウント側に残る出来事だけ
#   - 読むのは上のリージョンだけ（組織の SCP で東京と us-east-1 のほかは使えない前提）
#   - Event history は 90 日で消える。大会の後、早めに流す
#   - アプリのログイン（Cognito の利用者）・お客様の画面・GitHub は AWS の管理イベントではないので対象外
#
# 読むだけの柵：aws は ro_aws を通してだけ呼び、sts get-caller-identity・account get-account-information・cloudtrail lookup-events の
# ほかは呼ぶ前に止める。AWS_CLI（既定 aws）を差し替えると偽物の AWS で試せる（ops/test/audit-cross-access-test.sh）。
# 出し先は TP_AUDIT_OUT_DIR（既定 ops/.out/audit）。ページの上限は TP_AUDIT_MAX_PAGES（1アカウント・1リージョンあたり。既定 20000。超えたら読めない扱い）
set -uo pipefail

MGMT_ACCOUNT=541867563184
DEF_FROM=2026-12-13T18:00+09:00
DEF_TO=2026-12-18T18:00+09:00
READ_ONLY_CALLS="sts:get-caller-identity account:get-account-information cloudtrail:lookup-events"

usage() {
  cat <<'EOF'
使い方: ops/audit-cross-access.sh [--from <時刻>] [--to <時刻>] [--region <リージョン>]… [--members <名簿>] [--allow-role <形>]…
  既定の期間 2026-12-13T18:00+09:00 〜 2026-12-18T18:00+09:00（紐づけの前〜採点の確定の後）・リージョン ap-northeast-1 us-east-1。読むだけ
  終わりの値 0＝見つからない・1＝見つかった・2＝使い方の誤り・3＝読めないアカウントがある
EOF
}

# 読むだけの柵（aws_in も $AWS＝この関数を通る）
ro_aws() {
  case " $READ_ONLY_CALLS " in
    *" ${1:-}:${2:-} "*) "$AWS_REAL" "$@" ;;
    *) echo "止めました: 読むだけの道具が「${1:-} ${2:-}」を呼ぼうとした" >&2; return 97 ;;
  esac
}

to_utc() {
  [[ "$1" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}(:[0-9]{2})?(Z|[+-][0-9]{2}:[0-9]{2})$ ]] || return 1
  date -u -d "$1" +%Y-%m-%dT%H:%M:%SZ 2>/dev/null
}

# 1つのアカウントを読む（裏で並べて流す）。結果は $W/status-<アカウント> に「ok」か「ng 理由」
fetch_account() {
  local name=$1 acct=$2 why r n tok prev f
  local st=$W/status-$acct
  if ! why=$(envmap_check "$name"); then echo "ng $why" > "$st"; return; fi
  for r in "${REGIONS[@]}"; do
    n=0; tok=""
    while :; do
      n=$((n + 1))
      [ "$n" -le "$MAXP" ] || { echo "ng $r のページが $MAXP を超えた（途中で止めた。TP_AUDIT_MAX_PAGES）" > "$st"; return; }
      f=$RAW/$acct-$r-$(printf %05d "$n").json
      local -a args=(cloudtrail lookup-events --region "$r" --start-time "$FROM" --end-time "$TO" --max-results 50 --no-paginate --output json)
      [ -n "$tok" ] && args+=(--next-token "$tok")
      if ! aws_in "$name" "${args[@]}" > "$f" 2> "$f.err"; then
        echo "ng $r の $n ページ目を読めない: $(head -c 300 "$f.err" | tr -d '\r' | tr '\n' ' ')" > "$st"; return
      fi
      rm -f "$f.err"
      grep -q '"Events"' "$f" || { echo "ng $r の $n ページ目の形が想定と違う（Events が無い）" > "$st"; return; }
      prev=$tok
      # 続きの印は1段目の "NextToken"（AWS CLI の JSON は4字下げ。出来事の中身は文字列に入っているので1段目には出ない）
      tok=$(tr -d '\r' < "$f" | sed -n 's/^    "NextToken": "\(.*\)",\{0,1\}$/\1/p' | head -1)
      [ -z "$tok" ] && break
      [ "$tok" != "$prev" ] || { echo "ng $r の $n ページ目の続きの印が前と同じ（読み終われない）" > "$st"; return; }
    done
  done
  echo ok > "$st"
}

main() {
  export MSYS_NO_PATHCONV=1 AWS_PAGER=""
  export AWS_RETRY_MODE=${AWS_RETRY_MODE:-standard} AWS_MAX_ATTEMPTS=${AWS_MAX_ATTEMPTS:-10}   # lookup-events は1秒に2回まで。混んだら CLI が待って取り直す
  AWS_REAL=${AWS_CLI:-aws}; AWS=ro_aws
  ROOT=$(cd "$(dirname "$0")/.." && pwd)
  MAXP=${TP_AUDIT_MAX_PAGES:-20000}
  [[ "$MAXP" =~ ^[1-9][0-9]*$ ]] || { echo "TP_AUDIT_MAX_PAGES は数字"; return 2; }
  local from=$DEF_FROM to=$DEF_TO members="" a
  REGIONS=(); local -a allow=()
  while [ $# -gt 0 ]; do
    case "$1" in
      --from) from=${2:-}; shift 2 || { usage; return 2; } ;;
      --to) to=${2:-}; shift 2 || { usage; return 2; } ;;
      --region) [[ "${2:-}" =~ ^[a-z]{2}-[a-z]+-[0-9]$ ]] || { echo "リージョンの形が違う: ${2:-}"; return 2; }; REGIONS+=("$2"); shift 2 ;;
      --members) members=${2:-}; [ -f "$members" ] || { echo "名簿が無い: ${members:-（空）}"; return 2; }; shift 2 ;;
      --allow-role) [[ "${2:-}" =~ ^[A-Za-z0-9+=,.@_*-]+$ ]] || { echo "役割名の形が違う: ${2:-}"; return 2; }; allow+=("$2"); shift 2 ;;
      -h|--help) usage; return 2 ;;
      *) echo "知らない引数: $1"; usage; return 2 ;;
    esac
  done
  [ "${#REGIONS[@]}" -gt 0 ] || REGIONS=(ap-northeast-1 us-east-1)
  FROM=$(to_utc "$from") || { echo "--from の形が違う: $from（例 2026-12-14T09:00+09:00）"; return 2; }
  TO=$(to_utc "$to") || { echo "--to の形が違う: $to（例 2026-12-18T03:00+09:00）"; return 2; }
  [[ "$FROM" < "$TO" ]] || { echo "--from（$FROM）が --to（$TO）より後か同じ"; return 2; }
  command -v node >/dev/null || { echo "node が無い（集計に使う）"; return 2; }

  # shellcheck source=lib/envmap.sh
  . "$ROOT/ops/lib/envmap.sh"; envmap_load || return 2

  # 読むアカウント（team1〜6 と運営アカウント。同じアカウントは1回）と、それを読むときの環境の名前
  local -a ACCTS=(); declare -gA ACCT_NAME=()
  local n acct
  for n in ops team1 team2 team3 team4 team5 team6; do
    acct=$(envmap_get "$n" account) || return 2
    [ -n "${ACCT_NAME[$acct]+x}" ] && continue
    ACCT_NAME[$acct]=$n; ACCTS+=("$acct")
  done

  local ts base i=1 out_dir
  base=$(date +%Y%m%d-%H%M%S); ts=$base
  out_dir=${TP_AUDIT_OUT_DIR:-$ROOT/ops/.out/audit}
  mkdir -p "$out_dir" || { echo "出し先を作れない: $out_dir"; return 2; }
  # 取ってきたページの置き場は毎回新しく作る（同じ秒に2回流すと前の回のページが残った置き場を使い回し、前の回の出来事まで数えていた。12/11 CI）
  until mkdir "$out_dir/$ts-raw" 2>/dev/null; do
    i=$((i + 1)); [ "$i" -le 99 ] || { echo "出し先を作れない: $out_dir/$base-raw（同じ名前が既にあるか書けない）"; return 2; }
    ts=$base-$i
  done
  RAW=$out_dir/$ts-raw; W=$RAW/.status
  mkdir "$W" || { echo "出し先を作れない: $W"; return 2; }
  local json=$out_dir/$ts.json

  echo "期間 $FROM 〜 $TO（UTC）・リージョン ${REGIONS[*]}・アカウント ${#ACCTS[@]} 個を読む（読むだけ。数が多いと数十分かかる）"
  for acct in "${ACCTS[@]}"; do fetch_account "${ACCT_NAME[$acct]}" "$acct" & done
  wait
  for acct in "${ACCTS[@]}"; do
    [ -f "$W/status-$acct" ] || echo "ng 読む処理が結果を残さずに終わった" > "$W/status-$acct"
    echo "  ${ACCT_NAME[$acct]}（$acct）: $(cat "$W/status-$acct")"
  done

  {
    echo "##PARAM from $FROM"; echo "##PARAM to $TO"; echo "##PARAM mgmt $MGMT_ACCOUNT"
    echo "##PARAM ops $(envmap_get ops account)"; echo "##PARAM regions ${REGIONS[*]}"
    for n in $ENVMAP_NAMES; do echo "##ENV $n $(envmap_get "$n" account)"; done
    grep -vE '^[[:space:]]*(#|$)' "${TP_SSO_EXCEPTIONS:-$ROOT/ops/sso-exceptions.conf}" 2>/dev/null | tr -d '\r' | awk '{ print "##EXCEPT " $1 }'
    [ -n "$members" ] && tr -d '\r' < "$members" | sed 's/#.*//' | awk 'NF >= 2 { print "##MEMBER " $1 " " $2 }'
    for a in "${allow[@]}"; do echo "##ALLOW $a"; done
    for acct in "${ACCTS[@]}"; do
      if [ "$(cat "$W/status-$acct")" = ok ]; then
        echo "##ACCOUNT $acct ok"
        local f base
        for f in "$RAW/$acct"-*.json; do
          [ -f "$f" ] || continue
          base=${f##*/}; base=${base%.json}
          echo "##PAGE $acct $(echo "$base" | sed -E 's/^[0-9]{12}-(.*)-([0-9]+)$/\1 \2/')"
          tr -d '\r' < "$f" | grep -v '^##'; echo
        done
      else
        echo "##ACCOUNT $acct ng"
        echo "##ERR $acct $(sed 's/^ng //' "$W/status-$acct" | tr '\n' ' ')"
      fi
    done
  } | (cd "$ROOT" && node ops/lib/audit-cross-access.cjs analyze) > "$json" \
    || { echo "NG 集計できない（取ってきたページは $RAW に残した）"; return 3; }

  local rc
  (cd "$ROOT" && node ops/lib/audit-cross-access.cjs table) < "$json"; rc=$?
  case "$rc" in 0|1|3) ;; *) echo "NG 表を作れない"; rc=3 ;; esac
  echo "記録: $json（取ってきたページ: $RAW）"
  return "$rc"
}

main "$@"
