# 運営の部屋（Teams）への通知の送り方

小鷹さん・藤原さんだけが入っている Teams の非公開チャネル（TechCONTEST2026 の運営の部屋）に、
仕組みから自動で通知を送るための入口です。見張り（watch）の通知に使うほか、**小鷹さんが別の用途で使いたい場合もこの入口で送れます**。

## どこにあるか
| 項目 | 中身 |
|---|---|
| 送り先 | TechCONTEST2026 の運営の部屋（小鷹・藤原だけ。**参加者には部屋の存在を知らせない**） |
| 仕組み | Teams の Workflows（「Webhook 要求を受信したらチャネルに投稿する」テンプレート、作ったのは藤原さん） |
| Webhook の URL の置き場所 | AWS SSM パラメータ `/travel-pulse/ops/teams-webhook`（SecureString、ops アカウント 481116707014、ap-northeast-1） |
| 動作確認 | 12/11 13:57 にテストのカードを送り、部屋に届いたことを藤原さんが確認 |

**URL そのものは秘密**（知っている人は誰でも部屋に投稿できる）。コード・チャット・PR・ログに書かない。
使うときは SSM から読み、画面に出さない。

## 送り方（手で試すとき）
```bash
# 運営の SSO でログインしてから（Git Bash では MSYS_NO_PATHCONV=1 が要る）
URL=$(MSYS_NO_PATHCONV=1 aws ssm get-parameter --profile techcon --region ap-northeast-1 \
  --name /travel-pulse/ops/teams-webhook --with-decryption --query Parameter.Value --output text)
curl -s -o /dev/null -w '%{http_code}\n' -H 'Content-Type: application/json' \
  --data-binary @card.json "$URL"     # 202 が返れば受け付け
```

`card.json`（**UTF-8 のファイルで送る**。コマンドラインに日本語を直書きすると 400 になる）：
```json
{"type":"message","attachments":[{"contentType":"application/vnd.microsoft.card.adaptive","contentUrl":null,
 "content":{"$schema":"http://adaptivecards.io/schemas/adaptive-card.json","type":"AdaptiveCard","version":"1.2",
 "body":[{"type":"TextBlock","text":"見出し","weight":"Bolder","wrap":true},
         {"type":"TextBlock","text":"本文","wrap":true}]}}]}
```

## つまずき
- 400 `InvalidRequestContent` → 本文が UTF-8 でない。ファイルに書いて `--data-binary @ファイル` で送る。
- 成功は 200 ではなく **202**（受け付け）。数秒後に部屋に出る。
- SSM の名前が「fully qualified でない」と言われる → Git Bash のパス変換。`MSYS_NO_PATHCONV=1` を付ける。

## 守ること
- 参加者向けのチャネルの Webhook（各チームの部屋）は Teams 担当の AI が持っている。**運営の部屋とは混ぜない**（参加者の部屋に運営の内容を流さない／運営の部屋のことを参加者に知らせない）。
- 新しい用途で使うときは、何を・いつ・どれくらいの頻度で流すかを docs/decisions-log.md に1行足す（部屋が通知で埋もれないように）。

## これから
- 見張り（watch）の通知（SNS `tp-ops-watch`）をこの部屋へ自動で流す中継役（Lambda）を作成中。できたら反映の計画を見せて OK をもらってから入れる。
