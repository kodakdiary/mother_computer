# 環境で今動いている版（ECS の api・web・worker のタスク定義とイメージ）を読む部品。AWS は読むだけ。
# ops/participant-deploy.sh（参加者の版を入れる・戻す）と ops/teams.sh（仕掛けだけの計画 --fault-only。X12）・ops/contest-status.sh が使う。
# 先に ops/lib/envmap.sh を読み込み（aws_in・envmap_get）、AWS（aws のコマンド）を決めておく。

# 3つのサービスの今の向け先（1行ずつ「サービス タスク定義の ARN イメージ」）
running_state() {
  local e=$1 s td img
  for s in api web worker; do
    td=$(aws_in "$e" ecs describe-services --cluster "tp-$e" --services "$s" --query 'services[0].taskDefinition' --output text 2>/dev/null) || return 1
    td=${td//$'\r'/}
    [[ "$td" == arn:aws:ecs:* ]] || return 1
    img=$(aws_in "$e" ecs describe-task-definition --task-definition "$td" --query 'taskDefinition.containerDefinitions[0].image' --output text 2>/dev/null) || return 1
    img=${img//$'\r'/}
    [ -n "$img" ] && [ "$img" != None ] || return 1
    echo "$s $td $img"
  done
}
# 3つのサービスが動かしているイメージ（1行ずつ「サービス イメージ」）
running_images() {
  local st; st=$(running_state "$1") || return 1
  awk '{ print $1 " " $3 }' <<<"$st"
}
# イメージの一覧からタグだけ（重ならない）
tags_of() { awk '{ n=split($2,a,":"); print a[n] }' <<<"$1" | sort -u; }
# 3つのイメージのタグがそろっていればタグを、そろっていなければ失敗
running_tag() {
  local imgs t; imgs=$(running_images "$1") || return 1
  t=$(tags_of "$imgs")
  [ "$(grep -c . <<<"$t")" = 1 ] || return 1
  echo "$t"
}
# 運営の置き場（運営アカウントの ECR）のイメージか
from_ops_registry() { ! grep -qv " $(envmap_get ops account)\.dkr\.ecr\." <<<"$1"; }
