import type { Env, MediaRow } from './types';
import { AppError, assertAllowed, backoff, conversationFilter, readLimited } from './security';
import { MAX_FILE_BYTES, maintainStorage, reserveMedia, storagePolicy, holdCleanup } from './storage';

export async function processMedia(env: Env, limit = 3,fetchLimit=limit): Promise<void> {
  const now = Date.now();
  const filter = conversationFilter(env,'conversation_id');
  const deletionAllowed=`(cleanup_plan_id IS NULL OR (SELECT export_hold_until FROM storage_state WHERE id=1)<=${now}
    OR EXISTS(SELECT 1 FROM cleanup_plans WHERE id=cleanup_plan_id AND urgent=1))`;
  const pages=await env.DB.batch<MediaRow>(['deleting','pending','processing'].map(status=>env.DB.prepare(`
    SELECT * FROM media WHERE status=? AND next_attempt_at<=? ${status==='deleting'?`AND ${deletionAllowed}`:`AND ${filter.sql}`}
    ORDER BY next_attempt_at,lease_until LIMIT ?`).bind(status,now,...(status==='deleting'?[]:filter.values),limit)));
  const jobs=pages.flatMap(page=>page.results).filter(row=>row.lease_until<=now)
    .sort((a,b)=>Number(b.status==='deleting')-Number(a.status==='deleting')||a.created_at-b.created_at).slice(0,limit);
  let fetched=0;
  for (const candidate of jobs) {
    if (candidate.status!=='deleting' && fetched++>=fetchLimit) continue;
    const job = await env.DB.prepare(`UPDATE media SET lease_until=?,attempts=attempts+1,
      status=CASE WHEN status='deleting' THEN 'deleting' ELSE 'processing' END,updated_at=?
      WHERE message_id=? AND lease_until<=? AND status IN ('pending','processing','deleting')
      AND (status<>'deleting' OR ${deletionAllowed}) RETURNING *`)
      .bind(now+120_000,now,candidate.message_id,now).first<MediaRow>();
    if (!job) continue;
    try {
      if (job.status === 'deleting') {
        await env.MEDIA.delete(job.object_key);
        await env.DB.batch([
          env.DB.prepare(`UPDATE storage_state SET retention_version=retention_version+1 WHERE id=1
            AND EXISTS(SELECT 1 FROM media WHERE message_id=? AND cleanup_plan_id IS NOT NULL AND status='deleting')`).bind(job.message_id),
          env.DB.prepare("UPDATE media SET status='deleted',lease_until=0,reserved_bytes=0,content_type=NULL,byte_length=NULL,error_code=NULL,updated_at=? WHERE message_id=?")
            .bind(Date.now(),job.message_id),
        ]);
        continue;
      }
      const configuredMax = Number(env.MAX_MEDIA_BYTES ?? MAX_FILE_BYTES);
      const max = Math.min(storagePolicy(env).mediaBytes,
        Number.isFinite(configuredMax) && configuredMax > 0 ? Math.min(configuredMax,MAX_FILE_BYTES) : MAX_FILE_BYTES);
      if (!(await reserveMedia(env,job.message_id,max))) {
        // Make room before fetching content. The reservation is retried after confirmed deletion.
        await maintainStorage(env,max);
        await env.DB.prepare(`UPDATE media SET status='pending',attempts=attempts-1,lease_until=0,
          next_attempt_at=?,error_code='media_capacity_wait',updated_at=? WHERE message_id=? AND status='processing'`)
          .bind(now+300_000,now,job.message_id).run();
        continue;
      }
      if (!env.LINE_CHANNEL_ACCESS_TOKEN) throw new Error('line_not_configured');
      const response = await fetch(`https://api-data.line.me/v2/bot/message/${encodeURIComponent(job.message_id)}/content`, {
        headers:{Authorization:`Bearer ${env.LINE_CHANNEL_ACCESS_TOKEN}`}, signal:AbortSignal.timeout(15_000), redirect:'manual',
      });
      if (response.status === 404 || response.status === 410) {
        await response.body?.cancel();
        await env.MEDIA.delete(job.object_key);
        await env.DB.prepare("UPDATE media SET status='unavailable',reserved_bytes=0,error_code='line_content_unavailable',lease_until=0,updated_at=? WHERE message_id=? AND status='processing'")
          .bind(Date.now(),job.message_id).run();
        continue;
      }
      if (response.status !== 200) { await response.body?.cancel(); throw new Error(`line_http_${response.status}`); }
      if (Number(response.headers.get('content-length')) > max) {
        await response.body?.cancel();
        throw new AppError('body_too_large',413);
      }
      const data = await readLimited(response.body,max);
      const type = response.headers.get('content-type')?.split(';')[0] || 'application/octet-stream';
      await env.MEDIA.put(job.object_key,data,{httpMetadata:{contentType:type}});
      // If an unsend arrived during the download, never make the object readable.
      const update = await env.DB.prepare(`UPDATE media SET status='ready',content_type=?,byte_length=?,reserved_bytes=?,lease_until=0,error_code=NULL,updated_at=?
        WHERE message_id=? AND status='processing' AND NOT EXISTS(SELECT 1 FROM unsent_messages WHERE message_id=?)`)
        .bind(type,data.length,data.length,Date.now(),job.message_id,job.message_id).run();
      if (update.meta.changes === 0) {
        await env.MEDIA.delete(job.object_key);
        await env.DB.prepare("UPDATE media SET status='deleted',lease_until=0,reserved_bytes=0,byte_length=NULL,updated_at=? WHERE message_id=? AND status='deleting'")
          .bind(Date.now(),job.message_id).run();
      }
    } catch (error) {
      const tooLarge = error instanceof AppError && error.code === 'body_too_large';
      // Error bodies and tokens are never recorded. Deletion retries are unlimited.
      let status = job.status === 'deleting' ? 'deleting' : tooLarge ? 'too_large' : job.attempts >= 12 ? 'failed' : 'pending';
      let cleared=false;
      if (status==='too_large' || status==='failed') {
        try { await env.MEDIA.delete(job.object_key); cleared=true; }
        catch { status='deleting'; }
      }
      await env.DB.prepare(`UPDATE media SET status=?,lease_until=0,next_attempt_at=?,error_code=?,updated_at=?
        ,reserved_bytes=CASE WHEN ? THEN 0 ELSE reserved_bytes END
        WHERE message_id=? AND status=?`)
        .bind(status,Date.now()+backoff(job.attempts),tooLarge?'media_size_limit':'media_fetch_failed',Date.now(),cleared?1:0,job.message_id,job.status).run();
    }
  }
}

export async function getMedia(env: Env, messageId: string): Promise<{ row: MediaRow; object: R2ObjectBody }> {
  const row = await env.DB.prepare('SELECT * FROM media WHERE message_id=?').bind(messageId).first<MediaRow>();
  if (!row) throw new AppError('media_not_found',404);
  assertAllowed(env,row.conversation_id);
  if (row.status !== 'ready') throw new AppError(`media_${row.status}`,409);
  const object = await env.MEDIA.get(row.object_key);
  if (!object) throw new AppError('media_not_found',404);
  return {row,object};
}

export async function downloadMedia(env: Env, messageId: string,exporting=false): Promise<Response> {
  if(exporting) await holdCleanup(env,true);
  const {row,object} = await getMedia(env,messageId);
  return new Response(object.body, {headers:{
    'Content-Type':row.content_type ?? 'application/octet-stream',
    'Content-Length':String(object.size),
    'Content-Disposition':`attachment; filename="${messageId}"`,
    'Cache-Control':'no-store',
    'X-Content-Type-Options':'nosniff',
    'Content-Security-Policy':"default-src 'none'; sandbox",
  }});
}
