import type { Env } from './types';
import { AppError } from './security';

const DAY = 86_400_000;
export const MAX_FILE_BYTES = 20_971_520;
export const MAINTENANCE_BATCH = 25;
function integer(value: string | undefined, fallback: number, minimum: number): number {
  const parsed = Number(value ?? fallback);
  if (!Number.isSafeInteger(parsed) || parsed < minimum) throw new AppError('invalid_storage_configuration',503);
  return parsed;
}
export function storagePolicy(env: Env) {
  return {
    historyDays:integer(env.HISTORY_RETENTION_DAYS,90,0),
    mediaDays:integer(env.MEDIA_RETENTION_DAYS,30,0),
    databaseBytes:integer(env.MAX_DATABASE_BYTES,400_000_000,1),
    mediaBytes:integer(env.MAX_STORAGE_MEDIA_BYTES,5_000_000_000,1),
  };
}
interface State { media_bytes: number; event_floor: number; pruned_seq: number; maintenance_at: number; retention_version: number }
export async function storageStatus(env: Env) {
  const result = await env.DB.prepare('SELECT * FROM storage_state WHERE id=1').all<State>();
  const row = result.results[0];
  if (!row) throw new AppError('storage_not_initialized',503);
  return { ...row,database_bytes:result.meta.size_after,policy:storagePolicy(env) };
}
export async function checkStorageAdmission(env: Env) {
  const state = await storageStatus(env);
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
function oldMediaStatement(env: Env,cutoff: number,limit: number,capacityOnly: boolean) {
  return env.DB.prepare(`UPDATE media SET status='deleting',next_attempt_at=0,updated_at=?
    WHERE message_id IN (SELECT message_id FROM media
      WHERE status NOT IN ('deleted','deleting') AND created_at<=?
      ${capacityOnly?"AND reserved_bytes>0 AND status IN ('ready','failed','pending')":''}
      ORDER BY created_at LIMIT ?)`)
    .bind(Date.now(),cutoff,limit);
}
export async function queueOldMedia(env: Env,cutoff: number,limit=MAINTENANCE_BATCH,capacityOnly=false): Promise<void> {
  await oldMediaStatement(env,cutoff,limit,capacityOnly).run();
}

// Each run is bounded and uses indexed oldest-first selections.
export async function maintainStorage(env: Env): Promise<void> {
  const now=Date.now();
  const state=await storageStatus(env);
  const {historyDays,mediaDays,databaseBytes,mediaBytes}=state.policy;
  const claimed=await env.DB.prepare('UPDATE storage_state SET maintenance_at=? WHERE id=1 AND maintenance_at<=?')
    .bind(now,now-240_000).run();
  if (!claimed.meta.changes) return;
  const pressure=state.database_bytes>=databaseBytes*0.9;
  const historyCutoff=historyDays ? now-historyDays*DAY : 0;
  const statements: D1PreparedStatement[]=[];
  if (mediaDays) statements.push(oldMediaStatement(env,now-mediaDays*DAY,MAINTENANCE_BATCH,false));
  if (state.media_bytes>=mediaBytes*0.9) statements.push(oldMediaStatement(env,now,10,true));

  const cutoff=pressure ? now : historyCutoff;
  if (cutoff>0) {
    // The cutoff survives event deletion, so a redelivery cannot recreate pruned content.
    // A batch commits the watermark and deletions together.
    statements.push(
      env.DB.prepare(`UPDATE storage_state SET
        retention_version=retention_version+EXISTS(SELECT 1 FROM events WHERE timestamp<=?),
        event_floor=MAX(event_floor,COALESCE((SELECT MAX(timestamp) FROM
          (SELECT timestamp FROM events WHERE timestamp<=? ORDER BY timestamp,seq LIMIT ${MAINTENANCE_BATCH})),0)),
        pruned_seq=MAX(pruned_seq,COALESCE((SELECT MAX(seq) FROM
          (SELECT seq FROM events WHERE timestamp<=? ORDER BY timestamp,seq LIMIT ${MAINTENANCE_BATCH})),0)) WHERE id=1`)
        .bind(cutoff,cutoff,cutoff),
      env.DB.prepare(`UPDATE media SET status='deleting',next_attempt_at=0,updated_at=?
        WHERE status NOT IN ('deleted','deleting') AND message_id IN
        (SELECT message_id FROM events WHERE timestamp<=? ORDER BY timestamp,seq LIMIT ${MAINTENANCE_BATCH})`)
        .bind(now,cutoff),
      env.DB.prepare(`DELETE FROM events WHERE seq IN (SELECT seq FROM events WHERE timestamp<=? ORDER BY timestamp,seq LIMIT ${MAINTENANCE_BATCH})`).bind(cutoff),
      // Compact terminal sends, keeping the key and payload hash for permanent deduplication.
      env.DB.prepare(`UPDATE outbox SET text='' WHERE id IN (SELECT id FROM outbox
        WHERE status IN ('accepted','failed','uncertain') AND text<>'' AND updated_at<=?
        ORDER BY updated_at LIMIT ${MAINTENANCE_BATCH})`).bind(cutoff),
    );
  }
  statements.push(
    env.DB.prepare(`DELETE FROM unsent_messages WHERE message_id IN
      (SELECT message_id FROM unsent_messages WHERE unsent_at<=(SELECT event_floor FROM storage_state WHERE id=1)
      ORDER BY unsent_at LIMIT ${MAINTENANCE_BATCH})`),
    env.DB.prepare(`DELETE FROM media WHERE message_id IN (SELECT m.message_id FROM
      (SELECT message_id FROM media WHERE status='deleted' AND reserved_bytes=0 ORDER BY message_id LIMIT 100) m
      WHERE NOT EXISTS (SELECT 1 FROM events e WHERE e.message_id=m.message_id)
      LIMIT ${MAINTENANCE_BATCH})`),
  );
  await env.DB.batch(statements);
}
