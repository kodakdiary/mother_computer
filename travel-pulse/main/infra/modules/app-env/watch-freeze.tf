# 締め切り後のアプリのログインの凍結（12/10 藤原さん「0:00 に人の作業なしで自動で閉じる」）。運営専用。説明は docs/watch.md「13.」
# 見張り（watch.tf）のタスクが、締め切り（from）から最後の売上の流し込みの終わり（until）まで、毎回 参加者のログインを止め直す
# （一覧は ops/watch/src/freeze.ts。審査用 judge-* と運営のユーザーは入っていない）。until の後も止めたまま（戻すのは採点の後に人。ops/app-logins.sh enable）。
# 時刻は書き写さない：from は参加者の許可セットの DenyAllAfterContestEnd（ops/policy/participant-permset.json。CI の ops/test/freeze-test.sh が決まった値と突き合わせる）、
# until は負荷配信の予定（ops/contest/schedule.json の最後の夜の window.to）。予行で上書きできるのは team6 だけ（下の precondition）。

locals {
  freeze_permset    = jsondecode(file("${path.module}/../../../ops/policy/participant-permset.json"))
  freeze_statements = [for s in local.freeze_permset.Statement : s if try(s.Sid, "") == "DenyAllAfterContestEnd"]
  freeze_policy_at  = try(local.freeze_statements[0].Condition.DateGreaterThanEquals["aws:CurrentTime"], "")
  freeze_schedule   = jsondecode(file("${path.module}/../../../ops/contest/schedule.json"))
  freeze_last_until = "${local.freeze_schedule.nights[length(local.freeze_schedule.nights) - 1]}T${local.freeze_schedule.window.to}:00+09:00"

  freeze_rehearsal = var.watch.freeze_from != "" || var.watch.freeze_until != ""
  freeze_from      = var.watch.freeze_from != "" ? var.watch.freeze_from : local.freeze_policy_at
  freeze_until     = var.watch.freeze_until != "" ? var.watch.freeze_until : local.freeze_last_until
  # 参加者のいる環境（team1〜6）だけ。master は見張りが on でも止めない
  freeze_on = var.watch.on && var.watch.freeze_logins && can(regex("^tp-team[1-6]$", var.name))
  freeze_env = concat(
    [{ name = "WATCH_FREEZE", value = local.freeze_on ? "on" : "off" }],
    local.freeze_on ? [
      { name = "WATCH_FREEZE_FROM", value = local.freeze_from },
      { name = "WATCH_FREEZE_UNTIL", value = local.freeze_until },
      { name = "WATCH_FREEZE_POOL", value = aws_cognito_user_pool.this.id },
    ] : [],
  )
}

# 見張りのタスクの役割に足す：自分のチームのユーザープールだけ・止める時刻から（コードの誤りでも早くは止められない）。
# 一覧（ListUsers）・戻す（AdminEnableUser）・作る・消す・パスワードは渡さない
resource "aws_iam_role_policy" "watch_freeze" {
  count = local.freeze_on ? 1 : 0
  name  = "ops-watch-freeze-logins"
  role  = aws_iam_role.watch[0].id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Sid    = "FreezeAppLogins"
      Effect = "Allow"
      Action = [
        "cognito-idp:AdminGetUser",
        "cognito-idp:AdminDisableUser",
        "cognito-idp:AdminUserGlobalSignOut",
      ]
      Resource  = aws_cognito_user_pool.this.arn
      Condition = { DateGreaterThanEquals = { "aws:CurrentTime" = local.freeze_from } }
    }]
  })

  lifecycle {
    precondition {
      condition     = length(local.freeze_statements) == 1 && can(regex("^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$", local.freeze_policy_at))
      error_message = "ops/policy/participant-permset.json に DenyAllAfterContestEnd（aws:CurrentTime の …Z）がちょうど1つ無い（ログインの凍結の時刻を読めない）。"
    }
    precondition {
      condition     = !local.freeze_rehearsal || (var.name == "tp-team6" && can(regex("^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$", var.watch.freeze_from)) && can(regex("^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$", var.watch.freeze_until)))
      error_message = "ログインの凍結の時刻の上書き（watch.freeze_from・freeze_until）は team6 の予行だけ・両方そろえて UTC（…Z）で（docs/watch.md「13.」）。"
    }
    precondition {
      condition     = try(timecmp(local.freeze_from, local.freeze_until) < 0, false)
      error_message = "ログインの凍結は freeze_from < freeze_until（RFC3339）。"
    }
    precondition {
      condition     = try(timecmp(var.watch.end, local.freeze_until) > 0, false)
      error_message = "見張りの終わり（watch.end）がログインの凍結の終わり（until）より前。until まで止め直しを続けられない（戻されたログインを止め直せない）。end を後ろにするか freeze_logins = false。"
    }
  }
}
