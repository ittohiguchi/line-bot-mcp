import type { Env, OutboxRow } from './types';
import { AppError, assertAllowed, backoff, conversationFilter, policy, sha256 } from './security';
import { checkStorageAdmission } from './storage';

export function sendStatus(row: OutboxRow) {
  return {send_id:row.id,conversation_id:row.conversation_id,status:row.status,
    attempts:row.attempts,error:row.error_code,created_at:row.created_at,updated_at:row.updated_at,
    next_attempt_at:row.next_attempt_at || null,
    ...(row.status==='accepted'?{note:'LINE accepted the request; delivery/read receipt is not guaranteed.'}:{})};
}
export async function getSend(env: Env, id: string): Promise<OutboxRow> {
  const row = await env.DB.prepare('SELECT * FROM outbox WHERE id=?').bind(id).first<OutboxRow>();
  if (!row) throw new AppError('send_not_found',404);
  assertAllowed(env,row.conversation_id);
  return row;
}

export async function pushMessage(env: Env, conversation: string, text: string, key: string) {
  assertAllowed(env,conversation);
  const sendPolicy = policy(env);
  const id = await sha256(key);
  const hash = await sha256(JSON.stringify({conversation,text}));
  const existing = await env.DB.prepare('SELECT * FROM outbox WHERE id=?').bind(id).first<OutboxRow>();
  if (existing && existing.payload_hash !== hash) throw new AppError('idempotency_key_conflict',409);
  if (existing && ['accepted','failed','uncertain'].includes(existing.status)) return sendStatus(existing);
  if (!existing) await checkStorageAdmission(env);
  if (sendPolicy === 'disabled') throw new AppError('sending_disabled',403);
  if (!env.LINE_CHANNEL_ACCESS_TOKEN) throw new AppError('line_not_configured',503);
  const known = await env.DB.prepare('SELECT active FROM conversations WHERE id=?').bind(conversation).first<{active:number}>();
  if (!known?.active) throw new AppError('conversation_not_active',409);
  const now = Date.now();
  await env.DB.prepare(`INSERT INTO outbox (id,conversation_id,text,payload_hash,retry_key,status,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING`)
    .bind(id,conversation,text,hash,crypto.randomUUID(),sendPolicy==='approval'?'awaiting_approval':'pending',now,now).run();
  // Check again after insertion: concurrent calls can race with differing payloads.
  const saved = await getSend(env,id);
  if (saved.payload_hash !== hash) throw new AppError('idempotency_key_conflict',409);
  await processSend(env,id);
  return sendStatus(await getSend(env,id));
}

export async function approveSend(env: Env,id: string) {
  await getSend(env,id);
  if (policy(env)==='disabled') throw new AppError('sending_disabled',403);
  await env.DB.prepare(`UPDATE outbox SET approved_at=?,status='pending',updated_at=?
    WHERE id=? AND status IN ('awaiting_approval','pending')`).bind(Date.now(),Date.now(),id).run();
  await processSend(env,id);
  return sendStatus(await getSend(env,id));
}

export async function processSend(env: Env,id: string): Promise<void> {
  const sendPolicy = policy(env);
  if (sendPolicy==='disabled' || !env.LINE_CHANNEL_ACCESS_TOKEN) return;
  let row = await getSend(env,id);
  if (!['pending','processing'].includes(row.status)) return;
  if (sendPolicy==='approval' && row.approved_at===null) {
    // Do not reset an in-flight sender's lease.
    await env.DB.prepare("UPDATE outbox SET status='awaiting_approval',updated_at=? WHERE id=? AND lease_until<=? AND status='pending'")
      .bind(Date.now(),id,Date.now()).run();
    return;
  }
  const now = Date.now();
  if (row.lease_until > now || row.next_attempt_at > now) return;
  // LINE retains retry keys for 24h. Stop BEFORE expiry if the result is ambiguous.
  if (row.first_attempt_at !== null && now - row.first_attempt_at >= 23*60*60*1000) {
    await env.DB.prepare("UPDATE outbox SET status='uncertain',error_code='retry_window_expired',updated_at=? WHERE id=? AND status IN ('pending','processing') AND lease_until<=?")
      .bind(now,id,now).run();
    return;
  }
  const known = await env.DB.prepare('SELECT active FROM conversations WHERE id=?').bind(row.conversation_id).first<{active:number}>();
  if (!known?.active) {
    await env.DB.prepare("UPDATE outbox SET status='failed',error_code='conversation_not_active',updated_at=? WHERE id=? AND lease_until<=?")
      .bind(now,id,now).run();
    return;
  }
  const claimed = await env.DB.prepare(`UPDATE outbox SET status='processing',lease_until=?,attempts=attempts+1,
    first_attempt_at=COALESCE(first_attempt_at,?),updated_at=?
    WHERE id=? AND status IN ('pending','processing') AND lease_until<=? AND next_attempt_at<=?
    AND (?='auto' OR approved_at IS NOT NULL) RETURNING *`)
    .bind(now+60_000,now,now,id,now,now,sendPolicy).first<OutboxRow>();
  if (!claimed) return;
  row = claimed;
  try {
    const response = await fetch('https://api.line.me/v2/bot/message/push',{
      method:'POST',headers:{'Content-Type':'application/json',Authorization:`Bearer ${env.LINE_CHANNEL_ACCESS_TOKEN}`,'X-Line-Retry-Key':row.retry_key},
      body:JSON.stringify({to:row.conversation_id,messages:[{type:'text',text:row.text}]}),
      signal:AbortSignal.timeout(15_000),redirect:'manual',
    });
    const acceptedId = response.headers.get('x-line-accepted-request-id');
    if (response.ok || (response.status===409 && acceptedId)) {
      await response.body?.cancel();
      const requestId = acceptedId ?? response.headers.get('x-line-request-id');
      const acceptedAt = Date.now();
      await env.DB.batch([
        env.DB.prepare("UPDATE outbox SET status='accepted',lease_until=0,next_attempt_at=0,request_id=?,error_code=NULL,updated_at=? WHERE id=?")
          .bind(requestId,acceptedAt,id),
        env.DB.prepare(`INSERT INTO events (event_id,conversation_id,direction,event_type,sender_id,message_type,text,timestamp,received_at)
          VALUES (?,?,'out','message','bot','text',?,?,?) ON CONFLICT(event_id) DO NOTHING`)
          .bind(`outbox:${row.retry_key}`,row.conversation_id,row.text,acceptedAt,acceptedAt),
      ]);
      return;
    }
    await response.body?.cancel();
    const retriable = response.status===429 || response.status>=500;
    await env.DB.prepare("UPDATE outbox SET status=?,lease_until=0,next_attempt_at=?,error_code=?,updated_at=? WHERE id=? AND status='processing'")
      .bind(retriable?'pending':'failed',retriable?Date.now()+backoff(row.attempts):0,`line_http_${response.status}`,Date.now(),id).run();
  } catch {
    // A timeout can mean LINE already accepted. Always reuse the persisted key.
    await env.DB.prepare("UPDATE outbox SET status='pending',lease_until=0,next_attempt_at=?,error_code='line_network_or_storage_error',updated_at=? WHERE id=? AND status='processing'")
      .bind(Date.now()+backoff(row.attempts),Date.now(),id).run();
  }
}

export async function processOutbox(env: Env,limit=5): Promise<void> {
  if (policy(env)==='disabled') return;
  const now = Date.now();
  const filter = conversationFilter(env,'conversation_id');
  const pages=await env.DB.batch<OutboxRow>(['pending','processing'].map(status=>env.DB.prepare(`
    SELECT * FROM outbox WHERE status=? AND next_attempt_at<=? AND ${filter.sql}
    ORDER BY next_attempt_at,lease_until LIMIT ?`).bind(status,now,...filter.values,limit)));
  const rows=pages.flatMap(page=>page.results).filter(row=>row.lease_until<=now).sort((a,b)=>a.created_at-b.created_at).slice(0,limit);
  for (const row of rows) await processSend(env,row.id);
}
