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
  }
}
