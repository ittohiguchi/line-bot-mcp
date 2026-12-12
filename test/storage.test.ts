import { env as bindings } from 'cloudflare:workers';
import { afterEach,expect,it,vi } from 'vitest';
import type { Env } from '../src/types';
import { receiveWebhook } from '../src/webhook';
import { processMedia } from '../src/media';
import { getUpdates } from '../src/queries';
import { pushMessage } from '../src/sending';
import { maintainStorage,reserveMedia,storageStatus } from '../src/storage';
import { meterDatabase } from './meter-db';
import { seedMaintenanceFixture } from './maintenance-fixture';

const env={...(bindings as unknown as Env),HISTORY_RETENTION_DAYS:'90',MEDIA_RETENTION_DAYS:'30'};
const chat=`C${'a'.repeat(32)}`;
const DAY=86_400_000;
function event(id:string,timestamp=Date.now(),image=false) {
  return {webhookEventId:id,type:'message',timestamp,source:{type:'group',groupId:chat},
    message:image?{id:`m-${id}`,type:'image'}:{id:`m-${id}`,type:'text',text:`text-${id}`}};
}
async function ingest(events:unknown[],custom=env) {
  const body=JSON.stringify({events});
  const key=await crypto.subtle.importKey('raw',new TextEncoder().encode(env.LINE_CHANNEL_SECRET),{name:'HMAC',hash:'SHA-256'},false,['sign']);
  const sig=await crypto.subtle.sign('HMAC',key,new TextEncoder().encode(body));
  return receiveWebhook(new Request('https://example.test/webhook',{method:'POST',body,
    headers:{'x-line-signature':btoa(String.fromCharCode(...new Uint8Array(sig)))}}),custom);
}
async function rerun(custom=env) {
  await env.DB.prepare('UPDATE storage_state SET maintenance_at=0').run();
  await maintainStorage(custom);
}
async function afterGrace(custom=env) {
  await maintainStorage(custom);
  await env.DB.prepare('UPDATE cleanup_plans SET delete_after=0').run();
  await rerun(custom);
}
afterEach(()=>vi.unstubAllGlobals());

it('keeps a dense cleanup sweep inside the daily D1 maintenance allowance',async()=>{
  await seedMaintenanceFixture(env.DB,1500);
  const planning=meterDatabase(env.DB);
  await maintainStorage({...env,DB:planning.database});
  expect(planning.totals.calls).toBeLessThanOrEqual(3);
  expect(planning.totals.rowsWritten).toBeLessThanOrEqual(12000);
  expect(planning.totals.rowsRead).toBeLessThanOrEqual(60000);
  expect(await env.DB.prepare('SELECT COUNT(*) n FROM cleanup_items').first('n')).toBe(2000);
  await env.DB.prepare('UPDATE cleanup_plans SET delete_after=0').run();
  await env.DB.prepare('UPDATE storage_state SET maintenance_at=0').run();
  const meter=meterDatabase(env.DB);
  await maintainStorage({...env,DB:meter.database});
  expect(meter.totals.calls).toBeLessThanOrEqual(3);
  expect(meter.totals.rowsWritten).toBeLessThanOrEqual(1000);
  expect(meter.totals.rowsRead).toBeLessThanOrEqual(30000);
});

it('expires history in bounded batches, reports cursor gaps, and ignores old redeliveries',async()=>{
  const old=event('old',Date.now()-91*DAY,true);
  await ingest([old,event('recent')]);
  const before=await getUpdates(env,'https://example.test',0,10);
  await afterGrace(env);
  const after=await getUpdates(env,'https://example.test',0,10);
  expect(after.events.map(e=>e.event_id)).toEqual(['recent']);
  expect(after.history_pruned).toBe(true);
  expect(after.next_cursor).toBe(before.next_cursor);
  await processMedia(env);
  await rerun();
  await ingest([old]);
  expect(await env.DB.prepare("SELECT COUNT(*) n FROM media WHERE message_id='m-old'").first('n')).toBe(0);
  expect((await getUpdates(env,'https://example.test',0,10)).events).toHaveLength(1);
  // The database guard also protects a writer which read the cutoff before cleanup committed.
  await env.DB.prepare(`INSERT INTO events(event_id,conversation_id,event_type,timestamp,received_at)
    VALUES ('raced',?,'message',?,?)`).bind(chat,old.timestamp,Date.now()).run();
  expect(await env.DB.prepare("SELECT COUNT(*) n FROM events WHERE event_id='raced'").first('n')).toBe(0);
});

it('expires media before history and releases capacity only after successful R2 deletion',async()=>{
  await ingest([event('image',Date.now(),true)]);
  const custom={...env,MAX_MEDIA_BYTES:'8'};
  vi.stubGlobal('fetch',vi.fn().mockResolvedValue(new Response('12345')));
  await processMedia(custom);
  await env.DB.prepare('UPDATE media SET created_at=?').bind(Date.now()-31*DAY).run();
  await afterGrace(custom);
  const failing={...custom,MEDIA:{delete:async()=>{throw new Error('temporary outage');}} as unknown as R2Bucket};
  await processMedia(failing);
  expect((await storageStatus(env)).media_bytes).toBe(5);
  expect(await env.MEDIA.head(`line/${chat}/m-image`)).not.toBeNull();
  await env.DB.prepare('UPDATE media SET next_attempt_at=0').run();
  await processMedia(custom);
  expect((await storageStatus(env)).media_bytes).toBe(0);
  expect(await env.MEDIA.head(`line/${chat}/m-image`)).toBeNull();
  expect((await getUpdates(env,'https://example.test',0,10)).events[0].media_status).toBe('deleted');
});

it('reserves space atomically for competing uploads',async()=>{
  await ingest([event('a',Date.now(),true),event('b',Date.now(),true)]);
  await env.DB.prepare("UPDATE media SET status='processing'").run();
  const custom={...env,MAX_STORAGE_MEDIA_BYTES:'10'};
  const reservations=await Promise.all([reserveMedia(custom,'m-a',8),reserveMedia(custom,'m-b',8)]);
  expect(reservations.filter(Boolean)).toHaveLength(1);
  expect((await storageStatus(env)).media_bytes).toBe(8);
});

it('queues oldest saved media when full and fetches a new file after deletion',async()=>{
  const custom={...env,MAX_MEDIA_BYTES:'8',MAX_STORAGE_MEDIA_BYTES:'10'};
  await ingest([event('old',Date.now(),true)]);
  const fetcher=vi.fn().mockResolvedValueOnce(new Response('12345678')).mockResolvedValueOnce(new Response('new'));
  vi.stubGlobal('fetch',fetcher);
  await processMedia(custom);
  await ingest([event('new',Date.now(),true)]);
  await processMedia(custom);
  expect(fetcher).toHaveBeenCalledTimes(1);
  expect(await env.DB.prepare("SELECT status FROM media WHERE message_id='m-old'").first('status')).toBe('deleting');
  expect(await env.DB.prepare("SELECT status FROM media WHERE message_id='m-new'").first('status')).toBe('pending');
  await processMedia(custom);
  await env.DB.prepare('UPDATE media SET next_attempt_at=0').run();
  await processMedia(custom);
  expect(fetcher).toHaveBeenCalledTimes(2);
  expect((await storageStatus(env)).media_bytes).toBe(3);
});

it('keeps a reservation for a put that succeeded but returned an error',async()=>{
  await ingest([event('ambiguous',Date.now(),true)]);
  vi.stubGlobal('fetch',vi.fn().mockResolvedValue(new Response('12345')));
  const custom={...env,MAX_MEDIA_BYTES:'8',MEDIA:{
    put:async(key:string,value:Uint8Array)=>{await env.MEDIA.put(key,value);throw new Error('lost response');},
  } as unknown as R2Bucket};
  await processMedia(custom);
  expect((await storageStatus(env)).media_bytes).toBe(8);
  expect(await env.MEDIA.head(`line/${chat}/m-ambiguous`)).not.toBeNull();
  await env.DB.prepare("UPDATE media SET status='deleting',next_attempt_at=0").run();
  await processMedia(env);
  expect((await storageStatus(env)).media_bytes).toBe(0);
});

it('redacts an unsent file that races with an upload and frees its reservation',async()=>{
  await ingest([event('race',Date.now(),true)]);
  vi.stubGlobal('fetch',vi.fn().mockImplementation(async()=>{
    await ingest([{webhookEventId:'unsend-race',type:'unsend',timestamp:Date.now(),
      source:{type:'group',groupId:chat},unsend:{messageId:'m-race'}}]);
    return new Response('secret');
  }));
  await processMedia({...env,MAX_MEDIA_BYTES:'8'});
  expect(await env.MEDIA.head(`line/${chat}/m-race`)).toBeNull();
  expect((await storageStatus(env)).media_bytes).toBe(0);
});

it('compacts completed send text while preserving idempotency and pending approvals',async()=>{
  await ingest([event('chat')]);
  const fetcher=vi.fn().mockResolvedValue(new Response('{}'));
  vi.stubGlobal('fetch',fetcher);
  const sent=await pushMessage(env,chat,'once','stable-key');
  await pushMessage({...env,SEND_POLICY:'approval'},chat,'awaiting','approval-key');
  await env.DB.prepare('UPDATE outbox SET updated_at=?').bind(Date.now()-91*DAY).run();
  await env.DB.prepare("UPDATE events SET timestamp=? WHERE direction='out'").bind(Date.now()-91*DAY).run();
  await afterGrace(env);
  expect(await env.DB.prepare('SELECT text FROM outbox WHERE id=?').bind(sent.send_id).first('text')).toBe('');
  expect(await env.DB.prepare("SELECT text FROM outbox WHERE status='awaiting_approval'").first('text')).toBe('awaiting');
  expect((await pushMessage(env,chat,'once','stable-key')).status).toBe('accepted');
  expect(fetcher).toHaveBeenCalledTimes(1);
  await expect(pushMessage(env,chat,'changed','stable-key')).rejects.toThrow('idempotency_key_conflict');
});

it('prunes oldest history at the size threshold even with age expiry disabled',async()=>{
  await ingest([event('old',1000),event('new',2000)]);
  const size=(await storageStatus(env)).database_bytes;
  const custom={...env,HISTORY_RETENTION_DAYS:'0',MEDIA_RETENTION_DAYS:'0',MAX_DATABASE_BYTES:String(Math.ceil(size/0.95))};
  await afterGrace(custom);
  expect(await env.DB.prepare('SELECT COUNT(*) n FROM events').first('n')).toBe(0);
  expect((await storageStatus(env)).event_floor).toBe(2000);
});

it('limits each history sweep to 25 events and keeps receive cursors increasing',async()=>{
  await ingest(Array.from({length:105},(_,i)=>event(`old-${i}`,Date.now()-100*DAY+i)));
  await afterGrace(env);
  expect(await env.DB.prepare('SELECT COUNT(*) n FROM events').first('n')).toBe(80);
  for(let i=0;i<4;i++) await rerun();
  await ingest([event('new')]);
  const updates=await getUpdates(env,'https://example.test',105,10);
  expect(updates.events).toHaveLength(1);
  expect(Number(updates.next_cursor)).toBeGreaterThan(105);
});

it('pauses new writes at capacity while continuing unsend redaction',async()=>{
  await ingest([event('existing',1000)]);
  const full={...env,MAX_DATABASE_BYTES:'1'};
  await expect(ingest([event('new')],full)).rejects.toThrow('storage_capacity_retry_later');
  await expect(pushMessage(full,chat,'new','capacity-key')).rejects.toThrow('storage_capacity_retry_later');
  await expect(ingest([event('also-new'),{webhookEventId:'unsend',type:'unsend',timestamp:Date.now(),
    source:{type:'group',groupId:chat},unsend:{messageId:'m-existing'}}],full)).rejects.toThrow('storage_capacity_retry_later');
  expect(await env.DB.prepare("SELECT text FROM events WHERE event_id='existing'").first('text')).toBeNull();
});

it('reclaims D1 storage at the hard limit and accepts the incoming event',async()=>{
  await ingest(Array.from({length:10},(_,i)=>({...event(`large-${i}`,1000+i),
    message:{id:`large-${i}`,type:'text',text:'x'.repeat(50000)}})));
  const size=(await storageStatus(env)).database_bytes;
  const custom={...env,HISTORY_RETENTION_DAYS:'0',MAX_DATABASE_BYTES:String(size-1)};
  expect((await ingest([event('arriving')],custom)).status).toBe(200);
  expect((await storageStatus(env)).database_bytes).toBeLessThan(size-1);
  expect((await ingest([event('resumed')],custom)).status).toBe(200);
});

it('keeps old content when both age expiry settings are zero and capacity is available',async()=>{
  await ingest([event('old',1000,true)]);
  await env.DB.prepare('UPDATE media SET created_at=1000').run();
  await maintainStorage({...env,HISTORY_RETENTION_DAYS:'0',MEDIA_RETENTION_DAYS:'0'});
  expect(await env.DB.prepare('SELECT COUNT(*) n FROM events').first('n')).toBe(1);
  expect(await env.DB.prepare('SELECT status FROM media').first('status')).toBe('pending');
});
