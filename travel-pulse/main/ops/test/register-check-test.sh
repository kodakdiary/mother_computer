#!/usr/bin/env bash
# register-check.sh の試験：本物は合格、書き忘れ・値の変更・読めないときは NG になる
set -uo pipefail
HERE=$(cd "$(dirname "$0")" && pwd); ROOT=$(cd "$HERE/../.." && pwd)
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
# node には Windows でも読めるパスで渡す（Git Bash の /c/… は node が読めない）
np() { if command -v cygpath >/dev/null 2>&1; then cygpath -m "$1"; else printf '%s' "$1"; fi; }
ok=0; ng=0
expect() { # 期待(pass/fail) 説明 … 環境変数を付けて流す
  local want=$1 label=$2; shift 2
  if env "$@" bash "$HERE/register-check.sh" >"$T/out" 2>&1; then got=pass; else got=fail; fi
  if [ "$got" = fail ] && [ -n "${WHY:-}" ] && ! grep -q -- "$WHY" "$T/out"; then got="fail（理由が違う）"; fi
  if [ "$got" = "$want" ]; then echo "OK  $label"; ok=$((ok+1)); else echo "NG  $label（期待 $want・結果 $got）"; sed 's/^/    /' "$T/out"; ng=$((ng+1)); fi
}
REG=$ROOT/docs/contest-register.md POL=$ROOT/ops/policy/participant-permset.json
expect pass "本物はそろっている" ROOT="$ROOT"

# 権限に Deny を足したのに台帳に無い
node -e "const j=require('$(np "$POL")');j.Statement.push({Sid:'DenyNewThing',Effect:'Deny',Action:'x:Y',Resource:'*'});require('fs').writeFileSync('$(np "$T")/pol1.json',JSON.stringify(j))" || { echo "NG 試験の準備に失敗"; exit 1; }
WHY="DenyNewThing が台帳に無い" expect fail "禁止を足して台帳に書き忘れ" ROOT="$ROOT" POLICY="$T/pol1.json"
# 権限から Allow を外したのに台帳に残っている
node -e "const j=require('$(np "$POL")');j.Statement=j.Statement.filter(s=>s.Sid!=='AllowQueueOps');require('fs').writeFileSync('$(np "$T")/pol2.json',JSON.stringify(j))" || { echo "NG 試験の準備に失敗"; exit 1; }
WHY="AllowQueueOps が元に無い" expect fail "許可を外して台帳を直し忘れ" ROOT="$ROOT" POLICY="$T/pol2.json"
# 権限の案が壊れている
echo '{' >"$T/pol3.json"; WHY="権限の案が読めない" expect fail "権限の案が読めない" ROOT="$ROOT" POLICY="$T/pol3.json"
# 規定値の根拠の値を変えた（CPU を 512 に）
mkdir -p "$T/root/infra/modules/app-env" "$T/root/docs"
cp "$ROOT"/infra/modules/app-env/*.tf "$T/root/infra/modules/app-env/"
sed -i 's/cpu                      = 256/cpu                      = 512/' "$T/root/infra/modules/app-env/ecs.tf"
WHY="fixed_task_cpu" expect fail "CPU の値を変えて台帳を直し忘れ" ROOT="$T/root" REGISTER="$REG" POLICY="$POL" FAULTS_TF="$T/none.tf"
# 仕掛けを足したのに台帳に無い
#（本物の faults.tf に1つ足す。12/9 に仕掛けが入る前は空の表に cpu_steal を足して見ていた）
sed 's/^\(    pin_count *=.*\)$/\1\n    new_fault = optional(bool, false)/' "$ROOT/infra/modules/app-env/faults.tf" >"$T/faults.tf"
grep -q new_fault "$T/faults.tf" || { echo "NG 試験の準備に失敗（faults.tf に足せない）"; exit 1; }
WHY="new_fault が台帳に無い" expect fail "仕掛けを足して台帳に書き忘れ" ROOT="$ROOT" FAULTS_TF="$T/faults.tf"
# 仕掛けを外す操作を Deny から抜いた（queue_retry を参加者が戻せる）
node -e "const j=require('$(np "$POL")');const s=j.Statement.find(s=>s.Sid==='DenyFaultSettings');s.Action=s.Action.filter(a=>a!=='sqs:SetQueueAttributes');require('fs').writeFileSync('$(np "$T")/pol4.json',JSON.stringify(j))" || { echo "NG 試験の準備に失敗"; exit 1; }
WHY="queue_retry: 参加者が sqs:SetQueueAttributes で外せる" expect fail "仕掛けを外す操作が止まっていない" ROOT="$ROOT" POLICY="$T/pol4.json"
# 拒否に条件を付けた（条件しだいで外せる）
node -e "const j=require('$(np "$POL")');const s=j.Statement.find(s=>s.Sid==='DenyLoadBalancerChanges');s.Condition={StringEquals:{'aws:RequestedRegion':'us-east-1'}};require('fs').writeFileSync('$(np "$T")/pol5.json',JSON.stringify(j))" || { echo "NG 試験の準備に失敗"; exit 1; }
WHY="alb_strict: 参加者が elasticloadbalancing:ModifyTargetGroup で外せる" expect fail "拒否に条件を付けて外せる" ROOT="$ROOT" POLICY="$T/pol5.json"
# 「外させない権限」の列が無い
sed 's/| 外させない権限 |/| 権限 |/' "$REG" >"$T/reg2.md"
WHY="外させない権限」の列が無い" expect fail "外させない権限の列が無い" ROOT="$ROOT" REGISTER="$T/reg2.md"
# 外すこと自体が課題の行に Allow を書いていない
sed 's/—（片付けること自体が課題：`AllowCleanupWaste`）/—/' "$REG" >"$T/reg3.md"
WHY="waste: 外すこと自体が課題なら" expect fail "片付けが課題の行に Allow が無い" ROOT="$ROOT" REGISTER="$T/reg3.md"
# 運営の見張り（watch）：拒否から logs を抜いた（参加者が見張りのログを消せる・読める）
node -e "const j=require('$(np "$POL")');const s=j.Statement.find(s=>s.Sid==='DenyOpsWatch');s.Action=s.Action.filter(a=>a!=='logs:*');require('fs').writeFileSync('$(np "$T")/pol6.json',JSON.stringify(j))" || { echo "NG 試験の準備に失敗"; exit 1; }
WHY="watch_logs: 参加者が logs:DeleteLogGroup" expect fail "見張りのログの拒否を抜いた" ROOT="$ROOT" POLICY="$T/pol6.json"
# 拒否の資源の形から起動の予定を抜いた（参加者が見張りを止められる）
node -e "const j=require('$(np "$POL")');const s=j.Statement.find(s=>s.Sid==='DenyOpsWatch');s.Resource=s.Resource.filter(r=>!r.includes(':schedule/'));require('fs').writeFileSync('$(np "$T")/pol7.json',JSON.stringify(j))" || { echo "NG 試験の準備に失敗"; exit 1; }
WHY="watch_schedule: 参加者が scheduler:UpdateSchedule" expect fail "見張りの起動の拒否の資源を抜いた" ROOT="$ROOT" POLICY="$T/pol7.json"
# 「運営の仕組み」の行を消した
grep -v '^| `watch_notify` |' "$REG" >"$T/reg4.md"
WHY="watch_notify が台帳に無い" expect fail "運営の仕組みの行を書き忘れ" ROOT="$ROOT" REGISTER="$T/reg4.md"
# 見張りのロググループの名前を変えた（拒否の資源の形と合わなくなる）
mkdir -p "$T/root2/infra/modules/app-env" "$T/root2/infra/shared"
cp "$ROOT"/infra/modules/app-env/*.tf "$T/root2/infra/modules/app-env/"; cp "$ROOT"/infra/shared/*.tf "$T/root2/infra/shared/"
sed -i 's|/ops-watch"$|/watch"|' "$T/root2/infra/modules/app-env/watch.tf"
WHY="仕組み watch_logs: infra/modules/app-env/watch.tf に目印" expect fail "見張りの名前を変えて拒否と台帳を直し忘れ" ROOT="$T/root2" REGISTER="$REG" POLICY="$POL"
# 台帳の見出しが無い
sed 's/^## 参加者に禁止した操作$/## 禁止/' "$REG" >"$T/reg1.md"
WHY="参加者に禁止した操作」が無い" expect fail "台帳の表が見つからない" ROOT="$ROOT" REGISTER="$T/reg1.md"
# 台帳が読めない
WHY="台帳が読めない" expect fail "台帳が無い" ROOT="$ROOT" REGISTER="$T/nothing.md"
# 引き継ぎの1枚（docs/kodaka-handover.md）に仕掛けの説明を書き忘れた（db_delay の行を消す）
grep -v '`db_delay`' "$ROOT/docs/kodaka-handover.md" >"$T/ho1.md"
WHY="台帳の db_delay（仕込んだ障害）が docs/kodaka-handover.md に無い" expect fail "引き継ぎに仕掛けの説明を書き忘れ" ROOT="$ROOT" HANDOVER="$T/ho1.md"
# アプリ側の課題の説明を書き忘れた
grep -v '`sale-clock`' "$ROOT/docs/kodaka-handover.md" >"$T/ho2.md"
WHY="台帳の sale-clock" expect fail "引き継ぎにアプリ側の課題を書き忘れ" ROOT="$ROOT" HANDOVER="$T/ho2.md"
# 引き継ぎの1枚が無い
WHY="引き継ぎの1枚が読めない" expect fail "引き継ぎの1枚が無い" ROOT="$ROOT" HANDOVER="$T/nothing-ho.md"
echo "結果: OK $ok / NG $ng"
[ "$ng" = 0 ]
