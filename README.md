# LINE Bot MCP

LINE公式アカウントをAIエージェントの窓口にするMCPサーバーです。LINEの発言や画像を保存し、エージェントから新着取得・履歴検索・メディア取得・テキスト投稿・データのエクスポートができます。Cloudflare Workers・D1・R2で動作します。

## 使いはじめる

このリポジトリをエージェントに渡して、次のように依頼してください。

> `$setup-line-bot` を使って、私のエージェント用のLINEをセットアップして。

[セットアップスキル](.agents/skills/setup-line-bot/SKILL.md)に、構築から接続確認までの手順をまとめています。ログインやSMS認証は、エージェントの案内に沿って進めます。

## 構成

```mermaid
flowchart TB
    LINE["LINE"] <-->|"Webhook /webhook<br/>投稿・メディア取得"| Worker["Cloudflare Worker"]
    Agent["AIエージェント"] <-->|"MCP /mcp"| Worker
    Worker <-->|"読み書き"| D1[("D1<br/>履歴・処理状況")]
    Worker <-->|"保存・取得"| R2[("R2<br/>メディア")]
```

WebhookとMCPは、同じWorkerがリクエストごとに処理します。Webhookで受け取った会話やイベントはD1へ保存し、画像などの実体はLINEのAPIから取得してR2へ保存します。エージェントはMCPを通じてデータを取得し、LINEへ投稿します。5分ごとの定期処理がファイル処理と投稿の再試行を交互に進め、毎時00分の回には容量に応じた古いデータの整理を進めます。削除予定はMCPの応答で案内され、会話・期間・通知された範囲を指定してエクスポートできます。

D1のテーブルとインデックスは、[migration](migrations/)で作成します。会話、受信イベント、送信取り消し、メディア取得状況、送信待ち、保存容量を管理するための定義です。

## 実装を読む

| 場所 | 内容 |
| --- | --- |
| [src/](src/) | Webhook・MCP・保存・送信の実装 |
| [cloudflare.config.ts](cloudflare.config.ts) | Worker・D1・R2・定期処理の構成 |
| [セットアップスキル](.agents/skills/setup-line-bot/SKILL.md) | 構築・LINE設定・接続・運用の手順 |
| [AGENTS.md](AGENTS.md) | 開発時のコマンドとドキュメントの方針 |
