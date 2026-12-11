import { runCf } from './cf.mjs';
import { requireDeploymentSettings } from '../project.config.ts';
try {
  requireDeploymentSettings();
  runCf(['deploy',...process.argv.slice(2),'--no-provision']);
} catch(error) {console.error(error.message);process.exitCode=1;}
