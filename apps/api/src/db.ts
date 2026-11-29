import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

export type Db = DatabaseSync;

export function openDb(path: string): Db {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
  migrate(db);
  seed(db);
  return db;
}

export function migrate(db: Db): void {
  db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    telegram_id INTEGER NOT NULL UNIQUE,
    username TEXT,
    first_name TEXT NOT NULL DEFAULT '',
    last_name TEXT,
    language_code TEXT,
    country TEXT,
    referral_code TEXT NOT NULL UNIQUE,
    referred_by_user_id INTEGER REFERENCES users(id),
    points_balance INTEGER NOT NULL DEFAULT 0,
    balance_taka INTEGER NOT NULL DEFAULT 0,
    total_earned INTEGER NOT NULL DEFAULT 0,
    level INTEGER NOT NULL DEFAULT 1,
    current_streak INTEGER NOT NULL DEFAULT 0,
    longest_streak INTEGER NOT NULL DEFAULT 0,
    last_checkin_date TEXT,
    is_banned INTEGER NOT NULL DEFAULT 0,
    fraud_score INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS referrals (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    referrer_user_id INTEGER NOT NULL REFERENCES users(id),
    referred_user_id INTEGER NOT NULL UNIQUE REFERENCES users(id),
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','verified','fraud')),
    reward_paid INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    verified_at TEXT,
    CHECK (referrer_user_id <> referred_user_id)
  );

  -- Append-only auditable ledger. Balance changes happen ONLY via awardPoints().
  CREATE TABLE IF NOT EXISTS point_transactions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id),
    amount INTEGER NOT NULL,
    balance_after INTEGER NOT NULL,
    type TEXT NOT NULL,
    reference_id TEXT,
    note TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE TRIGGER IF NOT EXISTS ledger_no_update BEFORE UPDATE ON point_transactions
    BEGIN SELECT RAISE(ABORT, 'point_transactions is append-only'); END;
  CREATE TRIGGER IF NOT EXISTS ledger_no_delete BEFORE DELETE ON point_transactions
    BEGIN SELECT RAISE(ABORT, 'point_transactions is append-only'); END;

  CREATE TABLE IF NOT EXISTS daily_checkins (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id),
    checkin_date TEXT NOT NULL,
    streak_day INTEGER NOT NULL,
    points_awarded INTEGER NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE (user_id, checkin_date)
  );

  CREATE TABLE IF NOT EXISTS reward_claims (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id),
    reward_type TEXT NOT NULL CHECK (reward_type IN ('spin','mystery')),
    points_awarded INTEGER NOT NULL,
    claim_date TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS campaigns (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    network TEXT NOT NULL,
    title TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    image_url TEXT,
    destination_url TEXT NOT NULL,
    countries TEXT NOT NULL DEFAULT '[]',
    is_active INTEGER NOT NULL DEFAULT 0,
    is_sponsored INTEGER NOT NULL DEFAULT 1,
    sort_order INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS reward_config (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS achievements (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    code TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    icon TEXT NOT NULL DEFAULT '🏅',
    points INTEGER NOT NULL DEFAULT 0,
    criteria_type TEXT NOT NULL,
    criteria_value INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS user_achievements (
    user_id INTEGER NOT NULL REFERENCES users(id),
    achievement_id INTEGER NOT NULL REFERENCES achievements(id),
    unlocked_at TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (user_id, achievement_id)
  );

  CREATE TABLE IF NOT EXISTS admin_audit_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    admin_ref TEXT NOT NULL,
    action TEXT NOT NULL,
    details TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  -- Taka wallet (separate from gamification points), append-only ledger
  CREATE TABLE IF NOT EXISTS wallet_transactions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id),
    amount INTEGER NOT NULL,
    balance_after INTEGER NOT NULL,
    type TEXT NOT NULL,
    reference_id TEXT,
    note TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE TRIGGER IF NOT EXISTS wallet_ledger_no_update BEFORE UPDATE ON wallet_transactions
    BEGIN SELECT RAISE(ABORT, 'wallet_transactions is append-only'); END;
  CREATE TRIGGER IF NOT EXISTS wallet_ledger_no_delete BEFORE DELETE ON wallet_transactions
    BEGIN SELECT RAISE(ABORT, 'wallet_transactions is append-only'); END;

  CREATE TABLE IF NOT EXISTS withdrawals (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id),
    method TEXT NOT NULL CHECK (method IN ('bkash','nagad','rocket')),
    account_number TEXT NOT NULL,
    amount INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','paid','rejected')),
    admin_note TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    processed_at TEXT
  );

  CREATE TABLE IF NOT EXISTS tasks (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    title TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    type TEXT NOT NULL DEFAULT 'join_channel' CHECK (type IN ('join_channel','custom')),
    target_chat TEXT,
    target_url TEXT,
    reward_taka INTEGER NOT NULL DEFAULT 0,
    cooldown_hours INTEGER NOT NULL DEFAULT 12,
    is_active INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS user_task_claims (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id),
    task_id INTEGER NOT NULL REFERENCES tasks(id),
    reward_taka INTEGER NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE (user_id, task_id, created_at)
  );

  CREATE TABLE IF NOT EXISTS offer_views (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id),
    campaign_id INTEGER NOT NULL REFERENCES campaigns(id),
    started_at TEXT NOT NULL DEFAULT (datetime('now')),
    claimed_at TEXT,
    points_awarded INTEGER NOT NULL DEFAULT 0
  );

  CREATE INDEX IF NOT EXISTS idx_referrals_referrer ON referrals(referrer_user_id, status);
  CREATE INDEX IF NOT EXISTS idx_tx_user ON point_transactions(user_id, created_at);
  CREATE INDEX IF NOT EXISTS idx_claims_user_date ON reward_claims(user_id, reward_type, claim_date);
  `);
  // Older databases (created before the Taka wallet) need the column added.
  const userCols = db.prepare('PRAGMA table_info(users)').all() as unknown as Array<{ name: string }>;
  if (!userCols.some((c) => c.name === 'balance_taka')) {
    db.exec('ALTER TABLE users ADD COLUMN balance_taka INTEGER NOT NULL DEFAULT 0');
  }
}

const DEFAULT_CONFIG: Record<string, string> = {
  checkin_points: '45',
  streak_bonus_per_day: '2',
  streak_bonus_cap: '20',
  referral_points: '50',
  spin_daily_limit: '1',
  spin_prizes: JSON.stringify([5, 10, 15, 25, 50, 100]),
  spin_weights: JSON.stringify([30, 25, 20, 15, 7, 3]),
  mystery_daily_limit: '1',
  mystery_min: '20',
  mystery_max: '150',
  mystery_required_referrals: '10',
  unlock_exclusive_referrals: '5',
  unlock_mystery_referrals: '10',
  unlock_vip_referrals: '20',
  // Timed sponsored-offer views (Mini App Offers page)
  offer_reward_points: '5',
  offer_wait_seconds: '30',
  offer_cooldown_hours: '12',
  // Taka wallet (amounts are whole taka, all admin-configurable)
  referral_reward_taka: '95',
  min_withdraw_taka: '550',
  min_withdraw_referrals: '10',
  withdraw_notice: 'Withdrawals are reviewed manually. Nagad/Rocket may be paused at times — check before requesting.',
  payment_proof_url: '',
  youtube_url: '',
  rules_text: 'Payment requires the minimum verified referrals and minimum balance. Fake or duplicate accounts are removed and balances forfeited.',
};

const ACHIEVEMENTS: Array<[string, string, string, string, number, string, number]> = [
  ['first_checkin', 'First Step', 'Complete your first daily check-in', '🌱', 10, 'checkins', 1],
  ['streak_7', '7-Day Streak', 'Check in 7 days in a row', '🔥', 50, 'streak', 7],
  ['referrals_5', 'Connector', 'Get 5 verified referrals', '🤝', 50, 'verified_referrals', 5],
  ['referrals_10', 'Influencer', 'Get 10 verified referrals', '📣', 120, 'verified_referrals', 10],
  ['referrals_20', 'VIP Builder', 'Get 20 verified referrals', '👑', 300, 'verified_referrals', 20],
  ['points_1000', 'Point Master', 'Earn 1,000 total points', '💎', 100, 'total_earned', 1000],
];

export function seed(db: Db): void {
  const cfg = db.prepare('INSERT OR IGNORE INTO reward_config (key, value) VALUES (?, ?)');
  for (const [k, v] of Object.entries(DEFAULT_CONFIG)) cfg.run(k, v);

  const ach = db.prepare(
    'INSERT OR IGNORE INTO achievements (code,name,description,icon,points,criteria_type,criteria_value) VALUES (?,?,?,?,?,?,?)',
  );
  for (const a of ACHIEVEMENTS) ach.run(...a);

  const count = db.prepare('SELECT COUNT(*) AS c FROM campaigns').get() as { c: number };
  if (count.c === 0) {
    const ins = db.prepare(
      `INSERT INTO campaigns (network,title,description,image_url,destination_url,countries,is_active,is_sponsored,sort_order)
       VALUES (?,?,?,?,?,?,?,?,?)`,
    );
    // Inactive placeholders: admin pastes their own network links and activates them.
    ins.run('adsterra', 'Sponsored Offer (Adsterra)', 'Replace this with your Adsterra Smartlink campaign in the admin panel.', null, 'https://example.com/adsterra-placeholder', '[]', 0, 1, 1);
    ins.run('monetag', 'Sponsored Offer (Monetag)', 'Replace this with your Monetag campaign in the admin panel.', null, 'https://example.com/monetag-placeholder', '[]', 0, 1, 2);
  }

  const taskCount = db.prepare('SELECT COUNT(*) AS c FROM tasks').get() as { c: number };
  if (taskCount.c === 0) {
    // Inactive placeholder: admin sets the real channel and activates it.
    db.prepare(
      `INSERT INTO tasks (title, description, type, target_chat, target_url, reward_taka, cooldown_hours, is_active)
       VALUES (?,?,?,?,?,?,?,?)`,
    ).run('Join our Telegram channel', 'Join the channel, then tap Check Join to claim your bonus.', 'join_channel', null, null, 50, 12, 0);
  }
}

export function getConfig(db: Db, key: string): string {
  const row = db.prepare('SELECT value FROM reward_config WHERE key = ?').get(key) as
    | { value: string }
    | undefined;
  if (!row) throw new Error(`Missing reward_config key: ${key}`);
  return row.value;
}
export function getConfigInt(db: Db, key: string): number {
  return Number.parseInt(getConfig(db, key), 10);
}
export function getConfigJson<T>(db: Db, key: string): T {
  return JSON.parse(getConfig(db, key)) as T;
}
