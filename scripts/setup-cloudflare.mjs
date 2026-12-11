import { cfJson,config,migrationArgs,runCf } from './cf.mjs';
import { requireDeploymentSettings } from '../project.config.ts';

try {
  requireDeploymentSettings();
  const {DB,MEDIA}=config.worker.env;
  if (!DB.id||!DB.name||!MEDIA.name) throw new Error('Set D1 and R2 in project.local.json first. See .agents/skills/setup-line-bot/references/setup.md for resource creation.');
  const database=cfJson(['d1','get',DB.id]);
  if (database.uuid!==DB.id||database.name!==DB.name) throw new Error('The configured D1 ID and name do not match. No migration was applied.');
  const bucket=cfJson(['r2','buckets','get',MEDIA.name]);
  if (bucket.name!==MEDIA.name) throw new Error('The configured R2 bucket does not match.');
  // Existing production resources must resolve; never replace a missing database.
  runCf(migrationArgs('remote'));
  console.log('D1・R2の確認とリモートDBのマイグレーションが完了しました。Workerの新規・更新に応じた公開手順へ進んでください。');
} catch(error) { console.error(error.message);process.exitCode=1; }
