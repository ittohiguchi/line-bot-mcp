import { randomBytes } from 'node:crypto';
import { readSecret } from './common.mjs';
import { config,runCf } from './cf.mjs';

try {
  if (!config.accountId) throw new Error('Set accountId in project.local.json before registering secrets.');
  const secret=await readSecret('LINE_CHANNEL_SECRET');
  const access=await readSecret('LINE_CHANNEL_ACCESS_TOKEN');
  if (!secret || !access) throw new Error('LINE credentials must not be empty.');
  let auth=await readSecret('MCP_AUTH_TOKEN','MCP認証トークン（32文字以上、空欄なら生成）');
  const generated=!auth;
  if (!auth) auth=randomBytes(32).toString('hex');
  if (auth.length<32) throw new Error('MCP_AUTH_TOKEN must be at least 32 characters.');
  const secrets={LINE_CHANNEL_SECRET:secret,LINE_CHANNEL_ACCESS_TOKEN:access,MCP_AUTH_TOKEN:auth};
  if (process.argv.includes('--approval')) {
    if (config.worker.env.MCP_ADMIN_TOKEN?.type!=='secret') throw new Error('Set sendPolicy to approval in project.local.json before registering an administrator token.');
    const admin=await readSecret('MCP_ADMIN_TOKEN','管理者トークン（MCPとは別の32文字以上）');
    if (admin.length<32 || admin===auth) throw new Error('Use a different administrator token of at least 32 characters.');
    secrets.MCP_ADMIN_TOKEN=admin;
  }
  if (process.platform==='win32') throw new Error('Run secret registration in macOS, Linux, or WSL. It uses /dev/stdin to avoid secret files and command-line arguments.');
  const payload={secrets:Object.fromEntries(Object.entries(secrets).map(([name,text])=>[name,{type:'secret_text',name,text}]))};
  // /dev/stdin reads the pipe; no secret value is written to disk or argv.
  runCf(['workers','secrets','bulk-edit','--worker',config.worker.name,'--file','/dev/stdin'],{input:JSON.stringify(payload)});
  console.log('Workers Secretsへ登録しました。LINEの秘密値は表示・ファイル保存していません。');
  if (generated) console.log(`MCPクライアント用トークン（この端末で一度だけ表示。安全に保管）:\n${auth}`);
} catch(error) { console.error(error.message);process.exitCode=1; }
