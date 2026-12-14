#!/usr/bin/env bash
# ops/score/run-load.sh の検査：偽物の aws と node で、入口・ユーザープールを「その環境のアカウントの AWS から名前で」読むこと、
# 読めない・形が違う・2つあるときに負荷試験を流さないこと、採点用の管理者を必ず消すことを確かめる。本物の AWS には触らない
set -u
main() {
  local ROOT; ROOT=$(cd "$(dirname "$0")/../.." && pwd)
  T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
  mkdir -p "$T/bin"
  # 偽物の aws。Windows の aws と同じく行末に \r を付ける。呼ばれたことを calls に残す
  cat > "$T/aws" <<'FAKE'
#!/usr/bin/env bash
T=__T__
echo "$*" >> "$T/calls"
case "$1 $2" in
  "elbv2 describe-load-balancers") [ -f "$T/flag-nolb" ] && exit 254; printf '%s\r\n' "$(cat "$T/dns")" ;;
  "cognito-idp list-user-pools") printf '%s\r\n' "$(cat "$T/pools")" ;;
  "cognito-idp admin-create-user"|"cognito-idp admin-set-user-password"|"cognito-idp admin-add-user-to-group"|"cognito-idp admin-delete-user") ;;
  *) echo "偽物の aws が知らない: $*" >&2; exit 99 ;;
esac
FAKE
  sed -i "s#__T__#$T#" "$T/aws"; chmod +x "$T/aws"
  # 偽物の node：-e（パスワード）には文字を返し、負荷試験（run.ts）は引数を残すだけ
  printf '#!/usr/bin/env bash\nif [ "$1" = -e ]; then printf abc; else echo "$*" >> %s/node-calls; fi\n' "$T" > "$T/bin/node"; chmod +x "$T/bin/node"
  run() { rm -f "$T/calls" "$T/node-calls"; PATH="$T/bin:$PATH" AWS_CLI="$T/aws" bash "$ROOT/ops/score/run-load.sh" "$@" > "$T/out" 2>&1; echo $?; }
  local ok=0 ng=0
  check() { if eval "$2"; then echo "OK  $1"; ok=$((ok+1)); else echo "NG  $1"; sed 's/^/      /' "$T/out" | tail -5; ng=$((ng+1)); fi; }
  fresh() { rm -f "$T"/flag-*; echo "tp-team2-123.ap-northeast-1.elb.amazonaws.com" > "$T/dns"; printf 'ap-northeast-1_AbC' > "$T/pools"; }

  fresh; rc=$(run team2)
  check "入口とユーザープールを AWS から名前（tp-team2）で読み、負荷試験3本に入口を渡す" '[ "$rc" = 0 ] && grep -q "describe-load-balancers --names tp-team2" "$T/calls" && [ "$(grep -c -- "--base http://tp-team2-123.ap-northeast-1.elb.amazonaws.com " "$T/node-calls")" = 3 ]'
  check "採点用の管理者を作ったプール（\\r を除いた ID）で消す" 'grep -q "admin-create-user --user-pool-id ap-northeast-1_AbC " "$T/calls" && grep -q "admin-delete-user --user-pool-id ap-northeast-1_AbC " "$T/calls"'
  check "terraform を使わない（state の置き場と資源のアカウントが別でも、前の作業フォルダの state を読まない）" '! grep -qE "TF[}\"]? +output" "$ROOT/ops/score/run-load.sh"'
  fresh; touch "$T/flag-nolb"; rc=$(run team2)
  check "入口を読めなければ負荷試験を流さず、ユーザーも作らない" '[ "$rc" = 1 ] && [ ! -f "$T/node-calls" ] && ! grep -q admin-create-user "$T/calls"'
  fresh; echo "None" > "$T/dns"; rc=$(run team2)
  check "入口の名前の形が違えば（None など）流さない" '[ "$rc" = 1 ] && [ ! -f "$T/node-calls" ]'
  fresh; printf 'ap-northeast-1_A\tap-northeast-1_B' > "$T/pools"; rc=$(run team2)
  check "同じ名前のプールが2つなら流さず、ユーザーも作らない・消しにもいかない" '[ "$rc" = 1 ] && [ ! -f "$T/node-calls" ] && ! grep -q "admin-" "$T/calls"'
  fresh; printf '' > "$T/pools"; rc=$(run team2)
  check "プールが無ければ流さない" '[ "$rc" = 1 ] && [ ! -f "$T/node-calls" ]'
  fresh; rc=$(run team9)
  check "知らない環境は AWS を呼ばずに止まる" '[ "$rc" = 2 ] && [ ! -f "$T/calls" ]'
  echo "結果: OK $ok / NG $ng"
  [ "$ng" = 0 ]
}
main "$@"; exit $?
