#!/usr/bin/env bash
# 開始・終了の合図（Lambda tp-contest-signals。docs/contest-signals.md）を運営が手で呼ぶ入口。運営アカウント（481116707014）のプロファイルで流す。
#
#   ops/contest-signals.sh check start|end              確かめだけ（どこにも送らない・印も作らない）。結果をここに出す（時刻の前は参考に出るだけ）
#   ops/contest-signals.sh send start|end [--yes]       確かめて全部 OK なら一般へ合図（印があれば出さない）。--yes が無ければ check と同じ
#   ops/contest-signals.sh rehearsal start|end --tag <名前> --freeze-at <UTC …Z> [--teams team6,…] [--yes]
#                                                        予行：対象（既定 team6）・予行の許可セット tp-participant-rehearsal で確かめ、合図は運営の部屋へ（一般へは送らない）
#   ops/contest-signals.sh status                       送信印（出した・届いたか分からない・運営の部屋への報告）を見る
#   ops/contest-signals.sh reset start|end --yes        印を消す（「届いたか分からない」で、一般チャネルに出ていないと人が見て確かめたときだけ）
#   ops/contest-signals.sh roster set <名簿> [--yes]    名簿（「ユーザー名 teamN」を1行ずつ。リポジトリの外のファイル）を SSM（SecureString）に置く。開始の確かめが使う
#   ops/contest-signals.sh roster show                  置いた名簿のチームごとの人を見る
#
# 本番の送信は時刻より前に Lambda が断る（開始は 12/14 09:00 JST から・終了は 12/18 00:12 JST〔ログインのトークンの持ち時間10分＋2分〕から）。
# プロファイルは TP_SIGNALS_PROFILE（省くと今の AWS_PROFILE）。AWS_CLI（既定 aws）を差し替えると偽物で試せる（ops/test/contest-signals-cli-test.sh）。
# webhook の URL はこの道具は扱わない（Lambda が SSM から読む）。
set -uo pipefail
export PYTHONUTF8=1   # Windows の aws が日本語を Shift-JIS で出すのを UTF-8 に（ops/lib/envmap.sh・12/13 朝）

FN=tp-contest-signals
OPS_ACCOUNT=481116707014
PREFIX=/travel-pulse/ops/contest-signals
ROSTER=/travel-pulse/ops/contest-roster # infra/shared/contest-signals.tf の cs_roster_param と同じ（試験が突き合わせる）
TEAM_SIZE=2                             # 同じく cs_team_size
AWS=${AWS_CLI:-aws}
REGION=ap-northeast-1

usage() { sed -n '2,12p' "$0" | sed 's/^# \{0,1\}//'; exit 2; }

# 送信印（JSON）を人の言葉にする（Lambda が書く形：state・at・general・opsReport）
describe_marker() {
  local v=$1 f st at gen rep
  f() { echo "$v" | grep -oE "\"$1\":\"[^\"]*\"" | head -1 | cut -d'"' -f4; }
  st=$(f state); at=$(f at); gen=$(f general); rep=$(f opsReport)
  case "$st" in
    sent) echo "  → 一般へ出した（${at:-時刻不明}・一般の応答 ${gen:-不明}）。運営の部屋への「出した」の報告: ${rep:-不明}（failed・pending でも一般には出ている）" ;;
    in-doubt) echo "  → 届いたか分からない（${gen:-理由不明}・${at:-}）。一般チャネルを見て、出ていなければ reset → send（docs/contest-signals.md 3.）" ;;
    sending) echo "  → 送っている途中で止まった（${at:-}）＝届いたか分からない。一般チャネルを見る" ;;
    *) echo "  → 印の形が読めない。一般チャネルを見る" ;;
  esac
}

# 名簿の形を確かめて、注釈・空行を除いた中身を出す（形は Lambda の parseRoster と同じ）
roster_body() {
  local ROOT; ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd) || return 1
  . "$ROOT/ops/lib/contest-teams.sh" && contest_teams_load || return 1
  tr -d '\r' < "$1" | awk -v size="$TEAM_SIZE" -v groups="$PARTICIPANT_TEAMS" '
    BEGIN { n = split(groups, teams, " "); for (i = 1; i <= n; i++) allowed[teams[i]] = 1 }
    { sub(/#.*/, ""); if (NF == 0) next
      if (NF != 2 || $1 !~ /^[A-Za-z0-9._+@-]+$/ || length($1) > 128 || $2 !~ /^team[1-6]$/) { print "NG 名簿の " NR " 行目の形が違う（「ユーザー名 teamN」）" > "/dev/stderr"; bad = 1; next }
      if (!($2 in allowed)) { print "NG 名簿の " NR " 行目は参加対象外" > "/dev/stderr"; bad = 1; next }
      k = tolower($1); if (k in seen) { print "NG 名簿の " NR " 行目：同じユーザー名が2回" > "/dev/stderr"; bad = 1; next }
      seen[k] = 1; cnt[$2]++; print $1 " " $2 }
    END { for (i = 1; i <= n; i++) { t = teams[i]; if (cnt[t] + 0 != size) { print "NG " t " が " cnt[t] + 0 "人（決めた人数は " size "人）" > "/dev/stderr"; bad = 1 } }
          exit bad }'
}
die() { echo "NG $*"; exit 1; }

a() {
  local p=()
  [ -n "${TP_SIGNALS_PROFILE:-}" ] && p=(--profile "$TP_SIGNALS_PROFILE")
  "$AWS" "${p[@]}" --region "$REGION" "$@"
}

check_account() {
  local acct
  acct=$(a sts get-caller-identity --query Account --output text 2>/dev/null | tr -d '\r') || die "AWS にログインしていない（aws sso login）"
  [ "$acct" = "$OPS_ACCOUNT" ] || die "運営アカウント（$OPS_ACCOUNT）ではない: ${acct:-空}。プロファイルを確かめる（TP_SIGNALS_PROFILE）"
}

kind_of() { case "${1:-}" in start|end) echo "$1" ;; *) usage ;; esac; }

invoke() {
  local payload=$1 out res
  out=$(mktemp); trap 'rm -f "$out"' RETURN
  echo "呼ぶ: $FN $payload"
  # Windows の aws に Git Bash の /tmp を渡すと別の場所に書く（MSYS_NO_PATHCONV=1 のとき）。Windows の形に直して渡す（12/11 本物で発覚）
  local outw=$out; command -v cygpath >/dev/null 2>&1 && outw=$(cygpath -m "$out")
  res=$(a lambda invoke --function-name "$FN" --cli-binary-format raw-in-base64-out --payload "$payload" --query FunctionError --output text "$outw" 2>&1) \
    || { echo "$res" | head -c 400; die "Lambda を呼べない"; }
  res=${res//$'\r'/}
  cat "$out"; echo
  if [ -n "$res" ] && [ "$res" != None ]; then die "Lambda が失敗（$res）。ログ /aws/lambda/$FN"; fi
  local r; r=$(grep -oE '"result":"[a-z-]+"' "$out" | head -1 | cut -d'"' -f4)
  case "$r" in
    ok|sent|already-sent) echo "OK $r" ;;
    *) die "${r:-結果が読めない}（上の ng に理由。docs/contest-signals.md）" ;;
  esac
}

cmd=${1:-}; shift || true
case "$cmd" in
  check)
    k=$(kind_of "${1:-}"); check_account
    invoke "{\"kind\":\"$k\",\"mode\":\"check\",\"source\":\"manual\"}" ;;
  send)
    k=$(kind_of "${1:-}"); shift; check_account
    if [ "${1:-}" != --yes ]; then
      echo "試し（--yes なし）：確かめだけをする。一般へ出すには send $k --yes"
      invoke "{\"kind\":\"$k\",\"mode\":\"check\",\"source\":\"manual\"}"
    else
      invoke "{\"kind\":\"$k\",\"mode\":\"prod\",\"source\":\"manual\"}"
    fi ;;
  rehearsal)
    k=$(kind_of "${1:-}"); shift
    tag="" at="" teams="team6" yes=""
    while [ $# -gt 0 ]; do
      case "$1" in
        --tag) tag=${2:-}; shift 2 ;;
        --freeze-at) at=${2:-}; shift 2 ;;
        --teams) teams=${2:-}; shift 2 ;;
        --yes) yes=1; shift ;;
        *) usage ;;
      esac
    done
    [[ "$tag" =~ ^[a-z0-9-]{1,32}$ ]] || die "--tag（英小文字・数字・-）が要る"
    [[ "$at" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$ ]] || die "--freeze-at（予行の許可セットの止まる時刻。UTC …Z）が要る"
    [[ "$teams" =~ ^team[1-6](,team[1-6])*$ ]] || die "--teams は team1〜6 をカンマ区切り"
    tj=$(echo "$teams" | sed 's/[^,][^,]*/"&"/g')
    check_account
    if [ -z "$yes" ]; then echo "試し（--yes なし）：何もしない。予行の合図（運営の部屋へ）は --yes を付ける"; exit 0; fi
    invoke "{\"kind\":\"$k\",\"mode\":\"rehearsal\",\"source\":\"manual\",\"tag\":\"$tag\",\"freezeAt\":\"$at\",\"teams\":[$tj]}" ;;
  status)
    check_account
    for k in start end; do
      v=$(a ssm get-parameter --name "$PREFIX/prod/$k" --query Parameter.Value --output text 2>&1); rc=$?
      if [ $rc -eq 0 ]; then v=${v//$'\r'/}; echo "$k: $v"; describe_marker "$v"
      elif echo "$v" | grep -q ParameterNotFound; then echo "$k: まだ出していない（印なし）。時刻を過ぎていれば send $k --yes（docs/contest-signals.md 3.）"
      else echo "$v" | head -c 300; die "印を読めない"; fi
    done ;;
  roster)
    sub=${1:-}; shift || true
    case "$sub" in
      set)
        f=${1:-}; [ -f "$f" ] || die "名簿のファイルが無い: ${f:-（空）}"
        body=$(roster_body "$f") || die "名簿を直してからもう一度"
        echo "名簿: $(echo "$body" | wc -l | tr -d ' ')人（team1〜5 は各 ${TEAM_SIZE}人）"
        check_account
        [ "${2:-}" = --yes ] || { echo "試し（--yes なし）：置かない。置くには roster set $f --yes"; exit 0; }
        # 名簿の中身をコマンドの引数に置かない（ps などのプロセスの一覧に参加者のユーザー名が見える。12/12 GPT ⑯）。
        # 本人だけが読める一時ファイルに書き、aws へは file:// で渡す（Windows の aws には cygpath で Windows の形のパス）
        rf=$(umask 077; mktemp) || die "一時ファイルを作れない"
        trap 'rm -f "$rf"' EXIT
        printf '%s\n' "$body" > "$rf"
        rfw=$rf; command -v cygpath >/dev/null 2>&1 && rfw=$(cygpath -m "$rf")
        a ssm put-parameter --name "$ROSTER" --type SecureString --overwrite --value "file://$rfw" >/dev/null || die "名簿を置けない（権限）"
        rm -f "$rf"
        echo "OK 置いた: $ROSTER（次に check start で確かめる）" ;;
      show)
        check_account
        v=$(a ssm get-parameter --name "$ROSTER" --with-decryption --query Parameter.Value --output text 2>&1) \
          || { echo "$v" | grep -q ParameterNotFound && die "名簿が無い（roster set）"; echo "$v" | head -c 300; die "名簿を読めない"; }
        echo "${v//$'\r'/}" | sort -k2,2 -k1,1 ;;
      *) usage ;;
    esac ;;
  reset)
    k=$(kind_of "${1:-}"); shift; check_account
    [ "${1:-}" = --yes ] || die "印を消すと、次の send でもう一度一般へ出る。一般チャネルに出ていないのを見て確かめてから reset $k --yes"
    a ssm delete-parameter --name "$PREFIX/prod/$k" >/dev/null || die "印を消せない（無い・権限）"
    echo "消した: $PREFIX/prod/$k" ;;
  *) usage ;;
esac
