# 演習：掲載施設向け管理画面で、他社のお客様の情報が見えた

> 参加者に配る資料。ここに書いてある会社・ホテル・お客様・ログはすべて架空です。

## 状況
あなたは予約サイト **MothCom Travel.com** の運営会社のエンジニアです。
MothCom Travel.com には、ホテルを運営する複数の会社（掲載事業者）が施設を載せています。各社の担当者は「掲載施設向け管理画面」にログインし、**自社の施設だけ**の予約・在庫・口コミを管理します。

ある日、掲載事業者 **ヴェルトリア・ホテルズ株式会社**（ブランド「ザ・ヴェルトリア」）の担当者から、本部のお問い合わせ窓口にこう連絡がありました。

> 「管理画面で予約一覧を見ていたら、うちのホテルではない『ホテル ミオラ神戸ハーバー』の予約が表示されました。お客様の名前やメールアドレスまで見えています。うちの画面がおかしいのでしょうか。」

ホテル ミオラ神戸ハーバーは、別の会社（株式会社ミオラ神戸）の施設です。

## 配る資料
### 資料1：担当者が送ってきた画面の写し（12月○日 10:42 ごろ）
掲載施設向け管理画面・予約一覧（表示中の施設の欄に、ブラウザのアドレスを書き換えて別の施設のコードを入れたとのこと）

| 予約番号 | お客様 | メール | 宿泊日 | 部屋 | 状態 |
|---|---|---|---|---|---|
| K7Q2M9XPLA | 神戸 花子 | hanako.kobe@example.com | 12/20〜12/21 | スタンダードダブル | 予約確定 |
| R3VN8T2WQE | 港 一郎 | ichiro.minato@example.com | 12/22〜12/24 | デラックスツイン | 予約確定 |
| P9XC4L7HZD | 灘 美咲 | misaki.nada@example.net | 12/24〜12/25 | スイート | 予約確定 |

### 資料2：API のアクセスの記録（抜粋・時刻は日本時間）
```
{"time":"10:40:12","operator":"VELTORIA","user":"velt-staff01","method":"GET","url":"/api/admin/me","status":200}
{"time":"10:40:13","operator":"VELTORIA","user":"velt-staff01","method":"GET","url":"/api/admin/reservations?hotel=TP-TOKYO&limit=500","status":200,"bytes":48211}
{"time":"10:41:55","operator":"VELTORIA","user":"velt-staff01","method":"GET","url":"/api/admin/dashboard?hotel=TP-KOBE&from=2026-12-01&to=2026-12-07","status":404,"bytes":61}
{"time":"10:42:03","operator":"VELTORIA","user":"velt-staff01","method":"GET","url":"/api/admin/reservations?hotel=TP-KOBE&limit=500","status":200,"bytes":15872}
{"time":"10:42:30","operator":"VELTORIA","user":"velt-staff01","method":"GET","url":"/api/admin/inventory?roomTypeId=181&from=2026-12-20&to=2026-12-21","status":404,"bytes":61}
{"time":"10:43:10","operator":"VELTORIA","user":"velt-staff01","method":"GET","url":"/api/admin/reservations?hotel=TP-KOBE&limit=500","status":200,"bytes":15872}
{"time":"10:47:41","operator":"MIORA","user":"miora-staff02","method":"GET","url":"/api/admin/reservations?hotel=TP-KOBE&limit=500","status":200,"bytes":15872}
```
（TP-TOKYO はザ・ヴェルトリア東京ベイ、TP-KOBE はホテル ミオラ神戸ハーバー。roomTypeId=181 は神戸の部屋タイプ）

### 資料3：当時のプログラムの抜粋（管理画面の API）
```ts
// 予約一覧
admin.get('/api/admin/reservations', async (req) => {
  return { reservations: await listReservations(pool, req.query as { hotel: unknown }) };
});

// 在庫の取得
admin.get('/api/admin/inventory', async (req) => {
  const q = req.query as Q;
  await scope(req).roomType(q.roomTypeId);
  return { inventory: await getInventory(pool, { roomTypeId: q.roomTypeId, from: q.from, to: q.to }) };
});

// ダッシュボード
admin.get('/api/admin/dashboard', async (req) => {
  const q = req.query as Q;
  const s = scope(req);
  await s.hotelCode(q.hotel);
  return dashboard(pool, { hotel: q.hotel, from: q.from, to: q.to, stayFrom: q.stayFrom, stayTo: q.stayTo }, await s.hotelIds());
});
```
`scope(req)` は「ログインした人が、その施設を触ってよいか」を確かめる関門です。触ってはいけない施設なら、「無い」と同じ 404 を返します。

## 問い
1. **何が起きたか**：誰に、どの会社の、どんな情報が、どれだけ見えたか。資料1・2から根拠を挙げて書いてください。
2. **原因**：プログラムのどこに問題があるか。また、同じ担当者がダッシュボードや在庫を見ようとしたときに見えなかったのはなぜか。
3. **直し方**：資料3のプログラムをどう直すか。
4. **直った後の確かめ方**：直した版で、どのユーザーで、どの API を呼び、どんな応答が返れば「直った」と言えるか。正常な利用（自社の施設）が壊れていないことの確かめ方も含めてください。
5. **事業としての対応**：運営会社として、誰に、何を、どの順で伝えるか。再発を防ぐために、プログラム以外で何をするか。

## 提出するもの
問いごとに、短い文章でかまいません。根拠にした資料（行・時刻）を書いてください。

