#!/usr/bin/env bash
# infra/shared が ops/envs.conf を読む部分（置き場の取り出しの許可の相手）が、表の重複・書き間違いを計画の時点で止めるかを確かめる。
# 運営の道具（ops/lib/envmap.sh）が止める表は、Terraform でも止める（片方だけ通ると、道具と許可の相手がずれる）。
# infra/shared の locals をそのまま切り出し、プロバイダなしの小さな設定で terraform plan する。AWS には触らない
set -u
main() {
  local ROOT; ROOT=$(cd "$(dirname "$0")/../.." && pwd)
  local TF=${TERRAFORM:-terraform}
  command -v "$TF" >/dev/null 2>&1 || { echo "terraform が無い"; return 2; }
  T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
  local src="$ROOT/infra/shared/main.tf"
  # locals（ops_account から）を、取り出しの許可の resource の前まで切り出す
  local loc
  loc=$(awk '/^locals \{$/{buf=$0; inl=1; next} inl && /ops_account/{grab=1} inl{buf=buf "\n" $0} /^\}$/ && inl{if(grab){print buf; exit} inl=0}' "$src")
  [ -n "$loc" ] || { echo "infra/shared/main.tf から対応表を読む locals を切り出せない"; return 2; }
  grep -q 'envs_errors' <<<"$loc" || { echo "locals に envs_errors が無い"; return 2; }
  grep -q 'length(local.envs_errors) == 0' "$src" || { echo "infra/shared の precondition が envs_errors を見ていない"; return 2; }
  local real="$ROOT/ops/envs.conf"
  # 書き換えの検査は単一アカウント案の土台から（本物の表の今の中身に頼らない）。本物の表そのものは「今の表は通る」で見る
  . "$ROOT/ops/test/single-envs.sh"; local base="$T/single.conf"; single_envs "$real" > "$base"
  local ok=0 ng=0
  # 名前・期待（ok / ng）・表を作るコマンド（$1 に書く）
  case_run() {
    local name=$1 want=$2; shift 2
    local d="$T/$name"; mkdir -p "$d"
    printf '%s\n' "$loc" | sed 's#/\.\./\.\./ops/envs\.conf#/envs.conf#; s#/\.\./\.\./ops/acct-confirmed\.conf#/acct-confirmed.conf#' > "$d/main.tf"
    test_confirmed > "$d/acct-confirmed.conf"   # 検査用の確認済みの一覧（架空の ID と本物の一覧。12/7）
    cat >> "$d/main.tf" <<'TF'
output "pull" { value = local.team_pull_roles }
output "chk" {
  value = 1
  precondition {
    condition     = length(local.envs_errors) == 0
    error_message = "ERR: ${join(" / ", local.envs_errors)}"
  }
}
TF
    "$@" > "$d/envs.conf"
    (cd "$d" && "$TF" plan -input=false -no-color > out 2>&1); local rc=$?
    # 止まったときは、表の検査（ERR:）で止まったことまで見る（設定の書き間違いで止まったのを合格にしない）
    local got=ng; [ $rc = 0 ] && got=ok; [ $rc != 0 ] && ! grep -q 'ERR:' "$d/out" && got="別の理由で失敗"
    if [ "$got" = "$want" ]; then echo "OK  $name"; ok=$((ok+1)); else echo "NG  $name（期待 $want・rc $rc）"; tail -5 "$d/out" | sed 's/^/      /'; ng=$((ng+1)); fi
  }
  case_run "今の表は通る" ok cat "$real"
  case_run "BOM と Windows の改行があっても通る" ok sh -c 'printf "\357\273\277"; sed "s/\$/\r/" "$1"' _ "$real"
  case_run "同じ名前が2回あれば止まる" ng sh -c 'cat "$1"; echo "team2 333333333333 ap-northeast-1 tp-team2"' _ "$base"
  case_run "行が欠けていれば止まる" ng sed '/^team6/d' "$base"
  case_run "アカウント ID が12桁でなければ止まる" ng sed -E 's/^team2[[:space:]]+[0-9]+/team2 33333/' "$base"
  case_run "列が多ければ止まる" ng sed -E 's/^(team2 .*)$/\1 x/' "$base"
  case_run "知らない名前があれば止まる" ng sh -c 'cat "$1"; echo "team7 333333333333 ap-northeast-1 -"' _ "$base"
  case_run "プロファイルの形が違えば止まる" ng sed -E 's/^(team2[[:space:]]+[0-9]+ [a-z0-9-]+) -$/\1 a\/b/' "$base"
  case_run "リージョンの形が違えば止まる" ng sed -E 's/^(team2[[:space:]]+[0-9]+) ap-northeast-1/\1 tokyo/' "$base"
  case_run "確認済みの一覧に無いアカウントにすれば止まる（12/7）" ng sed -E 's/^team2 .*$/team2 123456789012 ap-northeast-1 tp-team2/' "$base"
  case_run "確認済みの一覧の ID でも名前の組が違えば止まる（team3 の ID を team2 に書いた）" ng sed -E 's/^team2 .*$/team2 496365232094 ap-northeast-1 tp-team2/' "$base"
  case_run "チームを別のアカウントにすれば通る" ok sed -E 's/^team2 .*$/team2 333333333333 ap-northeast-1 tp-team2/' "$base"
  if grep -q 'arn:aws:iam::333333333333:role/tp-team2-ecs-execution' "$T/チームを別のアカウントにすれば通る/out"; then echo "OK  別のアカウントのチームの実行ロールが許可の相手に入る"; ok=$((ok+1))
  else echo "NG  別のアカウントのチームの実行ロールが許可の相手に入らない"; ng=$((ng+1)); fi
  echo "結果: OK $ok / NG $ng"
  [ "$ng" = 0 ]
}
main "$@"; exit $?
