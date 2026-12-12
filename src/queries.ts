import type { Env } from './types';
import { assertAllowed, conversationFilter } from './security';
import { storageStatus } from './storage';
export async function listConversations(env: Env,after: string,limit: number) {
  const filter = conversationFilter(env,'id');
  const rows = await env.DB.prepare(`SELECT id,type,active,first_seen_at,last_seen_at FROM conversations
    WHERE id>? AND ${filter.sql} ORDER BY id LIMIT ?`).bind(after,...filter.values,limit+1).all();
  const items = rows.results.slice(0,limit);
  return {conversations:items,has_more:rows.results.length>limit,next_after_id:items.at(-1)?.id ?? after};
}

const columns = `e.seq,e.event_id,e.conversation_id,e.direction,e.event_type,e.message_id,e.sender_id,
  e.message_type,e.text,e.metadata,e.timestamp,e.received_at,e.unsent,m.status AS media_status,m.content_type,m.byte_length`;
function eventOutput(row: Record<string,unknown>,base: string): Record<string,unknown> {
  return {...row,metadata:JSON.parse(String(row.metadata)),unsent:!!row.unsent,
    media_url:row.media_status==='ready'?`${base}/media/${encodeURIComponent(String(row.message_id))}`:null};
}
export async function getUpdates(env: Env,base: string,after: number,limit: number,conversation?: string) {
  if (conversation) assertAllowed(env,conversation);
  const filter = conversationFilter(env,'e.conversation_id');
  const rows = await env.DB.prepare(`SELECT ${columns} FROM events e LEFT JOIN media m ON e.message_id=m.message_id
    WHERE e.seq>?${conversation?' AND e.conversation_id=?':''} AND ${filter.sql} ORDER BY e.seq LIMIT ?`)
    .bind(after,...(conversation?[conversation]:[]),...filter.values,limit+1).all();
  const items = rows.results.slice(0,limit);
  const storage=await storageStatus(env);
  return {events:items.map(row=>eventOutput(row,base)),next_cursor:items.at(-1)?.seq ?? after,has_more:rows.results.length>limit,
    history_pruned:after<storage.pruned_seq,retention_floor_timestamp:storage.event_floor,
    cursor_rule:'Persist next_cursor only after processing the entire page successfully. Reuse the same conversation filter.'};
}
export async function history(env: Env,base: string,conversation: string,before: number,limit: number,query?: string) {
  assertAllowed(env,conversation);
  const pattern = query?.replace(/[\\%_]/g,'\\$&');
  const rows = await env.DB.prepare(`SELECT ${columns} FROM events e LEFT JOIN media m ON e.message_id=m.message_id
    WHERE e.conversation_id=? AND e.seq<?${query?" AND e.text LIKE ? ESCAPE '\\'":''}
    ORDER BY e.seq DESC LIMIT ?`).bind(conversation,before,...(query?[`%${pattern}%`]:[]),limit+1).all();
  const items = rows.results.slice(0,limit);
  return {events:items.map(row=>eventOutput(row,base)),next_before_seq:items.at(-1)?.seq ?? null,has_more:rows.results.length>limit};
}
