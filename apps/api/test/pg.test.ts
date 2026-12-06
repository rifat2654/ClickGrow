import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import request from 'supertest';
import { PGlite } from '@electric-sql/pglite';
import { openPgliteDb, translateSql, type Db } from '../src/db.js';
import {
  registerUser, dailyCheckin, awardPoints, verifiedReferralCount,
  spinWheel, openMysteryBox, unlockState,
  awardTaka, requestWithdrawal, setWithdrawalStatus, claimTaskReward,
  startOfferView, claimOfferView, weeklyLeaderboard, getUserById,
} from '../src/services.js';
import { createApp } from '../src/app.js';
import { createBackup } from '../src/backup.js';
import { gunzipSync } from 'node:zlib';

// Postgres-mode suite: the SAME service layer and the SAME SQLite-dialect
// SQL, executed against a real Postgres engine (PGlite) through the PG
// adapter. These are automated tests — not live verification against Neon.
let lite: PGlite;
let db: Db;

beforeEach(async () => {
  lite = new PGlite();
  db = await openPgliteDb(lite);
}, 60_000);

afterEach(async () => {
  await lite.close();
});

const alice = { id: 1001, first_name: 'Alice' };
const bob = { id: 1002, first_name: 'Bob' };

describe('translateSql', () => {
  it('translates the dialect constructs used by the codebase', () => {
    expect(translateSql('SELECT * FROM users WHERE telegram_id = ?')).toBe('SELECT * FROM users WHERE telegram_id = $1');
    expect(translateSql("INSERT OR IGNORE INTO reward_config (key, value) VALUES (?, ?)"))
      .toBe('INSERT INTO reward_config (key, value) VALUES ($1, $2) ON CONFLICT DO NOTHING');
    expect(translateSql('INSERT INTO users (telegram_id) VALUES (?)'))
      .toBe('INSERT INTO users (telegram_id) VALUES ($1) RETURNING id');
    expect(translateSql("UPDATE users SET updated_at=datetime('now') WHERE id=?"))
      .toBe("UPDATE users SET updated_at=to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS') WHERE id=$1");
    expect(translateSql("SELECT 1 FROM t WHERE created_at >= datetime('now','-7 days')"))
      .toBe("SELECT 1 FROM t WHERE created_at >= to_char((now() - interval '7 days') AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')");
    expect(translateSql("SELECT COUNT(*) c FROM daily_checkins WHERE checkin_date = date('now')"))
      .toBe("SELECT COUNT(*) c FROM daily_checkins WHERE checkin_date = to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD')");
    expect(translateSql('UPDATE users SET longest_streak=MAX(longest_streak, ?) WHERE id=?'))
      .toBe('UPDATE users SET longest_streak=GREATEST(longest_streak, $1) WHERE id=$2');
  });
});

describe('pg mode: registration, referrals, check-in', () => {
  it('registers a user and verifies the referral after first check-in, paying once', async () => {
    const a = await registerUser(db, alice);
    const b = await registerUser(db, bob, a.referral_code);
    expect(b.referred_by_user_id).toBe(a.id);
    expect(await verifiedReferralCount(db, a.id)).toBe(0);
    await dailyCheckin(db, b.id);
    expect(await verifiedReferralCount(db, a.id)).toBe(1);
    const aAfter = await getUserById(db, a.id);
    expect(aAfter?.points_balance).toBe(50); // referral_points default
    expect(aAfter?.balance_taka).toBe(95); // referral_reward_taka default
    await dailyCheckin(db, b.id); // same-day second check-in: no double pay
    expect((await getUserById(db, a.id))?.points_balance).toBe(50);
  });

  it('check-in streak increments across days (GREATEST translation)', async () => {
    const u = await registerUser(db, alice);
    await dailyCheckin(db, u.id, '2026-01-01');
    const r = await dailyCheckin(db, u.id, '2026-01-02');
    expect(r.streak).toBe(2);
    expect((await getUserById(db, u.id))?.longest_streak).toBe(2);
  });
});

describe('pg mode: money paths', () => {
  it('points ledger is append-only and cannot go negative', async () => {
    const u = await registerUser(db, alice);
    await awardPoints(db, u.id, 250, 'test');
    const after = await getUserById(db, u.id);
    expect(after?.points_balance).toBe(250);
    expect(after?.total_earned).toBe(250);
    expect(after?.level).toBe(2);
    await expect(db.run('UPDATE point_transactions SET amount=999 WHERE user_id=?', u.id)).rejects.toThrow(/append-only/);
    await expect(db.run('DELETE FROM point_transactions WHERE user_id=?', u.id)).rejects.toThrow(/append-only/);
    await expect(awardPoints(db, u.id, -251, 'test')).rejects.toThrow();
  });

  it('wallet ledger is append-only and cannot go negative', async () => {
    const u = await registerUser(db, alice);
    await awardTaka(db, u.id, 100, 'test');
    await expect(awardTaka(db, u.id, -101, 'test')).rejects.toThrow();
    await expect(db.run('DELETE FROM wallet_transactions WHERE user_id=?', u.id)).rejects.toThrow(/append-only/);
    await expect(db.run('UPDATE wallet_transactions SET amount=1 WHERE user_id=?', u.id)).rejects.toThrow(/append-only/);
  });

  async function richUser() {
    const referrer = await registerUser(db, { id: 2000, first_name: 'Referrer' });
    for (let i = 0; i < 20; i++) {
      const friend = await registerUser(db, { id: 3000 + i, first_name: `Friend${i}` }, referrer.referral_code);
      await dailyCheckin(db, friend.id);
    }
    return (await getUserById(db, referrer.id))!;
  }

  it('withdraw deducts on request; rejection refunds exactly once; paid does not', async () => {
    const u = await richUser();
    expect(u.balance_taka).toBe(1900); // 20 x 95 Taka referral rewards
    const w1 = await requestWithdrawal(db, u.id, 'nagad', '01712345678', 1900);
    expect(w1.status).toBe('pending');
    expect((await getUserById(db, u.id))?.balance_taka).toBe(0);
    await setWithdrawalStatus(db, w1.id, 'rejected');
    expect((await getUserById(db, u.id))?.balance_taka).toBe(1900);
    await expect(setWithdrawalStatus(db, w1.id, 'paid')).rejects.toThrow(/already rejected/);
    const w2 = await requestWithdrawal(db, u.id, 'rocket', '01712345678', 1900);
    await setWithdrawalStatus(db, w2.id, 'paid');
    expect((await getUserById(db, u.id))?.balance_taka).toBe(0);
  });

  it('task reward pays once, then cooldown blocks an instant second claim', async () => {
    const u = await registerUser(db, alice);
    await db.run("UPDATE tasks SET is_active=1, target_chat='@somechannel' WHERE id=1");
    const r = await claimTaskReward(db, u.id, 1, new Date('2026-01-01T00:00:00Z'));
    expect(r.reward).toBe(50);
    expect((await getUserById(db, u.id))?.balance_taka).toBe(50);
    await expect(claimTaskReward(db, u.id, 1, new Date('2026-01-01T01:00:00Z'))).rejects.toThrow(/cooldown/);
  });
});

describe('pg mode: spin, mystery, offers, leaderboard', () => {
  it('spin is limited to once per day; mystery stays locked without referrals', async () => {
    const u = await registerUser(db, alice);
    const r = await spinWheel(db, u.id, () => 0);
    expect(r.points).toBe(5);
    await expect(spinWheel(db, u.id)).rejects.toThrow(/already used/);
    await expect(openMysteryBox(db, u.id)).rejects.toThrow(/locked/);
    expect((await unlockState(db, u.id)).tiers[1].unlocked).toBe(false);
  });

  it('offer view pays only after the wait, exactly once', async () => {
    const u = await registerUser(db, alice);
    const info = await db.run(
      "INSERT INTO campaigns (network,title,description,destination_url,countries,is_active) VALUES ('adsterra','Test Offer','d','https://example.com/offer','[]',1)",
    );
    const cid = info.lastInsertRowid!;
    const t0 = new Date('2026-01-01T00:00:00Z');
    const s = await startOfferView(db, u.id, cid, t0);
    await expect(claimOfferView(db, u.id, s.sessionId, new Date(t0.getTime() + 29_000))).rejects.toThrow(/more seconds/);
    const r = await claimOfferView(db, u.id, s.sessionId, new Date(t0.getTime() + 30_000));
    expect(r.points).toBe(5);
    await expect(claimOfferView(db, u.id, s.sessionId, new Date(t0.getTime() + 60_000))).rejects.toThrow(/already claimed/);
  });

  it('weekly leaderboard aggregates recent positive transactions', async () => {
    const u = await registerUser(db, alice);
    await awardPoints(db, u.id, 70, 'test');
    const board = await weeklyLeaderboard(db, 10);
    expect(board).toHaveLength(1);
    expect(board[0].points).toBe(70);
    expect(board[0].telegram_id).toBe(1001);
  });
});

describe('pg mode: API + backup', () => {
  it('API works end-to-end on Postgres (health, dev-auth profile)', async () => {
    const app = createApp(db);
    const agent = request(app as never);
    expect((await agent.get('/health')).status).toBe(200);
    const me = await agent.get('/api/me').set('x-dev-telegram-id', '555').set('x-dev-name', 'Dev');
    expect(me.status).toBe(200);
    expect(me.body.balanceTaka).toBe(0);
    const checkin = await agent.post('/api/checkin').set('x-dev-telegram-id', '555').set('x-dev-name', 'Dev');
    expect(checkin.status).toBe(200);
    expect(checkin.body.profile.points).toBe(45 + 10); // checkin_points + first_checkin achievement
  });

  it('backup returns a .tar.gz with a verifiable Postgres logical export', async () => {
    const u = await registerUser(db, alice);
    await awardPoints(db, u.id, 30, 'test');
    const { filename, data } = await createBackup(db);
    expect(filename).toMatch(/clickgrow-backup-\d{8}-\d{6}\.tar\.gz/);
    const tar = gunzipSync(data).toString('latin1');
    expect(tar).toContain('clickgrow.pg.json');
    expect(tar).toContain('backup-info.json');
    expect(tar).toContain('"tableCounts"');
    expect(tar).toContain('"users": 1');
    expect(tar).toContain('"point_transactions": 1');
  });
});
