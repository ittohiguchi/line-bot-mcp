import type { Env } from './types';
import { AppError } from './security';

const DAY = 86_400_000;
export const MAX_FILE_BYTES = 20_971_520;
export const MAINTENANCE_BATCH = 25;
export const CLEANUP_PLAN_LIMIT = 1000;
export const CLEANUP_GRACE_MS = 7*DAY;
export const EXPORT_HOLD_MS = 30*60_000;
function integer(value: string | undefined, fallback: number, minimum: number): number {
  const parsed = Number(value ?? fallback);
  if (!Number.isSafeInteger(parsed) || parsed < minimum) throw new AppError('invalid_storage_configuration',503);
  return parsed;
}
export function storagePolicy(env: Env) {
  return {
    historyDays:integer(env.HISTORY_RETENTION_DAYS,0,0),
    mediaDays:integer(env.MEDIA_RETENTION_DAYS,0,0),
    databaseBytes:integer(env.MAX_DATABASE_BYTES,400_000_000,1),
    mediaBytes:integer(env.MAX_STORAGE_MEDIA_BYTES,5_000_000_000,1),
  };
}
interface State { media_bytes: number; event_floor: number; pruned_seq: number; maintenance_at: number; retention_version: number; export_hold_until: number }
export async function storageStatus(env: Env) {
  const result = await env.DB.prepare('SELECT * FROM storage_state WHERE id=1').all<State>();
  const row = result.results[0];
  if (!row) throw new AppError('storage_not_initialized',503);
  return { ...row,database_bytes:result.meta.size_after,policy:storagePolicy(env) };
}
export async function checkStorageAdmission(env: Env) {
  let state = await storageStatus(env);
  if (state.database_bytes>=state.policy.databaseBytes) {
    await maintainStorage(env);
    state=await storageStatus(env);
  }
  if (state.database_bytes >= state.policy.databaseBytes) throw new AppError('storage_capacity_retry_later',503);
  return state;
}

// One guarded UPDATE and its trigger serialize competing uploads in D1.
export async function reserveMedia(env: Env,messageId: string,bytes: number): Promise<boolean> {
  const result = await env.DB.prepare(`UPDATE media SET reserved_bytes=MAX(reserved_bytes,?)
    WHERE message_id=? AND status='processing'
    AND (SELECT media_bytes FROM storage_state WHERE id=1)<=?
    AND (reserved_bytes>=? OR (SELECT media_bytes FROM storage_state WHERE id=1)+?-reserved_bytes<=?)`)
    .bind(bytes,messageId,storagePolicy(env).mediaBytes,bytes,bytes,storagePolicy(env).mediaBytes).run();
  return result.meta.changes>0;
}
export async function holdCleanup(env: Env,renewOnly=false) {
  const now=Date.now();
  await env.DB.prepare(`UPDATE storage_state SET export_hold_until=MAX(export_hold_until,?) WHERE id=1
    ${renewOnly?'AND export_hold_until>?':''}`).bind(now+EXPORT_HOLD_MS,...(renewOnly?[now]:[])).run();
}

// Each run is bounded and uses indexed oldest-first selections.
export async function maintainStorage(env: Env,mediaRequiredBytes=0): Promise<void> {
  const now=Date.now();
  const state=await storageStatus(env);
  const {historyDays,mediaDays,databaseBytes,mediaBytes}=state.policy;
  const claimed=await env.DB.prepare('UPDATE storage_state SET maintenance_at=? WHERE id=1 AND maintenance_at<=?')
    .bind(now,now-240_000).run();
  if (!claimed.meta.changes) return;
  const historyPressure=state.database_bytes>=databaseBytes*0.9;
  const mediaPressure=state.media_bytes>=mediaBytes*0.9;
  const historyUrgent=state.database_bytes>=databaseBytes;
  const mediaUrgent=state.media_bytes>=mediaBytes || state.media_bytes+mediaRequiredBytes>mediaBytes;
  const statements: D1PreparedStatement[]=[];
  for (const resource of ['history','media'] as const) {
    const pressure=resource==='history'?historyPressure:mediaPressure;
    const urgent=resource==='history'?historyUrgent:mediaUrgent;
    const days=resource==='history'?historyDays:mediaDays;
    if (!pressure&&!urgent&&!days) continue;
    const id=crypto.randomUUID();
    const cutoff=pressure||urgent?now:now-days*DAY;
    const candidates=resource==='history'
      ? 'SELECT seq AS source_id,conversation_id,timestamp,timestamp AS event_timestamp,0 AS bytes FROM events WHERE timestamp<=? ORDER BY timestamp,seq'
      : `SELECT message_id AS source_id,conversation_id,created_at AS timestamp,reserved_bytes AS bytes,
          (SELECT timestamp FROM events WHERE message_id=media.message_id ORDER BY seq LIMIT 1) AS event_timestamp FROM media
          WHERE reserved_bytes>0 AND status IN ('ready','failed','pending') AND created_at<=? ORDER BY created_at,message_id`;
    statements.push(env.DB.prepare(`INSERT INTO cleanup_plans(id,resource,reason,created_at,delete_after,urgent)
      SELECT ?,?,?,?,?,? WHERE NOT EXISTS(SELECT 1 FROM cleanup_plans WHERE resource=? AND status='pending')
      AND EXISTS(${candidates} LIMIT 1)`).bind(id,resource,pressure||urgent?'capacity':'age',now,urgent?now:now+CLEANUP_GRACE_MS,urgent?1:0,resource,cutoff));
    const targetBytes=Math.max(mediaBytes*0.1,state.media_bytes-mediaBytes*0.8);
    statements.push(env.DB.prepare(`INSERT INTO cleanup_items(plan_id,item_key,event_seq,message_id,conversation_id,timestamp,byte_length)
      WITH candidates AS (${candidates} LIMIT ${CLEANUP_PLAN_LIMIT}), sized AS (
        SELECT *,SUM(bytes) OVER(ORDER BY timestamp,source_id) AS total FROM candidates
      ) SELECT ?,CAST(source_id AS TEXT),${resource==='history'?'source_id,NULL':'NULL,source_id'},conversation_id,COALESCE(event_timestamp,timestamp),bytes
      FROM sized WHERE EXISTS(SELECT 1 FROM cleanup_plans WHERE id=?)
      ${resource==='media'?'AND total-bytes<?':''}`).bind(cutoff,id,id,...(resource==='media'?[targetBytes]:[])));
    statements.push(env.DB.prepare(`INSERT INTO cleanup_scopes(plan_id,conversation_id,count,first_timestamp,last_timestamp,bytes)
      SELECT plan_id,conversation_id,COUNT(*),MIN(timestamp),MAX(timestamp),SUM(byte_length)
      FROM cleanup_items WHERE plan_id=? GROUP BY conversation_id`).bind(id));
    if(urgent) statements.push(env.DB.prepare(`UPDATE cleanup_plans SET urgent=1,delete_after=MIN(delete_after,?)
      WHERE resource=? AND status='pending'`).bind(now,resource));
  }
  // The batch fixes plan membership before deletion. An export hold is checked in SQL.
  const due=`p.status='pending' AND p.delete_after<=${now} AND
    (p.urgent=1 OR (SELECT export_hold_until FROM storage_state WHERE id=1)<=${now})`;
  const deletedEvents=`SELECT event_seq FROM cleanup_items WHERE processed_at=${now} AND event_seq IS NOT NULL`;
  statements.push(
    env.DB.prepare(`UPDATE cleanup_plans SET status='cancelled',completed_at=? WHERE status='pending'
      AND reason='capacity' AND started_at IS NULL AND urgent=0
      AND ((resource='history' AND ?<?) OR (resource='media' AND ?<?))`)
      .bind(now,state.database_bytes,databaseBytes*0.8,state.media_bytes,mediaBytes*0.8),
    env.DB.prepare(`UPDATE cleanup_plans AS p SET started_at=COALESCE(started_at,?) WHERE ${due}`).bind(now),
    env.DB.prepare(`UPDATE cleanup_items SET processed_at=? WHERE seq IN (SELECT i.seq FROM cleanup_plans p
      JOIN cleanup_items i ON i.plan_id=p.id WHERE p.resource='history' AND ${due} AND i.processed_at=0
      ORDER BY i.timestamp,i.seq LIMIT ${MAINTENANCE_BATCH})`).bind(now),
    env.DB.prepare(`UPDATE storage_state SET
      retention_version=retention_version+EXISTS(SELECT 1 FROM events WHERE seq IN (${deletedEvents})),
      event_floor=MAX(event_floor,COALESCE((SELECT MAX(timestamp) FROM events WHERE seq IN (${deletedEvents})),0)),
      pruned_seq=MAX(pruned_seq,COALESCE((SELECT MAX(seq) FROM events WHERE seq IN (${deletedEvents})),0)) WHERE id=1`),
    env.DB.prepare(`UPDATE media SET status='deleting',cleanup_plan_id=(SELECT plan_id FROM cleanup_items
      WHERE processed_at=${now} AND event_seq=(SELECT seq FROM events WHERE message_id=media.message_id ORDER BY seq LIMIT 1) LIMIT 1),
      next_attempt_at=0,updated_at=? WHERE status NOT IN ('deleted','deleting') AND message_id IN
      (SELECT message_id FROM events WHERE seq IN (${deletedEvents}))`).bind(now),
    env.DB.prepare(`DELETE FROM events WHERE seq IN (${deletedEvents})`),
    env.DB.prepare(`UPDATE outbox SET text='' WHERE id IN (SELECT id FROM outbox
      WHERE status IN ('accepted','failed','uncertain') AND text<>'' AND updated_at<=(SELECT event_floor FROM storage_state WHERE id=1)
      ORDER BY updated_at LIMIT ${MAINTENANCE_BATCH})`),
    env.DB.prepare(`UPDATE cleanup_items SET processed_at=? WHERE seq IN (SELECT i.seq FROM cleanup_items i
      JOIN cleanup_plans p ON p.id=i.plan_id LEFT JOIN media m ON m.message_id=i.message_id
      WHERE p.resource='media' AND p.status='pending' AND i.processed_at=0
      AND (m.message_id IS NULL OR (m.reserved_bytes=0 AND m.status IN ('deleted','unavailable','too_large')))
      LIMIT ${MAINTENANCE_BATCH})`).bind(now),
    env.DB.prepare(`UPDATE media SET status='deleting',cleanup_plan_id=(SELECT i.plan_id FROM cleanup_items i
      JOIN cleanup_plans p ON p.id=i.plan_id WHERE i.message_id=media.message_id AND p.resource='media' AND ${due} LIMIT 1),
      next_attempt_at=0,updated_at=? WHERE status NOT IN ('deleting','deleted') AND message_id IN
      (SELECT i.message_id FROM cleanup_plans p JOIN cleanup_items i ON i.plan_id=p.id
       WHERE p.resource='media' AND ${due} AND i.processed_at=0 ORDER BY i.timestamp,i.seq LIMIT ${MAINTENANCE_BATCH})`).bind(now),
    env.DB.prepare(`UPDATE cleanup_plans SET status='completed',completed_at=? WHERE status='pending'
      AND NOT EXISTS(SELECT 1 FROM cleanup_items WHERE plan_id=cleanup_plans.id AND processed_at=0)`).bind(now),
    env.DB.prepare(`DELETE FROM unsent_messages WHERE message_id IN
      (SELECT message_id FROM unsent_messages WHERE unsent_at<=(SELECT event_floor FROM storage_state WHERE id=1)
      ORDER BY unsent_at LIMIT ${MAINTENANCE_BATCH})`),
    env.DB.prepare(`DELETE FROM media WHERE message_id IN (SELECT m.message_id FROM
      (SELECT message_id FROM media WHERE status='deleted' AND reserved_bytes=0 ORDER BY message_id LIMIT 100) m
      WHERE NOT EXISTS (SELECT 1 FROM events e WHERE e.message_id=m.message_id)
      LIMIT ${MAINTENANCE_BATCH})`),
    env.DB.prepare(`DELETE FROM cleanup_plans WHERE id IN (SELECT id FROM cleanup_plans
      WHERE status<>'pending' AND completed_at<? ORDER BY completed_at LIMIT 1)`).bind(now-7*DAY),
  );
  await env.DB.batch(statements);
}
