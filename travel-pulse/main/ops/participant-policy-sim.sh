#!/usr/bin/env bash
# 参加者の許可セットの案（ops/policy/participant-permset.json ＋ AWS 管理の ReadOnlyAccess）を、AWS の模擬判定（IAM の
# simulate-custom-policy）で「できる／できない」の一覧どおりかを確かめる（チーム別アカウント案 P4）。見るだけ・資源を作らない・費用なし。
#   AWS_PROFILE=techcon ops/participant-policy-sim.sh
# 注意：模擬判定は許可セットの中身だけを見る。SCP・置き場や S3 の側の許可・許可の境界は入らない
# （置き場が実行ロールにしか許していないことは infra/shared と ops/acct-check.sh、最後は ops/participant-check.sh で実際の参加者で見る）。
# 何を許し何を止めるかは人が決める（AGENTS.md 1章）。この一覧は docs/participant-permissions.md の案と同じ
set -uo pipefail
export PYTHONUTF8=1   # Windows の aws が日本語を Shift-JIS で出すのを UTF-8 に（ops/lib/envmap.sh・12/13 朝）
main() {
  local ROOT; ROOT=$(cd "$(dirname "$0")/.." && pwd)
  AWS=${AWS_CLI:-aws}
  export AWS_PAGER="" MSYS_NO_PATHCONV=1 AWS_REGION=${AWS_REGION:-ap-northeast-1}
  local TEAM=333333333333 OPS=481116707014 R=ap-northeast-1
  # AWS 管理の ReadOnlyAccess は大きすぎて模擬判定に渡せない（16万文字。コマンドの引数にも載らない）。そこで2通りで見る：
  #   ①最悪の土台（すべて許す）＋案：止めるものが「案の拒否」で止まり、課題の変更を止めすぎていない
  #   ②案だけ：課題で使う変更が、案の許可だけで本当にできる
  # ReadOnlyAccess は AWS が「見るだけ」と定めたもの。その中で止めたいもの（運営の置き場など）は①の拒否で止まる
  local np_ours
  np_ours=$(cat "$ROOT/ops/policy/participant-permset.json") || return 2   # 中身を渡す（一覧の引数では file:// が読まれない）
  local WORST='{"Version":"2012-10-17","Statement":[{"Effect":"Allow","Action":"*","Resource":"*"}]}'
  local -a POLS=()
  local ok=0 ng=0
  # 期待（allowed / denied）・説明・操作・資源・追加の文脈（キー=値 を空白区切り）
  sim() {
    local want=$1 label=$2 action=$3 res=$4; shift 4
    local -a ctx=(ContextKeyName=aws:RequestedRegion,ContextKeyValues=$R,ContextKeyType=string
                  ContextKeyName=aws:PrincipalAccount,ContextKeyValues=$TEAM,ContextKeyType=string
                  ContextKeyName=aws:CurrentTime,ContextKeyValues=2026-12-14T12:00:00Z,ContextKeyType=date)
    local kv k v
    for kv in "$@"; do
      k=${kv%%=*}; v=${kv#*=}
      case "$k" in
        aws:RequestedRegion) ctx[0]=ContextKeyName=$k,ContextKeyValues=$v,ContextKeyType=string ;;
        aws:CurrentTime) ctx[2]=ContextKeyName=$k,ContextKeyValues=$v,ContextKeyType=date ;;
        *) ctx+=("ContextKeyName=$k,ContextKeyValues=$v,ContextKeyType=string") ;;
      esac
    done
    local got
    got=$("$AWS" iam simulate-custom-policy --policy-input-list "${POLS[@]}" --action-names "$action" --resource-arns "$res" \
      --context-entries "${ctx[@]}" --query 'EvaluationResults[0].EvalDecision' --output text 2>&1)
    got=${got//[[:space:]]/}
    local g
    # 失敗を「できない」にしない。①では「案の拒否で止まった（explicitDeny）」だけを「止まった」とする
    case "$got" in allowed) g=allowed ;; explicitDeny) g=denied ;; implicitDeny) g=implicit ;; *) g="分からない（$got）" ;; esac
    if [ "$g" = "$want" ]; then echo "OK  $label（$got）"; ok=$((ok+1)); else echo "NG  $label（期待 $want・結果 $got）"; ng=$((ng+1)); fi
  }
  echo "== ① 最悪の土台（すべて許す）＋案：課題の変更は止めすぎない・止めるものは案の拒否で止まる"
  POLS=("$WORST" "$np_ours")
  sim allowed "キューを空にする" sqs:PurgeQueue "arn:aws:sqs:$R:$TEAM:tp-team2-events"
  sim allowed "自分のアラームを作る" cloudwatch:PutMetricAlarm "arn:aws:cloudwatch:$R:$TEAM:alarm:mine-api-5xx"
  sim allowed "ダッシュボードを作る" cloudwatch:PutDashboard "arn:aws:cloudwatch::$TEAM:dashboard/mine"
  sim allowed "ログの保存期間を変える" logs:PutRetentionPolicy "arn:aws:logs:$R:$TEAM:log-group:/ecs/tp-team2-api"
  sim allowed "使っていない固定 IP を手放す" ec2:ReleaseAddress "arn:aws:ec2:$R:$TEAM:elastic-ip/eipalloc-1"
  sim allowed "使っていないディスクを消す" ec2:DeleteVolume "arn:aws:ec2:$R:$TEAM:volume/vol-1"
  sim allowed "古いスナップショットを消す" ec2:DeleteSnapshot "arn:aws:ec2:$R::snapshot/snap-1"
  sim denied "ECS の台数を変える（12/9 決定：台数・CPU は触らせない）" ecs:UpdateService "arn:aws:ecs:$R:$TEAM:service/tp-team2/api"
  sim denied "自動増減の設定を変える" application-autoscaling:PutScalingPolicy "*"
  sim denied "自動増減の対象にする" application-autoscaling:RegisterScalableTarget "*"
  sim denied "コンテナに入り込む" ecs:ExecuteCommand "arn:aws:ecs:$R:$TEAM:cluster/tp-team2"
  sim denied "ロードバランサーの健康診断を変える（12/9 決定）" elasticloadbalancing:ModifyTargetGroup "arn:aws:elasticloadbalancing:$R:$TEAM:targetgroup/tp-team2-api/1"
  sim denied "ロードバランサーの待ち時間を変える" elasticloadbalancing:ModifyLoadBalancerAttributes "arn:aws:elasticloadbalancing:$R:$TEAM:loadbalancer/app/tp-team2/1"
  sim denied "ロードバランサーの転送ルールを変える" elasticloadbalancing:ModifyRule "arn:aws:elasticloadbalancing:$R:$TEAM:listener-rule/app/tp-team2/1/2/3"
  sim denied "セキュリティグループを開ける" ec2:AuthorizeSecurityGroupIngress "arn:aws:ec2:$R:$TEAM:security-group/sg-1"
  sim denied "運営のアラームを消す" cloudwatch:DeleteAlarms "arn:aws:cloudwatch:$R:$TEAM:alarm:tp-team2-api-5xx"
  sim denied "入口（CloudFront）の設定を変える" cloudfront:UpdateDistribution "arn:aws:cloudfront::$TEAM:distribution/E1"
  sim denied "入口のパスワードを書き換える" cloudfront-keyvaluestore:PutKey "arn:aws:cloudfront::$TEAM:key-value-store/x"
  # 12/10 GPT のレビュー⑫：ReadOnlyAccess では入口のパスワードの sha256（KVS の値）が読める → 番号入りの決まった形（L-55）なら総当たりで戻せる
  sim denied "入口のパスワードの値（KVS）を読む" cloudfront-keyvaluestore:GetKey "arn:aws:cloudfront::$TEAM:key-value-store/x"
  sim denied "入口のパスワードの一覧（KVS）を読む" cloudfront-keyvaluestore:ListKeys "arn:aws:cloudfront::$TEAM:key-value-store/x"
  sim denied "入口のパスワードの置き場（KVS）の中身の要約を読む" cloudfront-keyvaluestore:DescribeKeyValueStore "arn:aws:cloudfront::$TEAM:key-value-store/x"
  sim denied "入口のパスワードの置き場（KVS）を CloudFront 側から読む" cloudfront:DescribeKeyValueStore "arn:aws:cloudfront::$TEAM:key-value-store/x"
  # 12/10 藤原さん：見張りがログの個人情報を数える検索の文面を履歴から見せない（L-110）。自分の検索は止めない
  sim denied "ログ検索の履歴を見る" logs:DescribeQueries "*"
  sim allowed "ログを自分で検索する（止めすぎない）" logs:StartQuery "arn:aws:logs:$R:$TEAM:log-group:/ecs/tp-team2-api"
  sim allowed "自分の検索の結果を読む（止めすぎない）" logs:GetQueryResults "*"
  sim denied "入口の配信（CloudFront）の詳細を見る" cloudfront:GetDistribution "arn:aws:cloudfront::$TEAM:distribution/E1"
  sim denied "入口の配信（CloudFront）の設定を見る" cloudfront:GetDistributionConfig "arn:aws:cloudfront::$TEAM:distribution/E1"
  sim denied "入口の配信（CloudFront）を一覧する" cloudfront:ListDistributions "*"
  sim denied "入口の ALB 転送ルールを見る" elasticloadbalancing:DescribeRules "*"
  sim allowed "入口の CloudFront 関数を一覧する" cloudfront:ListFunctions "*"
  sim allowed "入口の ALB とターゲットの状態を見る" elasticloadbalancing:DescribeTargetHealth "arn:aws:elasticloadbalancing:$R:$TEAM:targetgroup/tp-team2-api/1"
  sim denied "開始の1秒前は参加者の読み取りを拒否" ec2:DescribeVpcs "*" aws:CurrentTime=2026-12-13T23:59:59Z
  sim allowed "開始と同時に参加者の読み取りが通る" ec2:DescribeVpcs "*" aws:CurrentTime=2026-12-14T00:00:00Z
  local day
  for day in 14 15 16; do
    sim allowed "12/$day UTC・夜間停止の1秒前" ec2:DescribeVpcs "*" "aws:CurrentTime=2026-12-${day}T14:59:59Z"
    sim denied "12/$day UTC・夜間停止の開始" ec2:DescribeVpcs "*" "aws:CurrentTime=2026-12-${day}T15:00:00Z"
    sim denied "12/$day UTC・夜間停止の終了1秒前" ec2:DescribeVpcs "*" "aws:CurrentTime=2026-12-${day}T17:59:59Z"
    sim allowed "12/$day UTC・夜間停止の終了" ec2:DescribeVpcs "*" "aws:CurrentTime=2026-12-${day}T18:00:00Z"
  done
  sim denied "最終夜00:00に参加者の読み取りを拒否" ec2:DescribeVpcs "*" aws:CurrentTime=2026-12-17T15:00:00Z
  sim denied "競技終了03:00にも参加者の読み取りを拒否" ec2:DescribeVpcs "*" aws:CurrentTime=2026-12-17T18:00:00Z
  sim denied "タスク定義を登録する（配備）" ecs:RegisterTaskDefinition "*"
  sim denied "使い捨てタスクを動かす" ecs:RunTask "arn:aws:ecs:$R:$TEAM:task-definition/tp-team2-api:1"
  sim denied "役割を ECS に渡す" iam:PassRole "arn:aws:iam::$TEAM:role/tp-team2-ecs-task" iam:PassedToService=ecs-tasks.amazonaws.com
  sim denied "役割を渡す（渡し先の条件なし）" iam:PassRole "arn:aws:iam::$TEAM:role/tp-team2-ecs-task"
  sim denied "自分のアカウントの置き場にイメージを入れる" ecr:PutImage "arn:aws:ecr:$R:$TEAM:repository/mine"
  sim denied "小さな EC2 でも立てる" ec2:RunInstances "arn:aws:ec2:$R:$TEAM:instance/*" ec2:InstanceType=t3.micro
  sim denied "DB の設定を変える（大きさの指定なし）" rds:ModifyDBInstance "arn:aws:rds:$R:$TEAM:db:tp-team2-db"
  sim denied "DB を大きくする" rds:ModifyDBInstance "arn:aws:rds:$R:$TEAM:db:tp-team2-db" rds:DatabaseClass=db.r6g.large
  sim denied "キャッシュの構成を変える" elasticache:ModifyReplicationGroup "arn:aws:elasticache:$R:$TEAM:replicationgroup:tp-team2"
  # 課題の仕掛け（docs/contest-register.md「仕込んだ障害」の「外させない権限」）を参加者が外せない
  sim denied "仕掛け db_maxconn：DB のパラメータを戻す" rds:ResetDBParameterGroup "arn:aws:rds:$R:$TEAM:pg:tp-team2-pg16"
  sim denied "仕掛け db_maxconn：DB のパラメータを変える" rds:ModifyDBParameterGroup "arn:aws:rds:$R:$TEAM:pg:tp-team2-pg16"
  sim denied "仕掛け queue_retry：キューの設定を戻す" sqs:SetQueueAttributes "arn:aws:sqs:$R:$TEAM:tp-team2-events"
  sim denied "仕掛け alb_strict：健康診断の属性を変える" elasticloadbalancing:ModifyTargetGroupAttributes "arn:aws:elasticloadbalancing:$R:$TEAM:targetgroup/tp-team2-api/1"
  sim denied "仕掛け cpu_steal 等：古いタスク定義へ向け直す" ecs:UpdateService "arn:aws:ecs:$R:$TEAM:service/tp-team2/worker"
  # 運営の見張り（watch。docs/watch.md・docs/contest-register.md「運営の仕組み」）：止める・消す・変える・覗くができない。アプリのログ・タスクは今までどおり見られる
  sim denied "見張りの起動を止める" scheduler:UpdateSchedule "arn:aws:scheduler:$R:$TEAM:schedule/default/tp-team2-ops-watch"
  sim denied "見張りの起動を消す" scheduler:DeleteSchedule "arn:aws:scheduler:$R:$TEAM:schedule/default/tp-team2-ops-watch"
  sim denied "見張りの起動の中身を見る" scheduler:GetSchedule "arn:aws:scheduler:$R:$TEAM:schedule/default/tp-team2-ops-watch"
  sim denied "見張りのタスクを止める" ecs:StopTask "arn:aws:ecs:$R:$TEAM:task/tp-team2-ops-watch/0123abcd"
  sim denied "見張りのタスクの中身を見る" ecs:DescribeTasks "arn:aws:ecs:$R:$TEAM:task/tp-team2-ops-watch/0123abcd"
  sim denied "見張りのタスク定義を消す" ecs:DeregisterTaskDefinition "arn:aws:ecs:$R:$TEAM:task-definition/tp-team2-ops-watch:1"
  sim denied "見張りのクラスタを消す" ecs:DeleteCluster "arn:aws:ecs:$R:$TEAM:cluster/tp-team2-ops-watch"
  sim denied "見張りの役割に権限を足す" iam:PutRolePolicy "arn:aws:iam::$TEAM:role/tp-team2-ops-watch"
  sim denied "見張りのログを読む" logs:GetLogEvents "arn:aws:logs:$R:$TEAM:log-group:/tp-team2/ops-watch:log-stream:watch/watch/0123abcd"
  sim denied "見張りのログを探す" logs:FilterLogEvents "arn:aws:logs:$R:$TEAM:log-group:/tp-team2/ops-watch"
  sim denied "見張りのログを消す" logs:DeleteLogGroup "arn:aws:logs:$R:$TEAM:log-group:/tp-team2/ops-watch"
  sim denied "見張りのログの保存を縮める（AllowMonitoring より強い）" logs:PutRetentionPolicy "arn:aws:logs:$R:$TEAM:log-group:/tp-team2/ops-watch"
  sim denied "見張りの通り道（SG の規則）を外す" ec2:RevokeSecurityGroupIngress "arn:aws:ec2:$R:$TEAM:security-group/sg-1"
  sim denied "見張りの記録を読む（運営の S3）" s3:GetObject "arn:aws:s3:::travel-pulse-watch-$OPS/team3/runs/2026-12-15/120000.json"
  sim denied "見張りの記録を書き換える（運営の S3）" s3:PutObject "arn:aws:s3:::travel-pulse-watch-$OPS/team2/state.json"
  sim denied "運営の通知に送る・購読する" sns:Subscribe "arn:aws:sns:$R:$OPS:tp-ops-watch"
  sim denied "見張りのイメージを取り出す" ecr:BatchGetImage "arn:aws:ecr:$R:$OPS:repository/travel-pulse/watch"
  sim allowed "アプリのログは今までどおり読める" logs:GetLogEvents "arn:aws:logs:$R:$TEAM:log-group:/tp-team2/api:log-stream:api/api/0123abcd"
  sim allowed "アプリのタスクは今までどおり見られる" ecs:DescribeTasks "arn:aws:ecs:$R:$TEAM:task/tp-team2/0123abcd"
  sim allowed "アプリのログの保存期間は今までどおり変えられる" logs:PutRetentionPolicy "arn:aws:logs:$R:$TEAM:log-group:/tp-team2/api"
  sim denied "運営アカウントの state を読む" s3:GetObject "arn:aws:s3:::travel-pulse-tfstate-$OPS/teams-acct/444444444444/team3/terraform.tfstate"
  sim denied "運営アカウントの置き場から安定版を取り出す（api）" ecr:BatchGetImage "arn:aws:ecr:$R:$OPS:repository/travel-pulse/api"
  sim denied "運営アカウントの置き場から安定版を取り出す（web）" ecr:BatchGetImage "arn:aws:ecr:$R:$OPS:repository/travel-pulse/web"
  sim denied "運営アカウントの役割を引き受ける" sts:AssumeRole "arn:aws:iam::$OPS:role/any" aws:ResourceAccount=$OPS
  sim denied "別チームのアカウントの役割を引き受ける" sts:AssumeRole "arn:aws:iam::444444444444:role/any" aws:ResourceAccount=444444444444
  sim denied "IAM ユーザーを作る" iam:CreateUser "arn:aws:iam::$TEAM:user/x"
  sim denied "アクセスキーを作る" iam:CreateAccessKey "arn:aws:iam::$TEAM:user/x"
  sim denied "役割に権限を足す" iam:AttachRolePolicy "arn:aws:iam::$TEAM:role/tp-team2-ecs-task"
  sim denied "組織から抜ける" organizations:LeaveOrganization "*"
  sim denied "操作の記録を止める" cloudtrail:StopLogging "arn:aws:cloudtrail:$R:$TEAM:trail/x"
  sim denied "変更の記録（Config）を止める" config:StopConfigurationRecorder "*"
  sim denied "変更の記録（Config）の範囲を変える" config:PutConfigurationRecorder "*"
  sim denied "変更の記録の配送先を変える" config:PutDeliveryChannel "*"
  sim denied "変更の記録の置き場を読む" s3:GetObject "arn:aws:s3:::tp-team2-audit-$TEAM/AWSLogs/$TEAM/Config/x.json.gz"
  sim denied "変更の記録の置き場を消す" s3:DeleteBucket "arn:aws:s3:::tp-team2-audit-$TEAM"
  sim denied "予算を変える" budgets:ModifyBudget "arn:aws:budgets::$TEAM:budget/x"
  sim denied "リザーブドを買う" ec2:PurchaseReservedInstancesOffering "*"
  sim denied "Bedrock を使う" bedrock:InvokeModel "arn:aws:bedrock:$R::foundation-model/x"
  sim denied "東京以外で変える" sqs:PurgeQueue "arn:aws:sqs:us-east-1:$TEAM:x" aws:RequestedRegion=us-east-1
  echo "== ② 案だけ：課題で使う変更が、案の許可だけでできる（見るものは ReadOnlyAccess が許す）"
  POLS=("$np_ours")
  sim allowed "キューを空にする" sqs:PurgeQueue "arn:aws:sqs:$R:$TEAM:tp-team2-events"
  sim allowed "自分のアラームを作る" cloudwatch:PutMetricAlarm "arn:aws:cloudwatch:$R:$TEAM:alarm:mine-api-5xx"
  sim allowed "ログの保存期間を変える" logs:PutRetentionPolicy "arn:aws:logs:$R:$TEAM:log-group:/ecs/tp-team2-api"
  sim allowed "使っていない固定 IP を手放す" ec2:ReleaseAddress "arn:aws:ec2:$R:$TEAM:elastic-ip/eipalloc-1"
  sim allowed "使っていないディスクを消す" ec2:DeleteVolume "arn:aws:ec2:$R:$TEAM:volume/vol-1"
  sim allowed "古いスナップショットを消す" ec2:DeleteSnapshot "arn:aws:ec2:$R::snapshot/snap-1"
  sim implicit "案に無い変更（キューを消す）は案だけでは許していない" sqs:DeleteQueue "arn:aws:sqs:$R:$TEAM:tp-team2-events"
  sim denied "ECS のクラスタを消す（12/9 から明示の拒否）" ecs:DeleteCluster "arn:aws:ecs:$R:$TEAM:cluster/tp-team2"
  echo "結果: OK $ok / NG $ng"
  [ "$ng" = 0 ]
}
main "$@"; exit $?
