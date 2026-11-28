import { assertProductionSafety, config } from './config.js';
import { openDb } from './db.js';
import { createApp } from './app.js';
import { createBot } from './bot.js';

assertProductionSafety();
const db = openDb(config.databasePath);
const app = createApp(db);

app.listen(config.port, () => {
  console.log(`[api] ClickGrow API listening on http://localhost:${config.port}`);
});

const bot = createBot(db);
if (bot) {
  bot.start({ onStart: () => console.log('[bot] ClickGrow bot is running (long polling)') });
}
