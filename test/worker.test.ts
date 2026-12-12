import { env as bindings } from 'cloudflare:workers';
import { createExecutionContext, waitOnExecutionContext, createScheduledController } from 'cloudflare:test';
import { beforeEach, afterEach, describe, it, expect, vi } from 'vitest';
import worker from '../src/index';
import type { Env } from '../src/types';
import { receiveWebhook } from '../src/webhook';
import { processMedia } from '../src/media';
import { getSend, processOutbox, pushMessage } from '../src/sending';
import { getUpdates, history } from '../src/queries';

const env = bindings as unknown as Env;
const group = `C${'a'.repeat(32)}`;
const user = `U${'b'.repeat(32)}`;
const base = 'https://bot.example';

async function request(path:string,init:RequestInit={},custom=env) {
  const ctx=createExecutionContext();
  const response=await worker.fetch(new Request(base+path,init),custom,ctx);
  await waitOnExecutionContext(ctx);
  return response;
}
async function signed(events:unknown[]) {
  const body=JSON.stringify({destination:user,events});
  const key=await crypto.subtle.importKey('raw',new TextEncoder().encode(env.LINE_CHANNEL_SECRET),{name:'HMAC',hash:'SHA-256'},false,['sign']);
  const signature=await crypto.subtle.sign('HMAC',key,new TextEncoder().encode(body));
  return new Request(base+'/webhook',{method:'POST',body,headers:{'Content-Type':'application/json','x-line-signature':btoa(String.fromCharCode(...new Uint8Array(signature)))}});
}
function event(id:string,text='こんにちは',timestamp=Date.now()) {
  return {webhookEventId:id,type:'message',timestamp,source:{type:'group',groupId:group,userId:user},replyToken:'must-not-be-stored',message:{id:`m-${id}`,type:'text',text}};
}
async function ingest(events:unknown[],custom=env) { return receiveWebhook(await signed(events),custom); }
async function rpc(method:string,params?:unknown,custom=env,extraHeaders:Record<string,string>={}) {
  const response=await request('/mcp',{method:'POST',headers:{'Content-Type':'application/json',Accept:'application/json, text/event-stream',Authorization:`Bearer ${custom.MCP_AUTH_TOKEN}`,...extraHeaders},body:JSON.stringify({jsonrpc:'2.0',id:1,method,params})},custom);
  return {response,body:await response.json() as any};
}

const fetchMock=vi.fn<typeof fetch>();
beforeEach(()=>{
  fetchMock.mockReset().mockRejectedValue(new Error('Unexpected outbound request; real network disabled'));
  // Validate options in workerd before mocking the network. A bare mock hides
  // unsupported Request options that would fail in the deployed Worker.
  vi.stubGlobal('fetch',(...args:Parameters<typeof fetch>)=>{
    new Request(...args);
    return fetchMock(...args);
  });
});
afterEach(()=>{vi.unstubAllGlobals();});

describe('Webhook and storage',()=>{
  it('rejects forged webhooks before writing and accepts LINE verification',async()=>{
    expect((await request('/webhook',{method:'POST',body:'{"events":[]}'})).status).toBe(401);
    expect((await ingest([])).status).toBe(200);
    expect(await env.DB.prepare('SELECT COUNT(*) n FROM events').first('n')).toBe(0);
  });
  it('deduplicates redelivery without storing reply tokens',async()=>{
    await ingest([event('one')]); await ingest([event('one')]);
    const rows=await env.DB.prepare('SELECT * FROM events').all();
    expect(rows.results).toHaveLength(1);
    expect(rows.results[0].text).toBe('こんにちは');
    expect(JSON.stringify(rows)).not.toContain('must-not-be-stored');
  });
  it('paginates by receive sequence, including late old events',async()=>{
    await ingest([event('new','新しい',2000)]);
    const first=await getUpdates(env,base,0,1);
    await ingest([event('late','遅れて届いた',1000)]);
    const second=await getUpdates(env,base,Number(first.next_cursor),1);
    expect(second.events[0].text).toBe('遅れて届いた');
    expect(second.has_more).toBe(false);
  });
  it('supports Japanese literal substring search, escaping SQL wildcard characters',async()=>{
    await ingest([event('a','日本語100%_達成'),event('b','日本語10000達成')]);
    expect((await history(env,base,group,Number.MAX_SAFE_INTEGER,50,'100%_')).events).toHaveLength(1);
    expect((await history(env,base,group,Number.MAX_SAFE_INTEGER,50,'日本語')).events).toHaveLength(2);
  });
  it('honors an unsend that arrives before its original message',async()=>{
    await ingest([{webhookEventId:'unsend',type:'unsend',timestamp:2000,source:{type:'group',groupId:group},unsend:{messageId:'m-original'}}]);
    await ingest([event('original','削除済み',1000)]);
    const row=await env.DB.prepare("SELECT text,metadata,unsent FROM events WHERE event_id='original'").first();
    expect(row).toMatchObject({text:null,metadata:'{}',unsent:1});
  });
  it('does not reactivate a left group with older redelivered messages',async()=>{
    await ingest([{webhookEventId:'left',type:'leave',timestamp:2000,source:{type:'group',groupId:group}}]);
    await ingest([event('old','古い',1000)]);
    await expect(pushMessage(env,group,'test','inactive-key')).rejects.toThrow('conversation_not_active');
  });
  it('filters both new writes and previously stored reads with the allowlist',async()=>{
    await ingest([event('old')]);
    const restricted={...env,ALLOWED_CONVERSATIONS:''};
    await ingest([event('ignored')],restricted);
    expect(await env.DB.prepare('SELECT COUNT(*) n FROM events').first('n')).toBe(1);
    expect((await getUpdates(restricted,base,0,50)).events).toHaveLength(0);
    await expect(history(restricted,base,group,100,50)).rejects.toThrow('conversation_not_allowed');
  });
});

describe('Private media and recovery',()=>{
  const imageEvent=()=>({...event('photo'),message:{id:'image-1',type:'image',contentProvider:{type:'line'}}});
  it('commits a durable job, saves bytes to R2, and protects downloads',async()=>{
    await ingest([imageEvent()]);
    expect(await env.DB.prepare("SELECT status FROM media WHERE message_id='image-1'").first('status')).toBe('pending');
    fetchMock.mockResolvedValueOnce(new Response('image-bytes',{status:200,headers:{'Content-Type':'image/png'}}));
    await processMedia(env);
    expect(await env.DB.prepare("SELECT status FROM media WHERE message_id='image-1'").first('status')).toBe('ready');
    expect((await request('/media/image-1')).status).toBe(401);
    const response=await request('/media/image-1',{headers:{Authorization:`Bearer ${env.MCP_AUTH_TOKEN}`}});
    expect(new TextDecoder().decode(await response.arrayBuffer())).toBe('image-bytes');
    expect(response.headers.get('Cache-Control')).toBe('no-store');
  });
  it('keeps a failed media fetch pending for cron retry',async()=>{
    await ingest([imageEvent()]);
    fetchMock.mockResolvedValueOnce(new Response('unavailable',{status:503}));
    await processMedia(env);
    expect(await env.DB.prepare("SELECT status FROM media WHERE message_id='image-1'").first('status')).toBe('pending');
    await env.DB.prepare('UPDATE media SET next_attempt_at=0').run();
    fetchMock.mockResolvedValueOnce(new Response('ok',{status:200}));
    await processMedia(env);
    expect(await env.DB.prepare("SELECT status FROM media WHERE message_id='image-1'").first('status')).toBe('ready');
  });
  it('removes a saved object after unsend',async()=>{
    await ingest([imageEvent()]);
    fetchMock.mockResolvedValueOnce(new Response('ok',{status:200}));
    await processMedia(env);
    await ingest([{webhookEventId:'remove-photo',type:'unsend',timestamp:Date.now()+1,source:{type:'group',groupId:group},unsend:{messageId:'image-1'}}]);
    await processMedia(env);
    expect(await env.MEDIA.get(`line/${group}/image-1`)).toBeNull();
    expect(await env.DB.prepare("SELECT status FROM media WHERE message_id='image-1'").first('status')).toBe('deleted');
  });
  it('bounds media memory even when content-length is missing',async()=>{
    await ingest([imageEvent()]);
    fetchMock.mockResolvedValueOnce(new Response('too many bytes',{status:200}));
    await processMedia({...env,MAX_MEDIA_BYTES:'3'});
    expect(await env.DB.prepare("SELECT status FROM media WHERE message_id='image-1'").first('status')).toBe('too_large');
  });
});

describe('Real-world send failure modes',()=>{
  beforeEach(async()=>{await ingest([event('incoming')]);});
  it('sends once for repeated calls and rejects reused keys with different content',async()=>{
    fetchMock.mockResolvedValueOnce(new Response('{}',{status:200}));
    const a=await pushMessage(env,group,'送信テスト','same-key-123');
    const b=await pushMessage(env,group,'送信テスト','same-key-123');
    expect(a.status).toBe('accepted');expect(b.send_id).toBe(a.send_id);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await expect(pushMessage(env,group,'変更','same-key-123')).rejects.toThrow('idempotency_key_conflict');
    expect(await env.DB.prepare("SELECT COUNT(*) n FROM events WHERE direction='out'").first('n')).toBe(1);
  });
  it('uses the persisted LINE retry key after a 5xx and recognizes accepted 409',async()=>{
    fetchMock.mockResolvedValueOnce(new Response('{}',{status:503}));
    const first=await pushMessage(env,group,'同じ本文','retry-key-123');
    const row=await getSend(env,first.send_id);
    expect(row.status).toBe('pending');
    await env.DB.prepare('UPDATE outbox SET next_attempt_at=0 WHERE id=?').bind(row.id).run();
    fetchMock.mockResolvedValueOnce(new Response('{}',{status:409,headers:{'x-line-accepted-request-id':'accepted-request'}}));
    await processOutbox(env);
    expect((await getSend(env,row.id)).status).toBe('accepted');
    expect(fetchMock.mock.calls[1][1]?.headers).toMatchObject({'X-Line-Retry-Key':row.retry_key});
  });
  it('claims concurrent calls so only one network request is made',async()=>{
    fetchMock.mockResolvedValueOnce(new Response('{}',{status:200}));
    const rows=await Promise.all([pushMessage(env,group,'一回','parallel-key'),pushMessage(env,group,'一回','parallel-key')]);
    expect((await getSend(env,rows[0].send_id)).attempts).toBe(1);
  });
  it('stops retries before LINE forgets the retry key',async()=>{
    fetchMock.mockResolvedValueOnce(new Response('{}',{status:503}));
    const row=await pushMessage(env,group,'曖昧','expired-key');
    await env.DB.prepare('UPDATE outbox SET first_attempt_at=?,next_attempt_at=0 WHERE id=?').bind(Date.now()-24*3600_000,row.send_id).run();
    await processOutbox(env);
    expect((await getSend(env,row.send_id)).status).toBe('uncertain');
  });
  it('requires separate admin authentication to approve a draft',async()=>{
    const approval={...env,SEND_POLICY:'approval'};
    const draft=await pushMessage(approval,group,'承認後','approval-key');
    expect(draft.status).toBe('awaiting_approval');
    const rejected=await request(`/admin/approvals/${draft.send_id}`,{method:'POST',headers:{Authorization:`Bearer ${env.MCP_AUTH_TOKEN}`}},approval);
    expect(rejected.status).toBe(401);
    fetchMock.mockResolvedValueOnce(new Response('{}',{status:200}));
    const accepted=await request(`/admin/approvals/${draft.send_id}`,{method:'POST',headers:{Authorization:`Bearer ${env.MCP_ADMIN_TOKEN}`}},approval);
    expect(accepted.status).toBe(200);
    expect((await getSend(env,draft.send_id)).status).toBe('accepted');
  });
  it('fails closed for disabled or invalid send policy',async()=>{
    await expect(pushMessage({...env,SEND_POLICY:'disabled'},group,'no','disabled-key')).rejects.toThrow('sending_disabled');
    await expect(pushMessage({...env,SEND_POLICY:'typo'},group,'no','invalid-key')).rejects.toThrow('invalid_send_policy');
  });
  it('recovers an abandoned in-flight send via the real scheduled handler',async()=>{
    const approval={...env,SEND_POLICY:'approval'};
    const draft=await pushMessage(approval,group,'復旧','recover-key');
    await env.DB.prepare("UPDATE outbox SET status='processing',first_attempt_at=?,lease_until=?,attempts=1 WHERE id=?")
      .bind(Date.now()-120000,Date.now()-60000,draft.send_id).run();
    fetchMock.mockResolvedValueOnce(new Response('{}',{status:409,headers:{'x-line-accepted-request-id':'previously-accepted'}}));
    const cleanup=createExecutionContext();
    await worker.scheduled(createScheduledController({scheduledTime:Date.UTC(2026,11,12,0,0)}),env,cleanup);
    await waitOnExecutionContext(cleanup);
    expect(fetchMock).not.toHaveBeenCalled();
    expect((await getSend(env,draft.send_id)).status).toBe('processing');
    const ctx=createExecutionContext();
    await worker.scheduled(createScheduledController({scheduledTime:Date.UTC(2026,11,12,0,10)}),env,ctx);
    await waitOnExecutionContext(ctx);
    expect((await getSend(env,draft.send_id)).status).toBe('accepted');
  });
  it('does not let excluded old jobs starve permitted sends',async()=>{
    const secondGroup=`C${'c'.repeat(32)}`;
    await ingest([{...event('second'),source:{type:'group',groupId:secondGroup,userId:user}}]);
    const approval={...env,SEND_POLICY:'approval'};
    const excluded=await pushMessage(approval,group,'対象外','excluded-key');
    const included=await pushMessage(approval,secondGroup,'対象','included-key');
    await env.DB.prepare("UPDATE outbox SET status='pending'").run();
    fetchMock.mockResolvedValueOnce(new Response('{}',{status:200}));
    await processOutbox({...env,ALLOWED_CONVERSATIONS:secondGroup},1);
    expect((await getSend(env,excluded.send_id)).status).toBe('pending');
    expect((await getSend(env,included.send_id)).status).toBe('accepted');
  });
  it('moves unapproved pending sends to approval when policy changes',async()=>{
    fetchMock.mockResolvedValueOnce(new Response('{}',{status:503}));
    const draft=await pushMessage(env,group,'後で承認','policy-change');
    await env.DB.prepare('UPDATE outbox SET next_attempt_at=0').run();
    await processOutbox({...env,SEND_POLICY:'approval'});
    expect((await getSend(env,draft.send_id)).status).toBe('awaiting_approval');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe('MCP protocol and authentication',()=>{
  it('rejects missing auth, query-string tokens, and cross-origin requests',async()=>{
    expect((await request('/mcp',{method:'POST',body:'{}'})).status).toBe(401);
    expect((await request(`/mcp?token=${env.MCP_AUTH_TOKEN}`,{method:'POST',body:'{}'})).status).toBe(401);
    expect((await rpc('tools/list',{},env,{Origin:'https://evil.example'})).response.status).toBe(403);
  });
  it('initializes and lists tools through real Streamable HTTP JSON-RPC',async()=>{
    const initialized=await rpc('initialize',{protocolVersion:'2025-11-25',capabilities:{},clientInfo:{name:'test',version:'1'}});
    expect(initialized.response.status).toBe(200);
    expect(initialized.body.result.serverInfo.name).toBe('line-bot-mcp');
    const listed=await rpc('tools/list',{});
    expect(listed.body.result.tools).toHaveLength(8);
    expect(listed.body.result.tools.map((x:any)=>x.name)).toContain('line_push_message');
  });
  it('returns real D1 data through tools/call and no-store headers',async()=>{
    await ingest([event('mcp','MCP経由で読む')]);
    const {response,body}=await rpc('tools/call',{name:'line_get_updates',arguments:{after_cursor:0}});
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(body.result.structuredContent.events[0].text).toBe('MCP経由で読む');
  });
  it('reads LINE quota with runtime-valid requests and without following redirects',async()=>{
    fetchMock.mockResolvedValueOnce(Response.json({type:'limited',value:200}));
    fetchMock.mockResolvedValueOnce(Response.json({totalUsage:0}));
    const {body}=await rpc('tools/call',{name:'line_get_usage',arguments:{}});
    expect(body.result.isError).not.toBe(true);
    expect(body.result.structuredContent).toMatchObject({policy:'auto',quota:{type:'limited',value:200},consumption:{totalUsage:0},
      storage:{media_bytes:0,policy:{historyDays:90,mediaDays:30,databaseBytes:400000000,mediaBytes:5000000000}}});
    expect(fetchMock).toHaveBeenCalledTimes(2);
    for (const args of fetchMock.mock.calls) {
      const outbound=new Request(...args);
      expect(outbound.method).toBe('GET');
      expect(outbound.redirect).toBe('manual');
      expect(outbound.headers.get('Authorization')).toBe(`Bearer ${env.LINE_CHANNEL_ACCESS_TOKEN}`);
    }
  });
  it('reports a LINE redirect as an error without forwarding credentials',async()=>{
    fetchMock.mockImplementation(async()=>new Response(null,{status:302,headers:{Location:'https://other.example/'}}));
    const {body}=await rpc('tools/call',{name:'line_get_usage',arguments:{}});
    expect(body.result.isError).toBe(true);
    expect(body.result.content).toEqual([{type:'text',text:'line_http_302'}]);
    expect(fetchMock.mock.calls.every(args=>new Request(...args).url.startsWith('https://api.line.me/'))).toBe(true);
  });
  it('supports a custom auth header without accepting the default header instead',async()=>{
    const custom={...env,MCP_AUTH_HEADER:'X-MCP-Token'};
    expect((await rpc('tools/list',{},custom)).response.status).toBe(401);
    expect((await rpc('tools/list',{},custom,{'X-MCP-Token':env.MCP_AUTH_TOKEN})).response.status).toBe(200);
  });
  it('accepts initialized notifications with 202 and rejects GET SSE',async()=>{
    const response=await request('/mcp',{method:'POST',headers:{'Content-Type':'application/json',Accept:'application/json, text/event-stream',Authorization:`Bearer ${env.MCP_AUTH_TOKEN}`},body:JSON.stringify({jsonrpc:'2.0',method:'notifications/initialized'})});
    expect(response.status).toBe(202);
    expect((await request('/mcp',{headers:{Authorization:`Bearer ${env.MCP_AUTH_TOKEN}`}})).status).toBe(405);
  });
});
