import { migrationArgs,runCf } from './cf.mjs';

try {
  const args=process.argv.slice(2);
  const targets=args.filter(arg=>arg==='--local'||arg==='--remote');
  if (targets.length!==1||args.some(arg=>!['--local','--remote','--dry-run'].includes(arg))) {
    throw new Error('Usage: node scripts/migrate-db.mjs <--local|--remote> [--dry-run]');
  }
  runCf(migrationArgs(targets[0].slice(2),{dryRun:args.includes('--dry-run')}));
} catch(error) { console.error(error.message);process.exitCode=1; }
