import { z } from 'zod';
import type { Env } from './types';
import { AppError, isAllowed, json, readLimited, verifySignature } from './security';
import { storageStatus,maintainStorage } from './storage';

const id = z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/);
const eventSchema = z.object({
  webhookEventId: id,
  type: z.string().min(1).max(64),
  timestamp: z.number().int().nonnegative(),
  mode: z.string().optional(),
  source: z.object({ type: z.enum(['group','room','user']), userId: id.optional(), groupId: id.optional(), roomId: id.optional() }).optional(),
  message: z.object({ id, type: z.string(), text: z.string().optional(), contentProvider: z.object({type: z.string()}).passthrough().optional() }).passthrough().optional(),
  unsend: z.object({messageId: id}).optional(),
});
const webhookSchema = z.object({events: z.array(eventSchema).max(1000)});
const mediaTypes = new Set(['image','video','audio','file']);

export async function receiveWebhook(request: Request, env: Env): Promise<Response> {
  if (!env.LINE_CHANNEL_SECRET) throw new AppError('line_not_configured', 503);
  const bytes = await readLimited(request.body, 2 * 1024 * 1024);
  if (!(await verifySignature(bytes, request.headers.get('x-line-signature'), env.LINE_CHANNEL_SECRET))) {
    throw new AppError('invalid_signature', 401);
  }
  let body: z.infer<typeof webhookSchema>;
  try { body = webhookSchema.parse(JSON.parse(new TextDecoder().decode(bytes))); }
  catch { throw new AppError('invalid_webhook', 400); }
  if (!body.events.length) return json({ok:true});
  let storage=await storageStatus(env);
  if(storage.database_bytes>=storage.policy.databaseBytes) {
    await maintainStorage(env);
    storage=await storageStatus(env);
  }
  let capacityBlocked=false;

  // Acknowledge only AFTER each event and its durable media job have committed.
  // Partial completion is safe: LINE redelivery is deduplicated by webhookEventId.
  for (const event of body.events) {
    if (event.timestamp<=storage.event_floor && event.type!=='unsend') continue;
    const source = event.source;
    if (!source) continue; // E.g. account-level events with no chat source.
    const conversation = source.type === 'group' ? source.groupId : source.type === 'room' ? source.roomId : source.userId;
    if (!conversation) throw new AppError('missing_conversation', 400);
    if (!isAllowed(env, conversation)) continue;
    if (event.type!=='unsend' && storage.database_bytes>=storage.policy.databaseBytes) {
      capacityBlocked=true;
      continue;
    }
    const now = Date.now();
    const message = event.message;
    const messageId = message?.id ?? event.unsend?.messageId ?? null;
    const active = !['leave','unfollow'].includes(event.type) && event.mode !== 'standby';
    const metadata: Record<string, unknown> = {};
    // Store useful content, never raw webhook payloads/reply tokens.
    if (message) {
      for (const field of ['stickerId','packageId','stickerResourceType','duration','fileName','fileSize','title','address','latitude','longitude','emojis','mention','contentProvider']) {
        if (message[field] !== undefined) metadata[field] = message[field];
      }
    }
    const statements: D1PreparedStatement[] = [
      env.DB.prepare(`INSERT INTO conversations (id,type,active,first_seen_at,last_seen_at,state_at) VALUES (?,?,?,?,?,?)
        ON CONFLICT(id) DO UPDATE SET
        last_seen_at=MAX(last_seen_at,excluded.last_seen_at),
        active=CASE WHEN excluded.state_at > state_at THEN excluded.active ELSE active END,
        state_at=MAX(state_at,excluded.state_at)`)
        .bind(conversation,source.type,active ? 1 : 0,now,event.timestamp,event.timestamp),
      env.DB.prepare(`INSERT INTO events (event_id,conversation_id,event_type,message_id,sender_id,message_type,text,metadata,timestamp,received_at,unsent)
        VALUES (?,?,?,?,?,?,
          CASE WHEN EXISTS(SELECT 1 FROM unsent_messages WHERE message_id=?) THEN NULL ELSE ? END,
          CASE WHEN EXISTS(SELECT 1 FROM unsent_messages WHERE message_id=?) THEN '{}' ELSE ? END,
          ?,?,EXISTS(SELECT 1 FROM unsent_messages WHERE message_id=?))
        ON CONFLICT(event_id) DO NOTHING`)
        .bind(event.webhookEventId,conversation,event.type,messageId,source.userId ?? null,message?.type ?? null,
          messageId,message?.text ?? null,messageId,JSON.stringify(metadata),event.timestamp,now,messageId),
    ];
    if (message && mediaTypes.has(message.type)) {
      const external = message.contentProvider?.type === 'external';
      statements.push(env.DB.prepare(`INSERT INTO media (message_id,conversation_id,object_key,status,created_at,updated_at)
        SELECT ?,?,?,?,?,? WHERE NOT EXISTS (SELECT 1 FROM unsent_messages WHERE message_id=?)
        AND EXISTS (SELECT 1 FROM events WHERE event_id=?)
        ON CONFLICT(message_id) DO NOTHING`)
        .bind(message.id,conversation,`line/${conversation}/${message.id}`,external ? 'external' : 'pending',now,now,message.id,event.webhookEventId));
    }
    if (event.type === 'unsend' && event.unsend) {
      const target = event.unsend.messageId;
      statements.push(
        env.DB.prepare('INSERT INTO unsent_messages (message_id,conversation_id,unsent_at) VALUES (?,?,?) ON CONFLICT DO NOTHING').bind(target,conversation,event.timestamp),
        env.DB.prepare("UPDATE events SET text=NULL,metadata='{}',unsent=1 WHERE message_id=? AND conversation_id=?").bind(target,conversation),
        env.DB.prepare("UPDATE media SET status='deleting',cleanup_plan_id=NULL,next_attempt_at=0,updated_at=? WHERE message_id=? AND conversation_id=?").bind(now,target,conversation),
      );
    }
    const written=await env.DB.batch(statements);
    storage.database_bytes=written.at(-1)!.meta.size_after;
  }
  if (capacityBlocked) throw new AppError('storage_capacity_retry_later',503);
  return json({ok: true});
}
