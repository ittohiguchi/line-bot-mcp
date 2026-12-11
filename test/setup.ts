import { env } from 'cloudflare:workers';
import { applyD1Migrations, reset } from 'cloudflare:test';
import { beforeEach } from 'vitest';
import type { Env } from '../src/types';
const testEnv = env as unknown as Env & { TEST_MIGRATIONS: Parameters<typeof applyD1Migrations>[1] };
beforeEach(async()=>{
  await reset();
  await applyD1Migrations(testEnv.DB,testEnv.TEST_MIGRATIONS);
});
