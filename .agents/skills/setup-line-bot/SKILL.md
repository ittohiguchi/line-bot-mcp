---
name: setup-line-bot
description: "このLINE Bot MCPリポジトリでLINE公式アカウントとCloudflareを接続し、初回構築・途中再開・MCP接続確認を行う。ログインやSMS認証を本人と対話しながら進める導入作業に使う。"
---

# LINE Bot MCPのセットアップ

利用者のAIエージェントがLINEを使える状態まで進める。このファイルの3階層上をrepoルートとして、[設定の雛形](../../../project.example.json)、[インフラ定義](../../../cloudflare.config.ts)、既存の`project.local.json`と`.local/setup-state.md`から対象と再開地点を確認する。

新規アカウントの表示名には利用者のエージェント名を使う。会話や`agentName`から決め、不明な場合は本人に聞く。既存環境では現在の設定を引き継ぐ。

新規導入で不足している表示名・LINE登録用メール・MCP接続先のアプリ名は、最初にまとめて確認する。

## 手順

1. [構築・公開](references/setup.md)で、Cloudflareの対象、D1・R2、migrationを整える。
2. [LINE設定](references/line.md)で、公式アカウント・チャネル・プロフィールを用意する。
3. [公開手順](references/setup.md)でWorkerとSecretsを整え、[Webhook](references/line.md#webhook)を接続する。
4. [MCP接続と運用](references/client.md)で、クライアント接続と本人のテスト発言の受信を確認する。

ログイン・SMS・スマホ操作には[本人操作と再開](references/interaction.md)を使う。進捗は`.local/setup-state.md`に、対象、確認済み工程、本人待ち、次の確認を記録する。終了時は確認結果と残っている工程を短く伝える。
