import 'dotenv/config';

function bool(v: string | undefined, fallback: boolean): boolean {
  if (v === undefined) return fallback;
  return v.toLowerCase() === 'true';
}

export const config = {
  botToken: process.env.BOT_TOKEN ?? '',
  botUsername: process.env.BOT_USERNAME ?? 'ClickGrowBot',
  webAppUrl: process.env.WEBAPP_URL ?? '',
  // Railway / Render / Fly inject PORT — it must win over API_PORT,
  // otherwise the platform health-checks the wrong port and the deploy fails.
  port: Number(process.env.PORT ?? process.env.API_PORT ?? 8080),
  databasePath: process.env.DATABASE_PATH ?? './data/clickgrow.db',
  // Dual-mode data layer (src/db.ts): when DATABASE_URL is set the app runs
  // on Postgres (Neon) and databasePath is ignored; when it is unset the app
  // uses the SQLite file at databasePath, exactly as before.
  databaseUrl: process.env.DATABASE_URL ?? '',
  // Bot update delivery: 'polling' (default, current production behaviour)
  // or 'webhook' (Render: Telegram POSTs updates to webhookPath; the
  // webhook is registered during the Phase-2 cutover, not at boot).
  botMode: (process.env.BOT_MODE ?? 'polling').toLowerCase() === 'webhook' ? ('webhook' as const) : ('polling' as const),
  webhookSecret: process.env.WEBHOOK_SECRET ?? '',
  webhookPath: process.env.WEBHOOK_PATH ?? '/telegram/webhook',
  adminTelegramIds: (process.env.ADMIN_TELEGRAM_IDS ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .map(Number)
    .filter((n) => Number.isFinite(n)),
  adminSecret: process.env.ADMIN_SECRET ?? '',
  allowDevAuth: bool(process.env.ALLOW_DEV_AUTH, false),
};

export function assertProductionSafety(): void {
  if (process.env.NODE_ENV === 'production') {
    if (!config.botToken) throw new Error('BOT_TOKEN is required in production');
    if (config.allowDevAuth) throw new Error('ALLOW_DEV_AUTH must be false in production');
    if (!config.adminSecret || config.adminSecret.length < 16)
      throw new Error('ADMIN_SECRET must be set (16+ chars) in production');
    if (config.botMode === 'webhook' && config.webhookSecret.length < 16)
      throw new Error('WEBHOOK_SECRET must be set (16+ chars) in production when BOT_MODE=webhook');
  }
}
