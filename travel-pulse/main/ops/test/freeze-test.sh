#!/usr/bin/env bash
# 締め切り後の凍結（docs/sso-runbook.md「締め切り後の凍結」）の検査。AWS には触らない。
#  1. ops/policy/participant-permset.json の止まる時刻が、決めた値（2026-12-17T15:00:00Z＝12/18 00:00:00 JST。12/10 藤原さん・D5）と1文字も違わない。
#     この試験の値と JSON の値の2か所が食い違えば止まる＝打ち間違いで早く止まる（大会中に参加者が何もできなくなる）を main に入れない。
#     時刻を変えるときは、人の決定を DEV_MEMO.md に書いてから両方を直す
#  2. 凍結の文の形（Deny・Action "*"・Resource "*"・条件は DateGreaterThanEquals aws:CurrentTime だけ）を ops/lib/freeze.cjs が確かめ、
#     形の崩れ（Allow・操作を絞る・時刻の書き方の誤り・時刻の条件が2か所）を止める
#  3. 開始前の止め具（DenyAllBeforeContestStart。12/11 夜 藤原さん決定）の時刻が決めた値（2026-12-14T00:00:00Z）と同じ。
#     形（Deny・"*"・DateLessThan aws:CurrentTime だけ）と件数を確かめ、予行の中身では外れる。
#  4. 参加者の自動反映の役割（infra/participant-deploy）も、同じ JSON から開始・終了時刻を読む。
set -u
main() {
  local ROOT; ROOT=$(cd "$(dirname "$0")/../.." && pwd)
  cd "$ROOT" || return 1
  local WANT=2026-12-17T15:00:00Z WANT_JST="2026-12-18 00:00:00 JST"
  local WANT_START=2026-12-14T00:00:00Z WANT_START_JST="2026-12-14 09:00:00 JST"
  T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
  local ok=0 ng=0
  check() { if eval "$2"; then echo "OK  $1"; ok=$((ok+1)); else echo "NG  $1"; ng=$((ng+1)); fi; }
  fz() { node ops/lib/freeze.cjs "$@"; }
  local at; at=$(fz at ops/policy/participant-permset.json)
  check "止まる時刻が決めた値 $WANT と同じ（今: $at）" '[ "$at" = "$WANT" ]'
  check "日本時間で $WANT_JST" '[ "$(fz jst "$at")" = "$WANT_JST" ]'
  check "日程の正本と時刻つきの5つの拒否が一致" '[ "$(grep -c "\"aws:CurrentTime\"" ops/policy/participant-permset.json)" = 8 ] && ! grep -q "aws:EpochTime" ops/policy/participant-permset.json && fz verify ops/policy/participant-permset.json'
  local st; st=$(fz start ops/policy/participant-permset.json)
  check "始められる時刻（開始前の止め具）が決めた値 $WANT_START と同じ（今: $st）" '[ "$st" = "$WANT_START" ]'
  check "日本時間で $WANT_START_JST" '[ "$(fz jst "$st")" = "$WANT_START_JST" ]'
  check "開始の前（12/14 08:59:59 JST）は止め具が効いている／開始ちょうどからは効かない" 'TP_SSO_NOW=2026-12-13T23:59:59Z fz future "$st" >/dev/null && ! TP_SSO_NOW=2026-12-14T00:00:00Z fz future "$st" >/dev/null'
  check "締め切りの前（12/17 23:59:59 JST）は凍結がまだ（今の時刻を差し替えて確かめる）" 'TP_SSO_NOW=2026-12-17T14:59:59Z fz future "$at" >/dev/null'
  check "締め切りちょうど（12/18 00:00:00 JST）からは凍結" '! TP_SSO_NOW=2026-12-17T15:00:00Z fz future "$at" >/dev/null'

  # 形の崩れを止める（壊した写しで）。node で1か所だけ書き換える
  bad() {  # $1 名前 $2 書き換える JS（s＝凍結の文・p＝全体）
    node -e '
      const fs = require("fs"); const p = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
      const s = p.Statement.find((x) => x.Sid === "DenyAllAfterContestEnd"); eval(process.argv[2]);
      fs.writeFileSync(process.argv[3], JSON.stringify(p));' ops/policy/participant-permset.json "$2" "$T/bad.json"
    local out; out=$(cd "$ROOT" && node ops/lib/freeze.cjs at "$T/bad.json" 2>&1); local rc=$?
    check "形の崩れを止める：$1" '[ "$rc" = 1 ] && [[ "$out" == NG* ]]'
  }
  bad "Allow になっている" 's.Effect = "Allow"'
  bad "操作を絞っている" 's.Action = ["ec2:*"]'
  bad "資源を絞っている" 's.Resource = "arn:aws:s3:::x"'
  bad "NotAction を使う" 'delete s.Action; s.NotAction = "iam:*"'
  bad "DateGreaterThan（ちょうどの時刻を含まない）" 's.Condition = { DateGreaterThan: { "aws:CurrentTime": "2026-12-17T15:00:00Z" } }'
  bad "条件が2つ" 's.Condition.StringEquals = { "aws:RequestedRegion": "ap-northeast-1" }'
  bad "時刻に Z が無い" 's.Condition.DateGreaterThanEquals["aws:CurrentTime"] = "2026-12-17T15:00:00"'
  bad "日本時間で書いた" 's.Condition.DateGreaterThanEquals["aws:CurrentTime"] = "2026-12-18T00:00:00+09:00"'
  bad "実在しない日" 's.Condition.DateGreaterThanEquals["aws:CurrentTime"] = "2026-02-30T15:00:00Z"'
  bad "凍結の文が無い" 'p.Statement = p.Statement.filter((x) => x !== s)'
  bad "凍結の文が2つ" 'p.Statement.push(JSON.parse(JSON.stringify(s)))'
  bad "ほかの文にも時刻の条件" 'p.Statement[0].Condition.DateLessThan = { "aws:CurrentTime": "2026-12-17T14:00:00Z" }'
  # 開始前の止め具の形の崩れ（u＝開始前の止め具の文）
  bad2() { bad "開始前の止め具：$1" "const u = p.Statement.find((x) => x.Sid === \"DenyAllBeforeContestStart\"); $2"; }
  bad2 "2つ" 'p.Statement.push(JSON.parse(JSON.stringify(u)))'
  bad2 "Allow になっている" 'u.Effect = "Allow"'
  bad2 "操作を絞っている" 'u.Action = ["ec2:*"]'
  bad2 "資源を絞っている" 'u.Resource = ["*"]'
  bad2 "NotResource を使う" 'delete u.Resource; u.NotResource = "arn:aws:s3:::x"'
  bad2 "DateLessThanEquals（開始ちょうども止める）" 'u.Condition = { DateLessThanEquals: { "aws:CurrentTime": "2026-12-14T00:00:00Z" } }'
  bad2 "DateGreaterThanEquals（向きが逆）" 'u.Condition = { DateGreaterThanEquals: { "aws:CurrentTime": "2026-12-14T00:00:00Z" } }'
  bad2 "条件が2つ" 'u.Condition.StringEquals = { "aws:RequestedRegion": "ap-northeast-1" }'
  bad2 "キーが2つ" 'u.Condition.DateLessThan["aws:EpochTime"] = "1797206400"'
  bad2 "キーが EpochTime" 'u.Condition.DateLessThan = { "aws:EpochTime": "1797206400" }'
  bad2 "時刻に Z が無い" 'u.Condition.DateLessThan["aws:CurrentTime"] = "2026-12-14T00:00:00"'
  bad2 "日本時間で書いた" 'u.Condition.DateLessThan["aws:CurrentTime"] = "2026-12-14T09:00:00+09:00"'
  bad2 "実在しない日" 'u.Condition.DateLessThan["aws:CurrentTime"] = "2026-12-32T00:00:00Z"'
  bad2 "締め切りより後" 'u.Condition.DateLessThan["aws:CurrentTime"] = "2026-12-18T00:00:00Z"'
  bad2 "締め切りと同じ" 'u.Condition.DateLessThan["aws:CurrentTime"] = "2026-12-17T15:00:00Z"'
  # 開始前の止め具が無い写しは形としては通る（予行の中身）。本番の JSON にあることは上の「決めた値と同じ」で見る
  node -e 'const fs=require("fs");const p=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));p.Statement=p.Statement.filter((x)=>x.Sid!=="DenyAllBeforeContestStart"&&!x.Sid?.startsWith("DenyAllDuringNight"));fs.writeFileSync(process.argv[2],JSON.stringify(p))' ops/policy/participant-permset.json "$T/nostart.json"
  check "開始前の止め具が無い中身は start が none" '[ "$(fz start "$T/nostart.json")" = none ] && [ "$(fz at "$T/nostart.json")" = "$WANT" ]'

  # 予行の差し替えは止まる時刻と、開始前の止め具を外すことだけ
  fz render ops/policy/participant-permset.json 2026-12-12T05:30:00Z > "$T/r.json"
  fz render "$T/nostart.json" > "$T/nostart-r.json"   # 開始前の止め具だけを外した本番（同じ書き方にそろえる）
  check "予行の中身：止まる時刻が差し替わり、開始前の止め具が外れる（ほかは本番と同じ）" '[ "$(fz at "$T/r.json")" = 2026-12-12T05:30:00Z ] && [ "$(fz start "$T/r.json")" = none ] && ! grep -q DenyAllBeforeContestStart "$T/r.json" && [ "$(sed "s/2026-12-12T05:30:00Z/X/" "$T/r.json" | tr -d " \r\n\t")" = "$(sed "s/$WANT/X/" "$T/nostart-r.json" | tr -d " \r\n\t")" ]'
  check "時刻を渡さない render は本番の中身そのまま（開始前の止め具も残る）" '[ "$(fz render ops/policy/participant-permset.json | fz start -)" = "$WANT_START" ]'
  check "予行：24時間より先は止める" '! TP_SSO_NOW=2026-12-10T00:00:00Z fz future "$WANT" 24 >/dev/null && TP_SSO_NOW=2026-12-10T00:00:00Z fz future 2026-12-10T05:30:00Z 24 >/dev/null'

  check "CI/CD も同じ JSON から開始・終了時刻を読む" '
    grep -q "ops/policy/participant-permset.json" infra/participant-deploy/main.tf &&
    grep -q "ops/contest/schedule.json" infra/participant-deploy/main.tf &&
    grep -q "DenyAllBeforeContestStart" infra/participant-deploy/main.tf &&
    grep -q "DenyAllAfterContestEnd" infra/participant-deploy/main.tf &&
    ! grep -qE "[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:" infra/participant-deploy/*.tf'

  check "予行は夜間拒否も外し、夜間拒否を欠いた本番は検証に失敗する" '
    ! grep -q DenyAllDuringNight "$T/r.json" &&
    ! fz verify "$T/nostart.json" >/dev/null'
  bad "夜間拒否の開始が境界を含まない" 'const w = p.Statement.find((x) => x.Sid === "DenyAllDuringNight1"); w.Condition.DateGreaterThan = w.Condition.DateGreaterThanEquals; delete w.Condition.DateGreaterThanEquals'
  bad "夜間拒否の解除が締め切りと重なる" 'p.Statement.find((x) => x.Sid === "DenyAllDuringNight3").Condition.DateLessThan["aws:CurrentTime"] = "2026-12-17T18:00:00Z"'
  echo "結果: OK $ok / NG $ng"
  [ "$ng" = 0 ]
}
main "$@"
