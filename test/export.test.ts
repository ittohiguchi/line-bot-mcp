import { env as bindings } from 'cloudflare:workers';
import { createExecutionContext,waitOnExecutionContext } from 'cloudflare:test';
import { expect,it } from 'vitest';
import type { Env } from '../src/types';
import { exportPage } from '../src/export';
import { maintainStorage,storageStatus } from '../src/storage';
import worker from '../src/index';

const env=bindings as unknown as Env;
const base='https://example.test';
const chat=`C${'a'.repeat(32)}`;
const other=`C${'b'.repeat(32)}`;
async function seed() {
  for(const id of [chat,other]) await env.DB.prepare(`INSERT INTO conversations(id,type,active,first_seen_at,last_seen_at,state_at)
    VALUES (?,'group',1,1,1,1)`).bind(id).run();
  for(let i=1;i<=3;i++) await env.DB.prepare(`INSERT INTO events(event_id,conversation_id,event_type,message_id,text,metadata,timestamp,received_at)
    VALUES (?,?,'message',?,?,'{}',?,?)`).bind(`e${i}`,chat,`m${i}`,`本文${i}\n二行目`,i,i).run();
  await env.DB.prepare(`INSERT INTO events(event_id,conversation_id,event_type,text,timestamp,received_at)
    VALUES ('other',?,'message','private-other',4,4)`).bind(other).run();
}
it('exports Unicode/newline content, respects an upper cursor, and excludes later arrivals',async()=>{
  await seed();
  const first=await exportPage(env,base,{after_cursor:0,limit:2,conversation_id:chat});
  expect(first.ndjson.split('\n').filter(Boolean).map(line=>JSON.parse(line).text)).toEqual(['本文1\n二行目','本文2\n二行目']);
  await env.DB.prepare(`INSERT INTO events(event_id,conversation_id,event_type,text,timestamp,received_at)
    VALUES ('later',?,'message','later',5,5)`).bind(chat).run();
  const next=await exportPage(env,base,{after_cursor:first.metadata.next_cursor,through_cursor:first.metadata.through_cursor,
    retention_version:first.metadata.retention_version,limit:2,conversation_id:chat});
  expect(next.metadata.count).toBe(1);
  expect(next.metadata.has_more).toBe(false);
  expect(JSON.parse(next.ndjson).text).toBe('本文3\n二行目');
});
it('rejects continued exports after history is pruned',async()=>{
  await seed();
  const first=await exportPage(env,base,{after_cursor:0,limit:1});
  await env.DB.prepare('UPDATE storage_state SET retention_version=1').run();
  await expect(exportPage(env,base,{after_cursor:1,through_cursor:first.metadata.through_cursor,retention_version:0,limit:1}))
    .rejects.toThrow('export_history_changed_restart');
});
it('detects another cleanup batch even when its oldest timestamp stays unchanged',async()=>{
  await seed();
  await env.DB.prepare(`WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x<50)
    INSERT INTO events(event_id,conversation_id,event_type,timestamp,received_at)
    SELECT 'same-time-'||x,?,'message',1,1 FROM n`).bind(chat).run();
  await maintainStorage({...env,MAX_DATABASE_BYTES:'1'});
  const first=await exportPage(env,base,{after_cursor:0,limit:1});
  const before=await storageStatus(env);
  await env.DB.prepare('UPDATE storage_state SET maintenance_at=0').run();
  await maintainStorage({...env,MAX_DATABASE_BYTES:'1'});
  const after=await storageStatus(env);
  expect(after.event_floor).toBe(before.event_floor);
  expect(after.retention_version).toBe(before.retention_version+1);
  await expect(exportPage(env,base,{after_cursor:first.metadata.next_cursor,through_cursor:first.metadata.through_cursor,
    retention_version:first.metadata.retention_version,limit:1})).rejects.toThrow('export_history_changed_restart');
});
it('limits pages by bytes and includes a single large message intact',async()=>{
  await seed();
  await env.DB.prepare('UPDATE events SET text=? WHERE conversation_id=?').bind('a'.repeat(300000),chat).run();
  const page=await exportPage(env,base,{after_cursor:0,limit:100});
  expect(page.metadata.count).toBe(1);
  expect(JSON.parse(page.ndjson).text.length).toBe(300000);
  expect(page.metadata.has_more).toBe(true);
});
it('applies the allowlist to every page and keeps unsent content redacted',async()=>{
  await seed();
  await env.DB.prepare("UPDATE events SET text=NULL,metadata='{}',unsent=1 WHERE event_id='e1'").run();
  const page=await exportPage({...env,ALLOWED_CONVERSATIONS:chat},base,{after_cursor:0,limit:100});
  expect(page.metadata.count).toBe(3);
  expect(page.ndjson).not.toContain('private-other');
  expect(JSON.parse(page.ndjson.split('\n')[0])).toMatchObject({text:null,unsent:true});
  await expect(exportPage({...env,ALLOWED_CONVERSATIONS:chat},base,{after_cursor:0,limit:100,conversation_id:other}))
    .rejects.toThrow('conversation_not_allowed');
});
it('serves attachment-safe JSONL downloads only after authentication',async()=>{
  await seed();
  for (const authenticated of [false,true]) {
    const ctx=createExecutionContext();
    const response=await worker.fetch(new Request(base+'/export?limit=2',{
      headers:authenticated?{Authorization:`Bearer ${env.MCP_AUTH_TOKEN}`}:{},
    }),env,ctx);
    await waitOnExecutionContext(ctx);
    expect(response.status).toBe(authenticated?200:401);
    if(authenticated) {
      expect(response.headers.get('Content-Disposition')).toContain('attachment');
      expect(response.headers.get('Cache-Control')).toBe('no-store');
      expect(response.headers.get('X-Export-Has-More')).toBe('true');
      expect(new TextDecoder().decode(await response.arrayBuffer()).split('\n').filter(Boolean)).toHaveLength(2);
    }
  }
});
it('rejects malformed or incomplete continuation parameters',async()=>{
  for(const query of ['through_cursor=2','after_cursor=-1','limit=101','through_cursor=1&retention_version=0&after_cursor=2']) {
    const ctx=createExecutionContext();
    const response=await worker.fetch(new Request(base+'/export?'+query,{headers:{Authorization:`Bearer ${env.MCP_AUTH_TOKEN}`}}),env,ctx);
    await waitOnExecutionContext(ctx);
    expect(response.status).toBe(400);
  }
});

it('returns a JSONL resource through the actual MCP transport',async()=>{
  await seed();
  const ctx=createExecutionContext();
  const response=await worker.fetch(new Request(base+'/mcp',{method:'POST',
    headers:{Authorization:`Bearer ${env.MCP_AUTH_TOKEN}`,'Content-Type':'application/json',Accept:'application/json, text/event-stream'},
    body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'line_export_data',arguments:{limit:2}}}),
  }),env,ctx);
  await waitOnExecutionContext(ctx);
  const body=await response.json() as {result:{isError?:boolean;structuredContent:{count:number};content:Array<{type:string;resource?:{text:string}}>}};
  expect(body.result.isError).not.toBe(true);
  expect(body.result.structuredContent.count).toBe(2);
  expect(body.result.content.find(item=>item.type==='resource')?.resource?.text).toContain('本文1');
});
