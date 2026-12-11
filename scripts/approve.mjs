import { confirmation,readSecret,workerUrl } from './common.mjs';
try {
  const base=workerUrl(process.argv[2]);
  const id=process.argv[3];
  if (!/^[a-f0-9]{64}$/.test(id??'')) throw new Error('send_id is required.');
  const token=await readSecret('MCP_ADMIN_TOKEN');
  const url=`${base}/admin/approvals/${id}`;
  const headers={Authorization:`Bearer ${token}`};
  const preview=await fetch(url,{headers,signal:AbortSignal.timeout(10000),redirect:'error'});
  if (!preview.ok) throw new Error(`Preview failed: HTTP ${preview.status}`);
  console.log(JSON.stringify(await preview.json(),null,2));
  if (await confirmation('この宛先・本文で送信を承認しますか？ yes: ')) {
    const response=await fetch(url,{method:'POST',headers,signal:AbortSignal.timeout(20000),redirect:'error'});
    if (!response.ok) throw new Error(`Approval failed: HTTP ${response.status}`);
    console.log(JSON.stringify(await response.json(),null,2));
  }
} catch(error) { console.error(error.message);process.exitCode=1; }
