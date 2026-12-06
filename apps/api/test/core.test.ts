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
beforeEach(async () => { db = await openDb(':memory:'); });

const alice = { id: 1001, first_name: 'Alice' };
const bob = { id: 1002, first_name: 'Bob' };

describe('registration & referrals', () => {
  it('creates a user with a unique referral code', async () => {
    const u = await registerUser(db, alice);
    expect(u.referral_code).toMatch(/^cg[0-9a-f]+$/);
    expect(u.points_balance).toBe(0);
  });

  it('tracks a referral and prevents self-referral', async () => {
    const a = await registerUser(db, alice);
    const b = await registerUser(db, bob, a.referral_code);
    expect(b.referred_by_user_id).toBe(a.id);
    // Bob trying to register again with his own code changes nothing
    const b2 = await registerUser(db, bob, b.referral_code);
    expect(b2.referred_by_user_id).toBe(a.id);
  });

  it('referral becomes verified only after first check-in, and pays referrer once', async () => {
    const a = await registerUser(db, alice);
    const b = await registerUser(db, bob, a.referral_code);
    expect(await verifiedReferralCount(db, a.id)).toBe(0);
    await dailyCheckin(db, b.id);
    expect(await verifiedReferralCount(db, a.id)).toBe(1);
    const aAfter = await registerUser(db, alice);
    expect(aAfter.points_balance).toBe(50); // referral_points default
    await dailyCheckin(db, b.id); // second check-in same day: no double pay
    expect((await registerUser(db, alice)).points_balance).toBe(50);
  });
});

describe('points ledger', () => {
  it('awardPoints writes ledger and updates balance/level', async () => {
    const u = await registerUser(db, alice);
    await awardPoints(db, u.id, 250, 'test');
    const after = await registerUser(db, alice);
    expect(after.points_balance).toBe(250);
    expect(after.total_earned).toBe(250);
    expect(after.level).toBe(2);
    const rows = await db.all('SELECT * FROM point_transactions WHERE user_id=?', u.id);
    expect(rows).toHaveLength(1);
  });

  it('ledger is append-only', async () => {
    const u = await registerUser(db, alice);
    await awardPoints(db, u.id, 10, 'test');
    await expect(db.run('UPDATE point_transactions SET amount=999 WHERE user_id=?', u.id)).rejects.toThrow();
    await expect(db.run('DELETE FROM point_transactions WHERE user_id=?', u.id)).rejects.toThrow();
  });

  it('cannot go negative', async () => {
    const u = await registerUser(db, alice);
    await expect(awardPoints(db, u.id, -5, 'test')).rejects.toThrow();
  });
});

describe('check-in & streak', () => {
  it('second check-in same day gives 0 extra points', async () => {
    const u = await registerUser(db, alice);
    const r1 = await dailyCheckin(db, u.id, '2026-01-01');
    const r2 = await dailyCheckin(db, u.id, '2026-01-01');
    expect(r1.alreadyCheckedIn).toBe(false);
    expect(r2.alreadyCheckedIn).toBe(true);
    expect(r2.pointsAwarded).toBe(0);
  });
  it('streak increments on consecutive days', async () => {
    const u = await registerUser(db, alice);
    await dailyCheckin(db, u.id, '2026-01-01');
    const r = await dailyCheckin(db, u.id, '2026-01-02');
    expect(r.streak).toBe(2);
  });
});

describe('spin & mystery', () => {
  it('spin is limited to once per day and pays the rolled prize', async () => {
    const u = await registerUser(db, alice);
    const r = await spinWheel(db, u.id, () => 0); // first weight bucket -> first prize (no zero prize: every spin wins)
    expect(r.points).toBe(5);
    await expect(spinWheel(db, u.id)).rejects.toThrow(/already used/);
  });
  it('mystery box is locked before 10 verified referrals', async () => {
    const u = await registerUser(db, alice);
    await expect(openMysteryBox(db, u.id)).rejects.toThrow(/locked/);
    expect((await unlockState(db, u.id)).tiers[1].unlocked).toBe(false);
  });
});

describe('taka wallet, withdraw & tasks', () => {
  async function richUser() {
    // Referrer with 20 verified referrals: 20 x 95 Taka = 1900 Taka (defaults)
    const referrer = await registerUser(db, { id: 2000, first_name: 'Referrer' });
    for (let i = 0; i < 20; i++) {
      const friend = await registerUser(db, { id: 3000 + i, first_name: `Friend${i}` }, referrer.referral_code);
      await dailyCheckin(db, friend.id);
    }
    return registerUser(db, { id: 2000, first_name: 'Referrer' });
  }

  it('verified referrals pay Taka into the wallet', async () => {
    const u = await richUser();
    expect(u.balance_taka).toBe(1900);
    expect(await verifiedReferralCount(db, u.id)).toBe(20);
  });

  it('withdraw enforces minimum referrals, minimum amount, and deducts on request', async () => {
    const poor = await registerUser(db, alice);
    await awardTaka(db, poor.id, 5000, 'test');
    await expect(requestWithdrawal(db, poor.id, 'bkash', '01712345678', 2600)).rejects.toThrow(/ভেরিফাইড রেফার লাগবে/);

    const u = await richUser();
    await expect(requestWithdrawal(db, u.id, 'bkash', '01712345678', 50)).rejects.toThrow(/সর্বনিম্ন উইথড্র/);
    await expect(requestWithdrawal(db, u.id, 'bkash', 'not-a-number', 2600)).rejects.toThrow(/সঠিক মোবাইল নম্বর/);
    const w = await requestWithdrawal(db, u.id, 'bkash', '01712345678', 1900);
    expect(w.status).toBe('pending');
    expect((await registerUser(db, { id: 2000, first_name: 'Referrer' })).balance_taka).toBe(0);
    await expect(requestWithdrawal(db, u.id, 'bkash', '01712345678', 1900)).rejects.toThrow();
  });

  it('rejection refunds the held amount; paid does not', async () => {
    const u = await richUser();
    const w1 = await requestWithdrawal(db, u.id, 'nagad', '01712345678', 1900);
    await setWithdrawalStatus(db, w1.id, 'rejected');
    expect((await registerUser(db, { id: 2000, first_name: 'Referrer' })).balance_taka).toBe(1900);
    await expect(setWithdrawalStatus(db, w1.id, 'paid')).rejects.toThrow(/already rejected/);
    const w2 = await requestWithdrawal(db, u.id, 'rocket', '01712345678', 1900);
    await setWithdrawalStatus(db, w2.id, 'paid');
    expect((await registerUser(db, { id: 2000, first_name: 'Referrer' })).balance_taka).toBe(0);
  });

  it('wallet ledger is append-only and cannot go negative', async () => {
    const u = await registerUser(db, alice);
    await awardTaka(db, u.id, 100, 'test');
    await expect(awardTaka(db, u.id, -101, 'test')).rejects.toThrow();
    await expect(db.run('DELETE FROM wallet_transactions WHERE user_id=?', u.id)).rejects.toThrow();
  });

  it('task reward pays once, then cooldown blocks an instant second claim', async () => {
    const u = await registerUser(db, alice);
    await db.run("UPDATE tasks SET is_active=1, target_chat='@somechannel' WHERE id=1");
    const r = await claimTaskReward(db, u.id, 1, new Date('2026-01-01T00:00:00Z'));
    expect(r.reward).toBe(50);
    expect((await registerUser(db, alice)).balance_taka).toBe(50);
    await expect(claimTaskReward(db, u.id, 1, new Date('2026-01-01T01:00:00Z'))).rejects.toThrow(/cooldown/);
    const r2 = await claimTaskReward(db, u.id, 1, new Date('2026-01-01T13:00:00Z'));
    expect(r2.reward).toBe(50);
  });
});

describe('timed offer views', () => {
  async function activeCampaign(): Promise<number> {
    const info = await db.run(
      "INSERT INTO campaigns (network,title,description,destination_url,countries,is_active) VALUES ('adsterra','Test Offer','d','https://example.com/offer','[]',1)",
    );
    return info.lastInsertRowid!;
  }
  const t0 = new Date('2026-01-01T00:00:00Z');

  it('pays the reward only after the full wait, exactly once, then cooldown applies', async () => {
    const u = await registerUser(db, alice);
    const cid = await activeCampaign();
    const s = await startOfferView(db, u.id, cid, t0);
    expect(s.url).toBe('https://example.com/offer');
    expect(s.waitSeconds).toBe(30);
    expect(s.rewardPoints).toBe(5);
    // too early: 29 seconds is not enough
    await expect(claimOfferView(db, u.id, s.sessionId, new Date(t0.getTime() + 29_000))).rejects.toThrow(/more seconds/);
    // exactly at the wait boundary the claim succeeds and pays 5 points
    const r = await claimOfferView(db, u.id, s.sessionId, new Date(t0.getTime() + 30_000));
    expect(r.points).toBe(5);
    expect(r.pointsBalance).toBe(5);
    // the same view cannot be claimed twice
    await expect(claimOfferView(db, u.id, s.sessionId, new Date(t0.getTime() + 60_000))).rejects.toThrow(/already claimed/);
    // a new view is blocked by the 12h cooldown, which later expires
    expect(await offerCooldownSecondsLeft(db, u.id, cid, new Date(t0.getTime() + 60_000))).toBeGreaterThan(0);
    await expect(startOfferView(db, u.id, cid, new Date(t0.getTime() + 60_000))).rejects.toThrow(/cooldown/);
    const s2 = await startOfferView(db, u.id, cid, new Date(t0.getTime() + 13 * 3600_000));
    expect(s2.sessionId).toBeGreaterThan(s.sessionId);
  });

  it('rejects views of inactive campaigns and other users\' sessions', async () => {
    const u = await registerUser(db, alice);
    const other = await registerUser(db, bob);
    const info = await db.run(
      "INSERT INTO campaigns (network,title,description,destination_url,countries,is_active) VALUES ('adsterra','Off','d','https://example.com/x','[]',0)",
    );
    await expect(startOfferView(db, u.id, info.lastInsertRowid!, t0)).rejects.toThrow(/not available/);
    const cid = await activeCampaign();
    const s = await startOfferView(db, u.id, cid, t0);
    await expect(claimOfferView(db, other.id, s.sessionId, new Date(t0.getTime() + 60_000))).rejects.toThrow(/not found/);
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
    await registerUser(db, alice); // ensure the snapshot has real content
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
