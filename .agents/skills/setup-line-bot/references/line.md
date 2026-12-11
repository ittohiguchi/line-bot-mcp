# LINE設定

## 公式アカウントとチャネル

1. [LINE Official Account Manager](https://manager.line.biz/)で対象アカウントを選ぶ。新規の場合は公式アカウントを作成し、表示名を`project.local.json`の`agentName`に合わせる。
2. 新規アカウントのプロフィール画像に[同梱画像](../../../../assets/default-line-icon.png)を設定する。本人の画像指定があればそちらを使う。
3. 「設定 → Messaging API」で有効化し、用途に合うプロバイダーを選ぶ。
4. [LINE Developers Console](https://developers.line.biz/console/)で生成されたチャネルを開き、Basic ID・表示名を照合する。
5. Channel SecretとChannel Access Tokenを、[公開手順](setup.md)のSecrets入力へ渡す。

新規作成フォームでは、登録用メール、業種・用途、ビジネスマネージャー組織も設定する。初回の管理画面には情報利用・グループ各社への情報提供、Messaging APIの有効化にはAPI利用規約の同意が表示される。[本人操作と再開](interaction.md)に沿って、画面に表示された内容を本人に確認して進める。

## Webhook

公開されたWorkerのオリジン（例：`https://WORKER.SUBDOMAIN.workers.dev`）を`URL`へ指定する。スクリプトは`/webhook`を付けて登録する。

```sh
npm run line:configure -- URL
# 対象Botと変更先を照合後
npm run line:configure -- URL --apply
```

LINE Developersで「Webhookの利用」「Webhookの再送」を有効化する。グループ利用時は「グループトーク・複数人トークへの参加を許可する」、メディア利用時は写真・動画の受け取りも設定する。新規のエージェント用Botは標準の応答・あいさつメッセージをオフにし、応答をエージェント側で扱う。既存アカウントでは運用方針を引き継ぐ。

グループにはLINE公式アカウントが同時に1つ参加できる。招待直後に退出する場合は参加許可と他の公式アカウントの有無を確認し、参加条件の整ったグループで試す。

## 名前・画像の変更

名前は`agentName`とLINE管理画面の表示名を揃える。画像は「プロフィールを編集 → プロフィール情報設定 → プロフィール画像」からアップロードし、円形プレビューで調整して保存・公開する。変更制限が表示された場合は、再開可能な時点を進捗へ記録する。

参照：[Messaging APIの開始](https://developers.line.biz/en/docs/messaging-api/getting-started/)・[グループ参加](https://developers.line.biz/en/docs/messaging-api/group-chats/)
