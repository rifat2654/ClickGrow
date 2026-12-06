import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { Pool, types as pgTypes, type PoolClient } from 'pg';

// ---------------------------------------------------------------------------
// Dual-mode data layer (Phase 1 of the Render + Neon migration).
//
//   DATABASE_URL set   -> Postgres via `pg` (openPgDb) — the Render target.
//   DATABASE_URL unset -> SQLite via node:sqlite (openDb) — the original
//                         production behaviour on Railway, unchanged.
//
// Application SQL is written ONCE in the SQLite dialect (? placeholders,
// INSERT OR IGNORE, datetime('now'), ...). The Postgres adapter translates
// it (translateSql below). Column types are kept parallel across backends
// (INTEGER 0/1 flags, TEXT timestamps in UTC 'YYYY-MM-DD HH:MM:SS' shape,
// BIGINT telegram ids parsed back to JS numbers) so result shapes — and
// therefore every service above this layer — are identical in both modes.
//
// SERIALIZATION: the original code was fully synchronous on a single
// SQLite connection, so every multi-statement flow was atomic. To preserve
// those semantics exactly, each adapter runs operations through a single
// promise queue: statements execute one at a time, in call order, and a
// tx() body occupies one queue slot from BEGIN to COMMIT/ROLLBACK. The
// tx-scoped adapter handed to the tx body bypasses the queue (it is
// already inside the slot); calling tx() on it joins the open transaction
// instead of nesting. Money paths (awardPoints / awardTaka and the flows
// that wrap them) therefore behave exactly as they did on the synchronous
// layer — no interleaving, no stale read-modify-write. The serialization
// lives in this adapter, never in shared SQL.
// ---------------------------------------------------------------------------

export type SqlParam = string | number | bigint | null;

export interface RunResult {
  changes: number;
  lastInsertRowid: number | undefined;
}

export interface Db {
  readonly kind: 'sqlite' | 'pg';
  readonly isPg: boolean;
  get<T = Record<string, unknown>>(sql: string, ...params: SqlParam[]): Promise<T | undefined>;
  all<T = Record<string, unknown>>(sql: string, ...params: SqlParam[]): Promise<T[]>;
  run(sql: string, ...params: SqlParam[]): Promise<RunResult>;
  /** Execute raw multi-statement SQL in the backend's NATIVE dialect (DDL, VACUUM INTO). */
  execRaw(sql: string): Promise<void>;
  /** Run fn inside a transaction; a nested call joins the open transaction. */
  tx<T>(fn: (tx: Db) => Promise<T>): Promise<T>;
  /** Column-existence check used by migrate() for the legacy-column upgrade. */
  hasColumn(table: string, column: string): Promise<boolean>;
  /** SQLite mode only: filesystem path of the main database file (null in PG mode / :memory:). */
  sqliteFilePath(): string | null;
  close(): Promise<void>;
}

// ---------------------------------------------------------------------------
// SQLite-dialect -> Postgres translation. Only the constructs this codebase
// actually uses:
//   ?                              -> $1..$n (in order)
//   INSERT OR IGNORE INTO          -> INSERT INTO ... ON CONFLICT DO NOTHING
//   datetime('now')                -> to_char(now() AT TIME ZONE 'UTC', ...) (TEXT, same shape)
//   datetime('now','-7 days')      -> same, with interval arithmetic
//   date('now')                    -> to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD')
//   MAX(a, $n) (two scalar args)   -> GREATEST(a, $n)
//   INSERT INTO <id-table> ...     -> appends RETURNING id (the PG equivalent
//                                     of lastInsertRowid)
// ---------------------------------------------------------------------------
const ID_TABLES = new Set([
  'users', 'referrals', 'point_transactions', 'daily_checkins', 'reward_claims',
  'campaigns', 'achievements', 'admin_audit_log', 'wallet_transactions',
  'withdrawals', 'tasks', 'user_task_claims', 'offer_views',
]);

export function translateSql(sql: string): string {
  let s = String(sql);
  let suffix = '';
  if (/^\s*INSERT\s+OR\s+IGNORE\s+INTO/i.test(s)) {
    s = s.replace(/INSERT\s+OR\s+IGNORE\s+INTO/i, 'INSERT INTO');
    suffix += ' ON CONFLICT DO NOTHING';
  }
  s = s.replace(
    /datetime\('now',\s*'([+-])(\d+)\s+(day|hour|minute)s?'\)/gi,
    (_m, sign: string, n: string, unit: string) =>
      `to_char((now() ${sign === '-' ? '-' : '+'} interval '${n} ${unit}s') AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')`,
  );
  s = s.replace(/datetime\('now'\)/g, "to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')");
  s = s.replace(/date\('now'\)/g, "to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD')");
  const ins = /^\s*INSERT\s+INTO\s+(\w+)\b/i.exec(s);
  if (ins && ID_TABLES.has(ins[1].toLowerCase()) && !/RETURNING/i.test(s)) suffix += ' RETURNING id';
  let i = 0;
  s = s.replace(/\?/g, () => '$' + ++i);
  s = s.replace(/\bMAX\((\w+),\s*(\$\d+)\)/g, 'GREATEST($1, $2)');
  return s + suffix;
}

// ---------------------------------------------------------------------------
// Backends: the minimal native surface the adapter needs. query() returns
// rows plus a change count and (SQLite) the last insert rowid.
// ---------------------------------------------------------------------------
interface QueryOut {
  rows: Array<Record<string, unknown>>;
  rowCount: number;
  lastInsertRowid?: number;
}

interface Backend {
  readonly kind: 'sqlite' | 'pg';
  query(text: string, params: SqlParam[]): Promise<QueryOut>;
  exec(text: string): Promise<void>;
  /** Start a transaction; resolves to the backend to use inside it. */
  begin(): Promise<Backend>;
  commit(): Promise<void>;
  rollback(): Promise<void>;
  close(): Promise<void>;
}

class SqliteBackend implements Backend {
  readonly kind = 'sqlite' as const;
  constructor(private raw: DatabaseSync) {}

  async query(text: string, params: SqlParam[]): Promise<QueryOut> {
    const stmt = this.raw.prepare(text);
    if (/^\s*(SELECT|WITH|PRAGMA)/i.test(text)) {
      const rows = stmt.all(...(params as never[])) as Array<Record<string, unknown>>;
      return { rows, rowCount: rows.length };
    }
    const r = stmt.run(...(params as never[]));
    return { rows: [], rowCount: Number(r.changes), lastInsertRowid: Number(r.lastInsertRowid) };
  }
  async exec(text: string): Promise<void> {
    this.raw.exec(text);
  }
  async begin(): Promise<Backend> {
    this.raw.exec('BEGIN');
    return this;
  }
  async commit(): Promise<void> {
    this.raw.exec('COMMIT');
  }
  async rollback(): Promise<void> {
    this.raw.exec('ROLLBACK');
  }
  async close(): Promise<void> {
    this.raw.close();
  }
  filePath(): string | null {
    const rows = this.raw.prepare('PRAGMA database_list').all() as Array<{ name: string; file: string }>;
    const main = rows.find((r) => r.name === 'main');
    return main?.file ? main.file : null;
  }
}

class PgPoolBackend implements Backend {
  readonly kind = 'pg' as const;
  constructor(private pool: Pool) {}

  async query(text: string, params: SqlParam[]): Promise<QueryOut> {
    const r = await this.pool.query(text, params as unknown[]);
    return { rows: r.rows as Array<Record<string, unknown>>, rowCount: r.rowCount ?? r.rows.length };
  }
  async exec(text: string): Promise<void> {
    await this.pool.query(text);
  }
  async begin(): Promise<Backend> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
    } catch (e) {
      client.release(e as Error);
      throw e;
    }
    return new PgClientBackend(client);
  }
  async commit(): Promise<void> {
    throw new Error('commit() on the pool backend — transactions use the client backend');
  }
  async rollback(): Promise<void> {
    throw new Error('rollback() on the pool backend — transactions use the client backend');
  }
  async close(): Promise<void> {
    await this.pool.end();
  }
}

class PgClientBackend implements Backend {
  readonly kind = 'pg' as const;
  private released = false;
  constructor(private client: PoolClient) {}

  async query(text: string, params: SqlParam[]): Promise<QueryOut> {
    const r = await this.client.query(text, params as unknown[]);
    return { rows: r.rows as Array<Record<string, unknown>>, rowCount: r.rowCount ?? r.rows.length };
  }
  async exec(text: string): Promise<void> {
    await this.client.query(text);
  }
  async begin(): Promise<Backend> {
    return this; // adapter-level join semantics make nested begins unreachable
  }
  async commit(): Promise<void> {
    try {
      await this.client.query('COMMIT');
      this.release();
    } catch (e) {
      this.release(e as Error);
      throw e;
    }
  }
  async rollback(): Promise<void> {
    try {
      await this.client.query('ROLLBACK');
      this.release();
    } catch (e) {
      this.release(e as Error);
    }
  }
  async close(): Promise<void> {
    this.release();
  }
  private release(err?: Error): void {
    if (this.released) return;
    this.released = true;
    if (err) this.client.release(err);
    else this.client.release();
  }
}

/** Structural subset of @electric-sql/pglite's PGlite used by tests. */
export interface PgliteLike {
  query<T = Record<string, unknown>>(
    sql: string,
    params?: unknown[],
  ): Promise<{ rows: T[]; affectedRows?: number; rowCount?: number | null }>;
  exec(sql: string): Promise<unknown>;
  close(): Promise<void>;
}

class PgliteBackend implements Backend {
  readonly kind = 'pg' as const;
  constructor(private lite: PgliteLike) {}

  async query(text: string, params: SqlParam[]): Promise<QueryOut> {
    const r = await this.lite.query(text, params as unknown[]);
    const rowCount = r.rowCount != null ? r.rowCount : r.affectedRows != null ? r.affectedRows : r.rows.length;
    return { rows: r.rows as Array<Record<string, unknown>>, rowCount };
  }
  async exec(text: string): Promise<void> {
    await this.lite.exec(text);
  }
  async begin(): Promise<Backend> {
    await this.lite.query('BEGIN');
    return this;
  }
  async commit(): Promise<void> {
    await this.lite.query('COMMIT');
  }
  async rollback(): Promise<void> {
    await this.lite.query('ROLLBACK');
  }
  async close(): Promise<void> {
    await this.lite.close();
  }
}

// ---------------------------------------------------------------------------
// The adapter. A root adapter owns an OpQueue; a tx-scoped adapter (queue
// === null) executes directly because it already runs inside a queue slot.
// ---------------------------------------------------------------------------
class OpQueue {
  private chain: Promise<unknown> = Promise.resolve();
  run<T>(fn: () => Promise<T> | T): Promise<T> {
    const out = this.chain.then(
      () => fn(),
      () => fn(),
    );
    this.chain = out.then(
      () => undefined,
      () => undefined,
    );
    return out;
  }
}

class Adapter implements Db {
  readonly kind: 'sqlite' | 'pg';
  readonly isPg: boolean;
  constructor(
    private backend: Backend,
    private queue: OpQueue | null,
  ) {
    this.kind = backend.kind;
    this.isPg = backend.kind === 'pg';
  }

  private native(sql: string): string {
    return this.isPg ? translateSql(sql) : sql;
  }
  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    return this.queue ? this.queue.run(fn) : fn();
  }

  async get<T = Record<string, unknown>>(sql: string, ...params: SqlParam[]): Promise<T | undefined> {
    return this.enqueue(async () => {
      const r = await this.backend.query(this.native(sql), params);
      return r.rows[0] as T | undefined;
    });
  }
  async all<T = Record<string, unknown>>(sql: string, ...params: SqlParam[]): Promise<T[]> {
    return this.enqueue(async () => {
      const r = await this.backend.query(this.native(sql), params);
      return r.rows as T[];
    });
  }
  async run(sql: string, ...params: SqlParam[]): Promise<RunResult> {
    return this.enqueue(async () => {
      const r = await this.backend.query(this.native(sql), params);
      const returningId = r.rows[0]?.id;
      return {
        changes: r.rowCount,
        lastInsertRowid: typeof returningId === 'number' ? returningId : r.lastInsertRowid,
      };
    });
  }
  async execRaw(sql: string): Promise<void> {
    return this.enqueue(() => this.backend.exec(sql));
  }
  async tx<T>(fn: (tx: Db) => Promise<T>): Promise<T> {
    if (!this.queue) return fn(this); // already inside a transaction: join it
    return this.queue.run(async () => {
      const txBackend = await this.backend.begin();
      const txAdapter = new Adapter(txBackend, null);
      try {
        const out = await fn(txAdapter);
        await txBackend.commit();
        return out;
      } catch (e) {
        try {
          await txBackend.rollback();
        } catch {
          // rollback best-effort: the original error is the one that matters
        }
        throw e;
      }
    });
  }
  async hasColumn(table: string, column: string): Promise<boolean> {
    if (this.isPg) {
      const row = await this.get<{ x: number }>(
        'SELECT 1 AS x FROM information_schema.columns WHERE table_name=? AND column_name=?',
        table,
        column,
      );
      return !!row;
    }
    const cols = await this.enqueue(async () => {
      const r = await this.backend.query(`PRAGMA table_info(${table})`, []);
      return r.rows;
    });
    return cols.some((c) => c.name === column);
  }
  sqliteFilePath(): string | null {
    return this.backend instanceof SqliteBackend ? this.backend.filePath() : null;
  }
  async close(): Promise<void> {
    return this.enqueue(() => this.backend.close());
  }
}

// ---------------------------------------------------------------------------
// Schema. The PG DDL mirrors the SQLite DDL column-for-column; differences
// are only where the dialect forces them: SERIAL surrogate keys, BIGINT
// telegram ids, TEXT timestamp defaults in the same UTC text shape, and
// plpgsql trigger functions for the append-only ledgers.
// ---------------------------------------------------------------------------
const SQLITE_DDL = `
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
`;

const PG_TS_DEFAULT = `(to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS'))`;
const PG_DDL = `
  CREATE TABLE IF NOT EXISTS users (
    id SERIAL PRIMARY KEY,
    telegram_id BIGINT NOT NULL UNIQUE,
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
    created_at TEXT NOT NULL DEFAULT ${PG_TS_DEFAULT},
    updated_at TEXT NOT NULL DEFAULT ${PG_TS_DEFAULT}
  );

  CREATE TABLE IF NOT EXISTS referrals (
    id SERIAL PRIMARY KEY,
    referrer_user_id INTEGER NOT NULL REFERENCES users(id),
    referred_user_id INTEGER NOT NULL UNIQUE REFERENCES users(id),
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','verified','fraud')),
    reward_paid INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT ${PG_TS_DEFAULT},
    verified_at TEXT,
    CHECK (referrer_user_id <> referred_user_id)
  );

  -- Append-only auditable ledger. Balance changes happen ONLY via awardPoints().
  CREATE TABLE IF NOT EXISTS point_transactions (
    id SERIAL PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id),
    amount INTEGER NOT NULL,
    balance_after INTEGER NOT NULL,
    type TEXT NOT NULL,
    reference_id TEXT,
    note TEXT,
    created_at TEXT NOT NULL DEFAULT ${PG_TS_DEFAULT}
  );
  CREATE OR REPLACE FUNCTION clickgrow_reject_point_ledger_change() RETURNS trigger AS $fn$
    BEGIN RAISE EXCEPTION 'point_transactions is append-only'; END;
  $fn$ LANGUAGE plpgsql;
  DROP TRIGGER IF EXISTS ledger_no_update ON point_transactions;
  CREATE TRIGGER ledger_no_update BEFORE UPDATE ON point_transactions
    FOR EACH ROW EXECUTE FUNCTION clickgrow_reject_point_ledger_change();
  DROP TRIGGER IF EXISTS ledger_no_delete ON point_transactions;
  CREATE TRIGGER ledger_no_delete BEFORE DELETE ON point_transactions
    FOR EACH ROW EXECUTE FUNCTION clickgrow_reject_point_ledger_change();

  CREATE TABLE IF NOT EXISTS daily_checkins (
    id SERIAL PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id),
    checkin_date TEXT NOT NULL,
    streak_day INTEGER NOT NULL,
    points_awarded INTEGER NOT NULL,
    created_at TEXT NOT NULL DEFAULT ${PG_TS_DEFAULT},
    UNIQUE (user_id, checkin_date)
  );

  CREATE TABLE IF NOT EXISTS reward_claims (
    id SERIAL PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id),
    reward_type TEXT NOT NULL CHECK (reward_type IN ('spin','mystery')),
    points_awarded INTEGER NOT NULL,
    claim_date TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT ${PG_TS_DEFAULT}
  );

  CREATE TABLE IF NOT EXISTS campaigns (
    id SERIAL PRIMARY KEY,
    network TEXT NOT NULL,
    title TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    image_url TEXT,
    destination_url TEXT NOT NULL,
    countries TEXT NOT NULL DEFAULT '[]',
    is_active INTEGER NOT NULL DEFAULT 0,
    is_sponsored INTEGER NOT NULL DEFAULT 1,
    sort_order INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT ${PG_TS_DEFAULT},
    updated_at TEXT NOT NULL DEFAULT ${PG_TS_DEFAULT}
  );

  CREATE TABLE IF NOT EXISTS reward_config (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at TEXT NOT NULL DEFAULT ${PG_TS_DEFAULT}
  );

  CREATE TABLE IF NOT EXISTS achievements (
    id SERIAL PRIMARY KEY,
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
    unlocked_at TEXT NOT NULL DEFAULT ${PG_TS_DEFAULT},
    PRIMARY KEY (user_id, achievement_id)
  );

  CREATE TABLE IF NOT EXISTS admin_audit_log (
    id SERIAL PRIMARY KEY,
    admin_ref TEXT NOT NULL,
    action TEXT NOT NULL,
    details TEXT,
    created_at TEXT NOT NULL DEFAULT ${PG_TS_DEFAULT}
  );

  -- Taka wallet (separate from gamification points), append-only ledger
  CREATE TABLE IF NOT EXISTS wallet_transactions (
    id SERIAL PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id),
    amount INTEGER NOT NULL,
    balance_after INTEGER NOT NULL,
    type TEXT NOT NULL,
    reference_id TEXT,
    note TEXT,
    created_at TEXT NOT NULL DEFAULT ${PG_TS_DEFAULT}
  );
  CREATE OR REPLACE FUNCTION clickgrow_reject_wallet_ledger_change() RETURNS trigger AS $fn$
    BEGIN RAISE EXCEPTION 'wallet_transactions is append-only'; END;
  $fn$ LANGUAGE plpgsql;
  DROP TRIGGER IF EXISTS wallet_ledger_no_update ON wallet_transactions;
  CREATE TRIGGER wallet_ledger_no_update BEFORE UPDATE ON wallet_transactions
    FOR EACH ROW EXECUTE FUNCTION clickgrow_reject_wallet_ledger_change();
  DROP TRIGGER IF EXISTS wallet_ledger_no_delete ON wallet_transactions;
  CREATE TRIGGER wallet_ledger_no_delete BEFORE DELETE ON wallet_transactions
    FOR EACH ROW EXECUTE FUNCTION clickgrow_reject_wallet_ledger_change();

  CREATE TABLE IF NOT EXISTS withdrawals (
    id SERIAL PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id),
    method TEXT NOT NULL CHECK (method IN ('bkash','nagad','rocket')),
    account_number TEXT NOT NULL,
    amount INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','paid','rejected')),
    admin_note TEXT,
    created_at TEXT NOT NULL DEFAULT ${PG_TS_DEFAULT},
    processed_at TEXT
  );

  CREATE TABLE IF NOT EXISTS tasks (
    id SERIAL PRIMARY KEY,
    title TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    type TEXT NOT NULL DEFAULT 'join_channel' CHECK (type IN ('join_channel','custom')),
    target_chat TEXT,
    target_url TEXT,
    reward_taka INTEGER NOT NULL DEFAULT 0,
    cooldown_hours INTEGER NOT NULL DEFAULT 12,
    is_active INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT ${PG_TS_DEFAULT}
  );

  CREATE TABLE IF NOT EXISTS user_task_claims (
    id SERIAL PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id),
    task_id INTEGER NOT NULL REFERENCES tasks(id),
    reward_taka INTEGER NOT NULL,
    created_at TEXT NOT NULL DEFAULT ${PG_TS_DEFAULT},
    UNIQUE (user_id, task_id, created_at)
  );

  CREATE TABLE IF NOT EXISTS offer_views (
    id SERIAL PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id),
    campaign_id INTEGER NOT NULL REFERENCES campaigns(id),
    started_at TEXT NOT NULL DEFAULT ${PG_TS_DEFAULT},
    claimed_at TEXT,
    points_awarded INTEGER NOT NULL DEFAULT 0
  );

  CREATE INDEX IF NOT EXISTS idx_referrals_referrer ON referrals(referrer_user_id, status);
  CREATE INDEX IF NOT EXISTS idx_tx_user ON point_transactions(user_id, created_at);
  CREATE INDEX IF NOT EXISTS idx_claims_user_date ON reward_claims(user_id, reward_type, claim_date);
`;

export async function migrate(db: Db): Promise<void> {
  await db.execRaw(db.isPg ? PG_DDL : SQLITE_DDL);
  // Older databases (created before the Taka wallet) need the column added.
  if (!(await db.hasColumn('users', 'balance_taka'))) {
    await db.execRaw('ALTER TABLE users ADD COLUMN balance_taka INTEGER NOT NULL DEFAULT 0');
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

export async function seed(db: Db): Promise<void> {
  for (const [k, v] of Object.entries(DEFAULT_CONFIG)) {
    await db.run('INSERT OR IGNORE INTO reward_config (key, value) VALUES (?, ?)', k, v);
  }
  for (const a of ACHIEVEMENTS) {
    await db.run(
      'INSERT OR IGNORE INTO achievements (code,name,description,icon,points,criteria_type,criteria_value) VALUES (?,?,?,?,?,?,?)',
      ...a,
    );
  }

  const count = await db.get<{ c: number }>('SELECT COUNT(*) AS c FROM campaigns');
  if ((count?.c ?? 0) === 0) {
    const sql = `INSERT INTO campaigns (network,title,description,image_url,destination_url,countries,is_active,is_sponsored,sort_order)
       VALUES (?,?,?,?,?,?,?,?,?)`;
    // Inactive placeholders: admin pastes their own network links and activates them.
    await db.run(sql, 'adsterra', 'Sponsored Offer (Adsterra)', 'Replace this with your Adsterra Smartlink campaign in the admin panel.', null, 'https://example.com/adsterra-placeholder', '[]', 0, 1, 1);
    await db.run(sql, 'monetag', 'Sponsored Offer (Monetag)', 'Replace this with your Monetag campaign in the admin panel.', null, 'https://example.com/monetag-placeholder', '[]', 0, 1, 2);
  }

  const taskCount = await db.get<{ c: number }>('SELECT COUNT(*) AS c FROM tasks');
  if ((taskCount?.c ?? 0) === 0) {
    // Inactive placeholder: admin sets the real channel and activates it.
    await db.run(
      `INSERT INTO tasks (title, description, type, target_chat, target_url, reward_taka, cooldown_hours, is_active)
       VALUES (?,?,?,?,?,?,?,?)`,
      'Join our Telegram channel', 'Join the channel, then tap Check Join to claim your bonus.', 'join_channel', null, null, 50, 12, 0,
    );
  }
}

export async function getConfig(db: Db, key: string): Promise<string> {
  const row = await db.get<{ value: string }>('SELECT value FROM reward_config WHERE key = ?', key);
  if (!row) throw new Error(`Missing reward_config key: ${key}`);
  return row.value;
}
export async function getConfigInt(db: Db, key: string): Promise<number> {
  return Number.parseInt(await getConfig(db, key), 10);
}
export async function getConfigJson<T>(db: Db, key: string): Promise<T> {
  return JSON.parse(await getConfig(db, key)) as T;
}

// ---------------------------------------------------------------------------
// Constructors. Each runs migrate + seed before returning.
// ---------------------------------------------------------------------------
export async function openDb(path: string): Promise<Db> {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const raw = new DatabaseSync(path);
  raw.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
  const db = new Adapter(new SqliteBackend(raw), new OpQueue());
  await migrate(db);
  await seed(db);
  return db;
}

export async function openPgDb(connectionString: string): Promise<Db> {
  // pg returns int8 (COUNT(*), SUM(...), BIGINT columns) as strings; the
  // SQLite layer returns numbers, so parse int8 to a number for identical
  // result shapes in both modes.
  pgTypes.setTypeParser(20, (v: string) => Number.parseInt(v, 10));
  const pool = new Pool({ connectionString });
  const db = new Adapter(new PgPoolBackend(pool), new OpQueue());
  await migrate(db);
  await seed(db);
  return db;
}

/** Test-only constructor: same PG adapter over an embedded PGlite engine. */
export async function openPgliteDb(lite: PgliteLike): Promise<Db> {
  const db = new Adapter(new PgliteBackend(lite), new OpQueue());
  await migrate(db);
  await seed(db);
  return db;
}
