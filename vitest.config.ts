import { defineConfig } from 'vitest/config';

// Integration tests run against the local docker-compose Postgres + Redis
// (npm run db:up). Values from .env are used unless overridden here.
export default defineConfig({
  test: {
    env: { NODE_ENV: 'test', EVAL_MODE: 'true', AUTO_ACCEPT_ON_PAYMENT: 'false', WEBHOOK_DUPLICATE_STATUS: '409', GEMINI_API_KEY: '' },
    globalSetup: ['./test/globalSetup.ts'],
    testTimeout: 30_000,
    fileParallelism: false,
  },
});
