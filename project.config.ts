import { existsSync,readFileSync } from 'node:fs';
import { fileURLToPath,URL } from 'node:url';
import { resolve } from 'node:path';

export interface ProjectSettings {
  agentName: string;
  accountId: string;
  workerName: string;
  databaseName: string;
  databaseId: string;
  mediaBucketName: string;
  sendPolicy: 'auto'|'approval'|'disabled';
  allowedConversations: string;
  historyRetentionDays: string;
  mediaRetentionDays: string;
  maxDatabaseBytes: string;
  maxMediaStorageBytes: string;
}

const root=fileURLToPath(new URL('./',import.meta.url));
export const projectPath=resolve(root,process.env.LINE_BOT_CONFIG||'project.local.json');
const examplePath=new URL('./project.example.json',import.meta.url);
function readJson(path: string|URL): Record<string,unknown> {
  try {return JSON.parse(readFileSync(path,'utf8'));}
  catch {throw new Error('Project configuration is not readable JSON. Use project.example.json as the template.');}
}
if (process.env.LINE_BOT_CONFIG&&!existsSync(projectPath)) throw new Error('The explicit LINE_BOT_CONFIG file does not exist.');
const defaults=readJson(examplePath);
const overrides=existsSync(projectPath)?readJson(projectPath):{};
if (!overrides||typeof overrides!=='object'||Array.isArray(overrides)) throw new Error('Project configuration must be a JSON object.');
for (const key of Object.keys(overrides)) {
  if (!Object.hasOwn(defaults,key)) throw new Error(`Unknown project setting: ${key}. Keep secrets in Workers Secrets.`);
}
const settings={...defaults,...overrides};
for (const key of Object.keys(defaults)) {
  if (typeof settings[key]!=='string') throw new Error(`Project setting ${key} must be a string.`);
}
export const project=settings as unknown as ProjectSettings;
if (project.accountId&&!/^[a-f0-9]{32}$/i.test(project.accountId)) throw new Error('accountId must be a Cloudflare account ID.');
if (project.databaseId&&!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(project.databaseId)) throw new Error('databaseId must be a D1 database UUID.');
if (!/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(project.workerName)) throw new Error('workerName must be 3–63 lowercase letters, digits, or hyphens.');
if (!/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(project.mediaBucketName)) throw new Error('mediaBucketName must be 3–63 lowercase letters, digits, or hyphens.');
if (!project.databaseName.trim()) throw new Error('databaseName must not be empty.');
if (!['auto','approval','disabled'].includes(project.sendPolicy)) throw new Error('sendPolicy must be auto, approval, or disabled.');
for (const key of ['historyRetentionDays','mediaRetentionDays','maxDatabaseBytes','maxMediaStorageBytes'] as const) {
  const minimum=key.endsWith('Days')?0:1;
  if (!/^\d+$/.test(project[key])||!Number.isSafeInteger(Number(project[key]))||Number(project[key])<minimum) {
    throw new Error(`${key} must be an integer string of at least ${minimum}.`);
  }
}

// Stable local-only identity lets a fresh clone run D1 without a cloud account.
export const LOCAL_DATABASE_ID='00000000-0000-4000-8000-000000000000';
export function requireDeploymentSettings(): void {
  if (!project.accountId||!project.databaseId||project.databaseId===LOCAL_DATABASE_ID) {
    throw new Error('Run npm run setup:config and fill accountId/databaseId in project.local.json before remote deployment or migration.');
  }
}
