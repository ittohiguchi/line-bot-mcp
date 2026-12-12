import type { Env } from './types';
import { conversationFilter } from './security';
import { storagePolicy } from './storage';

export const emergencyNotice='容量上限に達する場合は、猶予期間・エクスポート中でも古いデータを整理します。';
export async function storageNotices(env: Env): Promise<Record<string,unknown>[]> {
  const now=Date.now();
  const filter=conversationFilter(env,'s.conversation_id');
  const [state,plans]=await env.DB.batch<Record<string,unknown>>([
    env.DB.prepare('SELECT media_bytes,export_hold_until FROM storage_state WHERE id=1'),
    env.DB.prepare(`WITH recent AS (SELECT * FROM cleanup_plans WHERE status='pending'
        UNION ALL SELECT * FROM cleanup_plans WHERE id IN (SELECT id FROM cleanup_plans
          WHERE status='completed' AND completed_at>? ORDER BY completed_at DESC LIMIT 2))
      SELECT p.*,SUM(s.count) AS count,SUM(s.count-s.processed_count) AS remaining_count,
        MIN(s.first_timestamp) AS first_timestamp,MAX(s.last_timestamp) AS last_timestamp,SUM(s.bytes) AS bytes,
        COUNT(*) AS conversation_count,MIN(s.conversation_id) AS conversation_id
      FROM recent p JOIN cleanup_scopes s ON s.plan_id=p.id WHERE ${filter.sql}
      GROUP BY p.id ORDER BY p.created_at DESC LIMIT 4`).bind(now-7*86_400_000,...filter.values),
  ]);
  const policy=storagePolicy(env);
  const notices:Record<string,unknown>[]=[];
  for (const [resource,used,limit] of [
    ['history',state.meta.size_after,policy.databaseBytes],
    ['media',Number(state.results[0].media_bytes),policy.mediaBytes],
  ] as const) {
    if(used<limit*0.8||plans.results.some(p=>p.resource===resource&&p.status==='pending')) continue;
    const full=used>=limit;
    notices.push({id:`storage-${resource}`,version:full?'limit':'warning',severity:full?'critical':'warning',
      resource,used_bytes:used,limit_bytes:limit,usage_percent:Math.round(used/limit*100),
      message:full?'保存容量が上限に達しています。古いデータから整理を進めます。':'保存容量が上限の80%に達しました。90%から削除対象と猶予期限を案内します。',
      emergency_policy:emergencyNotice});
  }
  for (const p of plans.results) {
    const completed=p.status==='completed';
    const atLimit=p.resource==='history'?state.meta.size_after>=policy.databaseBytes:Number(state.results[0].media_bytes)>=policy.mediaBytes;
    const urgent=!!p.urgent||(!completed&&atLimit);
    const due=Number(p.delete_after)<=now+86_400_000;
    const label=p.resource==='history'?'履歴と添付ファイル':'添付ファイル';
    notices.push({id:p.id,version:`${p.status}:${urgent?'urgent':due?'due':'scheduled'}`,
      severity:urgent?'critical':completed?'info':'warning',resource:p.resource,reason:p.reason,status:p.status,
      created_at:p.created_at,delete_after:p.delete_after,export_hold_until:Number(state.results[0].export_hold_until)||null,
      message:completed?`${label}の整理が完了しました。`:urgent?`容量確保のため${label}を整理しています。`:
        `${label}を${new Date(Number(p.delete_after)).toISOString()}以降に古い順から整理します。必要な範囲を保存できます。`,
      emergency_policy:emergencyNotice,
      scope:{count:p.count,remaining_count:p.remaining_count,from:new Date(Number(p.first_timestamp)).toISOString(),
        to:new Date(Number(p.last_timestamp)+1).toISOString(),media_bytes:p.resource==='media'?p.bytes:undefined,
        conversation_count:p.conversation_count,...(p.conversation_count===1?{conversation_id:p.conversation_id}:{})},
      export:{tool:'line_export_data',arguments:{cleanup_plan_id:p.id}},
    });
  }
  return notices;
}
