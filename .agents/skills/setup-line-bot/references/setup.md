# 構築・公開

コマンドはrepoルートで実行する。Cloudflare操作には公式`cf` CLIを使う。

## 準備と対象

1. `.nvmrc`と`package.json`に合うNode.jsで`npm ci`を実行する。
2. `npm run setup:config`で`project.local.json`を用意する。このコマンドは既存の設定を維持する。
3. `npx cf auth whoami`でCLIの認証先を確認する。ログインが必要なら`npx cf auth login --no-browser`でデバイス承認へ進む。
4. 個別設定の`accountId`、`workerName`、`databaseName`、`databaseId`、`mediaBucketName`を対象に合わせる。新規環境では空いているリソース名を選び、既存環境ではIDと用途を照合する。
5. [保存期間と容量](storage.md)を用途に合わせる。新規導入は履歴90日・ファイル30日を標準とし、既存環境では現在の設定と残したい期間を確認する。

既定のNodeが要件外なら、`npm exec --yes --package="node@$(cat .nvmrc)" -- npm ci`の形で指定版を使う。続くコマンドも同じNode版で実行する。

| 設定ファイル | 用途 |
| --- | --- |
| `project.local.json` | アカウント・リソース・表示名・送信方針。別のファイルは`LINE_BOT_CONFIG`で指定可能 |
| `.dev.vars` | ローカル開発用の値。雛形は`.dev.vars.example` |
| `.local/setup-state.md` | 対象と進捗 |
| `.local/mcp-connection.private.json` | MCPクライアントの接続設定。権限0600 |

これらのローカルファイルは`.gitignore`で管理対象から分離している。

## D1・R2とmigration

`npx cf`を直接使うときは、`CLOUDFLARE_ACCOUNT_ID`へ対象IDを指定する。付属スクリプトは個別設定から対象IDを渡す。

```sh
# 既存リソースの確認
CLOUDFLARE_ACCOUNT_ID=ACCOUNT_ID npx cf d1 get DATABASE_ID
CLOUDFLARE_ACCOUNT_ID=ACCOUNT_ID npx cf r2 buckets get BUCKET_NAME

# 新規リソースの作成
CLOUDFLARE_ACCOUNT_ID=ACCOUNT_ID npx cf d1 create --name DATABASE_NAME
CLOUDFLARE_ACCOUNT_ID=ACCOUNT_ID npx cf r2 buckets create --name BUCKET_NAME --storage-class Standard
```

返されたD1 ID・名前とR2名を個別設定へ反映する。R2の利用開始は[本人操作](interaction.md)と組み合わせて進める。

`npm run setup:cloudflare`でD1・R2のIDと名前を照合し、リモートDBへ未適用migrationとR2の保存期間ルールを適用する。R2はこのBot専用のStandardバケットを使う。ローカルDBには`npm run db:local`を使う。`cf d1 migrations apply`の既定対象はリモートで、ローカル対象は`--local`で指定する。

## 新規Workerの初回公開

[LINE設定](line.md)でチャネルを用意し、`LINE_CHANNEL_SECRET`、`LINE_CHANNEL_ACCESS_TOKEN`、32文字以上の`MCP_AUTH_TOKEN`を揃える。送信方針は[接続と運用](client.md)を参照する。

```sh
npm run check
node .agents/skills/setup-line-bot/scripts/initial-deploy.mjs --apply
```

ヘルパーは非表示入力を受け取り、`cf deploy --secrets-file /dev/stdin`でWorkerとSecretsを同時に公開する。macOS/Linux/WSL向け。同名Workerが見つかった場合は停止するため、アカウントと用途を照合し、新規構築なら空いている名前で進める。検証用の値を使う事前確認は`--dry-run`で実行できる。

各Secretは対話入力または同名の環境変数で渡せる。対話入力でMCPトークンを空欄にするとヘルパーが生成し、本人の端末に表示する。公開されたWorker URLはヘルパーの出力、または管理画面の「ドメインとルート」で取得する。

エージェントが非対話で実行する場合は、MCPトークンを事前生成して権限0600のローカルファイルへ保存し、ファイルから環境変数としてヘルパーへ渡す。

## 既存環境の更新

```sh
npm run setup:cloudflare
npm run check
npm run deploy:check
npm run deploy -- --prebuilt
```

`deploy`は既存のSecretsを維持し、`--no-provision`で設定済みリソースへ公開する。設定変更後は`npm run check`で最新のバンドルを作る。Secretsの登録・更新には`npm run secrets`を使う。

公開後は[LINEのWebhook設定](line.md)と[MCP接続確認](client.md)へ進む。

参照：[cfの認証](https://developers.cloudflare.com/cf/get-started/)・[cfによるビルドと公開](https://developers.cloudflare.com/cf/projects/)・[Workers Secrets](https://developers.cloudflare.com/workers/configuration/secrets/)
