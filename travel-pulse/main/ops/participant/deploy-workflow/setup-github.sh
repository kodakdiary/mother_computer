#!/usr/bin/env bash
# 運営専用。チームの GitHub Environment と参加者用デプロイの Variables を照合・設定する。
set -euo pipefail

die() { printf '%s\n' "$*" >&2; exit 1; }

team=${1:-}
[[ "$team" =~ ^team[1-6]$ ]] || die "使い方: $0 teamN [--apply DEPLOY_ROLE_ARN EXECUTION_ROLE_ARN GITHUB_OIDC_SUBJECT]"
mode=${2:-}
case "$mode:$#" in
  :1|--apply:5) ;;
  *) die "使い方: $0 teamN [--apply DEPLOY_ROLE_ARN EXECUTION_ROLE_ARN GITHUB_OIDC_SUBJECT]" ;;
esac

root=$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)
# shellcheck source=../../lib/envmap.sh
source "$root/ops/lib/envmap.sh"
envmap_load
account=$(envmap_get "$team" account)
[[ "$(envmap_get "$team" region)" == ap-northeast-1 && "$account" != "$(envmap_get ops account)" ]] \
  || die "$team のアカウントまたはリージョンがチーム専用の値ではありません。"

export GH_PROMPT_DISABLED=1
repo="mother-computer/techcon-2026-MothCom-Travel-team0${team#team}"
environment="$team-deploy"
repo_path="repos/$repo"
environment_path="$repo_path/environments/$environment"

identity=$(gh api "$repo_path" --jq '[.full_name,.private,.default_branch,.owner.id,.id,.permissions.admin] | @tsv')
IFS=$'\t' read -r actual_repo private branch owner_id repo_id admin <<<"$identity"
[[ "$actual_repo" == "$repo" && "$private" == true && "$branch" == main && "$admin" == true &&
   "$owner_id" =~ ^[0-9]+$ && "$repo_id" =~ ^[0-9]+$ ]] \
  || die "$repo の正式名、非公開、既定ブランチまたは管理権限を確認できません。"

oidc=$(gh api "$repo_path/actions/oidc/customization/sub" \
  --jq '[.use_default,.use_immutable_subject,.sub_claim_prefix] | @tsv')
IFS=$'\t' read -r default_subject immutable_subject prefix <<<"$oidc"
[[ "$default_subject" == true && "$immutable_subject" == true &&
   "$prefix" == "repo:mother-computer@$owner_id/${repo#*/}@$repo_id" ]] \
  || die "GitHub が返した OIDC の設定を $repo の不変 ID と照合できません。"
subject="$prefix:environment:$environment"

deploy_role="arn:aws:iam::$account:role/participant-$team-deploy"
[[ "$team" != team6 ]] || deploy_role="arn:aws:iam::$account:role/team06-github-deploy"
execution_role="arn:aws:iam::$account:role/participant-$team-execution"
if [[ "$mode" == --apply ]]; then
  [[ "$3" == "$deploy_role" && "$4" == "$execution_role" && "$5" == "$subject" ]] \
    || die "適用済み Terraform の出力と、$team の GitHub・AWS の対応が一致しません。"
fi

main_sha=$(gh api --paginate "$repo_path/branches" --jq '.[] | select(.name == "main") | .commit.sha')
printf 'GitHub: %s (main: %s)\nAWS: %s / ap-northeast-1\nOIDC subject (GitHub 設定から照合): %s\n' \
  "$repo" "${main_sha:-作成前}" "$account" "$subject"

environments=$(gh api --paginate "$repo_path/environments" --jq '.environments[].name')
if ! grep -Fxq "$environment" <<<"$environments"; then
  if [[ "$mode" == --apply ]]; then
    printf '%s\n' '{"deployment_branch_policy":{"protected_branches":false,"custom_branch_policies":true}}' |
      gh api --method PUT "$environment_path" --input - --silent
  else
    printf 'Environment: %s を作成し、main ブランチだけを許可\n' "$environment"
  fi
fi

if [[ "$mode" == --apply ]] || grep -Fxq "$environment" <<<"$environments"; then
  rules=$(gh api "$environment_path" --jq \
    '(.deployment_branch_policy.custom_branch_policies == true and .deployment_branch_policy.protected_branches == false and [.protection_rules[] | select(.type != "branch_policy")] == [])')
  [[ "$rules" == true ]] || die "$environment の既存の保護設定を確認してください。必要な設定は main のみ、承認者と待機時間なしです。"

  branch_rules=$(gh api --paginate "$environment_path/deployment-branch-policies" \
    --jq '.branch_policies[] | [.name,.type] | @tsv')
  if [[ -z "$branch_rules" && "$mode" == --apply ]]; then
    gh api --method POST "$environment_path/deployment-branch-policies" -f name=main -f type=branch --silent
    branch_rules=$(gh api --paginate "$environment_path/deployment-branch-policies" \
      --jq '.branch_policies[] | [.name,.type] | @tsv')
  fi
  if [[ "$branch_rules" == $'main\tbranch' ]]; then
    printf 'Environment: %s / main ブランチのみ / 承認者なし\n' "$environment"
  elif [[ -z "$branch_rules" && "$mode" != --apply ]]; then
    printf 'Environment: %s に main ブランチを登録予定\n' "$environment"
  else
    die "$environment の許可対象を確認してください（main ブランチ 1 件が必要）。"
  fi
fi

declare -A expected=(
  [TP_AWS_ACCOUNT_ID]="$account"
  [TP_APP_NAME]="tp-$team"
  [TP_REPO_PREFIX]="participant-$team"
  [TP_DEPLOY_ROLE_ARN]="$deploy_role"
  [TP_EXECUTION_ROLE_ARN]="$execution_role"
  [TP_DEPLOY_ENVIRONMENT]="$environment"
)
keys=(TP_AWS_ACCOUNT_ID TP_APP_NAME TP_REPO_PREFIX TP_DEPLOY_ROLE_ARN TP_EXECUTION_ROLE_ARN TP_DEPLOY_ENVIRONMENT)
variables=$(gh api --paginate "$repo_path/actions/variables" --jq \
  '.variables[] | select(.name | startswith("TP_")) | [.name,.value] | @tsv')
for key in "${keys[@]}"; do
  if grep -Fxq "$key"$'\t'"${expected[$key]}" <<<"$variables"; then
    printf '%s: 照合済み\n' "$key"
  elif [[ "$mode" == --apply ]]; then
    gh variable set "$key" --body "${expected[$key]}" --repo "$repo"
    value=$(gh api "$repo_path/actions/variables/$key" --jq '.value')
    [[ "$value" == "${expected[$key]}" ]] || die "$key は更新後の値を確認できません。"
    printf '%s: 設定・照合済み\n' "$key"
  else
    printf '%s: 要設定\n' "$key"
  fi
done
