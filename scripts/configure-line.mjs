import { readSecret,workerUrl } from './common.mjs';

try {
  const base=workerUrl(process.argv[2]);
  if (!base.startsWith('https://')) throw new Error('The LINE webhook must use a public HTTPS endpoint.');
  const token=await readSecret('LINE_CHANNEL_ACCESS_TOKEN');
  if (!token) throw new Error('LINE token is required.');
  async function line(path,method='GET',body) {
    const response=await fetch(`https://api.line.me/v2/bot${path}`,{
      method,headers:{Authorization:`Bearer ${token}`,'Content-Type':'application/json'},
      ...(body?{body:JSON.stringify(body)}:{}),signal:AbortSignal.timeout(15000),redirect:'error',
    });
    if (response.status===404 && method==='GET' && path==='/channel/webhook/endpoint') {
      await response.body?.cancel();
      return {endpoint:null,active:false};
    }
    if (!response.ok) { await response.body?.cancel();throw new Error(`LINE API HTTP ${response.status}`); }
    return response.json();
  }
  const [bot,current]=await Promise.all([line('/info'),line('/channel/webhook/endpoint')]);
  console.log(JSON.stringify({bot:bot.displayName,basicId:bot.basicId,currentWebhook:current.endpoint,active:current.active,newWebhook:`${base}/webhook`},null,2));
  if (!process.argv.includes('--apply')) {
    console.log('確認のみ。設定するには同じコマンドに --apply を付けてください。');
  } else {
    const health=await fetch(base+'/health',{signal:AbortSignal.timeout(10000),redirect:'error'});
    if (!health.ok || (await health.json()).service!=='line-bot-mcp') throw new Error('Unexpected Worker endpoint.');
    await line('/channel/webhook/endpoint','PUT',{endpoint:`${base}/webhook`});
    const tested=await line('/channel/webhook/test','POST',{endpoint:`${base}/webhook`});
    console.log(JSON.stringify(tested,null,2));
    if (!tested.success) throw new Error('LINE webhook verification failed. Check Workers Secrets and logs.');
    console.log('Webhook URLの設定・検証が完了しました。LINE Developersで「Webhookの利用」「再送」を有効にし、グループで使う場合は「グループ参加」も有効にしてください。');
  }
} catch(error) { console.error(error.message);process.exitCode=1; }
