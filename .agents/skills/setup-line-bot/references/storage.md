# 保存期間と容量

`project.local.json`で設定し、[更新手順](setup.md#既存環境の更新)を実行する。値は文字列で指定する。

| 設定 | 標準値 | 動作 |
| --- | --- | --- |
| `historyRetentionDays` | `"90"` | 履歴の保存日数。`"0"`で容量に応じた整理のみ |
| `mediaRetentionDays` | `"30"` | ファイルの保存日数。`"0"`で容量に応じた整理のみ |
| `maxDatabaseBytes` | `"400000000"` | D1の実測サイズが90%に達すると古い履歴から整理。設定値に達すると新規の受信保存・投稿受付を一時停止 |
| `maxMediaStorageBytes` | `"5000000000"` | R2の保存済み・アップロード予約の合計上限。空きを確保してからファイルを取得 |

定期処理は5分ごと、1日288回起動する。毎時00分に履歴・管理データを各25件まで整理し、05・15・25・35・45・55分にファイル処理、残りの回に投稿の再試行を行う。ファイル処理は削除3件まで・取得1件まで、投稿は1件まで進める。通常の受信・投稿はリクエスト時に処理する。

容量が増えると期限前のデータも整理対象になる。ファイルはR2の削除成功後に容量を開放し、失敗時は再試行する。送信済み本文は履歴とともに整理し、重複送信を防ぐID・ハッシュは保持する。長く保存する履歴は[エクスポート](export.md)でPCへ保存する。

`npm run setup:cloudflare`はR2の`line/`に保存期間ルールを設定する。既存の別ルールを保持し、`mediaRetentionDays: "0"`ではこのBotの期限ルールを解除する。R2側の期限削除は通常24時間以内に進むため、Workerの定期削除と容量予約も併用する。

`line_get_usage`の`storage`でD1実測バイト数、R2保存・予約バイト数、保存方針、最後の整理開始時刻を確認する。`line_get_updates`の`history_pruned: true`は、指定カーソルより後の履歴にも削除があり得ることを示す。残っているページを処理し、通常どおり`next_cursor`を保存する。

D1の設定値は整理・受付停止の目安で、同時処理中の書き込み分を見込んで余裕を取る。無料プランのD1は1 DB 500MB・アカウント合計5GB、R2 Standardの無料ストレージ枠は月10GB。無料枠はアカウントで共有するため、他の用途の使用量も踏まえてこのBotの割当を調整する。リクエスト数、D1の読み書き、R2の操作にはそれぞれ別の利用枠がある。

Workers Freeは1日10万回、Cronも1回10msのCPU時間が上限。DB・R2の応答待ちはCPU時間から除外される。`npm test`で削除対象を多めに用意し、1回の履歴整理がD1への3呼び出し・読み取り2,500行・書き込み700行以下になることを検証する。実測CPUはCloudflareのWorker MetricsでCronのCPU時間と実行結果を確認する。

参照：[Workersの制限](https://developers.cloudflare.com/workers/platform/limits/)・[D1の制限](https://developers.cloudflare.com/d1/platform/limits/)・[D1の料金](https://developers.cloudflare.com/d1/platform/pricing/)・[R2の料金](https://developers.cloudflare.com/r2/pricing/)・[R2のライフサイクル](https://developers.cloudflare.com/r2/buckets/object-lifecycles/)
