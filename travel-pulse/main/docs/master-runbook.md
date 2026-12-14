# マスター環境の立て方・消し方（短時間テスト用）

前提：`aws sso login --profile techcon` 済み。Terraform・Docker は手元。
**apply / destroy は藤原さんか小鷹さんがその都度 OK した場合だけ**（AGENTS.md 4章）。秘密の値は画面に出さない。
アプリを載せて立てる・版の入れ替え・状態の確認・管理ユーザー・通常の消し方と消え残りの確認は、運営用の道具でもできる（`ops/teams.sh plan master --tag <タグ>` → OK → 表の案内の `apply master=<番号>`、`status`・`gone master`・`admin-add`。docs/ops-tool.md）。アプリ0台の土台・負荷試験・途中で失敗したときの復旧（7章）は道具の外。

```bash
export AWS_PROFILE=techcon
TF=terraform   # PATH に無い場合は WinGet の terraform.exe を指定
```

## 1. 共通（イメージ置き場）— 初回だけ。消さない
```bash
cd infra/shared && $TF init && $TF plan -out=tfplan && $TF apply tfplan
```

## 2. イメージを作って置く
タグは git のコミット（同じタグの上書きは禁止の設定）。Mac（Apple シリコン）でも動くよう `--platform linux/amd64` を付ける。
```bash
TAG=$(git rev-parse --short HEAD)
REG=481116707014.dkr.ecr.ap-northeast-1.amazonaws.com
# Windows の Docker Desktop は ECR の長い一時パスワードを保存できない（"The stub received bad data"）。
# 作業の間だけの設定場所に直接書いて、終わったら消す（値は画面に出さない）
export DOCKER_CONFIG="$(mktemp -d)"
AUTH=$(printf 'AWS:%s' "$(aws ecr get-login-password)" | base64 -w0)
printf '{"auths":{"%s":{"auth":"%s"}}}' "$REG" "$AUTH" > "$DOCKER_CONFIG/config.json"; unset AUTH
for s in api web; do
  docker build --platform linux/amd64 -t $REG/travel-pulse/$s:$TAG app/$s && docker push $REG/travel-pulse/$s:$TAG
done
rm -rf "$DOCKER_CONFIG"; unset DOCKER_CONFIG
```

## 3. マスターの土台を立てる（アプリは0台）— DB とキャッシュで15分ほどかかる
```bash
MYIP=$(curl -s https://checkip.amazonaws.com)/32
cd infra/master && $TF init
$TF plan -var "allowed_cidrs=[\"$MYIP\"]" -out=tfplan   # ← 一覧を藤原さんか小鷹さんに見せて OK をもらう
$TF apply tfplan
```

## 4. 管理画面のログインユーザーを作る（Cognito。パスワードは表示しない）
利用者が自分で登録する仕組みは無い。運営が作り、`staff` グループに入れた人だけが管理画面に入れる。
```bash
POOL=$($TF output -raw user_pool_id)
```
人（管理者）用。**次の1行だけを先に実行して入力する**（まとめて貼ると、後ろの行が入力として吸われる）。仮パスワードは画面に出ない。
```bash
read -rp 'ユーザー名: ' U; read -rsp '仮パスワード（12文字以上・大小英字・数字・記号）: ' P; echo
```
入力が済んだら作る。初回ログイン時に本人が新しいパスワードに変える。
```bash
aws cognito-idp admin-create-user --user-pool-id $POOL --username "$U" --temporary-password "$P" --message-action SUPPRESS >/dev/null
aws cognito-idp admin-add-user-to-group --user-pool-id $POOL --username "$U" --group-name staff
unset P
```
- 作ったユーザーの確認：`aws cognito-idp list-users-in-group --user-pool-id $POOL --group-name staff --query 'Users[].Username'`
- パスワードを忘れたら：運営が上と同じく `read -rsp` で仮パスワードを入れ、`aws cognito-idp admin-set-user-password --user-pool-id $POOL --username "$U" --password "$P" --no-permanent` で再設定する（メールでの再設定は無い）

## 5. アプリを動かす
```bash
$TF plan -var "allowed_cidrs=[\"$MYIP\"]" -var "image_tag=$TAG" -out=tfplan && $TF apply tfplan
$TF output url
```

## 6. 確かめる
```bash
URL=$($TF output -raw url)
curl -s $URL/api/health
POOL=$($TF output -raw user_pool_id)
cd ../../app/loadtest
# 試験用の管理者を使い捨てで作る（パスワードは乱数で環境変数に入れるだけ・表示しない。試験後に消す）
# 途中で止めて消し忘れたら：aws cognito-idp list-users-in-group --user-pool-id $POOL --group-name staff で loadtest-* を探して admin-delete-user
export LOADTEST_USERNAME=loadtest-$(date +%s)
export LOADTEST_PASSWORD="Lt-$(node -e "process.stdout.write(require('crypto').randomBytes(18).toString('base64url'))")-9a"
aws cognito-idp admin-create-user --user-pool-id $POOL --username $LOADTEST_USERNAME --message-action SUPPRESS >/dev/null
aws cognito-idp admin-set-user-password --user-pool-id $POOL --username $LOADTEST_USERNAME --password "$LOADTEST_PASSWORD" --permanent
aws cognito-idp admin-add-user-to-group --user-pool-id $POOL --username $LOADTEST_USERNAME --group-name staff
node run.ts browse --base $URL --allow-remote --concurrency 10 --duration 30
node run.ts rush   --base $URL --allow-remote --clients 200 --quota 20
node run.ts check  --base $URL --allow-remote --days 60
aws cognito-idp admin-delete-user --user-pool-id $POOL --username $LOADTEST_USERNAME
unset LOADTEST_USERNAME LOADTEST_PASSWORD
```

## 7. 消す（共通のイメージ置き場は残す）
```bash
cd infra/master && $TF destroy -var "allowed_cidrs=[\"$MYIP\"]"
```
消えたかの確認：`aws resourcegroupstaggingapi get-resources --tag-filters Key=Stack,Values=master --query 'ResourceTagMappingList[].ResourceARN'` が空（数分の反映遅れあり）。

### 消すのが途中で失敗したら（12/1 に実際に起きた）
例：`timeout while waiting for resource to be gone`（ElastiCache の削除は45分を超えることがある）の後に、
`Failed to persist state to backend`・`Error releasing the state lock` が出て、手元に `errored.tfstate` が残った。
**2〜4 は state か AWS を変えるので、1つずつ藤原さんか小鷹さんの OK を取ってから**（まとめての OK ではない。1・5 は見るだけ）。
0. 新しいシェルなら、冒頭の `export AWS_PROFILE`・`TF=`、3 の `MYIP=` をやり直す。`cd infra/master` して `pwd` で場所を確かめる（force-unlock・state push は今いるフォルダの state に効く）。`aws sts get-caller-identity` が通る（ログイン・名前解決が戻った）ことを確かめる。
1. AWS の実物を種類ごとに直接見る。teams-runbook.md「消す」の確認コマンド（VPC・RDS・スナップショット・ALB・ElastiCache・Cognito・SQS・ロググループ）に加えて、ENI・EIP・NAT（`aws ec2 describe-network-interfaces`・`describe-addresses`・`describe-nat-gateways`）、`aws secretsmanager list-secrets`（DB のパスワード。DB が途中で止まると残りうる）、`aws iam list-roles --query "Roles[?starts_with(RoleName,'tp-master')].RoleName"`、`aws cloudwatch describe-alarms --alarm-name-prefix tp-master`。費用がかかる物（NAT・EIP・RDS・ElastiCache）を先に。ロール・ロググループが残ると次の apply で名前がぶつかる。
2. 鍵を外す：エラーに出た鍵の ID・作成者・時刻が今回の destroy のものか確かめ、他の端末と Actions（PR の terraform-plan）で terraform が動いていないことを確かめてから `$TF force-unlock -force <鍵の ID>`（動いている最中に外すと state が二重に書かれる）。
3. 手元の記録を S3 に戻す：push の前に `$TF state list -state=errored.tfstate` で中身を見て 1 の実物と突き合わせる（手元の方が実物に近いときだけ）→ `$TF state push errored.tfstate`。**lineage や serial で拒否されたら `-force` を付けずに止まって相談**（別の環境の state か古いファイルの可能性）。state バケットは版を残すので、間違えても S3 の前の版から戻せる。push できたら `$TF state list` で S3 に入ったことを確かめ、**その時点で errored.tfstate（秘密が入りうる）を消す**。
4. ElastiCache が削除中なら、`aws elasticache describe-replication-groups` で見つからなくなるのを待つ。それからもう一度消す計画を作って見せる：`$TF plan -destroy -var "allowed_cidrs=[\"$MYIP\"]" -out=gone.plan` → OK → `$TF apply gone.plan`。
5. 1 と同じ種類を直接確かめ、`$TF state list` が空なら plan のファイルを消す。
待ち時間の超過だけ（state は保存できた）なら、2・3 は要らない。4 からやり直す。

## 注意
- 常時起動（`ephemeral = false`）にするのは `infra/master/main.tf` の `ephemeral`（sync.sh の対象外）。その後の消し方は teams-runbook の「常時起動（`ephemeral = false`）にした後に消すとき」を `tp-master`・`infra/master` に読み替える（12/2 に master で試験済み）
- **Git Bash では `/tp-master/...` のようなロググループ名がパス変換で壊れる**：`MSYS_NO_PATHCONV=1` を付ける。
- **入れ替え直後のログには古い版のログが混ざる**：新しい版だけ見るときは、動いているタスク ID のログストリームを指定する。
- 手元の PC の時計がずれていても、負荷試験の rush はサーバーの時計に合わせて動く（ずれが2秒以上なら表示される）。
- **負荷試験の最中に apply しない**：API の台数が最小（api_count）に戻る。
- **DB のパスワードは RDS が7日ごとに自動で変える**：動いているアプリは古いパスワードのままなので、変わった直後に一時的にエラー→自動で入れ替わる。常時起動（12/10〜）の前に、ローテーションを止めるか、変更時にアプリを再起動する仕組みを決める（STATUS.md 要決定）。
- GitHub Actions からの apply は `infra/shared` だけ。`infra/master` は変数（IP・タグ）が要るため手元から。
- コマンドの引数に入れたパスワードは、その PC のプロセス一覧からは見える（画面・ログには出ない）。共用 PC では実行しない。
- **管理画面のトークンは HTTP で流れる**：ログインのパスワードはブラウザから Cognito へ直接（HTTPS）送るが、ログイン後のトークン（最長1時間有効）は ALB まで HTTP。HTTPS 化（ドメイン・証明書）は要決定（STATUS.md）。それまでは `allowed_cidrs` で開ける相手を絞る。
- RDS の証明書（rds-ca.pem）はビルド時に AWS 公式から取得（固定はしていない。AWS が証明書を追加すると中身が変わる）。
