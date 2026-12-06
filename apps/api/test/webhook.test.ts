import { describe, it, expect, beforeAll } from 'vitest';
import request from 'supertest';

// Webhook mode is selected by env at module load (src/config.ts), so the
// env must be set BEFORE any src module is imported — hence dynamic
// imports in beforeAll. BOT_TOKEN / ALLOW_DEV_AUTH / ADMIN_SECRET come
// from vitest.config.ts env.
process.env.BOT_MODE = 'webhook';
process.env.WEBHOOK_SECRET = 'test-webhook-secret-0123456789';

const SECRET = 'test-webhook-secret-0123456789';
const PATH = '/telegram/webhook';

type Src = {
  db: Awaited<ReturnType<typeof openDb>>;
  app: ReturnType<typeof import('../src/app.js').createApp>;
};

let src: Src;

function startUpdate(telegramId: number, firstName: string) {
  return {
    update_id: 900001,
    message: {
      message_id: 1,
      date: 1_767_000_000,
      chat: { id: telegramId, type: 'private' },
      from: { id: telegramId, first_name: firstName, is_bot: false },
      text: '/start',
      entities: [{ type: 'bot_command', offset: 0, length: 6 }],
    },
  };
}

beforeAll(async () => {
  const { openDb } = await import('../src/db.js');
  const { createApp } = await import('../src/app.js');
  const { createBot } = await import('../src/bot.js');
  const { config } = await import('../src/config.js');
  expect(config.botMode).toBe('webhook');

  const db = await openDb(':memory:');
  const bot = createBot(db);
  if (!bot) throw new Error('bot should be created in tests (BOT_TOKEN is set)');
  // Offline Telegram stub: pre-set botInfo (skips getMe) and intercept all
  // Bot API calls so no network call to api.telegram.org ever happens.
  (bot as unknown as { botInfo: unknown }).botInfo = {
    id: 123456, is_bot: true, first_name: 'ClickGrowTest', username: 'ClickGrowBot',
    can_join_groups: true, can_read_all_group_messages: false, supports_inline_queries: false,
  };
  bot.api.config.use(async () => ({ ok: true, result: true }) as never);

  src = { db, app: createApp(db, { bot }) };
}, 60_000);

describe('telegram webhook mode', () => {
  it('rejects updates without the secret token', async () => {
    const res = await request(src.app as never).post(PATH).send(startUpdate(7001, 'NoSecret'));
    expect(res.status).toBe(401);
    expect(await src.db.get('SELECT * FROM users WHERE telegram_id=?', 7001)).toBeUndefined();
  });

  it('rejects updates with a wrong secret token', async () => {
    const res = await request(src.app as never)
      .post(PATH)
      .set('x-telegram-bot-api-secret-token', 'wrong-secret')
      .send(startUpdate(7002, 'WrongSecret'));
    expect(res.status).toBe(401);
    expect(await src.db.get('SELECT * FROM users WHERE telegram_id=?', 7002)).toBeUndefined();
  });

  it('accepts a /start update with the correct secret and registers the user', async () => {
    const res = await request(src.app as never)
      .post(PATH)
      .set('x-telegram-bot-api-secret-token', SECRET)
      .send(startUpdate(7003, 'WebhookUser'));
    expect(res.status).toBe(200);
    const row = await src.db.get<{ telegram_id: number; first_name: string }>('SELECT * FROM users WHERE telegram_id=?', 7003);
    expect(row?.first_name).toBe('WebhookUser');
  });

  it('is not mounted when the app is created without a bot (polling deployments)', async () => {
    const { createApp } = await import('../src/app.js');
    const appNoBot = createApp(src.db);
    const res = await request(appNoBot as never)
      .post(PATH)
      .set('x-telegram-bot-api-secret-token', SECRET)
      .send(startUpdate(7004, 'NoBot'));
    expect(res.status).toBe(404);
  });
});
