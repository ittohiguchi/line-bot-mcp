# MCP接続と運用

## 接続・確認

利用するMCPクライアントを確認する。接続先は公開したWorkerの`/mcp`、TransportはStreamable HTTP、ヘッダーは`Authorization: Bearer <MCP_AUTH_TOKEN>`。[接続設定の例](../../../../examples/mcp-client.json)をクライアントの形式に合わせ、`.local/mcp-connection.private.json`へ権限0600で保存する。

1. `npm run smoke -- URL`でhealth、認証エラー応答、MCP初期化、8ツールの列挙、D1読み取りを確認する。`URL`はWorkerのオリジン。
2. クライアントへ登録し、接続とツール検出を確認する。
3. `line_get_usage`でLINE APIへの接続と利用枠を確認する。
4. Botの友だち追加URLを本人へ案内し、目印付きのテスト発言を送ってもらう。`line_get_updates`で保存を確認する。受信した画像は保存状態と認証付き取得まで確認する。
5. 投稿テストでは本人が指定した宛先・本文で1件送り、同じ宛先・本文・`idempotency_key`で再試行して送信IDの一致を確認する。本人のLINEにも返信が届いたことを確認する。

### ChatGPTデスクトップ・Codex

共有設定は`~/.codex/config.toml`。`[mcp_servers.line_bot]`の`url`へWorkerの`/mcp`を指定し、`http_headers`に認証ヘッダーを設定する。既存の同名設定があれば対象を照合して更新する。

デスクトップでは「Settings → MCP servers」で対象サーバーをRestartし、`/mcp`で接続を確認する。CLIの設定認識、smokeの疎通、アプリでのツール検出をそれぞれ進捗へ記録する。詳細は[公式のMCP設定](https://learn.chatgpt.com/docs/extend/mcp)を参照する。

## ツールの使い方

| ツール | 用途 |
| --- | --- |
| `line_list_conversations` | Botが観測した会話IDの一覧 |
| `line_get_updates` | カーソルによる新着取得。送信取り消し・Bot投稿も含む |
| `line_search_history` | 会話単位の履歴と日本語部分一致検索 |
| `line_get_media` | 保存メディアの取得 |
| `line_push_message` | テキスト投稿 |
| `line_get_send_status` | 投稿の処理状態 |
| `line_get_usage` | LINEの月間枠・使用量・送信方針、D1・R2の保存量 |
| `line_export_data` | 会話・期間・削除予定で絞り込み、履歴と添付をPCへ保存 |

新着取得は`after_cursor: 0`から始め、ページ全体の処理成功後に`next_cursor`を保存する。`has_more: true`なら続けて取得し、絞り込み条件ごとにカーソルを保持する。

履歴・ファイルは[保存期間と容量](storage.md)に応じて自動整理する。保存期間の変更と使用量の確認も同ページを参照する。
ツール応答の`notices`に削除予定があるときは、対象と期限、容量上限時に猶予が短くなる条件を本人へ伝え、[エクスポート](export.md)で必要な範囲を退避する。

投稿の再試行には、最初と同じ宛先・本文・`idempotency_key`を使う。`accepted`はLINEによる受付を表す。初回試行から23時間を過ぎた結果不明の投稿は`uncertain`となり、処理を停止する。

メディアは最大20 MiBをR2へ保存する。MCPへのインライン返却は4 MiBまでで、それより大きいものは`line_get_media`の`url`へ同じ認証ヘッダーを付けて取得する。新着・履歴の取得結果では`media_url`にURLが入る。

## 送信方針・対象会話

`project.local.json`を編集し、[更新手順](setup.md)で再公開する。

| 設定 | 動作 |
| --- | --- |
| `sendPolicy: "auto"` | MCPの投稿要求を実行 |
| `sendPolicy: "approval"` | 管理者承認後に投稿 |
| `sendPolicy: "disabled"` | 投稿を停止 |
| `allowedConversations: "*"` | 観測した全会話を対象にする。会話IDのカンマ区切りで絞り込め、空文字で全会話を対象外にする |

承認制では、MCP用とは異なる32文字以上の`MCP_ADMIN_TOKEN`を使う。新規Workerは初回公開ヘルパーが入力を受け付ける。既存Workerでは`npm run secrets -- --approval`で登録後に再公開する。管理者は`npm run approve -- URL SEND_ID`で宛先と本文を確認し、`yes`で送信する。

利用量・契約プランの確認先：[LINE](https://www.lycbiz.com/jp/service/line-official-account/plan/)・[Workers](https://developers.cloudflare.com/workers/platform/pricing/)・[R2](https://developers.cloudflare.com/r2/pricing/)
