# 参加者の AWS ログイン（SSO）の手順（運営専用・参加者に見せない）

> **最新の決定は docs/decisions-log.md**（新しいものが下）。この手順書と食い違ったら決定ログが正。

参加者10人（5チーム×2人）が、自分のチームの AWS アカウントだけに、参加者の権限（docs/contest-register.md の「許した操作」「禁止した操作」）で入れるようにする手順。
道具は `ops/sso.sh`。CI では `ops/test/sso-test.sh` が偽物の AWS で動作を確かめる。時刻の正本は `ops/contest/schedule.json`。参加者 SSO と配備用 IAM は値を `ops/policy/participant-permset.json` で共用する。配備経路は [参加者 CI/CD](participant-deploy.md#競技時間と緊急時の停止) を参照。

## 流れ（3段階）

| 段階 | いつ | 何をする | 誰の手間 | 参加者に見えるもの |
|---|---|---|---|---|
| 準備 | **12/11 済み** | 許可セット `tp-participant` とグループ `tp-team1〜6` を作る（`ops/sso.sh prepare`）。実行は運営（大会用アカウント 481116707014 が Identity Center の委任管理者。藤原さん・小鷹さんは TechContest-Admins で操作できる） | 運営 | 何も無い |
| ① 本人の登録 | 12/11〜**12/12（土）締切**（Teams で案内済み）。**12/11 夜：10人中9人済み、鈴木さん（ryo.suzuki）だけ未**（`AWS_PROFILE=techcon bash ops/sso-progress.sh` で一覧。MFA はコンソールの「MFA デバイス」で目で見る） | 10人を Identity Center のユーザーにし（12/11 済み。新しく作った8人には藤原さんが「パスワードのリセット」メールを送信）、本人が「パスワード→MFA の登録→ログイン」まで済ませる。運営はグループに入れる（`ops/sso.sh members`） | 参加者本人（1人5分ほど）・実行する人 | ログイン後の画面（AWS アクセスポータル）は**空**（割り当てが無いので何も見えない＝先に触れない） |
| ② 割り当て | **12/13 の夜（初期化→障害→確かめのあと。手順は docs/final-check-1213.md）** | 5件：`tp-teamN` → teamN のアカウントに `tp-participant`（`ops/sso.sh assign --yes`）。1件1〜2分 | 実行する人 | ポータルを再読み込みすると、自分のチームのアカウントが1つだけ出る。**12/14 09:00:00 JST までは入れても何を押しても「権限がない」＝正常**（下の「開始前の止め具」） |
| （開始） | **12/14 09:00:00 JST に自動** | 何もしない（許可セットに入れた開始前の止め具が、その時刻から効かなくなる） | なし | 見る・許した操作ができるようになる |
| 夜間停止 | **12/15〜17 各 00:00〜03:00 JST** | 許可セットと配備用 IAM が 00:00 に停止し、03:00 に再開する | なし（事前に設定を反映） | 停止中は参加者の操作を拒否する |
| 締め切り | **12/18 00:00:00 JST** | 参加者の操作を停止し、再開しない。最終配信は同日 03:00 まで | なし（事前に設定を反映） | 参加者の操作を拒否する |
| ③ 外す | 12/18 の採点のあと（参加者の操作は 12/18 0:00 に許可セットの拒否で自動的に止まる） | 5件の割り当てを外す（`ops/sso.sh unassign --yes`）。ユーザーを消すかは岩田さんの判断 | 実行する人 | ポータルが空に戻る |

早く登録しても何も見えないので、登録の早さで有利にはならない（割り当ては全チーム同時。docs/env-policy.md の方針どおり）。

## 開始前の止め具（12/14 9:00 より前・12/11 夜 藤原さん決定）

12/10 の「開始前に入られても止める仕組みは作らない」は**変更**。前夜（12/13 夜）に割り当てると 9:00 より前に触れてしまうため、
許可セット `tp-participant` に開始前の時刻つきの拒否 `DenyAllBeforeContestStart` を入れた（終わりの `DenyAllAfterContestEnd` と同じ形で向きが逆。中身と確かめ方は下の「締め切り後の凍結」）。
**AWS への反映は人が行う**：`ops/sso.sh prepare` → `prepare --yes` → `status` で「始められる時刻（tp-participant に今入っている中身）: 2026-12-14T00:00:00Z（2026-12-14 09:00:00 JST）」を確かめる（12/13 夜の最終確認の手順7の頭。docs/final-check-1213.md）。

## 岩田さんに決めてもらうこと・してもらうこと（**12/11 までに済み**：委任管理者を登録・ユーザーは Identity Center のディレクトリに作成。残りは下の「外せない人」の依頼だけ）

| 項目 | 必須／あれば良い | 誰の手間 | 中身 |
|---|---|---|---|
| 誰が実行するか | 必須 | 岩田さん（決めるだけ） | おすすめは**運営に「委任された管理者」を渡す**（Identity Center の委任。管理アカウントそのものの権限は渡らない）。毎回岩田さんに頼む形だと、開始直前の割り当てが岩田さんの予定に縛られる |
| 10人がすでに Identity Center にいるか | 必須 | 岩田さん（確かめるだけ） | ユーザーの置き場が「Identity Center のディレクトリ」なら運営が招待できる。**外部の IdP**（Google・Entra など）ならユーザーとグループは向こうで作る（`prepare` のグループ作成は失敗する。その場合は同じ名前 `tp-team1〜6` のグループを向こうで作ってもらう） |
| MFA の設定 | あれば良い | 岩田さん | 「ログインのたびに MFA」「認証アプリを登録させる」になっているか。なっていなければ本人の登録の手順が変わる |
| ログインの長さ | あれば良い | — | 許可セットは8時間にしている（1日の競技中は入り直し不要） |

## コマンド

Identity Center を管理できるアカウントのプロファイルで流す（プロファイル名は決まってから。以下 `<管理>`）。**どれも `--yes` を付けなければ試し**（何をするかを出すだけ）。 委任された管理者のプロファイルには `organizations:DescribeOrganization`（組織の置き場を選ぶ）も要る（AdministratorAccess なら入っている）。

```bash
export TP_SSO_PROFILE=<管理>
aws sso login --profile "$TP_SSO_PROFILE"

ops/sso.sh prepare            # 試し：作るもの・違うものが出る
ops/sso.sh prepare --yes      # 許可セット（ReadOnlyAccess＋ops/policy/participant-permset.json）とグループ6つ
ops/sso.sh members tp-team1 <ユーザー名> <ユーザー名> --yes   # チームごとに2人（ほかのチームに入っている人は止まる）
ops/sso.sh status             # チーム・アカウント・人数・割り当て・反映の一覧
ops/sso.sh assign --yes       # 12/13 夜（最終確認のあと）：team1〜5（SUCCEEDED まで待つ）
ops/sso.sh unassign --yes     # 12/18 の採点のあと：team1〜5
```

- 割り当て先のアカウントは `ops/envs.conf` の teamN の行（`ops/acct-confirmed.conf` に無い ID・運営アカウント 481116707014・master には割り当てない）。
- 権限の中身（`ops/policy/participant-permset.json`）を直したら `prepare --yes` をもう一度。割り当て済みのアカウントにも1つずつ反映し直す。
- 反映（許可セットの中身をアカウントに届けること）は SUCCEEDED を待ち、読み直して全部が「最新」と出るまで OK と言わない。一部が失敗して NG なら、直してもう一度 `prepare --yes`（中身が同じでも「未反映」のアカウントだけ反映し直す）。`assign` も割り当て済みのチームが「未反映」なら反映し直す。`status` の右端の列が チームごとの「最新／未反映」。
- 承認していないアカウント（`ops/envs.conf`・`ops/acct-confirmed.conf` の teamN に無い、または運営アカウント）にこの許可セットが入っていたら、`prepare`・`assign` は何も変えずに NG、`status` も NG。外すかは藤原さんに相談（道具は自動で外さない）。
- 途中で失敗したら、直してもう一度流す（済んだチームは飛ばす）。

## 確かめ方（本番の前に team6 で1人）

1. 確かめ用の1人（藤原さんか小鷹さん）を Identity Center のユーザーにして `ops/sso.sh members tp-team6 <その人> --yes`。
2. `ops/sso.sh assign team6 --yes` → `ops/sso.sh status team6` で「あり・最新」。
3. その人がポータルで team6 のアカウントだけが見えることを確かめ、`ops/participant-check.sh team6 --profile tp-team6-player --permset tp-participant`（docs/participant-permissions.md）で、止めるものが止まり、見えるものが見えること。
4. `ops/sso.sh unassign team6 --yes`。

## 戻し方

- 割り当てを間違えた・大会を止める：`ops/sso.sh unassign <team> --yes`（数十秒〜数分でそのチームは入れなくなる。すでに開いている画面の一時的な鍵は最大でログインの長さまで残りうる＝急ぐときは岩田さんに該当ユーザーのセッションを止めてもらう）。
- 権限の変更を戻すときは、運営が夜間・最終の拒否を確認し、日程の正本と一致する版を反映する。
- 許可セット・グループそのものは消さない（消すのは大会の後、岩田さんと相談）。

## 締め切り後の凍結（12/18 00:00:00 JST・12/10 藤原さんの決定 D5）

| 参加者操作 | 境界（JST） | SSO の拒否 |
|---|---|---|
| 開始前 | 12/14 09:00 より前 | `DenyAllBeforeContestStart` |
| 第1〜3夜の一時停止 | 12/15・16・17 の各 00:00 から 03:00 の直前まで。各日 03:00 に再開 | `DenyAllDuringNight1`〜`DenyAllDuringNight3` |
| 最終締め切り | 12/18 00:00 以降。再開なし | `DenyAllAfterContestEnd` |
| 競技終了 | 12/18 03:00。第4夜の AWS 中央配信終了 | 参加者の拒否を継続 |

- SSO の明示的な拒否は AWS リクエストごとに評価し、読み取りや発行済み認証情報によるリクエストにも効く。境界の確認には `aws ec2 describe-vpcs` など参加者が競技時間内に許可された操作を使う。STS の `GetCallerIdentity` は明示の拒否があっても応答する。[AWS STS API](https://docs.aws.amazon.com/STS/latest/APIReference/API_GetCallerIdentity.html)
- GitHub Actions の参加者用ロールは、同じ時刻に OIDC の新規引き受けと既存セッションの要求を拒否する。締め切り前に受理された ECS 更新が進行中なら、運営が稼働タスクと配備結果を確認して復旧を判断する。[参加者の自動デプロイと運営の復旧](participant-deploy.md)
- Team01〜05 の CloudFront は停止中に管理 API・Bearer 認証・未許可の書き込みを拒否する。認証済みの一般利用者への公開予約・照会・取消・レビュー・問い合わせは通常どおりアプリで判定する。中央 k6・採点・運営復旧は運営の経路を使う。各チームで関数の配備と有効化、運営用 ALB 直経路の分離、オリジンの内部認証値の保護を確認する。既存値の露出を調べる際は証跡に値を出さず、必要な隔離とローテーションを別途承認する。
- `ops/sso.sh prepare` と `ops/sso.sh status` は正本の開始・一時停止・最終締め切りを、反映対象または既存許可セットの UTC 条件と比較する。条件が一つでも違えば NG。運営の開始・終了通知にも、夜間拒否を含む AWS 側の条件確認がある。

### 入れ方（誰が・いつ・どのコマンド）

Identity Center の委任管理者が、12/13 夜の最終確認で `ops/sso.sh prepare` の差分を確認し、承認済みの反映で `prepare --yes` と `status` を順に実行する。Team01〜05 の割り当て後に再度 `status` を実行し、すべて「最新」を確認する。同じ日程の参加者配備用 IAM と CloudFront の反映・実機確認は運営が別途行う。

参加者の検証用セッションを停止前に発行し、00:00 から拒否、最初の3夜だけ 03:00 から再開、第4夜の 03:00 も拒否が続くことを、承認された対象で記録する。運営の回復経路と中央ランナーの接続も確認する。

### team6 で前もって確かめる（予行・本番の許可セットには触らない）

Team06 は非採点の予行環境。以下の許可セットは SSO の凍結確認に使用する。競技開始前のアプリ配備の予行は [Team06 の運営手順](participant-deploy.md#運営による手動配備team06-の開始前予行復旧) に従い、既存の運営 SSO で行う。

予行は別の許可セット `tp-participant-rehearsal` を team6 にだけ割り当てる。`ops/lib/freeze.cjs render` が開始前と3夜の拒否を外し、最終凍結を予行時刻に差し替える。参加者 CI/CD の時刻条件には影響しない。
`TP_FREEZE_REHEARSAL_AT` を付けると `ops/sso.sh` は team6 しか扱わず、24時間より先・過ぎた時刻・形の違う時刻は止める（本番の時刻と取り違えない）。

```bash
export TP_SSO_PROFILE=<管理>
export TP_FREEZE_REHEARSAL_AT=$(date -u -d '+30 min' +%Y-%m-%dT%H:%M:00Z)   # 30分後（UTC）。Git Bash・Linux の date
ops/sso.sh prepare --yes        # tp-participant-rehearsal を作る（止まる時刻を日本時間で出す）
ops/sso.sh assign --yes         # tp-team6 → team6（確かめ用の1人が tp-team6 に入っていること。上の「確かめ方」1.）
```

1. 確かめ用の人がポータルで team6 の **tp-participant-rehearsal** を選び、CLI のプロファイル（例 `tp-team6-rehearsal`、`sso_role_name = tp-participant-rehearsal`）でログインする。
2. 時刻の前：`aws ec2 describe-vpcs --profile tp-team6-rehearsal` が通る。コンソールも見える。**このログインのまま**待つ。
3. 時刻の後：同じプロファイル（ログインし直さない＝開いたままの鍵）で `aws ec2 describe-vpcs`・`aws sqs list-queues` が AccessDenied。コンソールも「権限がない」。
4. 同じ時刻の後に運営のプロファイルは変わらないこと：`aws ecs describe-clusters --clusters tp-team6 --profile tp-team6` が通る・`ops/watch-status.sh` が読める。
5. 戻す：`ops/sso.sh unassign --yes`（予行の割り当てを外す）→ `unset TP_FREEZE_REHEARSAL_AT` → `ops/sso.sh status team6` で本番の止まる時刻が `2026-12-17T15:00:00Z` のままなこと。
   予行の許可セットは割り当てが無ければ何もしない（消すのは大会の後、岩田さんと相談）。

### 外せない人・ほかの道

| 道 | 0:00 に止まるか | 扱い |
|---|---|---|
| 参加者の AWS（SSO `tp-participant`） | 止まる（上） | ― |
| 参加者の自動デプロイ（GitHub OIDC → チームのデプロイ用 IAM ロール） | 終了時刻ちょうどから新規の引き受けと発行済みセッションの操作を拒否。開始前も同じ正本に従って拒否 | Team01〜05 の `participant-teamN-deploy` と Team06 の `team06-github-deploy` が対象。新しい時刻制限は本番で照合する。[競技時間と緊急時の停止](participant-deploy.md#競技時間と緊急時の停止) |
| 参加者が引き受けられるほかの役割 | 無い（自分のアカウントの外は `DenyAssumeRoleOutsideOwnAccount`、中も sts:AssumeRole の Allow が無い）。0:00 からは引き受けも拒否 | 12/13 に運営のプロファイルで、チームのアカウントに `AWSReservedSSO_tp-participant` を信頼する役割が無いことを見る（`aws iam list-roles --query "Roles[?contains(to_string(AssumeRolePolicyDocument), 'tp-participant')].RoleName" --profile tp-teamN` が空） |
| 運営による緊急停止・復旧・予備の手動配備 | 運営の操作は IAM の参加者時刻条件の対象外 | 緊急時は参加者デプロイを止め、運営承認の復旧手順を使う。[運営による復旧](participant-deploy.md#ロールバックと運営による復旧) |
| アプリのログイン（管理画面・掲載施設向け＝Cognito） | **見張りが 0:00 から止め、3:00 まで止め直し、その後も止めたまま**（AWS の権限ではない。止める前の画面はトークンの期限＝10分まで使える・止めたユーザーは取り直せない。採点は審査用ユーザー judge-* で、止めない。戻すのは採点の後） | docs/watch.md 13.・台帳 L-88。手で止める・戻すのは `ops/app-logins.sh` |
| お客様の画面（入口のパスワードで入る） | 止まらない | 同上（L-88） |
| GitHub のリポジトリ・Teams | GitHub の push とテスト・ビルドは AWS の時刻条件の対象外。終了以降のチーム AWS への反映は IAM が止める | 運営が締切時点のコミット、ECS のタスク定義、待機中・実行中のランを記録する |
| 組織の管理者（岩田さん） | **止められない**：管理アカウント・Identity Center の管理者は自分に別の権限を割り当てられ、チームのアカウントに入る役割も使える（許可セットの拒否は効かず、組織の SCP も管理アカウントには効かない） | **口頭でお願い＋大会中は team1 の参加者の入り口（tp-participant）だけで入る**（AI ツールの設定も team1 だけ。12/11 夜 藤原さん決定）。`ops/sso-exceptions.conf` は iwata だけ（L-89） |
| 管理アカウントに入れる参加者（**12/11 実例：弓岡さん＝会社のグループ mc-developers・小澤さん＝管理アカウント 541867563184 に入れる〔Identity Center の外の入り口とみられる〕**） | 止められない（管理アカウントから全チームの OrganizationAccountAccessRole に乗り移れる。大会中も他チーム・運営の情報に届く） | **大会の間（12/13 夜〜12/18 採点後）は管理アカウントへの入り口を外す（岩田さんに依頼済み・12/11 夜時点で返事待ち）**。小澤さんには本人に「大会中は管理アカウントに入らない・入口は招待メール」と連絡済み。`ops/sso.sh status` が「ほかのアカウントにも入れる」参加者を NG で出す（外せない人は `ops/sso-exceptions.conf` に理由つきで書く＝注意）。Identity Center の外の道（管理アカウントの IAM ユーザーなど）はこのチェックでは見えない＝岩田さんに確かめる |

大会の後の確かめ（読むだけ）：大会の間（既定 12/13 18:00〜12/18 18:00 JST。**紐づけ〔12/13 夜〕の前から採点の確定と参加者の割り当て解除の後まで**。参加者の入り口は紐づけた時から使え、外せない人の道は 12/18 0:00 の拒否の後も残るため、12/14 9:00〜12/18 3:00 では前後が抜ける。採点や外しが遅れたら `--to` で延ばす。12/13 夜の運営の作業〔AdministratorAccess〕は数えないが、名簿の参加者・外せない人が AdministratorAccess で入れば見つかったものに出る＝その晩の作業なら目で確かめて説明を残す）に、チームのアカウント・運営アカウントへ参加者の入り口でない道（OrganizationAccountAccessRole・ほかのチームの参加者・外せない人の AdministratorAccess・想定外の役割）で入った出来事が無いかを CloudTrail の Event history で調べ、表と `ops/.out/audit/<時刻>.json` に残す（0＝無し・1＝見つかった・3＝読めないアカウントあり。S3 の中身の読み出しなどのデータイベントと、会社の管理アカウントの中の操作は見えない）。90日で消えるので大会の後すぐに流す。
`ops/audit-cross-access.sh`（名簿で厳密に見るなら `--members <リポジトリの外の「ユーザー名 teamN」の一覧>`）

## 岩田さんへの相談（済み）

12/10 の相談（実行者・ユーザーの置き場・MFA）は 12/11 に解決済み（上の表）。下書きは古いので消した（経緯は DEV_MEMO.md・git の履歴）。

## 決めたこと・残り

- 決めたこと：3段階の流れ・割り当ては **12/13 夜**（初期化→障害→確かめの後）・本人の登録の締切 **12/12（土）**・**12/14 9:00 より前も操作を止める**（12/11 夜。止め具 `DenyAllBeforeContestStart` は作成済み・反映は `ops/sso.sh prepare --yes`）・12/15〜17 の各 00:00〜03:00 に一時停止・12/18 00:00 から再開せず、03:00 に競技終了・大会後に `ops/audit-cross-access.sh` で乗り移りが無いかを確かめる。
- 残り：鈴木さん（ryo.suzuki）の登録・弓岡さん／小澤さんの管理アカウントの入り口を外す件（岩田さんの返事待ち）・参加者 SSO、配備用 IAM、CloudFront の時刻条件の AWS 反映と確認。参加者のユーザー名の一覧は運営の外の場所で持つ（リポジトリに書かない）。
