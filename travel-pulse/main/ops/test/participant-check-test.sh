#!/usr/bin/env bash
# ops/participant-check.sh の検査：偽物の aws で、「断られた」と「権限以外で失敗した」を取り違えないこと、
# 運営アカウントの置き場・state を読めてしまえば NG になること、許可セットの役割でなければ止まること、
# 止まるべきものの相手が実在しなければ「止まった」にしないことを確かめる。本物の AWS には触らない
set -u
main() {
  local ROOT; ROOT=$(cd "$(dirname "$0")/../.." && pwd)
  T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
  . "$ROOT/ops/test/single-envs.sh"; test_confirmed > "$T/confirmed.conf"; export TP_ACCT_CONFIRMED="$T/confirmed.conf"   # 確認済みの一覧（検査用。12/7）
  cat > "$T/aws" <<'FAKE'
#!/usr/bin/env bash
T=__T__
echo "[${AWS_PROFILE:--}] $*" >> "$T/calls"
has() { [ -f "$T/flag-$1" ]; }
deny() { echo "An error occurred (AccessDeniedException) when calling the $1 operation: User is not authorized" >&2; exit 254; }
# 運営のプロファイル（AWS_PROFILE 未設定＝対応表の ops 行が「-」）は、相手が実在するかの確かめにだけ使う
ops() { [ -z "${AWS_PROFILE:-}" ]; }
case "$1 $2" in
  "sts get-caller-identity") a=$(cat "$T/acct" 2>/dev/null || echo 333333333333); r=$(cat "$T/role" 2>/dev/null || echo AWSReservedSSO_TP-Participant_0123456789abcdef)
    printf '%s\tarn:aws:sts::%s:assumed-role/%s/player@example.com\r\n' "$a" "$a" "$r" ;;
  "ecs describe-services") has noread && deny DescribeServices; printf '%s\t%s\r\n' "$(cat "$T/ecsfail" 2>/dev/null || echo 0)" "$(cat "$T/ecsn" 2>/dev/null || echo 3)" ;;
  "logs describe-log-groups"|"elbv2 describe-load-balancers"|"rds describe-db-instances") has noread && deny Read; echo ok ;;
  "ecr describe-images") ops || deny DescribeImages; case "$*" in *travel-pulse/web*) has noweb && { echo "An error occurred (ImageNotFoundException)" >&2; exit 254; } ;; esac; printf '1\r\n' ;;
  "s3api list-objects-v2") has stateopen && { echo ok; exit 0; }; has neterr && { echo "Could not connect to the endpoint URL" >&2; exit 255; }; echo "An error occurred (AccessDenied) when calling the ListObjectsV2 operation: Access Denied" >&2; exit 254 ;;
  "ecr batch-get-image") has ecropen && { echo 1; exit 0; }; case "$*" in *travel-pulse/web*) has webopen && { echo 1; exit 0; } ;; esac; deny BatchGetImage ;;
  "s3api head-object") if ops; then has noother && { echo "An error occurred (404) when calling the HeadObject operation: Not Found" >&2; exit 254; }; echo '{}'; exit 0; fi
    echo "An error occurred (403) when calling the HeadObject operation: Forbidden" >&2; exit 254 ;;
  *) echo "偽物の aws が知らない: $*" >&2; exit 99 ;;
esac
FAKE
  sed -i "s#__T__#$T#" "$T/aws"; chmod +x "$T/aws"
  . "$ROOT/ops/test/single-envs.sh"; single_envs "$ROOT/ops/envs.conf" > "$T/single.conf"   # 土台は単一アカウント案
  sed -e 's/^team2 .*/team2 333333333333 ap-northeast-1 tp-team2/' -e 's/^team3 .*/team3 444444444444 ap-northeast-1 tp-team3/' "$T/single.conf" > "$T/remote.conf"
  run() { local c=$1; shift; rm -f "$T/calls"; (unset AWS_PROFILE; TP_ENVS_CONF=$c AWS_CLI="$T/aws" bash "$ROOT/ops/participant-check.sh" "$@") > "$T/out" 2>&1; echo $?; }
  local ok=0 ng=0
  check() { if eval "$2"; then echo "OK  $1"; ok=$((ok+1)); else echo "NG  $1"; sed 's/^/      /' "$T/out" | tail -6; ng=$((ng+1)); fi; }
  fresh() { rm -f "$T"/flag-* "$T/acct" "$T/role" "$T/ecsfail" "$T/ecsn"; }
  local P=(--profile tp-team2-player --permset TP-Participant)

  fresh; rc=$(run "$T/remote.conf" team2 "${P[@]}" --other team3)
  check "見えるべきものが見え、止まるべきものが断られれば合格" '[ "$rc" = 0 ] && grep -q "結果: 想定どおり" "$T/out" && ! grep -q "^NG" "$T/out"'
  check "試す操作はすべて参加者のプロファイルで呼ぶ（運営のプロファイルは相手の実在の確かめだけ）" '! grep -v "^\[tp-team2-player\]" "$T/calls" | grep -qvE "^\[-\] (ecr describe-images|s3api head-object)"'
  check "安定版の取り出しは api と web の両方、運営アカウントの置き場を指定する" 'grep -q "^\[tp-team2-player\] ecr batch-get-image --registry-id 481116707014 --repository-name travel-pulse/api --image-ids imageTag=a182317" "$T/calls" && grep -q "^\[tp-team2-player\] ecr batch-get-image --registry-id 481116707014 --repository-name travel-pulse/web --image-ids imageTag=a182317" "$T/calls"'
  check "別チームの state は、対応表どおりの置き場（アカウントごと）を指す" 'grep -q "^\[tp-team2-player\] s3api head-object --bucket travel-pulse-tfstate-481116707014 --key teams-acct/444444444444/team3/terraform.tfstate" "$T/calls" && grep -q "^\[-\] s3api head-object --bucket travel-pulse-tfstate-481116707014 --key teams-acct/444444444444/team3/terraform.tfstate" "$T/calls"'
  check "ECS は3つのサービス（api・web・worker）を問い合わせる" 'grep -q "ecs describe-services --cluster tp-team2 --services api web worker" "$T/calls"'
  fresh; touch "$T/flag-ecropen"; rc=$(run "$T/remote.conf" team2 "${P[@]}")
  check "運営アカウントの置き場から安定版を取り出せてしまえば NG" '[ "$rc" = 1 ] && grep -q "NG  できてしまう（止めるはず）: 運営アカウントの置き場から安定版（api" "$T/out"'
  fresh; touch "$T/flag-webopen"; rc=$(run "$T/remote.conf" team2 "${P[@]}")
  check "web だけ取り出せてしまっても NG" '[ "$rc" = 1 ] && grep -q "NG  できてしまう（止めるはず）: 運営アカウントの置き場から安定版（web" "$T/out" && ! grep -q "できてしまう.*（api" "$T/out"'
  fresh; touch "$T/flag-stateopen"; rc=$(run "$T/remote.conf" team2 "${P[@]}")
  check "運営アカウントの state を読めてしまえば NG" '[ "$rc" = 1 ] && grep -q "NG  できてしまう（止めるはず）: 運営アカウントの state" "$T/out"'
  fresh; touch "$T/flag-neterr"; rc=$(run "$T/remote.conf" team2 "${P[@]}")
  check "通信の失敗を「断られた」にしない" '[ "$rc" = 1 ] && grep -q "NG  断られたか分からない" "$T/out"'
  fresh; touch "$T/flag-noread"; rc=$(run "$T/remote.conf" team2 "${P[@]}")
  check "自分のチームの資源が見えなければ NG" '[ "$rc" = 1 ] && grep -q "NG  ECS のサービスがそろって見えない" "$T/out"'
  fresh; echo 1 > "$T/ecsfail"; echo 2 > "$T/ecsn"; rc=$(run "$T/remote.conf" team2 "${P[@]}")
  check "ECS の問い合わせが通っても、サービスが欠けて failures があれば NG" '[ "$rc" = 1 ] && grep -q "NG  ECS のサービスがそろって見えない（failures・サービスの数: 1 2）" "$T/out"'
  fresh; echo 444444444444 > "$T/acct"; rc=$(run "$T/remote.conf" team2 "${P[@]}")
  check "別のアカウントに入っていれば、何も試さずに止まる" '[ "$rc" = 1 ] && grep -q "入っているアカウントが違う" "$T/out" && [ "$(wc -l < "$T/calls")" = 1 ]'
  fresh; echo AWSReservedSSO_AdministratorAccess_0123456789abcdef > "$T/role"; rc=$(run "$T/remote.conf" team2 "${P[@]}")
  check "許可セットの役割でなければ（管理者など）、何も試さずに止まる" '[ "$rc" = 1 ] && grep -q "NG  許可セット TP-Participant の役割ではない" "$T/out" && [ "$(wc -l < "$T/calls")" = 1 ]'
  fresh; echo AWSReservedSSO_TP-Participant-Admin_0123456789abcdef > "$T/role"; rc=$(run "$T/remote.conf" team2 "${P[@]}")
  check "名前が前方で一致するだけの別の許可セットも止まる" '[ "$rc" = 1 ] && grep -q "役割ではない" "$T/out"'
  fresh; echo AWSReservedSSO_TP-Participant_Admin_0123456789abcdef > "$T/role"; rc=$(run "$T/remote.conf" team2 "${P[@]}")
  check "名前の後ろに「_」で続く別の許可セット（TP-Participant_Admin）も止まる" '[ "$rc" = 1 ] && grep -q "役割ではない" "$T/out"'
  fresh; echo AWSReservedSSO_TP.Participant_0123456789abcdef > "$T/role"; rc=$(run "$T/remote.conf" team2 --profile tp-team2-player --permset TP.Participant)
  check "名前に「.」がある許可セットも、そのとおりなら合格" '[ "$rc" = 0 ]'
  fresh; echo AWSReservedSSO_TPxParticipant_0123456789abcdef > "$T/role"; rc=$(run "$T/remote.conf" team2 --profile tp-team2-player --permset TP.Participant)
  check "「.」を何でも1文字として扱わない" '[ "$rc" = 1 ] && grep -q "役割ではない" "$T/out"'
  fresh; touch "$T/flag-noweb"; rc=$(run "$T/remote.conf" team2 "${P[@]}")
  check "試す相手（安定版の web）が無ければ、断られても合格にしない" '[ "$rc" = 1 ] && grep -q "NG  試す相手が無い：運営アカウントの置き場に travel-pulse/web" "$T/out" && ! grep -q batch-get-image "$T/calls"'
  fresh; touch "$T/flag-noother"; rc=$(run "$T/remote.conf" team2 "${P[@]}" --other team3)
  check "別チームの state が無ければ、断られても合格にしない" '[ "$rc" = 1 ] && grep -q "NG  試す相手が無い：team3 の state" "$T/out"'
  fresh; rc=$(run "$T/remote.conf" team2 --profile tp-team2-player)
  check "--permset が無ければ止まる" '[ "$rc" = 2 ] && grep -q "permset" "$T/out" && [ ! -f "$T/calls" ]'
  fresh; rc=$(run "$T/remote.conf" team2 "${P[@]}" --other team2)
  check "--other に自分のチームを渡したら、何も呼ばずに止まる" '[ "$rc" = 2 ] && [ ! -f "$T/calls" ]'
  fresh; rc=$(run "$T/remote.conf" team2 --profile tp-team2 --permset TP-Participant)
  check "運営のプロファイルを渡したら止まる（参加者の権限を確かめたことにしない）" '[ "$rc" = 2 ] && [ ! -f "$T/calls" ]'
  fresh; rc=$(run "$T/single.conf" team2 "${P[@]}")
  check "対応表がまだ運営アカウントなら止まる" '[ "$rc" = 2 ] && [ ! -f "$T/calls" ]'
  echo "結果: OK $ok / NG $ng"
  [ "$ng" = 0 ]
}
main "$@"; exit $?
