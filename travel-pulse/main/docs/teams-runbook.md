# チーム環境（6チーム分）の立て方・消し方

前提・共通の手順（ログイン・イメージの置き方・管理画面ユーザーの作り方・負荷試験）は **docs/master-runbook.md** と同じ。
反映は [AGENTS.md 第4章](../AGENTS.md) に従う。12/13 夜の包括承認の対象は、今回の既定計画内の反映に限る。環境全体の削除を含まない。
**まとめて扱うときは運営用の道具 `ops/teams.sh`（docs/ops-tool.md）を使う**：計画の検査（他チーム名・NAT）・並列の反映・消え残りの確認（25種類）・管理ユーザーをまとめて作る。下の手順は道具の中身と同じことを1チームずつ手で行う方法。

## 作り
- `infra/teams/team1`〜`team6`：中身は同じ。チーム名・番号・Stack タグはフォルダ名から決まる（違うのは versions.tf の backend の key の1行だけ。backend には変数が使えないため）。部品はマスターと同じ `infra/modules/app-env`
- **チームごとに別の state**（`teams/teamN/terraform.tfstate`）。大会中に1チームだけ作り直しても、他チームが直した内容を巻き戻さない
- 名前は `tp-team1` など、VPC は `10.11.0.0/16`〜`10.16.0.0/16`（マスターは `10.0.0.0/16`）。チーム同士は別 VPC で、DB・キャッシュ・キュー・Cognito もチームごと
- 6つが揃っているかは `bash infra/teams/check-same.sh`（PR で自動。片方だけ直す・lock のずれ・余分なフォルダ・key の指し間違いで止まる）。**直すときは team1 だけを直して `bash infra/teams/sync.sh`**（team2〜6 を作り直して検査まで流す）
- 参加者の AWS 権限（小鷹さんと決める・docs/kodaka-agenda.md A2）は未実装。決まったら各チームに足す

## 立てる（例：team1）
```bash
export AWS_PROFILE=techcon
MYIP=$(curl -s https://checkip.amazonaws.com)/32
TAG=<ECR に置いたタグ>   # master-runbook の 2.
cd infra/teams/team1 && $TF init
$TF plan -var "allowed_cidrs=[\"$MYIP\"]" -var "image_tag=$TAG" -out=tfplan   # ← 一覧を藤原さんか小鷹さんに見せて OK をもらう
$TF apply tfplan
$TF output url
```
管理画面のユーザー・負荷試験は master-runbook の 4.・6.（`infra/master` を `infra/teams/teamN` に読み替え）。

## 確かめる（テストで立てたとき）
- 各チームの URL で `/api/health` が通り、画面が出る
- **チーム同士が混ざらない**：team1 で予約した予約番号が team2 の予約確認で見つからない／team1 の管理画面ユーザーで team2 の管理画面に入れない
- 費用：`aws resourcegroupstaggingapi get-resources --tag-filters Key=Stack,Values=team1` で、立てた物がそのチームのタグだけで見つかる

## 消す
```bash
cd infra/teams/team1 && $TF destroy -var "allowed_cidrs=[\"$MYIP\"]"
```
消えたかの確認：上の `get-resources` が空（**反映に時間がかかる**。消した直後は ECS（INACTIVE で残る・費用なし）・セキュリティグループの規則・Cognito などが数十個出続ける）。すぐ確かめるなら種類ごとに直接見る：`aws ec2 describe-vpcs`・`aws rds describe-db-instances`・`aws rds describe-db-snapshots`（自動バックアップの控えは DB を消して約2分後に消える）・`aws elbv2 describe-load-balancers`・`aws elasticache describe-replication-groups`・`aws cognito-idp list-user-pools --max-results 20`・`aws sqs list-queues`・`aws logs describe-log-groups --log-group-name-prefix /tp-team`（Git Bash では `MSYS_NO_PATHCONV=1` を付ける。付けないと /tp-team がパスに書き換わって失敗する）

消すのが途中で失敗したら（鍵が残る・errored.tfstate ができる）、master-runbook.md 7章「消すのが途中で失敗したら」と同じ手順。読み替え：場所は `infra/teams/teamN`、鍵は `teams/teamN/terraform.tfstate.tflock`、実物を見るときは `tp-teamN`・Stack=teamN で絞る（他のチームが動いていることがある）。

**常時起動（`ephemeral = false`）にした後に消すとき**は、DB と Cognito に削除保護が入っているので、そのまま destroy すると失敗する（12/2 に master で、保護中は DB・Cognito とも削除が拒否されることを確認）。
0. 大会のデータを残したいときだけ、先に手で控えを取る：`aws rds create-db-snapshot --db-instance-identifier tp-teamN-db --db-snapshot-identifier tp-teamN-db-keep` → できるまで待つ `aws rds wait db-snapshot-available --db-snapshot-identifier tp-teamN-db-keep`（待たずに次へ進むと、DB が控えを取っている途中で変更・削除が失敗するおそれ。残すかは運営が決める。控えは1つ最大で月約300円）
1. 部品を呼ぶ `ephemeral` を true に戻して `sync.sh` → 各チームで plan → apply。plan は「変える 2・作る 0・消す 0」になる（master で確認。Cognito と DB の削除保護を外す、DB の skip_final_snapshot が true になる）
2. destroy（`ops/teams.sh plan-destroy` → apply → `gone`）。**最終スナップショット `tp-teamN-db-final` は残らない**（手順1で「最後に控えを取らない」に戻るため。12/2 に master で確認）。0. で取った控えは残る（`gone` の「DB のスナップショット」に1つ出て「消え残りあり」になるが、意図して残したもの。控えが消えるのを最大5分待ってから表を出すので、止まったように見えても待つ。控えには Stack タグも付くので、上の get-resources も空にならない）。要らなくなったら `aws rds delete-db-snapshot --db-snapshot-identifier tp-teamN-db-keep`

## 注意
- **VPC の上限は1リージョン10**（11/30 に引き上げ済みを確認。既定 VPC で1つ使用）。マスター＋6チーム（計8つ）を同時に立てられる
- 常時起動（12/10〜）の前に `ephemeral = false`（削除保護・誤って消したときの最終スナップショット）に切り替える。team1 を直して `sync.sh` で6つ同時に（master は sync.sh の対象外。`infra/master/main.tf` の `ephemeral` を別に直す）
- 常時起動で立てたら、DB パスワードの自動変更を止める：`ops/teams.sh rotation-off <環境...>` → `ops/teams.sh rotation all` で立てた環境が全部 OK を確かめる（「--」は立っていない環境。止めないと 12/17 ごろに変わり、殺到時に一部がエラーになる。台帳 L-12・相談 C2。障害に使うと決まったら止めない）
- 最終スナップショット `tp-teamN-db-final` ができてしまったとき（常時起動のまま削除保護を別の方法で外して消した場合）は、次に常時起動する前に消す。同じ名前が残っていると、次の destroy が失敗する
- **アカウント全体の上限**：Fargate の vCPU はマスター・全チームで共有（最大 7環境×6台×0.25vCPU＝10.5vCPU）。常時起動の前に Service Quotas で上限を確認する
- **イメージは新しい20個だけ残る**（infra/shared の自動削除）。チームが動かしているタグが消えると、台数が増えるときにイメージを取れず失敗する。大会中にイメージを何度も置く運用なら数を見直す（台帳 L-32）
