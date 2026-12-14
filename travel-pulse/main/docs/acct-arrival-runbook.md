# 新しいアカウントで1チームを最初から最後まで通す手順（チーム別アカウント案）

> **最新の決定は docs/decisions-log.md**（新しいものが下）。**この手順は 12/5 ごろの準備の記録**です。今は team1〜6 ともチームごとのアカウントで動いていて（`ops/envs.conf`）、使う版・参加者の割り当て・初期化の手順は docs/final-check-1213.md と決定ログが正です（下の `ff61131`・「team1 には入れない」・「許可セットの案（要決定）」は当時の記述）。

2026-12-12 に運営1アカウントと6チーム個別アカウントの計7アカウントを正式採用した。旧計画（PR #47）の単一アカウントへの切り戻しは廃止した。現行運用では対応表・リージョン・運営用の SSO を照合し、運営 state の認証とチーム資源の認証を分ける。SCP の実効性は対象ロールでも確認し、予算通知の担当と超過時の停止担当を確認する。[決定ログ](decisions-log.md)

ここからは**最初の1件**を通した当時の準備手順。最初の1件で見つかった手戻りを直してから、残り5つに同じ手順で広げた。
今の team1・master・12/8 のリハーサル手順は触らない（下の手順は、新しいアカウントに入れたチームの環境だけを動かす）。

- 使う版: `ff61131`（今 master・team1 で動いている版）
- 使う環境の名前: 岩田さんから最初に届いたアカウントを入れるチーム（team2〜6 のどれか。以下 `teamN`）。
  **team1 には入れない**（今の team1 は単一アカウント案のまま残す。team1 の切り替えは最後）
- state の置き場: 運営アカウントの S3 の `teams-acct/<アカウントID>/teamN/terraform.tfstate`（今の `teams/teamN/` とは別。アカウントごとに分かれるので、同じ teamN を別のアカウントで立て直しても混ざらない）
- 【承認】の付いた手順は、計画を藤原さんか小鷹さんに見せて、その都度 OK をもらってから

## 着手前に藤原さんが決めること（最初に1回。ここが決まるまで 2. 以降に進まない）
AGENTS.md 3章は「大会用アカウント 481116707014 のみ」。新しいアカウントに立てるのはこの約束の例外なので、試しの範囲を先に決めて記録する（DEV_MEMO に日付と決めた人）。

| 決めること | 中身 |
|---|---|
| 入れるアカウントとチーム名 | 例：岩田さんから届いた `<アカウントID>` を `teamN` に。ops/envs.conf に書いてよいのはこの1行だけ |
| 試しの範囲 | 2.（置き場の取り出しの許可）〜7.（復旧）のどこまでを今回やるか。費用の見込み：1環境・1日でおよそ数千円（team1 と同じ構成） |
| 参加者の割り当て | 確かめ用の参加者ユーザー1人を、参加者の許可セットで teamN のアカウントに割り当てる（岩田さん）。本番の参加者は割り当てない |
| ローテーション | 立てた直後は `ops/teams.sh rotation-off teamN` で止めたままにするか、4. の確認で1回だけ回すか |
| 初期化・やり直しの承認 | `ops/reset.sh teamN` を何回まで AI に任せてよいか（例：この環境だけ・都度報告で可）。立て直し（plan-destroy → apply）は毎回承認 |
| 片付け | 8. で環境を消すか残すか。消すとき SSO の割り当てと置き場の取り出しの許可（ops/envs.conf の行）を残すか外すか |

> 注意：GitHub Actions の terraform-plan・terraform-apply は ops/envs.conf を読まない。新しいアカウントに移した teamN を **Actions で反映しない**（運営アカウント側の古い `teams/teamN` の state を相手にする）。teamN の計画・反映は ops/teams.sh だけで行う。

## 0. 岩田さんから受け取るもの
受け入れの確認の1枚は docs/acct-acceptance.md、参加者の許可セットの案（要決定）は docs/participant-permissions.md。

| もの | 使い道 |
|---|---|
| アカウント ID（12桁） | ops/envs.conf の teamN の行 |
| 運営が入る SSO の役割（管理者相当） | 立てる・初期化・採点（プロファイル `tp-teamN`） |
| 参加者の許可セット（SSO）の名前と、確かめ用の参加者ユーザー1人の割り当て | 6. の確認（プロファイル `tp-teamN-player`・`--permset <名前>`） |
| 子フォルダ（OU）の SCP の中身 | 6. で読んで確かめる |

## 1. プロファイルを作る（手元の ~/.aws/config。秘密は書かない）
```ini
[profile tp-teamN]
sso_session = techcon        # 今の techcon と同じ SSO（無ければ sso_start_url・sso_region を techcon からまねる）
sso_account_id = <新しいアカウント ID>
sso_role_name = <運営が入る役割>
region = ap-northeast-1

[profile tp-teamN-player]
sso_session = techcon
sso_account_id = <新しいアカウント ID>
sso_role_name = <参加者の許可セット>
region = ap-northeast-1
```
ログイン（PowerShell）: `& "C:\Program Files\Amazon\AWSCLIV2\aws.exe" sso login --profile tp-teamN`

## 2. 対応表を書き換え、アプリの置き場の取り出しを許す
1. `ops/envs.conf` の `teamN` の行だけを `teamN <アカウントID> ap-northeast-1 tp-teamN` に（PR にする）
2. `infra/shared` の計画を取る（`cd infra/shared && terraform plan`）。**出てよいのは取り出しの許可（`aws_ecr_repository_policy.team_pull["api"]`・`["web"]`）の2つを作るだけ**
3. 【承認】`infra/shared` を反映

## 3. 新しいアカウントの点検
```bash
ops/acct-check.sh teamN --tag ff61131
```
合格（入れるアカウント・その名前が `mc-techcon-2026-teamN`〔ID とプロファイルを組でまちがえても止まる〕・Fargate の空き〔上限−使用中〕が 2 vCPU 以上・VPC の上限・置き場に ff61131 があり、取り出しの許可が JSON として読めてチームの実行ロール `tp-teamN-ecs-execution` だけを許す・同じ名前の資源がまだ無い）まで先に進まない。上限・使用量を読めないときも NG（読めない＝確かめていない）。

## 4. 立てる
```bash
ops/teams.sh plan teamN --tag ff61131 --ip <今の IP>/32[,…]
```
- 表の「アカウント: teamN → <新しいアカウント>」と、作る数が team1 を立てたときと同じくらい（他の環境名 0・NAT 0）かを見る
- 計画は配備先（アカウント・プロファイル・置き場のアカウント）を `-var` で渡し、state の置き場も計画の記録に残る。計画の後で ops/envs.conf を変えると apply は止まる（取り直す）。
  `infra/teams/teamN/` に terraform.tfvars・*.auto.tfvars があると初期化の時点で止まる（配備先を上書きさせない）
- 【承認】`ops/teams.sh apply teamN=<計画の番号>`
- ローテーションは着手前に決めたとおり（止めたままなら `ops/teams.sh rotation-off teamN` だけ。1回確かめるなら → `ops/teams.sh rotation teamN` が OK）
- `ops/teams.sh status teamN`（health 200・台数・イメージ ff61131）。**タスクが動いていれば、実行ロールで運営アカウントの置き場から取り出せた**ことになる（取り出しの許可は実行ロールだけなので、運営の役割で取り出しを試すと断られるのが正しい）

## 5. 初期化・採点（新しい形の記録はここで初めて確かめる）
```bash
ops/teams.sh admin-add <運営の管理ユーザー> teamN
ops/reset.sh teamN --yes=teamN
cat ops/.out/teamN/reset.status   # 「OK teamN ff61131 <実行ID> <時刻> <新しいアカウント> ap-northeast-1」の7項目
ops/score.sh teamN
```
今の master・team1 の記録は古い形（5項目）のままでよい（score.sh が 481116707014 とみなす）。初期化し直さない。
初期化の途中で止まった記録（reset.orig・reset.unsafe・reset.dbtask）には、どのアカウントの記録か（reset.account）が付く。
対応表のアカウントと違う記録が残っていれば reset.sh は何も呼ばずに止まる（別のアカウントの元の値で戻さない）。その記録は中身を見てから人が片付ける。

## 6. 参加者の権限で確かめる
```bash
& "C:\Program Files\Amazon\AWSCLIV2\aws.exe" sso login --profile tp-teamN-player   # 参加者ユーザーで
ops/participant-check.sh teamN --profile tp-teamN-player --permset <参加者の許可セットの名前> [--other <別のチーム>]
```
（運営のプロファイル〔techcon〕にもログインしておく：止めるものの相手が実在するかを先に運営側で確かめるため）
- 入った役割がその許可セットの役割（`AWSReservedSSO_<名前>_…`）であること（管理者の役割で流しても合格にならない）
- 見えるべきもの（自分の ECS の api・web・worker がそろう・ログ・ALB・DB）が見え、止めるもの（運営アカウントの state・置き場の安定版 a182317 の api と web・別チームの state）が**権限で断られる**こと
- 書き込み系は試さずに、許可セットと SCP の中身を読んで確かめる：IAM のユーザー・鍵を作れない／権限を変えられない／組織から出られない／CloudTrail・予算を変えられない／高額の購入ができない／運営の役割を引き受けられない
- 参加者のコンソールで、自分の環境のログと ECS が見えること（目で）

## 7. 復旧（参加者が壊した状態から戻せるか）
1. 参加者のプロファイルで、決めた範囲の変更を1つ入れる（例：api の台数を0に。何を試すかは藤原さんと決める）
2. `ops/teams.sh plan teamN --tag ff61131 --ip …` で、戻す差分だけが出ることを見る → 【承認】反映
3. `ops/reset.sh teamN --yes=teamN` → `ops/score.sh teamN` が通る

## 8. 片付けと、残り5つへ
- 続けて置かないなら【承認】`ops/teams.sh plan-destroy teamN` → apply → `ops/teams.sh gone teamN`
- 片付けの記録（DEV_MEMO と STATUS.md に1行ずつ）：環境を消したか／SSO の参加者の割り当てを残したか外したか（外すのは岩田さん）／
  置き場の取り出しの許可を残したか（外すなら ops/envs.conf の teamN の行を 481116707014 に戻す PR → infra/shared を【承認】反映）／
  state（`teams-acct/<アカウントID>/teamN/`）を残したか
- 手戻り（手順の抜け・道具の直し）を DEV_MEMO に書いて直す → 残り5つは 2.〜6. を同じ手順で（2. は5行まとめて1つの PR でよい）
- 6アカウントの ID と名前は 12/6 に照合済み（`aws account get-account-information`。team1 800946753883・team2 591542268389・team3 496365232094・team4 754361433276・team5 248778160121・team6 496744632741 が、それぞれ mc-techcon-2026-team1〜6）。ops/envs.conf に書くときはこの組と見比べ、3. の点検でも名前を確かめる。**12/7 から道具が自分で確かめる**：ID は確認済みの一覧 ops/acct-confirmed.conf と一致しないと対応表を読み込まない（反映・初期化・採点など全部の道具が止まる。2. の infra/shared の計画も止まる）、名前は envmap_check（各道具がアカウントに入れているかを見るところ）で mc-techcon-2026-teamN か確かめる。一覧に足す・変えるのは PR で、確かめた日と方法を書く
- **確認済み ID の突き合わせが効く範囲（12/7 GPT の再レビュー③）**：ops/envs.conf の運営アカウントの外の行が ops/acct-confirmed.conf と一致しないと止まるのは、対応表を読む運営の道具（`ops/teams.sh`・reset・score・partner・acct-check 等、envmap_load を通るもの）と infra/shared の計画。チームの Terraform（`infra/teams/teamN`）を道具を通さず直接 `terraform plan/apply` すると、そのスタックの account_id と認証先が合うかしか見ない。**分離したチームの計画・反映は必ず `ops/teams.sh` から**行う。
- 運営アカウント（481116707014）へ戻す行は、一覧との突き合わせを通らない（戻すのは片付けの普通の操作なので止めない）。戻すのは上の「置き場の取り出しの許可」を外す PR だけで行い、PR に「どのチームを運営アカウントへ戻すか」を書く。
- team1 を新しいアカウントに切り替えるのは最後（12/8 のリハーサルの後・採用の判断の後）
