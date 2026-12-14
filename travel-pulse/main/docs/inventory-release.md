# 第3回の競技在庫を予行と本番でそろえる

この手順では全6組に同じ空室・単価・宿泊日・販売枠を用意する。12月14日の予行開始前に一度だけ追加し、予行終了後の公式初期化で同じ空室を作り直す。12月15日以降は追加しない。すべて日本時間。実環境への書込みは、対象・数量・商品・宿泊日・固定ファイルのハッシュと復旧方法を明示した承認を得てから実施する。旧21時の手動初期化と併用しない。

## 固定入力を作る

1. 審査用の3施設と審査期間を除き、通常用の4夜分とセール評価用の2夜分に物理在庫を重複なく割り当てる。同一商品でも第3夜は公開セール用、第4夜は別の宿泊日の通常予約用とする。
2. 参加者の改修前に全組の在庫を観測する。運営用の既存ログインとアカウント照合が必要。対象外の12月19日宿泊の商品を含む場合、販売前であることを確認して第3夜の新しい宿泊日案を決める。日付を暗黙に変更せず、商品コードから宿泊日への対応表を `--propose-sale-stays` で両方のコマンドに渡す。変更がなければこのオプションを両方とも省く。観測結果には実際の変更前の日付が残る。

```bash
# travel-pulse
node ops/contest/inventory.ts "$ALLOCATION" "$BEFORE" --propose-sale-stays "$STAYS"

# 運営用 scenario。ファイルはすべて絶対パス。SCHEDULE と RULES は travel-pulse の ops/contest の正本。
node scripts/plan-inventory-seed.mjs --release \
  --plan "$PLAN" --schedule "$SCHEDULE" --hotels "$HOTELS" --sale "$SALE" \
  --catalog "$BEFORE" --capacity "$CAPACITY" --contest-lib "$RULES" \
  --propose-sale-stays "$STAYS" --out "$INVENTORY"
```

3. 正式な実測・容量証跡と承認済みの入力ハッシュを使う。試験用 `--fixture` のファイルは適用できない。取消で空く分は見込まない。通常用は同じ宿泊日の各室種の最大必要数へ切り上げ、セールは商品別に集計する。通常の既存室数と販売枠を減らさない。増分は `additionalRoomNights`、各区分の必要数は `requiredBySlot`、変更前後の宿泊日・販売枠は `campaigns` で確認する。全組で元の価格や在庫、商品が異なる場合は適用を止める。
4. 生成時の SHA-256 と固定ファイルの内容を照合し、全組の対象APIタスク定義の完全ARNと合わせて承認を得る。公式初期化の承認情報 `inventory` に同じファイルの `bucket`・`key`・`versionId`・`sha256` を記録する。キーは `maintenance/2026-12-14/inventory.json`。競技負荷や宿泊日案が決まっていない場合は、ここで止める。

## 予行前の適用

全組の復旧点・対象APIの版と、配信・参加者の書込み・デプロイ・初期化がないことを確認する。競技データは消さない。各組の承認済みの通常APIタスク定義を使う。次は1組分の形式で、確認できた組から順に実行する。

```bash
# travel-pulse、TEAM は team1 から team6 のいずれか
bash ops/inventory-prepare.sh "$TEAM" "$INVENTORY" "$SHA256" "$API_TASK_DEFINITION_ARN" --yes="$TEAM"
```

このコマンドは既存の運営接続を使い、一時的なFargateタスクで更新する。変更対象は基準室数の在庫行の総数と、未販売かつ承認された商品の販売枠・宿泊日。予約済みの室数に目標空室を足した値を絶対数で設定する。同じタスクの再実行で増分を二重加算しない。価格・予約・売上・セール期間は変更しない。正式需要の予約があれば更新を拒否する。

完了時は `ops/.out/teamN/inventory-<task-id>.ok` の最終行に入力と照合結果のSHA-256が残る。両方が全組一致することを確認する。応答不明や検証失敗では後続と予行を止め、`inventory.pending` の記録、ECSの実行結果、CloudWatchの `RESET_RESULT` と実測値を確認する。自動で再送しない。コミット前の不一致はトランザクションを破棄する。コミット後に復旧が必要な場合は、更新前の復旧点を使う手順を別途承認する。

適用後は宿泊日変更案を付けずに `node ops/contest/inventory.ts "$ALLOCATION" "$AFTER"` で全組の現物を取得し、価格・空室・セール・ホテルの証跡を保存する。更新後の公開商品、実測カタログとハッシュを使って需要を再生成する。変更前のカタログで本番需要を発行しない。

## 12月14日の予行終了後

03:00以降、全組の固定台帳・復旧点等を確認した公式初期化の経路だけを使う。処理は `TP_INVENTORY_RELEASE` と `TP_INVENTORY_SHA256` を受け取り、見本データと同じトランザクションで在庫を再現する。B0投入後は読み取りで `inventory_verified`、`inventory_release_sha256`、`inventory_catalog_sha256` を予行前の証跡と照合する。08:30以降は初期化しない。運営の初期証跡には同じ入力と各組の結果を保存し、正式期間中に更新しない。

## ローカル確認

Node.js 24 と Bash を使用する。前者はAPI・DB・AWSコマンドの模擬試験、後者は需要の再生成試験。実環境への接続はない。

```bash
# travel-pulse
node --test ops/contest/inventory.test.ts ops/test/inventory-release.test.mjs ops/test/inventory-prepare.test.mjs
# scenario
TP_CONTEST_LIB="$RULES" node --test tests/inventory-release.test.mjs tests/load-profile.test.mjs
```
