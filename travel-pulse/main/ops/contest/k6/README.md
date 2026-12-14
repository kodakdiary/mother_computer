# team6 の予約スモークテスト

team6 の ALB でホテル一覧、2名分の空室検索、テスト予約の作成と照会を1 VU・1反復で確認する。通常の負荷配信・採点台帳には記録しない。

## 実行

Windows の PowerShell、AWS CLI の SSO プロファイル `tp-team6`、k6 を用意する。検証前に `/api/health` と `/api/hotels` が HTTP 200 を返すことを確認し、ホテル一覧と `/api/availability?hotel=…&checkIn=…&checkOut=…&guests=2` の実データから、採点・タイムセールと重ならない施設と翌日以降の1泊を選ぶ。判定用の3施設（TP-SHINJUKU、TP-NAMBA、TP-NAHA）と2027-03-22泊以降は指定できない。

```powershell
powershell -NoProfile -File ops/contest/k6/scripts/run-team6.ps1 -HotelCode <確認した施設コード> -CheckIn <YYYY-MM-DD> -CheckOut <翌日> -AllowWrite
```

スクリプトは AWS アカウント・ALB DNS と二つの HTTP 200 を再確認し、実際にテスト予約を1件作る。照会で予約番号、施設、宿泊日、確定状態、金額を照合する。HTTP リクエスト数は k6 が送った4件で、事前確認は計測に含めない。

## 結果と後片付け

結果は `ops/.out/k6/team6/<run-id>/` に保存する。`metrics.json` は1行に1件の JSON で、HTTP ステータスと所要時間は `step` タグで確認できる。`summary.json` は集計と合否、`execution.log` は手順別の状態、作成時のキー、予約番号を記録する。1件の結果は疎通と動作の確認に使う。

予約を取り消す場合は、同じ ALB の `POST /api/reservations/lookup` に `{code,email}` を送り、ログの予約番号と架空メール（`k6-smoke+<run-id>@example.com`）、施設・宿泊日を照合する。その1件だけを、同じ JSON で `POST /api/reservations/cancel` に送る。応答が HTTP 200 で `reservation.status` が `cancelled` になったことを確認する。取り消しは計測外で、チェックイン前日までに行う。

作成時にタイムアウト・5xx・応答本文の欠落が出た場合は結果不明として扱う。新しい実行 ID でやり直す前に、同じキーとリクエスト内容での照合を運営と検討する。同じキーでの照合も、元の予約が成立していなければその時点で新規に作成されることがある。ログの `booking_attempt` から施設・部屋タイプ・宿泊日・キー、実行 ID から架空メールを特定できる。ほかの客情報はシナリオの固定値を参照する。

## 応答の途中で止まる回線での再実行

2026-12-11 の実行では、運営用のアクセス許可を追加した後も、Wi-Fi 経由の `/api/hotels` が HTTP 200 と本文の先頭だけを返して止まった。Python で対象 ALB への TCP 受信バッファを 1,200 バイトに制限すると本文を最後まで取得できた。同じ症状が出る回線では、必要に応じて次のローカル中継を使う。中継は `127.0.0.1` で待ち受け、team6 の対象 API にだけ転送する。AWS 側の許可と送信元は引き続き必要になる。

1. リポジトリのルートから別の PowerShell ターミナルで中継を起動する。Python 3 が必要。

   ```powershell
   python -u .\ops\contest\k6\scripts\receive-window-proxy.py "$env:TEMP\tp-team6-proxy-port.txt"
   ```

2. 実行用ターミナルの環境変数を一時的に設定し、事前確認、予約シナリオ、キャンセル確認を行う。

   ```powershell
   $port = (Get-Content -LiteralPath "$env:TEMP\tp-team6-proxy-port.txt" -Raw).Trim()
   $env:http_proxy = "http://127.0.0.1:$port"
   ```

3. 後片付け後に中継のターミナルで Ctrl+C を押し、実行用ターミナルで `Remove-Item Env:http_proxy` を実行する。

中継を使った所要時間にはローカル中継と受信制限の影響が含まれる。計測結果には利用した経路を記録する。
