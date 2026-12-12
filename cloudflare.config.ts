import { bindings, defineConfig, triggers } from 'cf/config';
import { project,LOCAL_DATABASE_ID } from './project.config.ts';

export default defineConfig({
  accountId: project.accountId||undefined,
  worker: {
    name: project.workerName,
    entrypoint: 'src/index.ts',
    compatibilityDate: '2026-12-01',
    compatibilityFlags: ['nodejs_compat'],
    workersDev: true,
    previewUrls: false,
    observability: { enabled: false },
    triggers: [triggers.scheduled({ schedule: '*/5 * * * *' })],
    env: {
      SEND_POLICY: bindings.text(project.sendPolicy),
      ALLOWED_CONVERSATIONS: bindings.text(project.allowedConversations),
      MCP_AUTH_HEADER: bindings.text('Authorization'),
      MAX_MEDIA_BYTES: bindings.text('20971520'),
      HISTORY_RETENTION_DAYS: bindings.text(project.historyRetentionDays),
      MEDIA_RETENTION_DAYS: bindings.text(project.mediaRetentionDays),
      MAX_DATABASE_BYTES: bindings.text(project.maxDatabaseBytes),
      MAX_STORAGE_MEDIA_BYTES: bindings.text(project.maxMediaStorageBytes),
      DB: bindings.d1({
        name: project.databaseName,
        id: project.databaseId||LOCAL_DATABASE_ID,
      }),
      MEDIA: bindings.r2({ name: project.mediaBucketName }),
      // Values live in Workers Secrets; local development uses .dev.vars.
      LINE_CHANNEL_SECRET: bindings.secret(),
      LINE_CHANNEL_ACCESS_TOKEN: bindings.secret(),
      MCP_AUTH_TOKEN: bindings.secret(),
      ...(project.sendPolicy==='approval'?{MCP_ADMIN_TOKEN:bindings.secret()}:{}),
    },
  },
});
