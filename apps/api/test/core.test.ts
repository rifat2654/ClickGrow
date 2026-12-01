import { describe, it, expect, beforeEach } from 'vitest';
import request from 'supertest';
import { openDb, type Db } from '../src/db.js';

// supertest is used via dynamic import fallback in app tests below; core logic tested directly.
import {
  registerUser, dailyCheckin, awardPoints, verifiedReferralCount,
  spinWheel, openMysteryBox, unlockState,
  awardTaka, requestWithdrawal, setWithdrawalStatus, claimTaskReward,
  startOfferView, claimOfferView, offerCooldownSecondsLeft,
} from '../src/services.js';
import { verifyInitData, buildInitDataForTest } from '../src/telegramVerify.js';
import { createApp } from '../src/app.js';
import { gunzipSync } from 'node:zlib';

const TOKEN = '123456:test-bot-token-for-tests';
process.env.BOT_TOKEN = TOKEN;
process.env.ALLOW_DEV_AUTH = 'true';

let db: Db;
beforeEach(() => { db = openDb(':memory:'); });

const alice = { id: 1001, first_name: 'Alice' };
const bob = { id: 1002, first_name: 'Bob' };

describe('registration & referrals', () => {
  it('creates a user with a unique referral code', () => {
    const u = registerUser(db, alice);
    expect(u.referral_code).toMatch(/^cg[0-9a-f]+$/);
    expect(u.points_balance).toBe(0);
  });

  it('tracks a referral and prevents self-referral', () => {
    const a = registerUser(db, alice);
    const b = registerUser(db, bob, a.referral_code);
    expect(b.referred_by_user_id).toBe(a.id);
    // Bob trying to register again with his own code changes nothing
    const b2 = registerUser(db, bob, b.referral_code);
    expect(b2.referred_by_user_id).toBe(a.id);
  });

  it('referral becomes verified only after first check-in, and pays referrer once', () => {
    const a = registerUser(db, alice);
    const b = registerUser(db, bob, a.referral_code);
    expect(verifiedReferralCount(db, a.id)).toBe(0);
    dailyCheckin(db, b.id);
    expect(verifiedReferralCount(db, a.id)).toBe(1);
    const aAfter = registerUser(db, alice);
    expect(aAfter.points_balance).toBe(50); // referral_points default
    dailyCheckin(db, b.id); // second check-in same day: no double pay
    expect(registerUser(db, alice).points_balance).toBe(50);
  });
});

describe('points ledger', () => {
  it('awardPoints writes ledger and updates balance/level', () => {
    const u = registerUser(db, alice);
    awardPoints(db, u.id, 250, 'test');
    const after = registerUser(db, alice);
    expect(after.points_balance).toBe(250);
    expect(after.total_earned).toBe(250);
    expect(after.level).toBe(2);
    const rows = db.prepare('SELECT * FROM point_transactions WHERE user_id=?').all(u.id) as unknown[];
    expect(rows).toHaveLength(1);
  });

  it('ledger is append-only', () => {
    const u = registerUser(db, alice);
    awardPoints(db, u.id, 10, 'test');
    expect(() => db.prepare("UPDATE point_transactions SET amount=999 WHERE user_id=?").run(u.id)).toThrow();
    expect(() => db.prepare('DELETE FROM point_transactions WHERE user_id=?').run(u.id)).toThrow();
  });

  it('cannot go negative', () => {
    const u = registerUser(db, alice);
    expect(() => awardPoints(db, u.id, -5, 'test')).toThrow();
  });
});

describe('check-in & streak', () => {
  it('second check-in same day gives 0 extra points', () => {
    const u = registerUser(db, alice);
    const r1 = dailyCheckin(db, u.id, '2026-01-01');
    const r2 = dailyCheckin(db, u.id, '2026-01-01');
    expect(r1.alreadyCheckedIn).toBe(false);
    expect(r2.alreadyCheckedIn).toBe(true);
    expect(r2.pointsAwarded).toBe(0);
  });
  it('streak increments on consecutive days', () => {
    const u = registerUser(db, alice);
    dailyCheckin(db, u.id, '2026-01-01');
    const r = dailyCheckin(db, u.id, '2026-01-02');
    expect(r.streak).toBe(2);
  });
});

describe('spin & mystery', () => {
  it('spin is limited to once per day and pays the rolled prize', () => {
    const u = registerUser(db, alice);
    const r = spinWheel(db, u.id, () => 0); // first weight bucket -> first prize (no zero prize: every spin wins)
    expect(r.points).toBe(5);
    expect(() => spinWheel(db, u.id)).toThrow(/already used/);
  });
  it('mystery box is locked before 10 verified referrals', () => {
    const u = registerUser(db, alice);
    expect(() => openMysteryBox(db, u.id)).toThrow(/locked/);
    expect(unlockState(db, u.id).tiers[1].unlocked).toBe(false);
  });
});

describe('taka wallet, withdraw & tasks', () => {
  function richUser() {
    // Referrer with 20 verified referrals: 20 x 95 Taka = 1900 Taka (defaults)
    const referrer = registerUser(db, { id: 2000, first_name: 'Referrer' });
    for (let i = 0; i < 20; i++) {
      const friend = registerUser(db, { id: 3000 + i, first_name: `Friend${i}` }, referrer.referral_code);
      dailyCheckin(db, friend.id);
    }
    return registerUser(db, { id: 2000, first_name: 'Referrer' });
  }

  it('verified referrals pay Taka into the wallet', () => {
    const u = richUser();
    expect(u.balance_taka).toBe(1900);
    expect(verifiedReferralCount(db, u.id)).toBe(20);
  });

  it('withdraw enforces minimum referrals, minimum amount, and deducts on request', () => {
    const poor = registerUser(db, alice);
    awardTaka(db, poor.id, 5000, 'test');
    expect(() => requestWithdrawal(db, poor.id, 'bkash', '01712345678', 2600)).toThrow(/ভেরিফাইড রেফার লাগবে/);

    const u = richUser();
    expect(() => requestWithdrawal(db, u.id, 'bkash', '01712345678', 50)).toThrow(/সর্বনিম্ন উইথড্র/);
    expect(() => requestWithdrawal(db, u.id, 'bkash', 'not-a-number', 2600)).toThrow(/সঠিক মোবাইল নম্বর/);
    const w = requestWithdrawal(db, u.id, 'bkash', '01712345678', 1900);
    expect(w.status).toBe('pending');
    expect(registerUser(db, { id: 2000, first_name: 'Referrer' }).balance_taka).toBe(0);
    expect(() => requestWithdrawal(db, u.id, 'bkash', '01712345678', 1900)).toThrow();
  });

  it('rejection refunds the held amount; paid does not', () => {
    const u = richUser();
    const w1 = requestWithdrawal(db, u.id, 'nagad', '01712345678', 1900);
    setWithdrawalStatus(db, w1.id, 'rejected');
    expect(registerUser(db, { id: 2000, first_name: 'Referrer' }).balance_taka).toBe(1900);
    expect(() => setWithdrawalStatus(db, w1.id, 'paid')).toThrow(/already rejected/);
    const w2 = requestWithdrawal(db, u.id, 'rocket', '01712345678', 1900);
    setWithdrawalStatus(db, w2.id, 'paid');
    expect(registerUser(db, { id: 2000, first_name: 'Referrer' }).balance_taka).toBe(0);
  });

  it('wallet ledger is append-only and cannot go negative', () => {
    const u = registerUser(db, alice);
    awardTaka(db, u.id, 100, 'test');
    expect(() => awardTaka(db, u.id, -101, 'test')).toThrow();
    expect(() => db.prepare('DELETE FROM wallet_transactions WHERE user_id=?').run(u.id)).toThrow();
  });

  it('task reward pays once, then cooldown blocks an instant second claim', () => {
    const u = registerUser(db, alice);
    db.prepare("UPDATE tasks SET is_active=1, target_chat='@somechannel' WHERE id=1").run();
    const r = claimTaskReward(db, u.id, 1, new Date('2026-01-01T00:00:00Z'));
    expect(r.reward).toBe(50);
    expect(registerUser(db, alice).balance_taka).toBe(50);
    expect(() => claimTaskReward(db, u.id, 1, new Date('2026-01-01T01:00:00Z'))).toThrow(/cooldown/);
    const r2 = claimTaskReward(db, u.id, 1, new Date('2026-01-01T13:00:00Z'));
    expect(r2.reward).toBe(50);
  });
});

describe('timed offer views', () => {
  function activeCampaign(): number {
    const info = db.prepare(
      "INSERT INTO campaigns (network,title,description,destination_url,countries,is_active) VALUES ('adsterra','Test Offer','d','https://example.com/offer','[]',1)",
    ).run();
    return Number(info.lastInsertRowid);
  }
  const t0 = new Date('2026-01-01T00:00:00Z');

  it('pays the reward only after the full wait, exactly once, then cooldown applies', () => {
    const u = registerUser(db, alice);
    const cid = activeCampaign();
    const s = startOfferView(db, u.id, cid, t0);
    expect(s.url).toBe('https://example.com/offer');
    expect(s.waitSeconds).toBe(30);
    expect(s.rewardPoints).toBe(5);
    // too early: 29 seconds is not enough
    expect(() => claimOfferView(db, u.id, s.sessionId, new Date(t0.getTime() + 29_000))).toThrow(/more seconds/);
    // exactly at the wait boundary the claim succeeds and pays 5 points
    const r = claimOfferView(db, u.id, s.sessionId, new Date(t0.getTime() + 30_000));
    expect(r.points).toBe(5);
    expect(r.pointsBalance).toBe(5);
    // the same view cannot be claimed twice
    expect(() => claimOfferView(db, u.id, s.sessionId, new Date(t0.getTime() + 60_000))).toThrow(/already claimed/);
    // a new view is blocked by the 12h cooldown, which later expires
    expect(offerCooldownSecondsLeft(db, u.id, cid, new Date(t0.getTime() + 60_000))).toBeGreaterThan(0);
    expect(() => startOfferView(db, u.id, cid, new Date(t0.getTime() + 60_000))).toThrow(/cooldown/);
    const s2 = startOfferView(db, u.id, cid, new Date(t0.getTime() + 13 * 3600_000));
    expect(s2.sessionId).toBeGreaterThan(s.sessionId);
  });

  it('rejects views of inactive campaigns and other users\' sessions', () => {
    const u = registerUser(db, alice);
    const other = registerUser(db, bob);
    const info = db.prepare(
      "INSERT INTO campaigns (network,title,description,destination_url,countries,is_active) VALUES ('adsterra','Off','d','https://example.com/x','[]',0)",
    ).run();
    expect(() => startOfferView(db, u.id, Number(info.lastInsertRowid), t0)).toThrow(/not available/);
    const cid = activeCampaign();
    const s = startOfferView(db, u.id, cid, t0);
    expect(() => claimOfferView(db, other.id, s.sessionId, new Date(t0.getTime() + 60_000))).toThrow(/not found/);
  });
});

describe('initData verification', () => {
  it('accepts valid initData and rejects tampered data', () => {
    const good = buildInitDataForTest(alice, TOKEN);
    expect(verifyInitData(good, TOKEN)?.id).toBe(1001);
    const bad = good.replace('Alice', 'Mallory');
    expect(verifyInitData(bad, TOKEN)).toBeNull();
    expect(verifyInitData(good, 'wrong-token')).toBeNull();
  });
});

describe('API', () => {
  it('health + dev-auth profile + campaigns labelling', async () => {
    const app = createApp(db);
    const agent = request(app as never);
    const health = await agent.get('/health');
    expect(health.status).toBe(200);
    const me = await agent.get('/api/me').set('x-dev-telegram-id', '555').set('x-dev-name', 'Dev');
    expect(me.status).toBe(200);
    expect(me.body.referralLink).toContain('https://t.me/');
    const offers = await agent.get('/api/campaigns');
    expect(offers.status).toBe(200);
    expect(Array.isArray(offers.body)).toBe(true); // seeded campaigns are inactive -> empty for users
  });
  it('rejects unauthenticated requests', async () => {
    const app = createApp(db);
    const res = await request(app as never).get('/api/me');
    expect(res.status).toBe(401);
  });
  it('admin routes require admin auth', async () => {
    const app = createApp(db);
    const res = await request(app as never).get('/api/admin/stats');
    expect([401, 403]).toContain(res.status);
  });
  it('backup endpoint rejects unauthenticated requests', async () => {
    const app = createApp(db);
    const res = await request(app as never).get('/api/admin/backup');
    expect([401, 403]).toContain(res.status);
    const wrong = await request(app as never).get('/api/admin/backup').set('x-admin-secret', 'wrong-secret-value');
    expect([401, 403]).toContain(wrong.status);
  });
  it('backup endpoint returns a .tar.gz snapshot for the admin', async () => {
    const app = createApp(db);
    registerUser(db, alice); // ensure the snapshot has real content
    const res = await request(app as never)
      .get('/api/admin/backup')
      .set('x-admin-secret', 'test-admin-secret-12345678')
      .buffer(true)
      .parse((stream: NodeJS.ReadableStream, cb: (err: Error | null, body?: Buffer) => void) => {
        const chunks: Buffer[] = [];
        stream.on('data', (c: Buffer) => chunks.push(c));
        stream.on('end', () => cb(null, Buffer.concat(chunks)));
      });
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('application/gzip');
    expect(res.headers['content-disposition']).toMatch(/clickgrow-backup-\d{8}-\d{6}\.tar\.gz/);
    const body = res.body as Buffer;
    expect(body[0]).toBe(0x1f); // gzip magic
    expect(body[1]).toBe(0x8b);
    const tar = gunzipSync(body).toString('latin1');
    expect(tar).toContain('clickgrow.db');
    expect(tar).toContain('backup-info.json');
    expect(tar).toContain('SQLite format 3'); // the snapshot is a real SQLite file
  });
  it('updating/deleting a non-existent campaign is a 404, not a silent {ok:true}', async () => {
    // Regression: typing an Adsterra-style ID (e.g. 32493576) into the
    // Admin Panel used to PUT to a non-existent campaign and return
    // {ok:true} while creating nothing.
    const app = createApp(db);
    const agent = request(app as never);
    const admin = { 'x-admin-secret': 'test-admin-secret-12345678' };
    const body = { network: 'adsterra', title: 'Adsterra CPA Offer', description: 'd', destinationUrl: 'https://example.com/offer', countries: [], isActive: true, sortOrder: 0 };
    const missing = await agent.put('/api/admin/campaigns/32493576').set(admin).send(body);
    expect(missing.status).toBe(404);
    const delMissing = await agent.delete('/api/admin/campaigns/32493576').set(admin);
    expect(delMissing.status).toBe(404);
    const created = await agent.post('/api/admin/campaigns').set(admin).send(body);
    expect(created.status).toBe(201);
    const updated = await agent.put(`/api/admin/campaigns/${created.body.id}`).set(admin).send({ ...body, title: 'Renamed Offer' });
    expect(updated.status).toBe(200);
    const list = await agent.get('/api/admin/campaigns').set(admin);
    // Seeded placeholder campaigns are also listed; find the one we made.
    const mine = list.body.find((c: { id: number }) => c.id === created.body.id);
    expect(mine.title).toBe('Renamed Offer');
  });
});
