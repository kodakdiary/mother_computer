# 12/14の予行後、運営タスクからだけ呼ぶ。通常の手動経路はこのファイルを使用しない。
nightly_guard() {
  local result
  if ! result=$(node "$ROOT/ops/reset/after-rehearsal.mjs" "$1" "$E" "$ACCT" "$AFTER" "$RUNID" 2>&1); then
    # 起動元は標準エラーを破棄する場合もある。既存記録を上書きしない。
    (set -C; printf '%s\n' "${result:0:500}" > "$OUT/$RUNID-$1.error")
    echo "予行後の確認が不成立（$1）" >&2
    return 1
  fi
  printf '%s' "$result"
}

nightly_prepare() {
  local result
  [[ $ACCT =~ ^[0-9]{12}$ && $REGION = ap-northeast-1 && $prof = "tp-$E" ]] || return 1
  HOME=$(mktemp -d /tmp/rehearsal.XXXXXXXXXX) || return 1
  export HOME AWS_CONFIG_FILE="$HOME/config" AWS_SHARED_CREDENTIALS_FILE="$HOME/no-credentials"
  export AWS_MAX_ATTEMPTS=1 AWS_IGNORE_CONFIGURED_ENDPOINT_URLS=true AWS_PAGER='' AWS_CLI_AUTO_PROMPT=off
  export TP_RESET_NIGHTLY=1 TP_RESET_HEALTH_TARGETS="$HOME/targets.json" TP_INVENTORY_RELEASE="$HOME/inventory.json"
  cat > "$AWS_CONFIG_FILE" <<EOF || return 1
[profile techcon]
region = ap-northeast-1
[profile tp-$E]
region = ap-northeast-1
role_arn = arn:aws:iam::$ACCT:role/tp-$E-nightly-reset
credential_source = EcsContainer
duration_seconds = 3600
EOF
  result=$(nightly_guard prepare) || return 1
  read -r TP_RESET_HEALTH_TASK_ARN TP_RESET_HEALTH_SHA256 TP_INVENTORY_SHA256 \
    APPROVED_API APPROVED_WATCH RESET_API RESET_API_DIGEST WATCH_DIGEST <<< "$result" || return 1
  export TP_RESET_HEALTH_TASK_ARN TP_RESET_HEALTH_SHA256 TP_INVENTORY_SHA256
  [ -n "$WATCH_DIGEST" ] || return 1
}

# 送信予定と受付結果を別々に残す。応答不明時は問い合わせだけを行い、作成はやり直さない。
nightly_task() {
  local step=$1 cluster=$2 definition=$3 net=$4 overrides=$5 request="$RUNID-$1" id
  if [ "$cluster" = "$C-ops-watch" ]; then nightly_guard watch || return 1
  else nightly_guard deadline || return 1; fi
  printf '%s\n' "$request" > "$OUT/$step.request" || return 1
  if ! id=$(aws ecs run-task --cluster "$cluster" --task-definition "$definition" --launch-type FARGATE \
      --network-configuration "$net" --overrides "$overrides" --started-by "$request" --client-token "$request" \
      --query 'tasks[0].taskArn' --output text) || ! [[ $id == "arn:aws:ecs:$REGION:$ACCT:task/$cluster/"* ]]; then
    say "$step の応答が不明。起動実績を確認し、再送せず停止します"
    aws ecs list-tasks --cluster "$cluster" --started-by "$request" --output json > "$OUT/$step.unknown.json" || return 1
    return 1
  fi
  printf '%s\n' "$id" > "$OUT/$step.task" || return 1
  printf '%s\n' "$id"
}

nightly_digest() {
  local cluster=$1 tid=$2 container=$3 digest=$4 actual
  actual=$(aws ecs describe-tasks --cluster "$cluster" --tasks "$tid" \
    --query "tasks[0].containers[?name=='$container'].imageDigest | [0]" --output text) || return 1
  [ "$actual" = "$digest" ] || { say "$container の実行イメージが承認版と違います"; return 1; }
}
