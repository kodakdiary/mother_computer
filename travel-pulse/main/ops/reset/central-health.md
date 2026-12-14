# 公式初期化の終了確認を運営ECSから行う

運営用。運営PCから登録済みのALBへ直接接続できない場合、ops/reset.sh の初期化に --central-health を指定する。対象は team1〜team6。直通が既定。DBの初期化、アプリ停止、復旧やB0の条件は変わらない。疎通試験だけを行うときに初期化を実行しない。

## 実行前の照合

1. 運営プロファイル techcon と各 tp-teamN の実アカウントを運営の対応表と照合する。東京リージョンで、各ALBの LoadBalancerName が tp-teamN、状態が active、種類が application、外部向けであることを確かめる。6件の対象JSONは各 teamN をキーに account、dns、arn を設定して、運営限定の場所で保管する。リポジトリには入れない。
2. 環境変数 TP_RESET_HEALTH_TARGETS に対象JSONの絶対パス、TP_RESET_HEALTH_TASK_ARN に登録済み定義の完全ARN（版必須）、TP_RESET_HEALTH_SHA256 に照合済みの定義ハッシュを指定する。初回は travel-pulse-reset-health:1 と bf6793b672f52200fa0073f3a1257b43ec79b962c0f919b6e66d3f9ffb3adbad を使用した。ALBや定義を変更したら、固定対象と定義を作り直して新たに確認する。
3. node ops/reset/central-health.mjs verify <teamN> <アカウント> <実行ID> <ALBのDNS名> でAWSの対象と定義を読み取る。実行IDは年月日時分秒14桁とハイフン、1〜5桁の番号をつなぐ。実測時は ops/.out/teamN を用意し、verify の位置を run に変える。初期化とは異なる新しい実行IDを使用する。事前の結果を初期化の完了記録に使わない。

## 成功確認と障害対応

中央のFargateから当該チームの /api/health を1回だけ取得する。アプリの認証情報もタスクロールも渡さない。HTTP 200・status=ok、実行時刻、タスクと定義、ログ、実行ID、終了コード0を照合する。上限240秒。成功記録は ops/.out/teamN/reset-health-実行ID/verified.json。失敗した場合は自動で再送せず、起動受付記録、ECSの停止状態とログを確認する。初期化で異常があれば既存手順に従い、reset.orig、reset.unsafe、reset.dbtask を保全する。入口の確認は在庫照合や審査アカウント認証を証明しない。
