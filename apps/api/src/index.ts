import { assertProductionSafety, config } from './config.js';
import { openDb, openPgDb, type Db } from './db.js';
import { createApp } from './app.js';
import { createBot } from './bot.js';

assertProductionSafety();

// Dual-mode data layer: DATABASE_URL set -> Postgres (Neon, the Render
// target); unset -> SQLite file (current Railway production behaviour).
const db: Db = config.databaseUrl
  ? await openPgDb(config.databaseUrl)
  : await openDb(config.databasePath);
console.log(`[api] database mode: ${db.kind}`);

const bot = createBot(db);
const app = createApp(db, { bot: bot ?? undefined });

app.listen(config.port, () => {
  console.log(`[api] ClickGrow API listening on http://localhost:${config.port}`);
});

if (bot) {
  if (config.botMode === 'webhook') {
    // The webhook route is mounted inside createApp; Telegram is pointed at
    // it during the Phase-2 cutover (setWebhook), never automatically here,
    // so a stray boot can never steal updates from the live deployment.
    console.log(`[bot] ClickGrow bot is running (webhook mode, path ${config.webhookPath})`);
  } else {
    bot.start({ onStart: () => console.log('[bot] ClickGrow bot is running (long polling)') });
  }
}
