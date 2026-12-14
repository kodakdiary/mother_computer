# HOTEL PULSE

宿泊日と客室を選び、予約確定番号を受け取れるホテル予約アプリのスターターです。スタンダード、デラックス、スイートはすべて1予約10,000円で、客室数は無制限です。予約は架空で、実際の宿泊・決済は発生しません。

## エクスポートの情報

この ZIP は、HOTEL PULSE の参加者向けスターター一式です。ローカルで競技用 API を試すための設定の見本として `.env.example` を同梱しています。

`.openai/hosting.json` の `project_id` は取得元の Site ID です。ローカル起動で変更する必要はありません。このソースを別の Sites プロジェクトにデプロイするときは、デプロイ先の ID に置き換えてください。

## ローカルでの確認

ZIP を展開し、`HOTEL-PULSE` ディレクトリで以下のコマンドを実行します。Node.js 22.13 以上と npm が必要です。`npm ci` は `package-lock.json` に従って依存関係をインストールします。

```sh
npm ci
npm test
npm run dev -- --port 4173
```

[ローカルの予約画面](http://127.0.0.1:4173/)で予約を確定し、ページを再読み込みして「最近の予約」から照会します。予約データはローカル D1 の `.wrangler/state` に保存され、開発サーバーを再起動しても残ります。開発サーバーは起動時に未適用の SQL マイグレーションを実行します。

`npm run dev` は Worker をビルドしてローカル D1 を初期化し、`DEMO_MODE=enabled` と `LOCAL_GUEST_BOOKINGS=enabled` を設定します。ループバック接続では、トップページが発行する HttpOnly Cookie で予約を作成・照会できます。画面から予約を試す場合は、環境変数ファイルの作成や Sites へのサインインは不要です。

競技用 API を試す場合は、`.env.example` を `.dev.vars` にコピーし、`RUN_BEARER_TOKEN` にローカル専用の16文字以上の値を設定します。必要に応じて `ADMISSION_END_EPOCH_MS` を指定します。Wrangler は `.dev.vars` を Worker に読み込みます。

ビルド出力だけを再生成するには `npm run build` を実行します。出力される Worker は `dist/server/index.js` です。`public/index.html` は Worker が予約・認証状態を埋め込んで配信します。

### 環境変数とバインディング

| 名前 | 用途 |
| --- | --- |
| `DEMO_MODE` | `enabled` で画面からの予約を有効化します。ローカル起動スクリプトが自動設定します。Sites の本番環境にも登録されています。 |
| `LOCAL_GUEST_BOOKINGS` | `enabled` で HTTP のループバック接続時にゲスト予約を有効化します。ローカル起動スクリプトが自動設定します。 |
| `RUN_BEARER_TOKEN` | 競技用 API に必要な16文字以上の秘密値です。Sites の本番環境ではシークレットとして登録されています。 |
| `ADMISSION_END_EPOCH_MS` | 競技用予約の締切を指定する任意設定です。UNIX 時刻のミリ秒を指定します。空欄の場合は締切なしです。 |
| `DB` | Cloudflare D1 のバインディングです。ローカルでの設定は `wrangler.jsonc` に含まれます。 |

## チームごとの Sites と D1

1. ZIP を展開して自分の Sites プロジェクトに登録するか、閲覧できるスターターを Remix します。チームごとに別の Site を使い、`.openai/hosting.json` の `project_id` には登録時に発行される自チームの ID を設定します。
2. 自チーム専用の新しい D1 を `DB` としてバインドします。Sites へのデプロイ時に、`drizzle/` の SQL マイグレーションを 0003 まで適用します。Remix したチームは自分の Site で認証と Secrets を設定し、自分の D1 に新しい予約を保存します。
3. 競技用 API を使う場合は、自チームの `RUN_BEARER_TOKEN` を Sites の Secrets に設定します。既存チームのトークン、データ、Site ID は使い回さず、ブラウザーや配布ファイルにトークンを渡しません。
4. Sites が提供する「ChatGPT でサインイン」を使用します。公開 Site で予約受付を有効にする場合は、Sites が認証済みユーザーの ID を Worker に渡す環境で、サーバー側の `DEMO_MODE` を `enabled` に設定します。
5. `npm run build` で Sites Worker ESM の `dist/server/index.js` をビルドします。登録した Site にサインインし、予約の確定と再読み込み後の照会を確認します。サインアウト時は予約・照会にサインインが求められることも確認します。

## 予約 API とコード

| 場所 | 内容 |
| --- | --- |
| `public/` | ホテル紹介、客室、予約入力、予約確認 |
| `worker/index.js`、`src/api.mjs` | Worker の入口、予約の保存、照会、競技用 API |
| `drizzle/` | 競技用の `bookings` と、予約画面用の `preview_bookings` を作成する D1 マイグレーション |
| `openapi_v2.yaml` | 予約・照会・集計の API 仕様 |
| `tests/` | 予約 API と DB 制約のテスト |

画面の予約は、同一オリジンの `POST /api/v1/demo-bookings` を使います。送信には `request_id` と同じ `Idempotency-Key` を付けます。同じ入力を同じキーで再送すると、確定済みの予約番号が返ります。照会のパスは `GET /api/v1/demo-bookings/{request_id}` です。

Sites 上の作成・照会は、Sites の認証済みユーザー ID で予約の所有者を判定します。新規予約は、D1 上で過去1時間に1アカウントあたり5件まで確定できます。上限に達した場合は `429` と `Retry-After` が返ります。確定済み予約の再送は件数に含まれません。

サンプル画面の予約は D1 の `preview_bookings` に保存します。既存環境では、未適用の `drizzle/0001_preview_bookings.sql` と `drizzle/0002_preview_account_rate.sql` を順に適用します。競技用 API は `bookings` を使い、`preview` も通常の run ID として作成・照会・集計できます。`demo-` で始まる run ID は既存レコードの照会・集計に使用できます。競技用の新規予約には別の run ID を指定してください。

競技用の予約には、宿泊者の連絡先 `guest_name`・`guest_email`・`guest_phone` を任意で付けられます（3項目はそろえて送ります）。競技用の予約には予約確認番号 `confirmation_no`（例: `R0000001`）が返ります。連絡先を付けた予約は、フロント・コールセンター向けの `GET /api/v1/reservations/{confirmation_no}?phone=...` で予約内容を確認できます。連絡先の3項目は、すべて省略するか `null` にすると連絡先なしの予約になります。既存環境では `drizzle/0003_guest_contact.sql` を適用します。

競技用の作成・照会・集計には Bearer トークンが必要です。受付締切を使う場合は、サーバー側の `ADMISSION_END_EPOCH_MS` に UNIX 時刻のミリ秒を設定します。`GET /api/v1/health` は稼働状態、アプリのバージョン、シナリオ ID を返します。

共有 Sites に競技を想定した一斉 HTTP 送信を行わず、性能計測・正式採点には運営が別環境を用意します。

## ZIP の収録範囲

- フロントエンド、Worker と API、D1 の SQL マイグレーション、画像 `public/lobby.webp`、CSS、OpenAPI 仕様、テスト、設定ファイル、`package.json` と `package-lock.json` を収録しています。
- CSS は端末にインストールされたフォントとシステムフォントを指定しています。リポジトリにはフォントファイルがありません。
- Sites が提供する ChatGPT サインイン、セッション管理、公開時のアクセス設定はホスティング機能です。ローカルの画面ではゲスト予約を利用できます。
- 本番 D1 のレコード、ブラウザーのセッション、環境変数の本番値は収録していません。DB のスキーマはマイグレーションから再構築できます。
- 運営側の正式採点・障害注入コードはこのリポジトリの管理対象外です。この ZIP には参加者側アプリが含まれます。
- `node_modules/`、`dist/`、`.wrangler/`、Git 履歴は収録していません。依存関係とビルド出力は上記の手順で再生成できます。

