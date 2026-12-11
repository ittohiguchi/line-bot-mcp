import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import config from '../cloudflare.config.ts';
import { requireDeploymentSettings } from '../project.config.ts';

export { config };
export const root=fileURLToPath(new URL('../',import.meta.url));
export const cf=fileURLToPath(new URL('../node_modules/cf/bin/cf',import.meta.url));

export function runCf(args,{capture=false,input}={}) {
  const offline=args.includes('--local')||args.includes('--dry-run')||['build','dev','auth','schema','cli','docs'].includes(args[0]);
  if (!offline&&!config.accountId) throw new Error('Set accountId in project.local.json before remote Cloudflare commands.');
  const result=spawnSync(process.execPath,[cf,...args],{
    cwd:root,encoding:'utf8',input,
    // Never echo a request or a CLI error that could contain secret input.
    stdio:capture||input!==undefined?'pipe':'inherit',
    env:{...process.env,...(config.accountId?{CLOUDFLARE_ACCOUNT_ID:config.accountId}:{})},
  });
  if (result.error) throw new Error('Could not start the project-local cf CLI.');
  if (result.status!==0) {
    const detail=input===undefined&&capture?` ${result.stderr?.trim()??''}`:'';
    throw new Error(`cf ${args.slice(0,3).join(' ')} failed (exit ${result.status}).${detail}`);
  }
  return result;
}

export function cfJson(args) {
  return JSON.parse(runCf(args,{capture:true}).stdout);
}

export function migrationArgs(target,{dryRun=false}={}) {
  if (!['local','remote'].includes(target)) throw new Error('Choose --local or --remote explicitly.');
  if (target==='remote') requireDeploymentSettings();
  const database=config.worker.env.DB.id;
  if (!database) throw new Error('Set the D1 database ID in project.local.json first.');
  // cf defaults to remote; only this explicit target can omit --local.
  return ['d1','migrations','apply',database,'--dir','migrations',
    ...(target==='local'?['--local']:[]),...(dryRun?['--dry-run']:[])];
}
