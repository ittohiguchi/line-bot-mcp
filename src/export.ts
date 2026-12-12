import { z } from 'zod';
import type { Env } from './types';
import { AppError,assertAllowed,conversationFilter } from './security';
import { holdCleanup,storageStatus } from './storage';
import { emergencyNotice } from './notices';

const cursor=z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const instant=z.iso.datetime({offset:true}).refine(value=>Date.parse(value)>=0);
export const exportSchema=z.object({
  after_cursor:cursor.default(0),
  through_cursor:cursor.optional(),
  retention_version:cursor.optional(),
  conversation_id:z.string().regex(/^[UCR][a-fA-F0-9]{32}$/).optional(),
  from:instant.optional(),
  to:instant.optional(),
  cleanup_plan_id:z.uuid().optional(),
  limit:z.number().int().min(1).max(100).default(100),
}).refine(args=>args.through_cursor===undefined||args.retention_version!==undefined,{message:'A continuation needs retention_version.'})
  .refine(args=>!args.from||!args.to||Date.parse(args.from)<Date.parse(args.to),{message:'from must precede to.'});
export type ExportArgs=z.infer<typeof exportSchema>;
const PAGE_BYTES=256*1024;

export async function exportPage(env: Env,base: string,args: ExportArgs) {
  if (args.conversation_id) assertAllowed(env,args.conversation_id);
  const plan=args.cleanup_plan_id
    ?await env.DB.prepare('SELECT resource FROM cleanup_plans WHERE id=?').bind(args.cleanup_plan_id).first<{resource:string}>():null;
  if(args.cleanup_plan_id&&!plan) throw new AppError('export_plan_not_found',404);
  await holdCleanup(env);
  const before=await storageStatus(env);
  const version=args.retention_version??before.retention_version;
  if (version!==before.retention_version) throw new AppError('export_history_changed_restart',409);
  const planned=!!plan;
  const mediaPlan=plan?.resource==='media';
  const position=planned?'i.seq':'e.seq';
  const conversation=planned?'i.conversation_id':'e.conversation_id';
  const timestamp=planned?'i.timestamp':'e.timestamp';
  const source=mediaPlan?`cleanup_items i LEFT JOIN media m ON m.message_id=i.message_id
      LEFT JOIN events e ON e.seq=(SELECT seq FROM events WHERE message_id=i.message_id ORDER BY seq LIMIT 1)`
    :planned?'cleanup_items i LEFT JOIN events e ON e.seq=i.event_seq LEFT JOIN media m ON m.message_id=e.message_id'
    :'events e LEFT JOIN media m ON m.message_id=e.message_id';
  const filter=conversationFilter(env,conversation);
  const clauses=[filter.sql];const values:unknown[]=[...filter.values];
  if(planned) {clauses.push('i.plan_id=?');values.push(args.cleanup_plan_id);}
  if(args.conversation_id) {clauses.push(`${conversation}=?`);values.push(args.conversation_id);}
  if(args.from) {clauses.push(`${timestamp}>=?`);values.push(Date.parse(args.from));}
  if(args.to) {clauses.push(`${timestamp}<?`);values.push(Date.parse(args.to));}
  const condition=clauses.join(' AND ');
  const through=args.through_cursor??Number(await env.DB.prepare(`SELECT COALESCE(MAX(${position}),0) AS seq
    FROM ${source} WHERE ${condition}`).bind(...values).first('seq'));
  if (args.after_cursor>through) throw new AppError('invalid_export_cursor',400);
  const projection=`${position} AS export_cursor,e.seq,e.event_id,${conversation} AS conversation_id,c.type AS conversation_type,
    e.direction,e.event_type,${mediaPlan?'i.message_id':'e.message_id'} AS message_id,e.sender_id,e.message_type,
    e.text,COALESCE(e.metadata,'{}') AS metadata,${timestamp} AS timestamp,e.received_at,COALESCE(e.unsent,0) AS unsent,
    m.status AS media_status,m.content_type,${mediaPlan?'COALESCE(m.byte_length,i.byte_length)':'m.byte_length'} AS byte_length,
    ${planned&&!mediaPlan?'e.seq IS NULL':'0'} AS unavailable`;
  // D1 bounds both candidate count and response bytes; a single large event stays intact.
  const rows=await env.DB.prepare(`WITH candidates AS (
      SELECT ${projection} FROM ${source} JOIN conversations c ON c.id=${conversation}
      WHERE ${condition} AND ${position}>? AND ${position}<=? ORDER BY ${position} LIMIT ?
    ), sized AS (SELECT *,SUM(LENGTH(CAST(COALESCE(text,'') AS BLOB))+LENGTH(CAST(metadata AS BLOB))+2048)
      OVER(ORDER BY export_cursor) AS bytes,ROW_NUMBER() OVER(ORDER BY export_cursor) AS position FROM candidates)
    SELECT * FROM sized WHERE bytes<=? OR position=1 ORDER BY export_cursor`)
    .bind(...values,args.after_cursor,through,args.limit,PAGE_BYTES).all<Record<string,unknown>>();
  const next=Number(rows.results.at(-1)?.export_cursor??args.after_cursor);
  const tail=await env.DB.batch<{more:number;retention_version:number;plan_exists:number}>([
    env.DB.prepare(`SELECT EXISTS(SELECT 1 FROM ${source} WHERE ${condition} AND ${position}>? AND ${position}<=?) AS more`)
      .bind(...values,next,through),
    env.DB.prepare(`SELECT retention_version,${planned?'EXISTS(SELECT 1 FROM cleanup_plans WHERE id=?)':'1'} AS plan_exists
      FROM storage_state WHERE id=1`).bind(...(planned?[args.cleanup_plan_id]:[])),
  ]);
  if (tail[1].results[0].retention_version!==version||!tail[1].results[0].plan_exists) throw new AppError('export_history_changed_restart',409);
  const more=!!tail[0].results[0].more;
  const records=rows.results.map(({bytes:_bytes,position:_position,...row})=>({...row,
    metadata:JSON.parse(String(row.metadata)),unsent:!!row.unsent,unavailable:!!row.unavailable,
    media_required:mediaPlan||row.media_status==='ready',
    media_url:row.media_status==='ready'?`${base}/media/${encodeURIComponent(String(row.message_id))}`:null}));
  const selection={...(args.conversation_id?{conversation_id:args.conversation_id}:{}),...(args.from?{from:args.from}:{}),
    ...(args.to?{to:args.to}:{}),...(args.cleanup_plan_id?{cleanup_plan_id:args.cleanup_plan_id}:{})};
  const parameters=new URLSearchParams({...selection,after_cursor:String(args.after_cursor),through_cursor:String(through),retention_version:String(version),limit:String(args.limit)});
  const downloadUrl=`${base}/export?${parameters}`;
  parameters.set('after_cursor',String(next));
  return {
    metadata:{format:'line-bot-mcp-jsonl-v1',count:records.length,next_cursor:next,through_cursor:through,
      retention_version:version,selection,has_more:more,download_url:downloadUrl,next_download_url:more?`${base}/export?${parameters}`:null,
      protection_expires_at:before.export_hold_until,emergency_policy:emergencyNotice,
      authentication:'Use the same MCP authentication header.',media_headers:{'X-Line-Export':'1'},
      attachment_rule:'Save available media_url objects with the same authentication and media_headers. Record unavailable events and attachments in the local manifest.'},
    ndjson:records.map(row=>JSON.stringify(row)).join('\n')+(records.length?'\n':''),
  };
}

export async function downloadExport(request: Request,env: Env): Promise<Response> {
  const url=new URL(request.url);
  const raw=Object.fromEntries(url.searchParams);
  const parsed=exportSchema.safeParse({...raw,...Object.fromEntries(
    ['after_cursor','through_cursor','retention_version','limit'].filter(key=>raw[key]!==undefined).map(key=>[key,Number(raw[key])]))});
  if (!parsed.success) throw new AppError('invalid_export_selection',400);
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
