# 環境ごとのロック（12/9 GPT の再レビュー⑪）：同じ環境で ops/reset.sh・ops/score.sh・ops/partner-check.mjs を同時に流さない。
# 形：ops/.out/<環境>/env.lock というフォルダを mkdir で作れた者が持ち主（mkdir は原子的）。中の owner に
#     「pid コマンド 開始時刻 合言葉」を書く。node 側（ops/partner-check.mjs）も同じ形で取る。
# 取れなければ止まり、持ち主を出す。持ち主が動いていないように見えても自動では消さない（止まる側に倒す）。
# 消すのは、人が持ち主の処理が終わっていると確かめてから（使い方は止まったときの表示に出る）。
# 使い方: . ops/lib/envlock.sh; envlock_take <ops/.out/環境> <コマンド名> || return 2 … envlock_release <ops/.out/環境>
# 合言葉 ENVLOCK_TOKEN は、この処理が取ったロックだけを外すためのもの（他人のロックを外さない）。

envlock_take() {
  local out=$1 cmd=$2 lock=$1/env.lock owner
  mkdir -p "$out" 2>/dev/null || { echo "ロックの置き場 $out を作れない"; return 2; }
  if ! mkdir "$lock" 2>/dev/null; then
    owner=$(cat "$lock/owner" 2>/dev/null) || owner='（持ち主の記録を読めない。取った直後か、途中で落ちた）'
    echo "止めました: この環境はほかの処理が使っている（$lock。持ち主: $owner）。"
    echo "  初期化（ops/reset.sh）・採点（ops/score.sh）・掲載施設向け画面の確認（ops/partner-check.mjs）は、同じ環境で同時に流さない。"
    echo "  持ち主の処理が終わっている（落ちた）と確かめたら、rm -r \"$lock\" で消してから流し直す。消した後は、初期化から流し直す。"
    return 2
  fi
  ENVLOCK_TOKEN="$$-${RANDOM}${RANDOM}-$(date +%s)"
  if ! printf '%s %s %s %s\n' "$$" "$cmd" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$ENVLOCK_TOKEN" > "$lock/owner"; then
    rmdir "$lock" 2>/dev/null; echo "ロックの持ち主を書けない（$lock/owner）"; return 2
  fi
  return 0
}

envlock_release() {
  local lock=$1/env.lock tok
  [ -n "${ENVLOCK_TOKEN:-}" ] || return 0
  [ -d "$lock" ] || return 0
  tok=$(awk '{print $NF}' "$lock/owner" 2>/dev/null)
  if [ "$tok" != "$ENVLOCK_TOKEN" ]; then
    echo "（ロック $lock の持ち主が自分ではないので外さない）"; return 0
  fi
  rm -f "$lock/owner"; rmdir "$lock" 2>/dev/null
  ENVLOCK_TOKEN=
  return 0
}
