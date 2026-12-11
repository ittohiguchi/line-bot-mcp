import { cloudflareTest, readD1Migrations } from '@cloudflare/vitest-plugin';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  plugins:[cloudflareTest(async()=>({
    main:'./src/index.ts',
    miniflare:{
      compatibilityDate:'2026-12-01',
      compatibilityFlags:['nodejs_compat'],
      d1Databases:['DB'],r2Buckets:['MEDIA'],
      bindings:{
        LINE_CHANNEL_SECRET:'test-secret',
        LINE_CHANNEL_ACCESS_TOKEN:'test-line-access-token',
        MCP_AUTH_TOKEN:'test-mcp-token-32-characters-minimum',
        MCP_ADMIN_TOKEN:'test-admin-token-different-32-characters',
        SEND_POLICY:'auto',ALLOWED_CONVERSATIONS:'*',
        TEST_MIGRATIONS:await readD1Migrations('./migrations'),
      },
    },
  }))],
  test:{setupFiles:['./test/setup.ts'],testTimeout:15000},
});
