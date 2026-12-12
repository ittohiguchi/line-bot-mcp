# 必要な履歴・添付ファイルの退避

削除予定の通知や本人の依頼に応じて、現在のデータをJSONLと添付ファイルとしてPCへ保存する。会話の許可設定を引き継ぐ。

## 対象の指定

`line_export_data`の指定を組み合わせる。

| 引数 | 対象 |
| --- | --- |
| `cleanup_plan_id` | 通知された削除予定の固定範囲。`notices[].export.arguments`から渡す |
| `conversation_id` | 特定のグループ・個別トーク |
| `from` | LINE上の日時の開始（含む）。タイムゾーン付きISO日時 |
| `to` | 終了（含まない）。同形式 |
| 指定を省略 | 現在保存されている全範囲 |

例：3月分は`from: "2026-03-01T00:00:00+09:00"`、`to: "2026-04-01T00:00:00+09:00"`とする。添付だけの削除予定には、対応するファイルと保存済みのメッセージ情報が含まれる。

## MCPから取得

`after_cursor: 0`で開始する。JSONLのリソースと認証付きの`download_url`が返る。ページ全体を保存し、同じ対象指定と、最初の`through_cursor`・`retention_version`を引き継いで、`next_cursor`を次の`after_cursor`へ渡す。`has_more: false`まで続ける。添付は同じ認証と`media_headers`を付けて`media_url`から取得する。

開始時点の範囲を1ページ100件・256KiBを目安に分割し、大きい1件はそのまま返す。ページ・添付の取得は定期整理の保留を30分延長する。容量上限に達する場合は、猶予期間・エクスポート中でも古いデータを整理する。

途中で履歴の範囲が変わると`export_history_changed_restart`となる。削除予定のうち取得前に失われた履歴は`unavailable`、添付は保存結果に記録する。送信取り消しは取得時点の状態を反映する。

## PCへまとめて保存

```sh
npm run export -- https://WORKER.SUBDOMAIN.workers.dev .local/export-backup --cleanup-plan PLAN_ID

npm run export -- https://WORKER.SUBDOMAIN.workers.dev .local/export-march --conversation CONVERSATION_ID --from 2026-03-01T00:00:00+09:00 --to 2026-04-01T00:00:00+09:00
```

MCPトークンを非表示で入力する。環境変数`MCP_AUTH_TOKEN`からも渡せる。履歴だけを保存するときは`--no-media`を付ける。

新しい保存先を指定する。`events.jsonl`に履歴、`media/`に添付ファイル、`manifest.json`に対象指定・件数・取得範囲・保存結果が入る。ディレクトリは0700、ファイルは0600で作成する。

`manifest.json`の`complete: true`を確認して保存完了と伝える。取得できなかった履歴・添付は未完了として記録し、終了コード2を返す。途中エラーでも保存済みデータと未完了のmanifestが残るため、内容を確認して新しい保存先へ再実行する。
