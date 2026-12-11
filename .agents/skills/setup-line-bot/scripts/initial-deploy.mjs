import { randomBytes } from 'node:crypto';
import { readSecret } from '../../../../scripts/common.mjs';
import { cfJson,config,runCf } from '../../../../scripts/cf.mjs';
import { requireDeploymentSettings } from '../../../../project.config.ts';
import { publicDeploymentInfo } from './deployment-output.mjs';

try {
  const args=process.argv.slice(2);
  if (args.length!==1||!['--dry-run','--apply'].includes(args[0])) {
    throw new Error('Usage: node .agents/skills/setup-line-bot/scripts/initial-deploy.mjs <--dry-run|--apply>');
  }
  if (process.platform==='win32') throw new Error('Use macOS, Linux, or WSL for stdin-only secret input.');
  const dryRun=args[0]==='--dry-run';
  const worker=config.worker.name;
  if (!dryRun) {
    requireDeploymentSettings();
    // Enumerate every page before deciding the Worker is absent. An API error
    // or unexpected response stops here, before reading or replacing secrets.
    for (let page=1; ; page++) {
      if (page>1000) throw new Error('Worker listing limit reached; inspect the account before continuing.');
      const workers=cfJson(['workers','list','--page',String(page),'--per-page','100']);
      if (!Array.isArray(workers)||workers.some(item=>typeof item?.name!=='string')) throw new Error('Unexpected Worker list response.');
      if (workers.some(item=>item.name===worker)) throw new Error('The Worker already exists. Verify the account and target. For a new Bot, choose an unused Worker name; do not deploy over this Worker automatically.');
      if (workers.length<100) break;
    }
  }
  runCf(['build']);
  const secrets={};
  let generated=false;
  for (const [name,binding] of Object.entries(config.worker.env)) {
    if (binding.type!=='secret') continue;
    let value=await readSecret(name,name==='MCP_AUTH_TOKEN'?'MCP認証トークン（32文字以上、空欄なら生成）':name);
    if (name==='MCP_AUTH_TOKEN'&&!value) {value=randomBytes(32).toString('hex');generated=true;}
    if (!value) throw new Error(`${name} must not be empty.`);
    if ((name==='MCP_AUTH_TOKEN'||name==='MCP_ADMIN_TOKEN')&&value.length<32) throw new Error(`${name} must be at least 32 characters.`);
    secrets[name]=value;
  }
  for (const name of ['LINE_CHANNEL_SECRET','LINE_CHANNEL_ACCESS_TOKEN','MCP_AUTH_TOKEN']) {
    if (!secrets[name]) throw new Error(`Declare ${name} with bindings.secret() in cloudflare.config.ts.`);
  }
  if (secrets.MCP_ADMIN_TOKEN===secrets.MCP_AUTH_TOKEN) throw new Error('Use a different administrator token.');
  if (config.worker.env.SEND_POLICY.value==='approval'&&!secrets.MCP_ADMIN_TOKEN) throw new Error('Declare MCP_ADMIN_TOKEN before deploying approval mode.');
  console.log(dryRun?'初回公開のdry-runを実行します。':'新規Workerを初回公開します。');
  const result=runCf(['deploy','--prebuilt','--no-provision','--secrets-file','/dev/stdin',...(dryRun?['--dry-run']:[])],{input:JSON.stringify(secrets)});
  // cf output and errors stay captured because they handled secret input.
  console.log(dryRun?'dry-run成功。リモート環境は変更していません。':`初回公開が完了しました: ${worker}`);
  if (!dryRun) {
    const {version,url}=publicDeploymentInfo(result,worker);
    if (version) console.log(`Version: ${version}`);
    console.log(url?`Worker URL: ${url}`:'URLはCloudflareの対象Workerの「ドメインとルート」で確認してください。再公開は不要です。');
  }
  if (!dryRun&&generated) console.log(`MCPクライアント用トークン（本人の端末で安全に保管）:\n${secrets.MCP_AUTH_TOKEN}`);
} catch(error) { console.error(error.message);process.exitCode=1; }
