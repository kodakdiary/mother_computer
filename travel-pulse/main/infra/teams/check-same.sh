#!/usr/bin/env bash
# 6チームの Terraform が揃っているか調べる（片方だけ直す事故を止める）。terraform-plan で流れる。直すときは team1 を直して sync.sh
#  ・フォルダは team1〜team6 だけ（余分・不足を止める）
#  ・どのフォルダも同じファイル（隠しファイルの .terraform.lock.hcl を含む。手元の .terraform/・tfplan は除く）
#  ・master と team1 の「大会前に決める値」（seed_on_start・api_count 等の5つ）が同じ（api_max_count だけはチームが規定値の1・master は4）
#  ・main.tf・.terraform.lock.hcl は1文字も違わない。versions.tf は backend の key の1行だけ違い、その key は自分のフォルダ名
set -uo pipefail
cd "$(dirname "$0")"
bad=0; fail() { echo "NG: $*"; bad=1; }
files() { (cd "$1" && find . -mindepth 1 \( -name .terraform -o -name tfplan -o -name '*.tfplan' \) -prune -o -print | sort); }
dirs=$(find . -mindepth 1 -maxdepth 1 -type d -printf '%f\n' | sort | tr '\n' ' ')
[ "$dirs" = "team1 team2 team3 team4 team5 team6 " ] || fail "フォルダが team1〜team6 ではない（$dirs）"
keyline() { grep -E '^\s*key\s*=' "$1"; }
for n in 1 2 3 4 5 6; do
  d="team$n"; [ -d "$d" ] || continue
  [ "$(files "$d")" = "$(files team1)" ] || fail "$d: ファイルの種類が team1 と違う"
  for f in main.tf .terraform.lock.hcl; do cmp -s "$d/$f" "team1/$f" || fail "$d/$f が team1 と違う"; done
  [ "$(keyline "$d/versions.tf" | wc -l)" = 1 ] || fail "$d/versions.tf: backend の key が1行でない"
  keyline "$d/versions.tf" | grep -qE "\"teams/$d/terraform\.tfstate\"" || fail "$d/versions.tf: key が自分のフォルダ（teams/$d/）を指していない"
  cmp -s <(grep -vE '^\s*key\s*=' "$d/versions.tf") <(grep -vE '^\s*key\s*=' team1/versions.tf) || fail "$d/versions.tf が key 以外で team1 と違う"
done
# master と team1 の「大会前に決める値」が同じか（master は sync.sh の外なので、片方だけ直す事故を止める）
settings() { grep -E '^[[:space:]]*(seed_on_start|api_count|api_max_count|booking_rate_limit_per_min|feedback_rate_limit_per_min)[[:space:]]*=' "$1" | sed -E 's/#.*//; s/[[:space:]]+//g' | sort; }
[ "$(settings team1/main.tf | wc -l)" = 5 ] || fail "team1/main.tf の大会前に決める値が5つでない"
mn=$(settings team1/main.tf | sed -n 's/^api_count=//p'); mx=$(settings team1/main.tf | sed -n 's/^api_max_count=//p')
[[ "$mn" =~ ^[0-9]+$ && "$mx" =~ ^[0-9]+$ ]] && [ "$mn" -ge 1 ] && [ "$mx" -ge "$mn" ] || fail "team1/main.tf: api_count は1以上、api_max_count は api_count 以上の整数に（今 $mn・$mx）"
# 規定値（12/9 藤原さん「アプリの台数は1台に固定・絶対にいじらせない」。12/10）：チームは api_count＝api_max_count＝1（自動で増やさない）。
# master は見せる用で自動増減（上限 4）のまま。なので api_max_count だけは master と比べない（docs/contest-register.md の fixed_api_max_count）
[ "$mn" = 1 ] && [ "$mx" = 1 ] || fail "team1/main.tf: チームの台数は規定値で1に固定（api_count = 1・api_max_count = 1。今 $mn・$mx）"
[ "$(settings team1/main.tf | grep -v '^api_max_count=')" = "$(settings ../master/main.tf | grep -v '^api_max_count=')" ] || fail "master と team1 の大会前に決める値が違う（master/main.tf と teams/team1/main.tf を同じ値に。api_max_count だけは別）"
[ "$bad" = 0 ] && echo "チーム環境：6つ揃っている" || exit 1
