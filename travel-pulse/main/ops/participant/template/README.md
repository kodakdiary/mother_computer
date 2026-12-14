# MothCom Travel.com（題材アプリ）

宿泊予約サイトのアプリです。ホテル・口コミ・会社はすべて架空で、実際の予約・決済は行われません。

## 中身

| パス | 中身 |
|---|---|
| `app/api/` | API（Node.js 24・TypeScript・Fastify）。`src/server.ts` が API、`src/worker.ts` がキューの処理 |
| `app/api/migrations/` | DB の表の定義（起動時に順に流れる） |
| `app/api/test/` | API のテスト（本物の Postgres・Valkey・ElasticMQ を使う） |
| `app/web/` | 画面（React・Vite）。お客様の画面と管理画面 |
| `app/docker-compose.yml` | 手元で全部を動かすための構成（Postgres・Valkey・ElasticMQ・api・web・worker） |
| `.github/workflows/test.yml` | API の型チェックとテスト、画面の型チェックとビルド |
| `.github/workflows/deploy.yml` | `main` への push でテストを流し、操作可能な時間に合格した版をチームのサイトに反映 |

## 手元で動かす

Docker Compose の `--wait` に対応した Docker（Docker Desktop など）と Node.js 24 以上を使います。
初回は `app/.env.example` を `app/.env` にコピーしてください。すでにある場合は上書きしません。

```bash
cd app
docker compose up --build
```

- お客様の画面: http://127.0.0.1:8080
- 管理画面: http://127.0.0.1:8080/admin （`.env` の `ADMIN_DEV_TOKEN` で入る）
- API: http://127.0.0.1:3000

PostgreSQL と Valkey の応答、ElasticMQ のキューを確認してから API が起動します。
`sqs-ready` が終了コード 0 で完了するのは正常です。画面と worker は API の応答を待って起動します。

初めて空のデータベースで起動すると、API が24施設の見本データを登録します。
次回からは、既存の施設や予約をそのままにして、不足している施設などの見本データを補います。
自分で用意したデータだけを使う場合は、起動前に `app/.env` に `SEED_ON_START=false` を追加してください。
すでに登録されたデータは削除されません。

## テストを流す

### API（型チェックとテスト）

上と同じ `app/.env` を使います。リポジトリのルートから順に実行し、途中で失敗したら次へ進まずにログを確認してください。

```bash
cd app
docker compose up -d --wait --wait-timeout 90 postgres redis sqs
docker compose run --rm --no-deps sqs-ready
cd api
npm ci
npm run typecheck
npm test
```

`--wait` は PostgreSQL と Valkey の応答を待ちます。続く `sqs-ready` は ElasticMQ の `ListQueues` で `travel-pulse-events` が見えるまで最大60秒待ちます。タイムアウトしたら `app` で `docker compose logs postgres redis sqs` を確認し、原因を解消してからやり直してください。

### 画面（型チェックとビルド）

```bash
cd app/web
npm ci
npm run build             # 型チェック（tsc --noEmit）とビルド。写真と、HTTPS でしか使えない機能の確認も含む
```

画面だけを手元で開発するときは `npm run dev`（`/api` は手元の API〔3000番〕へ中継されます）。

## push すると

`main` に push すると、GitHub Actions がテストを実行します。テストに合格すると Docker イメージを作り、API・Web・Worker を自チームの AWS 環境に反映します。作業ブランチへの push やプルリクエストではテストのみ実行します。

## AWS の操作・デプロイ時間（2026年、日本時間）

| 日付 | 操作できる時間 |
|---|---|
| 12月14日 | 09:00 から翌日 00:00 まで |
| 12月15日・16日・17日 | 各日 03:00 から翌日 00:00 まで |

12月15日・16日・17日の各 00:00〜03:00 は、AWS の操作とデプロイを休止します。**12月18日 00:00 に操作を締め切り、その後は再開しません。** テストとデプロイが休止・締め切り前に完了するよう、余裕を持って `main` に push してください。

テストとデプロイの結果は、リポジトリの「Actions」タブで確認できます。テストが失敗したときは、手元で同じコマンドを流して直してください。
