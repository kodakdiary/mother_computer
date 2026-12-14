# 12月13日　自動配備で確認した稼働版

運営が6組の main の同じ箇所にASCII空白を1文字追加。pushで起動した deploy.yml のAPI・Webテスト、ビルド、OIDC、配備をrunごとに確認した。各組のECRと稼働タスク全件、中央ヘルス定義1のAPI応答と運営Watch単発ブラウザのWeb画面・API・画像を照合した。

運営限りの正本はこの作業場所の ops/.out/contest/release-20261213.json。SHA-256は 06cea5540a658fb9f4a4a53d30e3d6b1ed6f65a42b9125ae29eed8948b76ef0d。完全なタスク定義ARNはGitに含めない。後続の初期化承認は別途必要。

| チーム | main | push run | API・WorkerのDigest | WebのDigest | Web / API |
|---|---|---|---|---|---|
| Team01 | 754d2eeb2624ac719e76a1da93820deeb97cbc25 | [49107498323](https://github.com/mother-computer/techcon-2026-MothCom-Travel-team01/actions/runs/49107498323) | sha256:6c9425485483cd91afa6ed943661d8c4928e9c09cd31ebff94e7d277f934befe | sha256:c46c0bdba5343d54e579f940588fb776968a560cfd0330251220c94feed6af58 | 200 / 200 |
| Team02 | 7cf36bdf13119878fc6314c33cffc4dbe7d80202 | [49107493644](https://github.com/mother-computer/techcon-2026-MothCom-Travel-team02/actions/runs/49107493644) | sha256:0f93afd19baff852fa11fd059f8e927c8b9c0a6af981cb6e487547fcd14ec9f5 | sha256:fb1f585a35219fe6e56f93503a5d5dcb48da4425bbf9fb72f292d8e6fcf00988 | 200 / 200 |
| Team03 | db01176e0bb0bc2e42dbcd56af591e55a22a9b54 | [49107493837](https://github.com/mother-computer/techcon-2026-MothCom-Travel-team03/actions/runs/49107493837) | sha256:57de106a74182812072889367f25a2e98af8d0b3e6336bf6aa0d9b8e746e5851 | sha256:7935401066c67312e95e4b9c3d6a4ff58ba2edf1ce588cae55f03c767018528e | 200 / 200 |
| Team04 | 07d5f61e2840c58f96f9a825a667fb1f37c61bda | [49107503037](https://github.com/mother-computer/techcon-2026-MothCom-Travel-team04/actions/runs/49107503037) | sha256:0cf74a116a35860add0fbea263539e145cff3fcca1b89f8da9bacb3e84e3a1f9 | sha256:84b467f030eb3a96d4248ebbffef354dae7511a5e69321235fa891e35009a56e | 200 / 200 |
| Team05 | 47a60df48ee2febe6b47ee672682c1c0fe1b0f40 | [49107493901](https://github.com/mother-computer/techcon-2026-MothCom-Travel-team05/actions/runs/49107493901) | sha256:55eb5ad76648a6b714aaf4b8b9aa6435c982caab880249f4d929dc8ff6f776bc | sha256:d6896927bcfd3a376642411dc88daec38d7c06216cfe0f7e2a8bb22c9cbfd060 | 200 / 200 |
| Team06 | d0c0a767b3961ad1884183b0887c03e110e9ad37 | [49107500845](https://github.com/mother-computer/techcon-2026-MothCom-Travel-team06/actions/runs/49107500845) | sha256:dd63ac61169ea8113d993d5a238318ea756ef21bc12e8d7ab6c5ed5481c2c707 | sha256:b3d5fe449bf41cc4b6a342795ad29171447c118d75e87fce2a20549d6b185cb5 | 200 / 200 |

検証用の中央ヘルス定義2はWebの転送許可がなく先行3組で停止した。表のWebは各組の既存運営経路で確認したHTTP応答。参加者の入口での個別認証は判定に含めていない。

参加5組は同一ツリー。参考組の画面表示には以前から文末記号の違いがある。空白変更は全6組とも同じで、旧版への巻き戻しは行わない。

本記録は当該照合時点のもの。予行前に最新main、稼働タスクと各Digest、実行・待機中の配備0、時刻制限の実効性を再照合する。以後の正規の変更は上書きしない。アプリ基盤の計画が稼働版を旧運営版に戻す場合は適用を保留する。

初期化のDB操作だけに既存の運営版単発APIを使う。3サービスの稼働版と単発用の定義・Digestを分けて記録した。12月15日から18日の正式夜間はデータ初期化を行わない。
