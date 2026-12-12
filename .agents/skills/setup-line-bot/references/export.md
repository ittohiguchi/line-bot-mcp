# 履歴・添付ファイルの保存

現在保存されている会話データをJSONLで取り出す。本文、会話ID、送信者、時刻、送信取り消し状態、添付情報を含み、会話の許可設定を引き継ぐ。

## MCPから取得

`line_export_data`を`after_cursor: 0`で呼ぶ。JSONLのリソースと、認証付きの`download_url`が返る。ページ全体を保存してから、`next_cursor`を次の`after_cursor`に渡し、最初の`through_cursor`と`retention_version`を引き継ぐ。`has_more: false`まで繰り返す。`conversation_id`で会話を絞り込める。

開始時点のカーソルを上限にして分割取得する。1ページ100件・256KiBを目安にし、大きい1件はそのまま返す。並行する自動整理で履歴の範囲が変わった場合は`export_history_changed_restart`となり、新しい保存先でやり直す。送信取り消しは各ページの取得時点で反映する。

## PCへまとめて保存

```sh
npm run export -- https://WORKER.SUBDOMAIN.workers.dev .local/export-20261212
```

MCPトークンを非表示で入力する。環境変数`MCP_AUTH_TOKEN`からも渡せる。コマンドはMCPから取得を開始し、後続ページと添付ファイルを順にダウンロードする。履歴だけを保存するときは`--no-media`を付ける。

保存先には新しいディレクトリを指定する。`events.jsonl`に履歴、`media/`に添付ファイル、`manifest.json`に件数・取得範囲・保存結果が入る。ディレクトリは0700、ファイルは0600で作成する。

`manifest.json`の`complete: true`を確認してから保存完了と伝える。取得中に添付が期限切れ・送信取り消しになった場合は`unavailable`として記録し、終了コード2を返す。途中エラーでは保存済みデータと未完了のmanifestが残るため、内容を確認して新しい保存先へ再実行する。
