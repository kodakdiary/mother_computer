# HOTEL PULSE

> **第2回ハッカソン競技専用スターター（運営管理下の隔離環境専用）**
> 本アプリケーションは第2回ハッカソン専用の隔離された競技環境で使用します。初期配布版には性能改善の題材となる既存処理と意図的な不具合が含まれています。実際の宿泊予約や決済には使用せず、実在する個人情報・本番データ・本番認証情報を使用しないでください。
> README・OpenAPI・テストは正常時の期待仕様です。初期状態では `npm test` の一部が失敗します。
> Sitesへ反映する前に `.openai/hosting.json` の `project_id` と `wrangler.jsonc` の `database_id` を、隔離されたチーム専用の環境に合わせて設定してください。

宿泊日と客室を選び、予約IDを受け取れるホテル予約アプリです。スタンダード、デラックス、スイートはすべて1予約10,000円です。予約は架空で、実際の宿泊・決済は発生しません。

## ローカルでの確認

Node.js 22.13 以上を使用します。

```sh
npm ci
npm test
npm run build
npm run dev -- --port 4173
```

[ローカルの予約画面](http://127.0.0.1:4173/)で予約を確定し、ページを再読み込みして「最近の予約」から照会できます。`npm run dev` は起動時に未適用の SQL マイグレーションを実行します。予約データはローカル D1 の `.wrangler/state` に保存されます。マイグレーションだけを実行する場合は `npm run db:local` を使います。競技用 API を試す場合は、Git の対象外である `.dev.vars` に16文字以上のランダムな `RUN_BEARER_TOKEN` を設定してから起動します。

本サンプルは障害込みスターターの高速化版です。GUI と競技用 API は共通の Booking Core を使用し、キュー待機、固定遅延、冗長な DB 読み取りと計算を予約経路から取り除いています。既存の意図的な機能不具合は引き続き含まれています。計測と採点は運営の隔離環境で行います。

## チームごとの Sites と D1

1. チームごとに独立した Sites を登録するか、閲覧できるスターターを Remix します。`.openai/hosting.json` の `project_id` には自チームの Site ID を設定します。
2. 自チーム専用の D1 を `DB` としてバインドします。Sites はデプロイ時に `drizzle/` の未適用マイグレーションを適用します。`0003_guest_contact.sql` は既存の `bookings` に連絡先の nullable 列を追加します。既存データは引き続き利用できます。
3. Sites のランタイム設定に、16文字以上のランダムな `RUN_BEARER_TOKEN` をシークレットとして登録します。運営クライアントは、新しいトークンを競技用の予約確定、予約照会、参考集計の3経路すべてに送信します。値はクライアント側の秘密管理機能で扱い、ソース、ブラウザ用コード、実行ログに載せないでください。
4. `npm run build` で Sites Worker ESM の `dist/server/index.js` をビルドし、チーム専用の Site にデプロイします。Sites の閲覧範囲と API の CORS はそれぞれ制御します。
5. GUI の予約作成と照会、Bearer 認証による競技用 API の疎通を確認します。GUI 予約と既存の予約処理は追加設定なしで動作します。

## 公開予約 API

競技用 API の認証には `Authorization: Bearer <RUN_BEARER_TOKEN>` を使います。ヘッダーがないか値が一致しない場合と、サーバーのトークンが未設定か16文字未満の場合は、`401 Unauthorized` と `WWW-Authenticate: Bearer` を返します。

| メソッドとパス | 内容 |
| --- | --- |
| `GET /api/v1/health` | 稼働状態、バージョン、シナリオ ID |
| `POST /api/v1/bookings` | 競技用の予約確定。Bearer 必須 |
| `GET /api/v1/bookings/{request_id}?run_id=…` | 指定した run の競技予約。Bearer 必須 |
| `GET /api/v1/stats?run_id=…` | 指定した run の参考件数と金額。Bearer 必須 |
| `GET /api/v1/reservations/{confirmation_no}?phone=…` | 確認番号と電話番号による宿泊予約の照会 |
| `POST /api/v1/demo-bookings` | 画面からの架空予約を確定 |
| `GET /api/v1/demo-bookings/{request_id}` | リクエスト ID で画面の予約を照会 |

競技用・画面用いずれの POST にも、本文の `request_id` と同じ `Idempotency-Key` を付けます。初回の作成は `201`、同一内容での再送は元の予約とともに `200` を返します。同じキーで日程や連絡先などの内容を変えた場合は `409` になります。競技用 API では、同じ `run_id` と `customer_id` の組み合わせで作成できる予約は1件です。

競技用 `POST /api/v1/bookings` は、氏名 `guest_name`、メール `guest_email`、電話 `guest_phone` をまとめて受け付けます。3項目すべてを有効な値で指定するか、各項目を省略または `null` にして連絡先を付けずに予約します。氏名は空白以外を含む1〜60文字、メールは簡易形式、電話は表記10〜20文字かつ数字10〜15桁です。無効な入力は `400 VALIDATION_ERROR` です。競技は架空の連絡先だけで実施し、実在する個人の連絡先は登録しないでください。`customer_id` などの識別子には架空の顧客を表す不透明な値を使います。

| 保存先 | 連絡先 | 予約確認番号 |
| --- | --- | --- |
| `bookings`（競技） | `guest_name`、`guest_email`、`guest_phone` を nullable 列に保存 | `rowid` から生成 |
| `preview_bookings`（画面） | 連絡先フィールドを送ると `400` | 画面は従来の `booking_id` を使用 |

競技用の予約作成、同一再送、リクエスト ID での照会には `confirmation_no` が付きます。番号は `bookings.rowid` に `R` を付け、数字を7桁以上にゼロ埋めした形式です（例 `R0000001`）。この3経路は連絡先を返しません。画面の予約は、旧版のデータを含め、`request_id` が分かれば照会できます。画面予約の識別子には推測されにくい値を使います。

宿泊予約の照会では、確認番号と登録済みの電話番号を1つ指定します。一致する場合は `200` で連絡先、宿泊日、客室種別、予約状態を返します。電話番号は区切り文字を除いた数字で照合します。入力不足、不一致、該当なし、連絡先未登録はいずれも `404`、D1 障害は `503` です。この経路の JSON 応答には `Cache-Control: no-store` と `Referrer-Policy: no-referrer` が付きます。クロスオリジンアクセスは許可されません。ほかの公開 API は任意の Origin からアクセスでき、`OPTIONS` は `204` を返します。

`rowid` ベースの確認番号は推測可能で、テーブルの再構築時に変わる可能性があります。URL の電話番号はアクセスログに残る場合があります。長期運用では独立した不透明な確認番号、POST による本人照会、照会のレート制限が設計上の検討事項です。

## 性能競技

k6 は固定10 VUで、競技開始から10秒未満まで新規予約を送信します。各 VU は応答を待ってから次の予約を送り、自動再試行は行いません。送信済みの予約は、競技開始から20秒まで応答を受け付けます。事前確認は計測開始前に行います。運営は許可した分離環境で、計測回ごとに新しい `run_id` を発行します。

競技用 API は、入力と受付条件の確認後に DB 確定処理を開始し、永続化、保存結果の取得、応答生成に100msの期限を設けます。永続化を確認した予約に `201` と `X-Booking-Processing-Ms` を返します。任意のサーバー受付制御 `ADMISSION_END_EPOCH_MS` は、UNIX 時刻のミリ秒で指定し、到着時点で判定します。通常の計測では未設定にします。

確定期限超過は `504 BOOKING_PROCESSING_TIMEOUT` です。`X-Hotel-Pulse-Error-Origin: application` が付き、運営ランナーは計測を続けます。認証、D1、基盤の障害が疑われる場合は停止してその計測を無効にします。期限超過後に処理中だった D1 書き込みが完了することがあります。

送信・受信期限と DB 確定時間を満たした有効な `201` を k6 の受信証跡から集計します。この暫定集計で競技結果と順位を決定します。1件あたり10,000円です。同一再送の `200` と受付のみの `202` は加算されません。`GET /api/v1/stats` は参考集計です。詳しい入出力は [OpenAPI](openapi_v2.yaml) を参照してください。

## 予約処理の構成

```text
GUI → /api/v1/demo-bookings ┐                            ┌→ preview_bookings（GUI）
                            ├→ Booking Core → Repository ┤
CLI → /api/v1/bookings ─────┘                            └→ bookings（競技）
```

GUI と CLI の HTTP アダプタは `src/api.mjs` にあります。競技用 API の Bearer 認証、到着時点での受付締切判定、宿泊予約の照会はこの層を通り、GUI のアダプタはゲスト識別子を補完します。

両方の予約作成は `src/booking-core.mjs` の `createBooking()` を呼びます。Core は入力検証後、固定料金で直接予約を確定します。新規予約が保存できる場合は INSERT 1回で完了し、競合した場合は既存の照会経路を使います。競技用の確定期限は DB 確定処理の開始から API の応答生成まで適用されます。予約照会と参考集計も Core を経由し、`src/booking-repository.mjs` が D1 への読み書きを担当します。参考集計には競技用の `bookings` だけを使います。

## curl での疎通確認

ローカルサーバー上で試行ごとに異なるリクエスト ID を使います。同じ ID と内容で POST を再送すると、元の予約が返ります。呼び出し元のシェル変数 `RUN_BEARER_TOKEN` にはローカルの `.dev.vars` と同じ値を設定します。

```sh
base=http://127.0.0.1:4173
curl -i "$base/api/v1/health"

# 認証なしでは 401
curl -i "$base/api/v1/bookings" \
  -H 'Content-Type: application/json' \
  -H 'Idempotency-Key: smoke-booking-001' \
  --data '{"run_id":"smoke-run","request_id":"smoke-booking-001","customer_id":"synthetic-001","check_in":"2026-12-14","check_out":"2026-12-15","room_type":"standard"}'

# 正しい Bearer で初回は 201、同一内容の再送は 200
curl -i "$base/api/v1/bookings" \
  -H "Authorization: Bearer $RUN_BEARER_TOKEN" \
  -H 'Content-Type: application/json' \
  -H 'Idempotency-Key: smoke-booking-001' \
  --data '{"run_id":"smoke-run","request_id":"smoke-booking-001","customer_id":"synthetic-001","check_in":"2026-12-14","check_out":"2026-12-15","room_type":"standard"}'

curl -i "$base/api/v1/bookings/smoke-booking-001?run_id=smoke-run" \
  -H "Authorization: Bearer $RUN_BEARER_TOKEN"
curl -i "$base/api/v1/stats?run_id=smoke-run" \
  -H "Authorization: Bearer $RUN_BEARER_TOKEN"

# 架空の連絡先を付けて、別のリクエスト ID と顧客 ID で予約
curl -i "$base/api/v1/bookings" \
  -H "Authorization: Bearer $RUN_BEARER_TOKEN" \
  -H 'Content-Type: application/json' \
  -H 'Idempotency-Key: smoke-booking-002' \
  --data '{"run_id":"smoke-run","request_id":"smoke-booking-002","customer_id":"synthetic-002","check_in":"2026-12-14","check_out":"2026-12-15","room_type":"deluxe","guest_name":"架空 ゲスト","guest_email":"guest@example.invalid","guest_phone":"+1 (202) 555-0100"}'

# このリクエストで返った confirmation_no に置き換える
confirmation=R0000002
curl -i --get "$base/api/v1/reservations/$confirmation" \
  --data-urlencode 'phone=12025550100'
curl -i "$base/api/v1/reservations/$confirmation" # 電話番号なしでは 404

curl -i "$base/api/v1/demo-bookings" \
  -H 'Content-Type: application/json' \
  -H 'Idempotency-Key: smoke-demo-001' \
  --data '{"request_id":"smoke-demo-001","check_in":"2026-12-14","check_out":"2026-12-15","room_type":"suite"}'

curl -i "$base/api/v1/demo-bookings/smoke-demo-001"
```
