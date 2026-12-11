# エージェント向けの入口

- LINE Bot MCPの導入・再開・接続確認は[setup-line-bot](.agents/skills/setup-line-bot/SKILL.md)から進める。
- Cloudflare操作はnpmパッケージ`cf`を使う。Node要件は`.nvmrc`と`package.json`に従う。
- 開発は`npm ci`、`.dev.vars.example`を基にした`.dev.vars`の用意、`npm run db:local`、`npm run dev`の順。検証は`npm run check`（型・Worker/CLIテスト・ビルド）。
- 共通の構成は`cloudflare.config.ts`、環境ごとの値は`project.local.json`、進捗は`.local/setup-state.md`で管理する。
- READMEには概要と構成を、スキルと参照ファイルには操作手順をまとめる。文章は動作と操作を肯定形で簡潔に書き、この実装固有の情報に絞る。
