import { defineConfig } from 'vitest/config';

export default defineConfig({
  ssr: { external: ['node:sqlite'] },
  test: {
    environment: 'node',
    env: { ALLOW_DEV_AUTH: 'true', BOT_TOKEN: '123456:test-bot-token-for-tests', ADMIN_SECRET: 'test-admin-secret-12345678' },
    server: { deps: { external: [/^node:/] } },
  },
});
