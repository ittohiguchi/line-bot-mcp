const ruleId='line-bot-mcp-media-retention';
// R2 returns the built-in multipart rule with conditions:{}; PUT expects a prefix.
const normalizedRules=rules=>rules.map(rule=>({...rule,conditions:{prefix:'',...rule.conditions}}));
export function retentionRules(current,days) {
  if (!Array.isArray(current.rules)) throw new Error('R2 lifecycle response must contain rules.');
  const age=Number(days)*86400;
  if (!Number.isSafeInteger(age)||age<0) throw new Error('Invalid media retention period.');
  const rules=normalizedRules(current.rules).filter(rule=>rule.id!==ruleId);
  if (age>0) rules.push({id:ruleId,enabled:true,conditions:{prefix:'line/'},
    deleteObjectsTransition:{condition:{type:'Age',maxAge:age}}});
  return {rules};
}

export function configureLifecycle(cfJson,runCf,bucket,days) {
  const current=cfJson(['r2','buckets','lifecycle','get',bucket]);
  const next=retentionRules(current,days);
  if (JSON.stringify(normalizedRules(current.rules))!==JSON.stringify(next.rules)) {
    runCf(['r2','buckets','lifecycle','replace',bucket,'--body',JSON.stringify(next),'--force'],{capture:true});
  }
}
