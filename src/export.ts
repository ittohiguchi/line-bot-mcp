import { z } from 'zod';
import type { Env } from './types';
import { AppError,assertAllowed,conversationFilter } from './security';
import { storageStatus } from './storage';

const cursor=z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
export const exportSchema=z.object({
  after_cursor:cursor.default(0),
  through_cursor:cursor.optional(),
  retention_version:cursor.optional(),
  conversation_id:z.string().regex(/^[UCR][a-fA-F0-9]{32}$/).optional(),
  limit:z.number().int().min(1).max(100).default(100),
}).refine(args=>args.through_cursor===undefined||args.retention_version!==undefined,{message:'A continuation needs retention_version.'});
export type ExportArgs=z.infer<typeof exportSchema>;
const PAGE_BYTES=256*1024;

export async function exportPage(env: Env,base: string,args: ExportArgs) {
  if (args.conversation_id) assertAllowed(env,args.conversation_id);
  const before=await storageStatus(env);
  const floor=args.retention_version??before.retention_version;
  if (floor!==before.retention_version) throw new AppError('export_history_changed_restart',409);
  const through=args.through_cursor??Number(await env.DB.prepare('SELECT COALESCE(MAX(seq),0) AS seq FROM events').first('seq'));
  if (args.after_cursor>through) throw new AppError('invalid_export_cursor',400);
  const filter=conversationFilter(env,'e.conversation_id');
  // Inspect at most 100 candidate rows; select a byte-bounded page inside D1.
  // A single large event is returned whole so every supported message can be exported.
  const rows=await env.DB.prepare(`WITH candidates AS (
      SELECT e.seq,LENGTH(CAST(COALESCE(e.text,'') AS BLOB))+LENGTH(CAST(e.metadata AS BLOB))+2048 AS bytes
      FROM events e WHERE e.seq>? AND e.seq<=?
      ${args.conversation_id?'AND e.conversation_id=?':''} AND ${filter.sql} ORDER BY e.seq LIMIT ?
    ), sizes AS (
      SELECT seq,SUM(bytes) OVER (ORDER BY seq) AS total,ROW_NUMBER() OVER (ORDER BY seq) AS position FROM candidates
    ) SELECT e.seq,e.event_id,e.conversation_id,c.type AS conversation_type,e.direction,e.event_type,
      e.message_id,e.sender_id,e.message_type,e.text,e.metadata,e.timestamp,e.received_at,e.unsent,
      m.status AS media_status,m.content_type,m.byte_length
    FROM sizes s JOIN events e ON e.seq=s.seq JOIN conversations c ON c.id=e.conversation_id
    LEFT JOIN media m ON e.message_id=m.message_id WHERE s.total<=? OR s.position=1 ORDER BY e.seq`)
    .bind(args.after_cursor,through,...(args.conversation_id?[args.conversation_id]:[]),...filter.values,args.limit,PAGE_BYTES).all<Record<string,unknown>>();
  const next=Number(rows.results.at(-1)?.seq??args.after_cursor);
  const tail=await env.DB.batch<{more:number;retention_version:number}>([
    env.DB.prepare(`SELECT EXISTS(SELECT 1 FROM events e WHERE e.seq>? AND e.seq<=?
      ${args.conversation_id?'AND e.conversation_id=?':''} AND ${filter.sql}) AS more`)
      .bind(next,through,...(args.conversation_id?[args.conversation_id]:[]),...filter.values),
    env.DB.prepare('SELECT retention_version FROM storage_state WHERE id=1'),
  ]);
  if (tail[1].results[0].retention_version!==floor) throw new AppError('export_history_changed_restart',409);
  const more=!!tail[0].results[0].more;
  const records=rows.results.map(row=>({...row,metadata:JSON.parse(String(row.metadata)),unsent:!!row.unsent,
    media_url:row.media_status==='ready'?`${base}/media/${encodeURIComponent(String(row.message_id))}`:null}));
  const parameters=new URLSearchParams({after_cursor:String(args.after_cursor),through_cursor:String(through),retention_version:String(floor),limit:String(args.limit)});
  if (args.conversation_id) parameters.set('conversation_id',args.conversation_id);
  const downloadUrl=`${base}/export?${parameters}`;
  parameters.set('after_cursor',String(next));
  return {
    metadata:{format:'line-bot-mcp-jsonl-v1',count:records.length,next_cursor:next,through_cursor:through,
      retention_version:floor,has_more:more,download_url:downloadUrl,next_download_url:more?`${base}/export?${parameters}`:null,
      authentication:'Use the same MCP authentication header.',
      attachment_rule:'Save available media_url objects with the same authentication. Record unavailable attachments in the local manifest.'},
    ndjson:records.map(row=>JSON.stringify(row)).join('\n')+(records.length?'\n':''),
  };
}

export async function downloadExport(request: Request,env: Env): Promise<Response> {
  const url=new URL(request.url);
  const raw=Object.fromEntries(url.searchParams);
  const parsed=exportSchema.safeParse({...raw,...Object.fromEntries(
    ['after_cursor','through_cursor','retention_version','limit'].filter(key=>raw[key]!==undefined).map(key=>[key,Number(raw[key])]))});
  if (!parsed.success) throw new AppError('invalid_export_cursor',400);
  const page=await exportPage(env,url.origin,parsed.data);
  return new Response(page.ndjson,{headers:{
    'Content-Type':'application/x-ndjson; charset=utf-8',
    'Content-Disposition':'attachment; filename="line-history.jsonl"',
    'Cache-Control':'no-store','X-Content-Type-Options':'nosniff',
    'X-Export-Next-Cursor':String(page.metadata.next_cursor),
    'X-Export-Through-Cursor':String(page.metadata.through_cursor),
    'X-Export-Retention-Version':String(page.metadata.retention_version),
    'X-Export-Has-More':String(page.metadata.has_more),
    'X-Export-Count':String(page.metadata.count),
  }});
}
