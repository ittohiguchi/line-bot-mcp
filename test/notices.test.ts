import { env as bindings } from 'cloudflare:workers';
import { createExecutionContext,waitOnExecutionContext } from 'cloudflare:test';
import { afterEach,expect,it,vi } from 'vitest';
import type { Env } from '../src/types';
import { CLEANUP_GRACE_MS,EXPORT_HOLD_MS,maintainStorage,storagePolicy,storageStatus } from '../src/storage';
import { storageNotices } from '../src/notices';
import { exportPage,exportSchema } from '../src/export';
import { processMedia } from '../src/media';
import { receiveWebhook } from '../src/webhook';
import { seedMaintenanceFixture } from './maintenance-fixture';
import { meterDatabase } from './meter-db';
import worker from '../src/index';

const env=bindings as unknown as Env;
const chat=`C${'f'.repeat(32)}`;
const other=`C${'a'.repeat(32)}`;
const base='https://example.test';
afterEach(()=>{vi.restoreAllMocks();vi.unstubAllGlobals();});
async function plan(resource='history') {
  return (await env.DB.prepare("SELECT * FROM cleanup_plans WHERE resource=? AND status='pending'").bind(resource)
    .first<{id:string;delete_after:number;created_at:number;urgent:number}>())!;
}
async function seedMediaPressure() {
  await seedMaintenanceFixture(env.DB);
  await env.DB.prepare("UPDATE media SET reserved_bytes=5,byte_length=5 WHERE status='ready'").run();
  return {...env,MAX_STORAGE_MEDIA_BYTES:'1100'};
}
async function rpc(custom:Env,name:string,args={}) {
  const ctx=createExecutionContext();
  const response=await worker.fetch(new Request(base+'/mcp',{method:'POST',
    headers:{Authorization:`Bearer ${env.MCP_AUTH_TOKEN}`,'Content-Type':'application/json',Accept:'application/json, text/event-stream'},
    body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:args}}),
  }),custom,ctx);
  await waitOnExecutionContext(ctx);
  return (await response.json() as {result:any}).result;
}
it('keeps old data under the default capacity-only policy',async()=>{
  await seedMaintenanceFixture(env.DB);
  await maintainStorage(env);
  expect(storagePolicy(env)).toMatchObject({historyDays:0,mediaDays:0});
  expect(await env.DB.prepare('SELECT COUNT(*) n FROM events').first('n')).toBe(200);
  expect(await env.DB.prepare('SELECT COUNT(*) n FROM cleanup_plans').first('n')).toBe(0);
  expect(await storageNotices(env)).toEqual([]);
});
it('adds capacity warnings to normal and failed MCP results, with stable ids',async()=>{
  await seedMaintenanceFixture(env.DB);
  const custom={...env,MAX_STORAGE_MEDIA_BYTES:'240'};
  const listing=await rpc(custom,'line_list_conversations');
  const failed=await rpc(custom,'line_get_media',{message_id:'unknown'});
  expect(listing.isError).not.toBe(true);
  expect(failed.isError).toBe(true);
  expect(listing.structuredContent.notices[0]).toMatchObject({id:'storage-media',version:'warning',severity:'warning'});
  expect(failed.structuredContent.notices[0].id).toBe(listing.structuredContent.notices[0].id);
  expect(listing.content.some((c:any)=>c.text?.includes('猶予期間・エクスポート中でも'))).toBe(true);
  expect(await env.DB.prepare('SELECT COUNT(*) n FROM cleanup_plans').first('n')).toBe(0);
});
it('fixes a media selection, gives seven days, and exports only that selection',async()=>{
  const custom=await seedMediaPressure();
  const now=Date.now();vi.spyOn(Date,'now').mockReturnValue(now);
  await maintainStorage(custom);
  const p=await plan('media');
  expect(p.delete_after).toBe(now+CLEANUP_GRACE_MS);
  expect(await env.DB.prepare("SELECT COUNT(*) n FROM media WHERE status='deleting'").first('n')).toBe(0);
  const notice=(await storageNotices(custom)).find(n=>n.id===p.id)!;
  expect(notice).toMatchObject({status:'pending',reason:'capacity',export:{arguments:{cleanup_plan_id:p.id}}});
  const first=await exportPage(custom,base,{after_cursor:0,limit:100,cleanup_plan_id:p.id});
  expect(first.metadata.count).toBe(24);
  await env.DB.prepare(`INSERT INTO events(event_id,conversation_id,event_type,message_id,timestamp,received_at)
    VALUES ('late',?,'message','late',1,1)`).bind(chat).run();
  await env.DB.prepare(`INSERT INTO media(message_id,conversation_id,object_key,status,byte_length,reserved_bytes,created_at,updated_at)
    VALUES ('late',?,'line/late','ready',1,1,1,1)`).bind(chat).run();
  const again=await exportPage(custom,base,{after_cursor:0,limit:100,cleanup_plan_id:p.id});
  expect(again.ndjson).toBe(first.ndjson);
  expect(again.ndjson).not.toContain('"late"');
});
it('preserves the original deadline and deletes after the grace period',async()=>{
  await seedMaintenanceFixture(env.DB);
  const custom={...env,HISTORY_RETENTION_DAYS:'90'};
  const start=Date.now();const clock=vi.spyOn(Date,'now').mockReturnValue(start);
  await maintainStorage(custom);
  const p=await plan();
  clock.mockReturnValue(start+86_400_000);await maintainStorage(custom);
  expect((await plan()).delete_after).toBe(p.delete_after);
  expect(await env.DB.prepare('SELECT COUNT(*) n FROM events').first('n')).toBe(200);
  clock.mockReturnValue(p.delete_after);await maintainStorage(custom);
  expect(await env.DB.prepare('SELECT COUNT(*) n FROM events').first('n')).toBe(175);
});
it('holds scheduled deletion during export and resumes after inactivity',async()=>{
  const custom=await seedMediaPressure();
  const start=Date.now();const clock=vi.spyOn(Date,'now').mockReturnValue(start);
  await maintainStorage(custom);const p=await plan('media');
  clock.mockReturnValue(p.delete_after);
  const page=await exportPage(custom,base,{after_cursor:0,limit:100,cleanup_plan_id:p.id});
  await maintainStorage(custom);await processMedia(custom,3,0);
  expect(await env.DB.prepare("SELECT COUNT(*) n FROM media WHERE status='deleting'").first('n')).toBe(0);
  expect(page.metadata.protection_expires_at).toBe(p.delete_after+EXPORT_HOLD_MS);
  clock.mockReturnValue(p.delete_after+EXPORT_HOLD_MS+1);
  await maintainStorage(custom);await processMedia(custom,3,0);
  expect(await env.DB.prepare("SELECT COUNT(*) n FROM media WHERE status='deleted' AND cleanup_plan_id=?").bind(p.id).first('n')).toBe(3);
});
it('overrides both grace and export hold when the media limit is reached',async()=>{
  const custom=await seedMediaPressure();
  const start=Date.now();const clock=vi.spyOn(Date,'now').mockReturnValue(start);
  await maintainStorage(custom);const p=await plan('media');
  const page=await exportPage(custom,base,{after_cursor:0,limit:1,cleanup_plan_id:p.id});
  clock.mockReturnValue(start+300_000);
  await maintainStorage({...custom,MAX_STORAGE_MEDIA_BYTES:'1000'});
  expect((await plan('media')).urgent).toBe(1);
  await processMedia(custom,3,0);
  expect((await storageStatus(custom)).media_bytes).toBe(985);
  expect((await storageNotices(custom)).find(n=>n.id===p.id)).toMatchObject({severity:'critical'});
  await expect(exportPage(custom,base,{after_cursor:page.metadata.next_cursor,through_cursor:page.metadata.through_cursor,
    retention_version:page.metadata.retention_version,cleanup_plan_id:p.id,limit:1})).rejects.toThrow('export_history_changed_restart');
});
it('keeps unsend deletion immediate while an export hold is active',async()=>{
  const custom=await seedMediaPressure();await maintainStorage(custom);
  await exportPage(custom,base,{after_cursor:0,limit:1,cleanup_plan_id:(await plan('media')).id});
  const body=JSON.stringify({events:[{webhookEventId:'unsend',type:'unsend',timestamp:Date.now(),
    source:{type:'group',groupId:chat},unsend:{messageId:'message-1'}}]});
  const key=await crypto.subtle.importKey('raw',new TextEncoder().encode(env.LINE_CHANNEL_SECRET),{name:'HMAC',hash:'SHA-256'},false,['sign']);
  const signature=await crypto.subtle.sign('HMAC',key,new TextEncoder().encode(body));
  await receiveWebhook(new Request(base+'/webhook',{method:'POST',body,
    headers:{'x-line-signature':btoa(String.fromCharCode(...new Uint8Array(signature)))}}),custom);
  await processMedia(custom,3,0);
  expect(await env.DB.prepare("SELECT status FROM media WHERE message_id='message-1'").first('status')).toBe('deleted');
});
it('filters a chat and date range with timezone-aware inclusive/exclusive boundaries',async()=>{
  await seedMaintenanceFixture(env.DB);
  await env.DB.prepare('UPDATE events SET timestamp=?').bind(Date.parse('2026-03-01T00:00:00+09:00')).run();
  await env.DB.prepare("UPDATE events SET timestamp=? WHERE event_id='event-2'").bind(Date.parse('2026-04-01T00:00:00+09:00')).run();
  await env.DB.prepare("UPDATE events SET timestamp=? WHERE event_id='event-3'").bind(Date.parse('2026-02-28T23:59:59+09:00')).run();
  const args={after_cursor:0,limit:100,conversation_id:chat,from:'2026-03-01T00:00:00+09:00',to:'2026-04-01T00:00:00+09:00'};
  const page=await exportPage(env,base,args);
  expect(page.metadata.count).toBe(100);
  const ids=page.ndjson.trim().split('\n').map(row=>JSON.parse(row).event_id);
  expect(ids).toContain('event-1');expect(ids).not.toContain('event-2');expect(ids).not.toContain('event-3');
  const url=new URL(page.metadata.next_download_url!);
  expect(url.searchParams.get('from')).toBe(args.from);expect(url.searchParams.get('conversation_id')).toBe(chat);
  expect(exportSchema.safeParse({...args,to:args.from}).success).toBe(false);
  expect(exportSchema.safeParse({...args,from:'2026-03-01T00:00:00'}).success).toBe(false);
});
it('applies authorization to plan summaries and plan exports',async()=>{
  const custom=await seedMediaPressure();await maintainStorage(custom);const p=await plan('media');
  const restricted={...custom,ALLOWED_CONVERSATIONS:other};
  expect((await storageNotices(restricted)).some(n=>n.id===p.id)).toBe(false);
  expect((await exportPage(restricted,base,{after_cursor:0,limit:100,cleanup_plan_id:p.id})).metadata.count).toBe(0);
  await expect(exportPage(restricted,base,{after_cursor:0,limit:100,cleanup_plan_id:p.id,conversation_id:chat}))
    .rejects.toThrow('conversation_not_allowed');
});
it('reads cached notice summaries and uses LINE timestamps for a media period',async()=>{
  const custom=await seedMediaPressure();
  const instant=Date.parse('2026-03-01T00:00:00+09:00');
  await env.DB.prepare("UPDATE events SET timestamp=? WHERE event_id='event-1'").bind(instant).run();
  await maintainStorage(custom);const p=await plan('media');
  const meter=meterDatabase(env.DB);
  const notices=await storageNotices({...custom,DB:meter.database});
  expect(notices.find(n=>n.id===p.id)).toMatchObject({scope:{count:24,remaining_count:24}});
  expect(meter.totals.rowsRead).toBeLessThan(50);
  const page=await exportPage(custom,base,{after_cursor:0,limit:100,cleanup_plan_id:p.id,
    from:'2026-03-01T00:00:00+09:00',to:'2026-04-01T00:00:00+09:00'});
  expect(page.metadata.count).toBe(1);
  expect(JSON.parse(page.ndjson).message_id).toBe('message-1');
});
it('exports planned media even when its message row has already been pruned',async()=>{
  const custom=await seedMediaPressure();await maintainStorage(custom);const p=await plan('media');
  await env.DB.prepare("DELETE FROM events WHERE event_id='event-1'").run();
  const page=await exportPage(custom,base,{after_cursor:0,limit:100,cleanup_plan_id:p.id});
  const row=page.ndjson.trim().split('\n').map(s=>JSON.parse(s)).find(r=>r.message_id==='message-1');
  expect(row).toMatchObject({seq:null,media_required:true,unavailable:false,media_url:base+'/media/message-1'});
});
