# 参加者に配るコード（切り出し・自動テスト・自動デプロイ）

> 運営専用。配るファイルの切り出しと検査を説明する。各チームの GitHub・AWS 設定と検証手順は [参加者版の自動デプロイ](participant-deploy.md) を参照。

## 使い方

```bash
npm ci --prefix app/api                       # 切り出しの検証に TypeScript を使う（初回だけ）
bash ops/participant/export.sh /path/to/out   # 空のフォルダを指定。運営用リポジトリの外に作る
```

- 取り出すのは**コミット済みの HEAD**（作業中の変更・.env・node_modules は入らない）。
- 最後に `ops/participant/check.sh` が必ず流れ、1つでも見つかれば失敗で終わる（そのフォルダは配らない）。
- 出力は元の履歴を持たない新しい git（コミット1件、作者・コミッターは固定の名前 `travel-pulse`。運営の PC の `GIT_AUTHOR_NAME` 等があっても環境変数で上書きする。日時は切り出した時刻〔UTC〕）。GitHub への配布はチームごとのリポジトリに対して行う。
- **新しい参加者リポジトリへ配るときは、この Git の `main` を push する**。すでに使われているリポジトリへは参加者側の履歴を保ったまま差分を取り込む。切り出したフォルダ（`.git` を含む）を zip 等でそのまま渡さない（reflog・設定など、検査していない git の中身まで渡さないため）。

## 配るもの・配らないもの

| 配る | 配らない |
|---|---|
| `app/api`（src・test・migrations・Dockerfile） | `docs/`（演習の answer.md・課題台帳 contest-ledger.md を含む） |
| `app/web`（`scripts/screen-check` を除く） | `ops/`（運営の道具・採点・台帳）、`infra/` |
| `app/local`、`app/docker-compose.yml` | AGENTS.md・CLAUDE.md・DEV_MEMO.md・STATUS.md、運営用の `.github/workflows` |
| 参加者向け `README.md`・`.github/workflows/test.yml`・`.github/workflows/deploy.yml`・`.gitignore`・`.gitattributes`・`app/.env.example`（`ops/participant/template/` から） | `app/web/scripts/screen-check`（運営の画面点検。AWS の入口・運営の手順を含む）、運営の `app/.env.example`（template の架空の値に差し替え）、`.env` などの秘密、node_modules |
| | `app/loadtest`（**配るかは要決定**） |

フォルダの形は運営用と同じ `app/…`（docker-compose.yml・テストの `../.env` の場所をそのまま使うため）。

## 運営向けのコメントを落とす（動作は1文字も変えない）

- 置き換え表 `ops/participant/strip-rules.json`：1件＝{ file, from（行まるごと）, to（null なら消す）, why }。
- `ops/participant/strip.ts` が適用する。from がちょうど1回見つからなければ止まる（コードが変わって表が古い、を黙って通さない）。
- 前後のファイルを TypeScript の構文木から**コメントを除いて印刷**し、同じでなければ止まる（コメント以外を変える置き換えは通らない）。
- **道具に効くコメント**（`@ts-expect-error` 等の `@ts-`・`eslint`・`biome-ignore`・`prettier-ignore`・`@jsx…`・`/// <reference`・カバレッジやバンドラの指示・`@license` 等）を含む行は置き換えない（strip.ts が止める）。コメントを除いた比較では、これらの変化で動作が変わっても見分けられないため（12/9 GPT の再レビュー⑨）。
- **app/ に運営向けのコメント（台帳・採点・大会・人の名前・ops/ や docs/ の場所など）を足したら、この表に1件足す**。足さないと CI（ledger-check の participant-export-test）が止まる。

## 漏れの検査（check.sh）

1. 元の履歴が無い（コミット1件・枝1本・タグなし）・コミットしていない変更が無い
2. 配らないファイル（docs・ops・infra・指示書・answer.md・台帳・loadtest・screen-check・.env・鍵・node_modules・test.yml と deploy.yml 以外のワークフロー）
3. 中身：台帳の番号 `L-数字`、運営・答えの語（台帳・課題・障害・採点・運営・大会・正解・要決定・人の名前）、`answer`、運営のファイル名・道具、運営の環境の名前、`elb.amazonaws.com`、AWS のアカウント ID（`ops/envs.conf`・`ops/acct-confirmed.conf` と大会用アカウント。**対応表が読めない・ID が1つも無いときは止まる**＝探す入力が欠けたまま合格しない）、秘密らしいもの（PRIVATE KEY・AKIA・パスワードらしい値）。秘密は場所だけ出し中身は出さない
4. `test.yml` と `deploy.yml` の両方が必要。`test.yml` では AWS の認証や secrets の参照を拒否する。`deploy.yml` は配るコミットの内容を雛形と照合し、固定のコミットを指定した認証 Action、`id-token: write`、変数で渡す引き受け先ロールの行だけを例外とする。両方に通常の漏れの検査を適用する
5. バイナリ（画像など。3 の文字検査〔`git grep -I`〕では読めない）は、確かめた一覧 `ops/participant/binary-allow.tsv`（パス・sha256・理由）と一致するものだけ。sha256 は**配るコミットの中身（Git の blob）から取る**（作業フォルダのファイルではない）。一覧に無い・中身が違うものは止まる。**どれをバイナリとみなすかは Git の設定（.gitattributes の diff 属性など）に頼らない**（12/9 GPT の再レビュー⑪）：Git がバイナリと分類したもの・一覧に載っていて配るコミットにあるもの（分類によらず必ず照合）・中身の先頭 8000 バイトに NUL があるもの（blob を自分で読む）を、すべて照合する。また、配るものに diff・binary の属性が付いていれば止める（文字検査〔`git grep -I`〕を飛ばさせうるため）。写真を足した・作り直したときは、メタデータ（EXIF・XMP 等）を確かめてから一覧を作り直す（12/9：WebP 210 枚、EXIF・XMP なし、ICC は標準の色の定義だけ）
6. コミットの作者・コミッターが固定の名前（`travel-pulse` / `travel-pulse@example.invalid`）
7. 配るコミットの中身は通常のファイル（モード 100644・100755）だけ。シンボリックリンク（120000）・サブモジュール（160000）は、3 の文字検査にも 5 のバイナリの照合にも入らないので止める（12/9 GPT の再レビュー⑩。今の app/ には無い）

検索（`git grep`）が失敗したら（終了コード 2 以上）、合格にせず止める。合格の文言は「許可済みの例外を除き、検査する語・型に該当なし」の意味で、**検査する型に無い漏れまでは保証しない**。

見るのは**コミットした中身**（git で配る前提）。`.gitignore` にあってコミットされない `.env`・node_modules・dist は配られないので見ない（フォルダを zip 等で渡すなら、その前に消す）。

誤検知は `ops/participant/allow.tsv`（ファイル1つ・許す文字列・理由）で1つずつ許す。パスに `*`・`?`・`[` を書くと止まる（許可を広げない）。許した文字列を除いても語が残れば NG のまま。

## GitHub Actions の実行条件

- PR と `main` 以外への push では `test.yml` を実行する。API の `npm ci` → 型チェック → テスト、画面の `npm ci` → `npm run build`（写真の確認・HTTPS 専用機能の確認・型チェック・ビルド）。
- テストの DB・キャッシュ・キューは Actions の service コンテナ（postgres:17-alpine・valkey:8-alpine・elasticmq-native:1.6.12。手元の compose と同じ版）。
- テスト用の値はワークフローに書いた架空の値だけ。テストジョブの権限は `contents: read`。
- `main` への push では `deploy.yml` が同じテストを呼ぶ。テストと Docker ビルドの成功後、デプロイジョブが OIDC で自チームの AWS に認証し、API・Web・Worker を更新する。

## 要決定（人が決める）

- `app/loadtest` を配るか（負荷の道具。採点の負荷と同じ形が分かる）。
- コメント以外の手がかり（画面の文言の「運営に連絡」、テスト名の「障害」、コメントに残した設計の説明）をどうするか。assert の文言の `ops/reset.sh` は 12/9 に運営用の app 側で外した（GPT の再レビュー⑨）。PR #（この PR）に一覧。
- 参加者に配るタイミング（大会の何日前か、当日か）。
