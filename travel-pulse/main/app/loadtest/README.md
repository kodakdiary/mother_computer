# 負荷試験（app/loadtest）

追加パッケージなし（Node 24 の fetch だけ）。HTTP しか使わないので、手元でも AWS でも同じように動く。
手元以外に向けるときは `--allow-remote` が必要（打ち間違いで他所に負荷をかけない）。

| シナリオ | 内容 | 合格の条件 |
|---|---|---|
| `browse` | ホテル一覧・空室検索・タイムセール一覧を見て回る | 想定外（5xx・通信失敗・想定外の 4xx）0件 |
| `book` | 空室検索して空いている部屋を予約（満室の 409 は正しい拒否） | 同上 |
| `rush` | タイムセールを作り、販売開始の瞬間に大勢が同時に申し込む | 売れた数＝販売数・在庫の増え方一致・残り表示一致・上限超えなし・想定外0件 |
| `check` | 全部屋・全日の在庫が上限を超えていないか／売上集計が追いついているか | 異常0件・集計の遅れなし |

```bash
cd app/loadtest
node --env-file=../.env run.ts browse --concurrency 20 --duration 10
node --env-file=../.env run.ts book --concurrency 30 --duration 15 --days 20
node --env-file=../.env run.ts rush --clients 200 --quota 20 --starts-in 5
node --env-file=../.env run.ts check --days 120
```

- 管理者のログイン（`rush` と `check` で使う。どれも画面には出さない）
  - ローカル（AUTH_MODE=dev）：`LOADTEST_ADMIN_TOKEN`（無ければ `ADMIN_DEV_TOKEN`）
  - AWS（AUTH_MODE=cognito）：`LOADTEST_USERNAME` と `LOADTEST_PASSWORD`（staff グループの Cognito ユーザー。作り方は docs/master-runbook.md）
- 終了コード：合格 0／不合格 1／使い方の誤り 2。CI や手順書からそのまま判定に使える。
- `book` と `rush` は本当に予約を作る（データが残る）。本番相当の環境に流すときは運営の了承を取ってから。
- 型チェック：`npm run typecheck`（API 側の TypeScript を使う。先に `app/api` で `npm ci`）
