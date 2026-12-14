#!/usr/bin/env bash
# 採点の判定（ops/judge）が使う審査用のログインを作る／揃える道具（台帳 L-88。docs/watch.md「13.」）。運営専用。
# 参加者のログイン（本部 team0NID・10社の事業者）は締め切り（12/18 0:00）に見張りが止め、採点の後まで戻さない。
# 判定は参加者と別の審査用ユーザーを使うので、止めたままでも 4:00 の採点が流れる：
#   judge-hq        … 本部（staff。参加者の本部と同じ役割）
#   judge-veltoria  … 事業者 VELTORIA（partner と op-VELTORIA。ops/partner.sh で作る＝参加者の事業者と同じ役割）
#   judge-miora     … 事業者 MIORA
#   judge-pockestay … 事業者 POCKESTAY（判定用の事業者）
# 審査用ユーザーは見張りの凍結の一覧（ops/watch/src/freeze.ts）に入っていない＝止まらない。
# ログインは運営用のアプリのクライアント（tp-<環境>-ops。秘密つき・トークン60分。参加者の画面のクライアントとは別）で確かめる。
#   bash ops/judge-logins.sh <team1〜6>   … 作る・揃える（何度流しても同じ。パスワードは login.json にあれば変えない）
# パスワード・クライアントの秘密は ops/.out/judge/<チーム>/login.json（git に入らない）だけに書く。画面・ログには出さない
# （AWS CLI の admin-set-user-password・initiate-auth だけは引数になる＝この PC の中だけ。ops/team-logins.sh と同じ）。
# login.json の base（http://<ALB の名前>）が無ければ書き足すよう知らせる（判定はそこへ API を呼ぶ）。
# AWS_CLI（既定 aws）・CURL（既定 curl）を差し替えると偽物で試せる（ops/test/judge-logins-test.sh）
set -uo pipefail

# 審査用ユーザー（役割＝ops/judge/lib.ts の ROLES）。HQ は本部、ほかは事業者コード
JUDGE_ROLES="HQ VELTORIA MIORA POCKESTAY"
judge_user() { case "$1" in HQ) echo judge-hq ;; VELTORIA) echo judge-veltoria ;; MIORA) echo judge-miora ;; POCKESTAY) echo judge-pockestay ;; esac; }

main() {
  export MSYS_NO_PATHCONV=1
  local AWS=${AWS_CLI:-aws} CURL=${CURL:-curl}
  local usage="使い方: ops/judge-logins.sh <team1〜6>"
  local env=${1:-}
  [ $# = 1 ] || { echo "$usage"; return 2; }
  case "$env" in team[1-6]) ;; *) echo "$usage（環境は team1〜6）"; return 2 ;; esac
  local ROOT; ROOT=$(cd "$(dirname "$0")/.." && pwd)
  local file="$ROOT/ops/.out/judge/$env/login.json"
  # node に渡す形（Git Bash では MSYS_NO_PATHCONV=1 のため /c/... が C:\c\... と読まれる。12/10 team6 で発覚）
  local nfile; nfile=$(cygpath -m "$file" 2>/dev/null) || nfile=$file
  # git に入る場所なら止める（パスワードを commit させない）
  if git -C "$ROOT" ls-files --error-unmatch -- "ops/.out/judge/$env/login.json" >/dev/null 2>&1; then
    echo "止めました: ops/.out/judge/$env/login.json が git に入っている。消してから流す"; return 2
  fi
  # shellcheck source=lib/envmap.sh
  . "$ROOT/ops/lib/envmap.sh"; envmap_load || return 2
  # shellcheck source=lib/pwrule.sh
  . "$ROOT/ops/lib/pwrule.sh"
  local prof why region; prof=$(envmap_get "$env" profile); region=$(envmap_get "$env" region)
  [ "$prof" = - ] || export AWS_PROFILE=$prof
  export AWS_REGION=$region AWS_DEFAULT_REGION=$region
  why=$(envmap_check "$env") || { echo "止めました: $why"; return 2; }

  local pool cid secret
  pool=$("$AWS" cognito-idp list-user-pools --max-results 60 --query "UserPools[?Name=='tp-$env'].Id | [0]" --output text | tr -d '\r\n') || { echo "ユーザープールを読めない"; return 1; }
  [ -n "$pool" ] && [ "$pool" != None ] || { echo "$env のユーザープールが無い（立っていない）"; return 2; }
  cid=$("$AWS" cognito-idp list-user-pool-clients --user-pool-id "$pool" --max-results 60 --query "UserPoolClients[?ClientName=='tp-$env-ops'].ClientId | [0]" --output text | tr -d '\r\n') || { echo "アプリのクライアントを読めない"; return 1; }
  [ -n "$cid" ] && [ "$cid" != None ] || { echo "運営用のクライアント tp-$env-ops が無い（この変更を反映したか）"; return 2; }
  secret=$("$AWS" cognito-idp describe-user-pool-client --user-pool-id "$pool" --client-id "$cid" --query UserPoolClient.ClientSecret --output text | tr -d '\r\n') || { echo "運営用のクライアントの秘密を読めない"; return 1; }
  [ -n "$secret" ] && [ "$secret" != None ] || { echo "運営用のクライアントに秘密が無い（generate_secret）"; return 1; }

  # 今の login.json（あれば）から、各役割の「ユーザー名|パスワード」を読む（パスワードは変えないため）
  local have=
  if [ -f "$file" ]; then
    have=$(JL_FILE="$nfile" node -e '
      const j = JSON.parse(require("fs").readFileSync(process.env.JL_FILE, "utf8"));
      for (const r of ["HQ","VELTORIA","MIORA","POCKESTAY"]) console.log(`${r}|${j.users?.[r] ?? ""}|${j.passwords?.[r] ?? ""}`);
    ') || { echo "login.json を読めない（JSON の形）: ops/.out/judge/$env/login.json"; return 1; }
    have=${have//$'\r'/}
  fi

  local ok=0 ng=0 role u pw out
  local -a pairs=()
  for role in $JUDGE_ROLES; do
    u=$(judge_user "$role"); pw=
    local line; line=$(printf '%s\n' "$have" | grep "^$role|" || true)
    local exists=0
    "$AWS" cognito-idp admin-get-user --user-pool-id "$pool" --username "$u" >/dev/null 2>&1 && exists=1
    # 既にいて、login.json に同じユーザーのパスワードがあれば変えない（作り直さない）
    if [ "$exists" = 1 ] && [ "${line#*|}" != "${line}" ]; then
      local lu=${line#*|}; lu=${lu%%|*}; local lp=${line##*|}
      [ "$lu" = "$u" ] && [ -n "$lp" ] && pw=$lp
    fi
    if [ -z "$pw" ]; then
      pw=$(node -e 'const c=require("crypto");let p;do{p=c.randomBytes(18).toString("base64url")}while(!(/[A-Z]/.test(p)&&/[a-z]/.test(p)&&/[0-9]/.test(p)));console.log(p)') || { echo "NG $u: パスワードを作れない"; ng=$((ng+1)); continue; }
      pw=${pw//$'\r'/}
    fi
    pw_rule_ok "$pw" || { echo "NG $u: パスワードが決まり（$PW_RULE_TEXT）に合わない"; ng=$((ng+1)); continue; }
    if [ "$role" = HQ ]; then
      if [ "$exists" = 0 ]; then
        "$AWS" cognito-idp admin-create-user --user-pool-id "$pool" --username "$u" --message-action SUPPRESS >/dev/null || { echo "NG $u: 作れない"; ng=$((ng+1)); continue; }
      fi
      local gs; gs=$("$AWS" cognito-idp admin-list-groups-for-user --user-pool-id "$pool" --username "$u" --query 'Groups[].GroupName' --output text | tr -d '\r' | tr '\t' '\n')
      if printf '%s\n' "$gs" | grep -qE '^(op-.*|partner)$'; then echo "NG $u: 事業者のグループに入っている（本部にしない）"; ng=$((ng+1)); continue; fi
      "$AWS" cognito-idp admin-add-user-to-group --user-pool-id "$pool" --username "$u" --group-name staff >/dev/null || { echo "NG $u: staff に入れられない"; ng=$((ng+1)); continue; }
    else
      out=$(printf '%s\n' "$pw" | AWS_CLI="$AWS" bash "$ROOT/ops/partner.sh" add "$u" "$role" "$env" 2>&1) || { echo "NG $u: 事業者 $role にできない（${out##*$'\n'}）"; ng=$((ng+1)); continue; }
    fi
    "$AWS" cognito-idp admin-set-user-password --user-pool-id "$pool" --username "$u" --password "$pw" --permanent >/dev/null || { echo "NG $u: パスワードを設定できない"; ng=$((ng+1)); continue; }
    "$AWS" cognito-idp admin-enable-user --user-pool-id "$pool" --username "$u" >/dev/null || { echo "NG $u: 有効にできない"; ng=$((ng+1)); continue; }
    pairs+=("$role" "$u" "$pw")
    echo "$u: 揃えた（$([ "$role" = HQ ] && echo 本部 || echo "事業者 $role")）"
  done

  # 判定が API を呼ぶ先（ALB）。login.json に base が無いときだけ、この環境の ALB の名前から書き足す（12/10：手で書く手順を無くす）
  local alb; alb=$("$AWS" elbv2 describe-load-balancers --names "tp-$env" --query 'LoadBalancers[0].DNSName' --output text 2>/dev/null | tr -d '\r\n') || alb=
  [ "$alb" = None ] && alb=
  # login.json に書く（base・password・edge などはそのまま。users・passwords・clientId・clientSecret だけ上書き）
  mkdir -p "$(dirname "$file")"
  local i js=
  for ((i = 0; i < ${#pairs[@]}; i += 3)); do js+="${pairs[$i]}"$'\t'"${pairs[$((i+1))]}"$'\t'"${pairs[$((i+2))]}"$'\n'; done
  JL_FILE="$nfile" JL_ROWS="$js" JL_CID="$cid" JL_SECRET="$secret" JL_ALB="$alb" node -e '
    const fs = require("fs"); const f = process.env.JL_FILE;
    const j = fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, "utf8")) : {};
    j.users = j.users ?? {}; j.passwords = j.passwords ?? {};
    for (const row of process.env.JL_ROWS.split("\n").filter(Boolean)) { const [r, u, p] = row.split("\t"); j.users[r] = u; j.passwords[r] = p; }
    j.clientId = process.env.JL_CID; j.clientSecret = process.env.JL_SECRET;
    if (!j.base && process.env.JL_ALB) j.base = "http://" + process.env.JL_ALB;
    fs.writeFileSync(f + ".tmp", JSON.stringify(j, null, 2), { mode: 0o600 }); fs.renameSync(f + ".tmp", f);
  ' || { echo "NG login.json を書けない"; return 1; }
  echo "ops/.out/judge/$env/login.json に審査用のログインを書いた（値は出さない）"

  # 確かめ：運営用のクライアントでログインでき、API が同じ役割と見るか（base があるときだけ）
  local base; base=$(JL_FILE="$nfile" node -e 'const j=JSON.parse(require("fs").readFileSync(process.env.JL_FILE,"utf8"));console.log(j.base??"")'); base=${base//$'\r'/}
  for ((i = 0; i < ${#pairs[@]}; i += 3)); do
    role=${pairs[$i]}; u=${pairs[$((i+1))]}; pw=${pairs[$((i+2))]}
    local hash tok want r
    hash=$(JL_SECRET="$secret" JL_MSG="$u$cid" node -e 'console.log(require("crypto").createHmac("sha256",process.env.JL_SECRET).update(process.env.JL_MSG).digest("base64"))'); hash=${hash//$'\r'/}
    tok=$("$AWS" cognito-idp initiate-auth --client-id "$cid" --auth-flow USER_PASSWORD_AUTH \
          --auth-parameters "USERNAME=$u,PASSWORD=$pw,SECRET_HASH=$hash" --query 'AuthenticationResult.AccessToken' --output text 2>/dev/null | tr -d '\r\n')
    [ ${#tok} -gt 100 ] || { echo "NG $u: 運営用のクライアントでログインできない"; ng=$((ng+1)); continue; }
    if [ -z "$base" ]; then echo "$u: ログインできる（login.json に base が無いので役割は確かめていない）"; ok=$((ok+1)); continue; fi
    [ "$role" = HQ ] && want=hq || want="partner/$role"
    r=$("$CURL" -s -m 20 -H "Authorization: Bearer $tok" "$base/api/admin/me" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{const j=JSON.parse(s);console.log(j.role+(j.operator?"/"+j.operator:""))}catch{console.log("unreadable")}})')
    r=${r//$'\r'/}
    if [ "$r" = "$want" ]; then echo "OK  $u: API が $want と見る"; ok=$((ok+1)); else echo "NG $u: API が $want と見ない（$r。API の COGNITO_EXTRA_CLIENT_IDS を反映したか）"; ng=$((ng+1)); fi
  done
  [ -n "$base" ] || echo "注意: login.json に base（http://<ALB の名前>）が無い。判定の前に書き足す（ops/judge/lib.ts の頭）"
  echo "結果: OK $ok / NG $ng"
  [ "$ng" = 0 ]
}
main "$@"; exit $?
