#!/usr/bin/env bash
# 採点の証拠を AWS から読むだけの道具（ops/score-all.sh・ops/contest-status.sh が呼ぶ。運営専用）。何も書かない・変えない。
#   ops/score/evidence.sh sale-verdict <環境>   運営の S3 の <環境>/sale-verdicts.json（タイムセールの判定。見張りが置く）をそのまま出す
#   ops/score/evidence.sh pii <環境>            運営の S3 の <環境>/pii/*.json（ログの量・個人情報の数。見張りが1時間に1つ置く＝ops/watch/src/p3.ts・docs/watch.md 12.）を1回の aws でまとめて写し、JSON の配列で出す
#   ops/score/evidence.sh waste <環境> [<固定IPの番号> <ディスクの番号> <写しの番号>]
#                                               費用のむだ（仕掛け waste）の残り：1行目＝「固定IP ディスク 写し」の数（名前 tp-<環境>-spare・-data・-data-backup の札で数える）。
#                                               番号（見張りの waste.json の ids。種類ごとにカンマ区切り・無ければ「-」）を渡すと2行目に「ids 固定IP ディスク 写し」＝その番号で今もある数（GPT 3回目①：札を外しただけを見分ける）
#   ops/score/evidence.sh waste-times <環境>    運営の S3 の <環境>/waste.json（見張りが5分ごとに見た waste の3つの資源の見つけた・消えた時刻。ops/watch/src/waste.ts・docs/watch.md 15.）をそのまま出す
#   ops/score/evidence.sh alarms <環境>         CloudWatch の警報の数（仕掛け no_watch の後に参加者が作り直したか）
#   ops/score/evidence.sh dlq <環境>            キューの退避先（tp-<環境>-events-dlq）に残っている数（診断だけ。判定には使わない＝X10）
#   ops/score/evidence.sh queue <環境>          「処理のキュー DLQ」の2つの数を1行で：処理のキュー（tp-<環境>-events）と退避先（tp-<環境>-events-dlq）にまだあるメッセージの数
#                                               （どちらも見える＋処理中＋遅延の合計。SQS の近似値）。採点の道具が「集計の未処理の数が 0 でないまま変わらない」ときに、
#                                               間を空けて何回か読み、worker が止まっているか（キュー>0）・残りが DLQ で説明できるか（未処理 ≦ DLQ）を分ける（GPT ⑯・GPT 3回目②）
#   ops/score/evidence.sh running <環境>        今動いている版（1行ずつ「サービス タスク定義 イメージ」。ops/lib/running.sh）
#   ops/score/evidence.sh watch-age <環境>      見張りの記録（S3 の <環境>/state.json）が何分前か（無ければ「-」）
#   ops/score/evidence.sh watch-writes <環境>   見張りが DB に書く設定か（見張りのタスク定義の WATCH_WRITES。1/0。見張りが無ければ「-」）
#   ops/score/evidence.sh login <環境>          運営アカウントとその環境のアカウントに今入れるか（sts だけ。採点の道具が AWS を読む段の前に確かめる）
#   ops/score/evidence.sh watch-snapshot <環境…> 見張りが運営の S3 に置いた最新の記録だけを読む（ops/contest-status.sh の既定の速い表示。GPT ⑭-4）。
#                                               環境ごとに3つ（state.json・delivery.json・freeze-logins/）を並べて読み、1行ずつタブ区切りで出す：
#                                               環境 記録（ok|none|err） 何分前 最後の記録（日本時間） 今の症状 届け物 凍結 NG の理由（・区切り。無ければ -）
#                                               運営アカウントの確かめ（sts）は全部で1回。チームのアカウントには入らない
# 終了コード: 0＝読めた 3＝記録が無い 1＝読めない（ログイン切れ・権限・通信） 2＝使い方の誤り
# AWS_CLI（既定 aws）を差し替えると偽物の AWS で試せる
set -uo pipefail

main() {
  export MSYS_NO_PATHCONV=1 AWS_PAGER=""
  AWS=${AWS_CLI:-aws}
  local ROOT; ROOT=$(cd "$(dirname "$0")/../.." && pwd)
  # shellcheck source=../lib/envmap.sh
  . "$ROOT/ops/lib/envmap.sh"; envmap_load || return 2
  # shellcheck source=../lib/running.sh
  . "$ROOT/ops/lib/running.sh"
  local what=${1:-} e=${2:-}
  [ "$what" = watch-snapshot ] && { shift; watch_snapshot "$ROOT" "$@"; return; }
  case "$e" in master|team[1-6]) ;; *) echo "使い方: ops/score/evidence.sh <sale-verdict|pii|waste|waste-times|alarms|dlq|queue|running|watch-age|watch-writes> <環境>" >&2; return 2 ;; esac
  local bucket="travel-pulse-watch-$(envmap_get ops account)" out err
  case "$what" in
    sale-verdict)
      envmap_check ops >/dev/null || { echo "運営アカウントに入れない" >&2; return 1; }
      if ! out=$(aws_in ops s3 cp "s3://$bucket/$e/sale-verdicts.json" - 2>&1); then
        grep -qE '404|NoSuchKey|Not Found|does not exist' <<<"$out" && return 3
        echo "読めない: $(tr -d '\r\n' <<<"$out" | cut -c1-160)" >&2; return 1
      fi
      printf '%s\n' "$out" ;;
    pii)
      envmap_check ops >/dev/null || { echo "運営アカウントに入れない" >&2; return 1; }
      # 前置きの下を1回の aws でまとめて作業用フォルダに写し、手元で並べる（12/11 予行：1時間に1つ＝1チーム約90個を
      # 1つずつ aws で読むと、重い PC では aws 1回の起動に 24〜65 秒かかって必ず時間切れになった）。
      # 中身・順（キーの名前の順＝S3 の一覧と同じ）は前と同じ。時間の範囲（CONTEST_TIME.p3）は今までどおり採点の道具（score-lib の piiCells）が絞る
      local T f files first=1
      T=$(mktemp -d) || { echo "作業用のフォルダを作れない" >&2; return 1; }
      if ! out=$(aws_in ops s3 cp "s3://$bucket/$e/pii/" "$(winpath "$T")" --recursive --exclude '*' --include '*.json' --only-show-errors 2>&1); then
        rm -rf "$T"; echo "読めない: $(tr -d '\r\n' <<<"$out" | cut -c1-160)" >&2; return 1
      fi
      files=$(cd "$T" && find . -type f -name '*.json' | sed 's#^\./##' | LC_ALL=C sort)
      [ -n "$files" ] || { rm -rf "$T"; return 3; }
      printf '['
      while IFS= read -r f; do
        out=$(cat "$T/$f") || { rm -rf "$T"; echo "読めない: $e/pii/$f" >&2; return 1; }
        [ "$first" = 1 ] || printf ','; first=0; printf '%s' "$out"
      done <<<"$files"
      printf ']\n'
      rm -rf "$T" ;;
    waste)
      envmap_check "$e" >/dev/null || { echo "$e のアカウントに入れない" >&2; return 1; }
      local eip vol snap
      eip=$(aws_in "$e" ec2 describe-addresses --filters "Name=tag:Name,Values=tp-$e-spare" --query 'length(Addresses)' --output text 2>/dev/null) || { echo "固定 IP を読めない" >&2; return 1; }
      vol=$(aws_in "$e" ec2 describe-volumes --filters "Name=tag:Name,Values=tp-$e-data" --query 'length(Volumes)' --output text 2>/dev/null) || { echo "ディスクを読めない" >&2; return 1; }
      snap=$(aws_in "$e" ec2 describe-snapshots --owner-ids self --filters "Name=tag:Name,Values=tp-$e-data-backup" --query 'length(Snapshots)' --output text 2>/dev/null) || { echo "写しを読めない" >&2; return 1; }
      eip=${eip//$'\r'/}; vol=${vol//$'\r'/}; snap=${snap//$'\r'/}
      [[ "$eip$vol$snap" =~ ^[0-9]+$ ]] || { echo "数が読めない（$eip $vol $snap）" >&2; return 1; }
      echo "$eip $vol $snap"
      [ $# -ge 5 ] || return 0
      # 見張りが覚えた番号でも数える（番号の条件はフィルタで渡す＝無い番号でも失敗しない。見張りの aws-waste.ts と同じ）
      local ie=$3 iv=$4 is=$5 ne=0 nv=0 ns=0
      for x in "$ie" "$iv" "$is"; do [[ "$x" = - || "$x" =~ ^(eipalloc|vol|snap)-[0-9a-f]+(,(eipalloc|vol|snap)-[0-9a-f]+)*$ ]] || { echo "番号の形が違う（$x）" >&2; return 2; }; done
      if [ "$ie" != - ]; then ne=$(aws_in "$e" ec2 describe-addresses --filters "Name=allocation-id,Values=$ie" --query 'length(Addresses)' --output text 2>/dev/null) || { echo "固定 IP を番号で読めない" >&2; return 1; }; fi
      if [ "$iv" != - ]; then nv=$(aws_in "$e" ec2 describe-volumes --filters "Name=volume-id,Values=$iv" --query 'length(Volumes)' --output text 2>/dev/null) || { echo "ディスクを番号で読めない" >&2; return 1; }; fi
      if [ "$is" != - ]; then ns=$(aws_in "$e" ec2 describe-snapshots --owner-ids self --filters "Name=snapshot-id,Values=$is" --query 'length(Snapshots)' --output text 2>/dev/null) || { echo "写しを番号で読めない" >&2; return 1; }; fi
      ne=${ne//$'\r'/}; nv=${nv//$'\r'/}; ns=${ns//$'\r'/}
      [[ "$ne" =~ ^[0-9]+$ && "$nv" =~ ^[0-9]+$ && "$ns" =~ ^[0-9]+$ ]] || { echo "番号の数が読めない（$ne $nv $ns）" >&2; return 1; }
      echo "ids $ne $nv $ns" ;;
    waste-times)
      envmap_check ops >/dev/null || { echo "運営アカウントに入れない" >&2; return 1; }
      if ! out=$(aws_in ops s3 cp "s3://$bucket/$e/waste.json" - 2>&1); then
        grep -qE '404|NoSuchKey|Not Found|does not exist' <<<"$out" && return 3
        echo "読めない: $(tr -d '\r\n' <<<"$out" | cut -c1-160)" >&2; return 1
      fi
      printf '%s\n' "$out" ;;
    alarms)
      envmap_check "$e" >/dev/null || { echo "$e のアカウントに入れない" >&2; return 1; }
      out=$(aws_in "$e" cloudwatch describe-alarms --query 'length(MetricAlarms)' --output text 2>/dev/null) || { echo "警報を読めない" >&2; return 1; }
      out=${out//$'\r'/}; [[ "$out" =~ ^[0-9]+$ ]] || { echo "数が読めない（$out）" >&2; return 1; }
      echo "$out" ;;
    dlq)
      envmap_check "$e" >/dev/null || { echo "$e のアカウントに入れない" >&2; return 1; }
      local url
      url=$(aws_in "$e" sqs get-queue-url --queue-name "tp-$e-events-dlq" --query QueueUrl --output text 2>/dev/null) || { echo "退避先のキューが無いか読めない" >&2; return 1; }
      out=$(aws_in "$e" sqs get-queue-attributes --queue-url "${url//$'\r'/}" --attribute-names ApproximateNumberOfMessages --query 'Attributes.ApproximateNumberOfMessages' --output text 2>/dev/null) || { echo "退避先の数を読めない" >&2; return 1; }
      out=${out//$'\r'/}; [[ "$out" =~ ^[0-9]+$ ]] || { echo "数が読めない（$out）" >&2; return 1; }
      echo "$out" ;;
    queue)
      envmap_check "$e" >/dev/null || { echo "$e のアカウントに入れない" >&2; return 1; }
      local qurl a b c
      qurl=$(aws_in "$e" sqs get-queue-url --queue-name "tp-$e-events" --query QueueUrl --output text 2>/dev/null) || { echo "処理のキューが無いか読めない" >&2; return 1; }
      out=$(aws_in "$e" sqs get-queue-attributes --queue-url "${qurl//$'\r'/}" --attribute-names ApproximateNumberOfMessages ApproximateNumberOfMessagesNotVisible ApproximateNumberOfMessagesDelayed \
        --query 'Attributes.[ApproximateNumberOfMessages,ApproximateNumberOfMessagesNotVisible,ApproximateNumberOfMessagesDelayed]' --output text 2>/dev/null) || { echo "処理のキューの数を読めない" >&2; return 1; }
      read -r a b c <<<"${out//$'\r'/}"
      [[ "$a" =~ ^[0-9]+$ && "$b" =~ ^[0-9]+$ && "$c" =~ ^[0-9]+$ ]] || { echo "数が読めない（$out）" >&2; return 1; }
      local q=$((a + b + c)) durl
      durl=$(aws_in "$e" sqs get-queue-url --queue-name "tp-$e-events-dlq" --query QueueUrl --output text 2>/dev/null) || { echo "退避先のキューが無いか読めない" >&2; return 1; }
      out=$(aws_in "$e" sqs get-queue-attributes --queue-url "${durl//$'\r'/}" --attribute-names ApproximateNumberOfMessages ApproximateNumberOfMessagesNotVisible ApproximateNumberOfMessagesDelayed \
        --query 'Attributes.[ApproximateNumberOfMessages,ApproximateNumberOfMessagesNotVisible,ApproximateNumberOfMessagesDelayed]' --output text 2>/dev/null) || { echo "退避先の数を読めない" >&2; return 1; }
      read -r a b c <<<"${out//$'\r'/}"
      [[ "$a" =~ ^[0-9]+$ && "$b" =~ ^[0-9]+$ && "$c" =~ ^[0-9]+$ ]] || { echo "退避先の数が読めない（$out）" >&2; return 1; }
      echo "$q $((a + b + c))" ;;
    running)
      envmap_check "$e" >/dev/null || { echo "$e のアカウントに入れない" >&2; return 1; }
      running_state "$e" || { echo "今の版を読めない" >&2; return 1; } ;;
    watch-age)
      envmap_check ops >/dev/null || { echo "運営アカウントに入れない" >&2; return 1; }
      if ! out=$(aws_in ops s3api head-object --bucket "$bucket" --key "$e/state.json" --query LastModified --output text 2>&1); then
        grep -qE 'Not Found|404|NoSuchKey' <<<"$out" && { echo -; return 3; }
        echo "読めない: $(tr -d '\r\n' <<<"$out" | cut -c1-160)" >&2; return 1
      fi
      node -e 'const t = Date.parse(process.argv[1]); if (!Number.isFinite(t)) process.exit(1); console.log(Math.floor((Date.now() - t) / 60000));' "$(tr -d '\r\n' <<<"$out")" || { echo "時刻が読めない" >&2; return 1; } ;;
    watch-writes)
      envmap_check "$e" >/dev/null || { echo "$e のアカウントに入れない" >&2; return 1; }
      # 環境変数のうち WATCH_WRITES だけを読む（ほかの値は読まない・出さない）
      if ! out=$(aws_in "$e" ecs describe-task-definition --task-definition "tp-$e-ops-watch" --query "taskDefinition.containerDefinitions[0].environment[?name=='WATCH_WRITES'].value | [0]" --output text 2>&1); then
        grep -qE 'Unable to describe task definition|does not exist|ClientException' <<<"$out" && { echo -; return 3; }
        echo "読めない" >&2; return 1
      fi
      out=${out//$'\r'/}; case "$out" in 1|0) echo "$out" ;; *) echo "読めない（$out）" >&2; return 1 ;; esac ;;
    login)
      envmap_check ops >&2 || return 1
      envmap_check "$e" >&2 || return 1
      return 0 ;;
    *) echo "使い方: ops/score/evidence.sh <sale-verdict|pii|waste|waste-times|alarms|dlq|queue|running|watch-age|watch-writes|login> <環境> | watch-snapshot <環境…>" >&2; return 2 ;;
  esac
}

# Windows の aws.exe・node に渡す手元のパス（MSYS_NO_PATHCONV=1 なので自分で直す。Linux では cygpath が無い＝そのまま）
winpath() { if command -v cygpath >/dev/null 2>&1; then cygpath -w "$1"; else printf '%s\n' "$1"; fi; }

watch_snapshot() {
  local ROOT=$1; shift
  [ $# -gt 0 ] || { echo "使い方: ops/score/evidence.sh watch-snapshot <環境…>" >&2; return 2; }
  local e
  for e in "$@"; do case "$e" in master|team[1-6]) ;; *) echo "知らない環境: $e" >&2; return 2 ;; esac; done
  envmap_check ops >&2 || return 1
  local bucket="travel-pulse-watch-$(envmap_get ops account)" T
  T=$(mktemp -d) || return 1
  # 環境ごとに3つを並べて読む（1回 3〜4 秒の aws を順に呼ばない）。結果は $T/<環境>.* に置き、最後に node でまとめる
  for e in "$@"; do
    mkdir -p "$T/$e-freeze"
    ( aws_in ops s3api get-object --bucket "$bucket" --key "$e/state.json" "$(winpath "$T/$e.state")" >"$T/$e.meta" 2>"$T/$e.meta.err"; echo $? >"$T/$e.meta.rc" ) &
    ( aws_in ops s3 cp "s3://$bucket/$e/delivery.json" - >"$T/$e.delivery" 2>"$T/$e.delivery.err"; echo $? >"$T/$e.delivery.rc" ) &
    ( aws_in ops s3 cp "s3://$bucket/$e/freeze-logins/" "$(winpath "$T/$e-freeze")" --recursive --only-show-errors >/dev/null 2>"$T/$e.freeze.err"; echo $? >"$T/$e.freeze.rc" ) &
  done
  wait
  node "$(winpath "$ROOT/ops/score/watch-snapshot.cjs")" "$(winpath "$T")" "$@"
  local rc=$?
  rm -rf "$T"
  return $rc
}
main "$@"; exit $?
