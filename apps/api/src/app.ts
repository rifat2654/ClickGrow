import express, { type NextFunction, type Request, type Response } from 'express';
import cors from 'cors';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import type { Db } from './db.js';
import { getConfig, getConfigInt, getConfigJson } from './db.js';
import { config } from './config.js';
import { verifyInitData, type TelegramUser } from './telegramVerify.js';
import {
  awardPoints, claimOfferView, claimTaskReward, dailyCheckin, dailyStates, flagRapidReferrals, getUserById, getUserByTelegramId,
  isValidHttpsUrl, offerCooldownSecondsLeft, openMysteryBox, referralLeaderboard, registerUser, requestWithdrawal,
  setWithdrawalStatus, spinWheel, startOfferView, unlockState, verifiedReferralCount, weeklyLeaderboard,
  type TaskRow, type UserRow,
} from './services.js';
import { getConfig as getCfg } from './db.js';
import { createBackup } from './backup.js';

declare global {
  namespace Express {
    interface Request { user?: UserRow; }
  }
}

// ---------- simple in-memory rate limiter ----------
function rateLimit(max: number, windowMs: number) {
  const hits = new Map<string, number[]>();
  return (req: Request, res: Response, next: NextFunction) => {
    const key = `${req.ip}:${req.path}`;
    const now = Date.now();
    const list = (hits.get(key) ?? []).filter((t) => now - t < windowMs);
    if (list.length >= max) return res.status(429).json({ error: 'Too many requests. Slow down.' });
    list.push(now);
    hits.set(key, list);
    next();
  };
}

function safeEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a); const bb = Buffer.from(b);
  return ba.length === bb.length && timingSafeEqual(ba, bb);
}

export function createApp(db: Db) {
  const app = express();
  app.use(cors());
  app.use(express.json({ limit: '64kb' }));
  app.use(rateLimit(120, 15 * 60 * 1000));

  // ---------- auth ----------
  function auth(req: Request, res: Response, next: NextFunction) {
    const initData = (req.header('x-telegram-init-data') ?? req.header('authorization')?.replace(/^tma /, '')) ?? '';
    if (initData) {
      const tg = verifyInitData(initData, config.botToken);
      if (!tg) return res.status(401).json({ error: 'Invalid Telegram initData' });
      const user = registerUser(db, tg);
      if (user.is_banned) return res.status(403).json({ error: 'Account banned' });
      req.user = user;
      return next();
    }
    if (config.allowDevAuth) {
      const devId = req.header('x-dev-telegram-id');
      if (devId) {
        const tg: TelegramUser = { id: Number(devId), first_name: req.header('x-dev-name') ?? 'Dev User', username: req.header('x-dev-username') ?? undefined };
        const user = registerUser(db, tg);
        if (user.is_banned) return res.status(403).json({ error: 'Account banned' });
        req.user = user;
        return next();
      }
    }
    return res.status(401).json({ error: 'Authentication required' });
  }

  function adminAuth(req: Request, res: Response, next: NextFunction) {
    const secret = req.header('x-admin-secret') ?? '';
    if (config.adminSecret && secret && safeEqual(secret, config.adminSecret)) {
      (req as Request & { adminRef?: string }).adminRef = 'secret';
      return next();
    }
    // Fall through to Telegram auth, then check admin ID list
    auth(req, res, () => {
      if (req.user && config.adminTelegramIds.includes(req.user.telegram_id)) {
        (req as Request & { adminRef?: string }).adminRef = String(req.user.telegram_id);
        return next();
      }
      return res.status(403).json({ error: 'Admin access required' });
    });
  }

  function audit(req: Request, action: string, details: unknown) {
    const ref = (req as Request & { adminRef?: string }).adminRef ?? 'unknown';
    db.prepare('INSERT INTO admin_audit_log (admin_ref, action, details) VALUES (?,?,?)')
      .run(ref, action, JSON.stringify(details ?? {}));
  }

  function profile(user: UserRow) {
    const unlocks = unlockState(db, user.id);
    return {
      id: user.id, telegramId: user.telegram_id, username: user.username,
      firstName: user.first_name, lastName: user.last_name,
      points: user.points_balance, totalEarned: user.total_earned, level: user.level,
      currentStreak: user.current_streak, longestStreak: user.longest_streak,
      balanceTaka: user.balance_taka,
      referralCode: user.referral_code,
      referralLink: `https://t.me/${config.botUsername}?start=${user.referral_code}`,
      verifiedReferrals: unlocks.verifiedReferrals, unlocks: unlocks.tiers,
      ...dailyStates(db, user.id),
      createdAt: user.created_at,
    };
  }

  // ---------- public ----------
  app.get('/health', (_req, res) => res.json({ ok: true, service: 'clickgrow-api' }));

  app.get('/api/campaigns', (req, res) => {
    const country = (req.query.country as string | undefined)?.toUpperCase();
    const rows = db.prepare('SELECT * FROM campaigns WHERE is_active=1 ORDER BY sort_order, id').all() as Array<Record<string, unknown>>;
    const filtered = rows.filter((c) => {
      const countries = JSON.parse(String(c.countries || '[]')) as string[];
      return countries.length === 0 || !country || countries.includes(country);
    });
    res.json(filtered.map((c) => ({
      id: c.id, network: c.network, title: c.title, description: c.description,
      imageUrl: c.image_url, url: c.destination_url, sponsored: true, label: 'Sponsored',
    })));
  });

  app.get('/api/leaderboard', (_req, res) => {
    res.json({ weeklyPoints: weeklyLeaderboard(db), topReferrers: referralLeaderboard(db) });
  });

  // ---------- user ----------
  app.get('/api/me', auth, (req, res) => res.json(profile(req.user!)));

  app.post('/api/register-referral', auth, (req, res) => {
    // Registration already happened in auth; this endpoint lets the Mini App
    // report a start param seen on first open (idempotent).
    const code = z.object({ referralCode: z.string().max(64).optional() }).parse(req.body ?? {});
    const user = req.user!;
    if (code.referralCode && !user.referred_by_user_id && user.telegram_id) {
      const referrer = db.prepare('SELECT * FROM users WHERE referral_code=?').get(code.referralCode) as UserRow | undefined;
      if (referrer && referrer.id !== user.id) {
        const res2 = db.prepare('UPDATE users SET referred_by_user_id=? WHERE id=? AND referred_by_user_id IS NULL').run(referrer.id, user.id);
        if (res2.changes > 0) {
          db.prepare("INSERT OR IGNORE INTO referrals (referrer_user_id, referred_user_id, status) VALUES (?,?,'pending')").run(referrer.id, user.id);
          flagRapidReferrals(db, referrer.id);
        }
      }
    }
    res.json(profile(getUserById(db, user.id)!));
  });

  app.post('/api/checkin', auth, rateLimit(10, 60 * 1000), (req, res) => {
    try { res.json({ ...dailyCheckin(db, req.user!.id), profile: profile(getUserById(db, req.user!.id)!) }); }
    catch (e) { res.status(400).json({ error: (e as Error).message }); }
  });

  app.post('/api/spin', auth, rateLimit(10, 60 * 1000), (req, res) => {
    try { res.json({ ...spinWheel(db, req.user!.id), profile: profile(getUserById(db, req.user!.id)!) }); }
    catch (e) { res.status(400).json({ error: (e as Error).message }); }
  });

  app.post('/api/mystery', auth, rateLimit(10, 60 * 1000), (req, res) => {
    try { res.json({ ...openMysteryBox(db, req.user!.id), profile: profile(getUserById(db, req.user!.id)!) }); }
    catch (e) { res.status(400).json({ error: (e as Error).message }); }
  });

  app.get('/api/referrals', auth, (req, res) => {
    const rows = db.prepare(
      `SELECT r.status, r.created_at, r.verified_at, u.first_name, u.username
       FROM referrals r JOIN users u ON u.id = r.referred_user_id
       WHERE r.referrer_user_id=? ORDER BY r.created_at DESC LIMIT 100`,
    ).all(req.user!.id);
    res.json({ verified: verifiedReferralCount(db, req.user!.id), history: rows, unlocks: unlockState(db, req.user!.id) });
  });

  app.get('/api/transactions', auth, (req, res) => {
    const rows = db.prepare('SELECT * FROM point_transactions WHERE user_id=? ORDER BY id DESC LIMIT 50').all(req.user!.id);
    res.json(rows);
  });

  app.get('/api/achievements', auth, (req, res) => {
    const rows = db.prepare(
      `SELECT a.*, CASE WHEN ua.user_id IS NULL THEN 0 ELSE 1 END AS unlocked, ua.unlocked_at
       FROM achievements a LEFT JOIN user_achievements ua ON ua.achievement_id=a.id AND ua.user_id=? ORDER BY a.criteria_value`,
    ).all(req.user!.id);
    res.json(rows);
  });

  // ---------- wallet, withdraw, tasks ----------
  app.get('/api/wallet', auth, (req, res) => {
    const u = req.user!;
    res.json({
      balanceTaka: u.balance_taka,
      verifiedReferrals: verifiedReferralCount(db, u.id),
      minWithdrawTaka: getConfigInt(db, 'min_withdraw_taka'),
      minWithdrawReferrals: getConfigInt(db, 'min_withdraw_referrals'),
      referralRewardTaka: getConfigInt(db, 'referral_reward_taka'),
      notice: getCfg(db, 'withdraw_notice'),
      history: db.prepare('SELECT * FROM wallet_transactions WHERE user_id=? ORDER BY id DESC LIMIT 50').all(u.id),
    });
  });

  app.get('/api/withdrawals', auth, (req, res) => {
    res.json(db.prepare('SELECT * FROM withdrawals WHERE user_id=? ORDER BY id DESC LIMIT 50').all(req.user!.id));
  });

  app.post('/api/withdraw', auth, rateLimit(5, 60 * 1000), (req, res) => {
    const body = z.object({
      method: z.enum(['bkash', 'nagad', 'rocket']),
      accountNumber: z.string().min(11).max(15),
      amount: z.number().int().positive(),
    }).parse(req.body);
    try {
      const w = requestWithdrawal(db, req.user!.id, body.method, body.accountNumber, body.amount);
      res.status(201).json({ withdrawal: w, profile: profile(getUserById(db, req.user!.id)!) });
    } catch (e) { res.status(400).json({ error: (e as Error).message }); }
  });

  app.get('/api/tasks', auth, (req, res) => {
    const rows = db.prepare('SELECT * FROM tasks WHERE is_active=1 ORDER BY id').all() as unknown as TaskRow[];
    res.json(rows.map((t) => ({
      id: t.id, title: t.title, description: t.description, type: t.type,
      targetUrl: t.target_url ?? (t.target_chat ? `https://t.me/${t.target_chat.replace(/^@/, '')}` : null),
      rewardTaka: t.reward_taka, cooldownHours: t.cooldown_hours,
    })));
  });

  app.post('/api/tasks/:id/check-join', auth, rateLimit(10, 60 * 1000), async (req, res) => {
    const task = db.prepare('SELECT * FROM tasks WHERE id=? AND is_active=1').get(Number(req.params.id)) as unknown as TaskRow | undefined;
    if (!task) return res.status(404).json({ error: 'Task not available' });
    if (task.type !== 'join_channel' || !task.target_chat) return res.status(400).json({ error: 'This task cannot be auto-verified' });
    if (!config.botToken) return res.status(503).json({ error: 'Bot token not configured on server' });
    try {
      const tgRes = await fetch(`https://api.telegram.org/bot${config.botToken}/getChatMember?chat_id=${encodeURIComponent(task.target_chat)}&user_id=${req.user!.telegram_id}`);
      const data = (await tgRes.json()) as { ok: boolean; result?: { status: string } };
      const status = data.result?.status;
      if (!data.ok || !status || ['left', 'kicked'].includes(status))
        return res.status(400).json({ error: 'You have not joined the channel yet. Join first, then tap Check Join.' });
      const r = claimTaskReward(db, req.user!.id, task.id);
      return res.json({ ...r, profile: profile(getUserById(db, req.user!.id)!) });
    } catch (e) { return res.status(400).json({ error: (e as Error).message }); }
  });

  app.get('/api/public-info', (_req, res) => {
    res.json({
      paymentProofUrl: getCfg(db, 'payment_proof_url') || null,
      youtubeUrl: getCfg(db, 'youtube_url') || null,
      rulesText: getCfg(db, 'rules_text'),
      withdrawNotice: getCfg(db, 'withdraw_notice'),
    });
  });

  app.get('/api/config', auth, (_req, res) => {
    res.json({
      checkinPoints: getConfigInt(db, 'checkin_points'),
      referralPoints: getConfigInt(db, 'referral_points'),
      spinDailyLimit: getConfigInt(db, 'spin_daily_limit'),
      spinPrizes: getConfigJson<number[]>(db, 'spin_prizes'),
      mysteryRequiredReferrals: getConfigInt(db, 'mystery_required_referrals'),
      offerRewardPoints: getConfigInt(db, 'offer_reward_points'),
      offerWaitSeconds: getConfigInt(db, 'offer_wait_seconds'),
      offerCooldownHours: getConfigInt(db, 'offer_cooldown_hours'),
    });
  });

  app.get('/api/offers/status', auth, (req, res) => {
    const rows = db.prepare('SELECT id FROM campaigns WHERE is_active=1').all() as Array<{ id: number }>;
    res.json(rows.map((r) => ({ campaignId: r.id, cooldownSecondsLeft: offerCooldownSecondsLeft(db, req.user!.id, r.id) })));
  });

  app.post('/api/campaigns/:id/start', auth, rateLimit(10, 60 * 1000), (req, res) => {
    try { res.json(startOfferView(db, req.user!.id, Number(req.params.id))); }
    catch (e) { res.status(400).json({ error: (e as Error).message }); }
  });

  app.post('/api/campaigns/:id/claim', auth, rateLimit(10, 60 * 1000), (req, res) => {
    const body = z.object({ sessionId: z.number().int() }).parse(req.body ?? {});
    try { res.json(claimOfferView(db, req.user!.id, body.sessionId)); }
    catch (e) { res.status(400).json({ error: (e as Error).message }); }
  });

  // ---------- admin ----------
  app.get('/api/admin/backup', adminAuth, (req, res) => {
    try {
      const { filename, data } = createBackup(db);
      audit(req, 'backup.download', { filename, bytes: data.length });
      res.setHeader('Content-Type', 'application/gzip');
      res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
      res.setHeader('Content-Length', String(data.length));
      return res.send(data);
    } catch (e) {
      console.error('[backup] failed', e);
      return res.status(500).json({ error: 'Backup failed on the server' });
    }
  });

  app.get('/api/admin/stats', adminAuth, (_req, res) => {
    const one = (sql: string) => (db.prepare(sql).get() as { c: number }).c;
    res.json({
      users: one('SELECT COUNT(*) c FROM users'),
      verifiedReferrals: one("SELECT COUNT(*) c FROM referrals WHERE status='verified'"),
      pendingReferrals: one("SELECT COUNT(*) c FROM referrals WHERE status='pending'"),
      pointsIssued: one('SELECT COALESCE(SUM(amount),0) c FROM point_transactions WHERE amount>0'),
      checkinsToday: one("SELECT COUNT(*) c FROM daily_checkins WHERE checkin_date = date('now')"),
      activeCampaigns: one('SELECT COUNT(*) c FROM campaigns WHERE is_active=1'),
      flaggedUsers: one('SELECT COUNT(*) c FROM users WHERE fraud_score >= 10'),
    });
  });

  app.get('/api/admin/users', adminAuth, (req, res) => {
    const limit = Math.min(200, Number(req.query.limit ?? 50));
    res.json(db.prepare('SELECT id, telegram_id, username, first_name, points_balance, total_earned, level, current_streak, is_banned, fraud_score, created_at FROM users ORDER BY id DESC LIMIT ?').all(limit));
  });

  app.post('/api/admin/users/:id/ban', adminAuth, (req, res) => {
    const body = z.object({ banned: z.boolean() }).parse(req.body);
    db.prepare('UPDATE users SET is_banned=? WHERE id=?').run(body.banned ? 1 : 0, Number(req.params.id));
    audit(req, 'user.ban', { userId: req.params.id, banned: body.banned });
    res.json({ ok: true });
  });

  app.post('/api/admin/users/:id/adjust-points', adminAuth, (req, res) => {
    const body = z.object({ amount: z.number().int().min(-100000).max(100000), note: z.string().max(200).optional() }).parse(req.body);
    try {
      const balance = awardPoints(db, Number(req.params.id), body.amount, 'admin_adjust', undefined, body.note ?? 'Admin adjustment');
      audit(req, 'user.adjust_points', { userId: req.params.id, amount: body.amount });
      res.json({ ok: true, balance });
    } catch (e) { res.status(400).json({ error: (e as Error).message }); }
  });

  app.get('/api/admin/campaigns', adminAuth, (_req, res) => {
    res.json(db.prepare('SELECT * FROM campaigns ORDER BY sort_order, id').all());
  });

  const campaignSchema = z.object({
    network: z.string().min(1).max(50),
    title: z.string().min(1).max(120),
    description: z.string().max(500).default(''),
    imageUrl: z.string().url().optional().nullable(),
    destinationUrl: z.string().refine(isValidHttpsUrl, 'destinationUrl must be a valid https:// URL'),
    countries: z.array(z.string().length(2)).default([]),
    isActive: z.boolean().default(false),
    sortOrder: z.number().int().default(0),
  });

  app.post('/api/admin/campaigns', adminAuth, (req, res) => {
    const c = campaignSchema.parse(req.body);
    const info = db.prepare(
      `INSERT INTO campaigns (network,title,description,image_url,destination_url,countries,is_active,is_sponsored,sort_order)
       VALUES (?,?,?,?,?,?,?,1,?)`,
    ).run(c.network, c.title, c.description, c.imageUrl ?? null, c.destinationUrl, JSON.stringify(c.countries.map((x) => x.toUpperCase())), c.isActive ? 1 : 0, c.sortOrder);
    audit(req, 'campaign.create', { id: info.lastInsertRowid, network: c.network });
    res.status(201).json({ id: Number(info.lastInsertRowid) });
  });

  app.put('/api/admin/campaigns/:id', adminAuth, (req, res) => {
    const c = campaignSchema.parse(req.body);
    const info = db.prepare(
      `UPDATE campaigns SET network=?,title=?,description=?,image_url=?,destination_url=?,countries=?,is_active=?,sort_order=?,updated_at=datetime('now') WHERE id=?`,
    ).run(c.network, c.title, c.description, c.imageUrl ?? null, c.destinationUrl, JSON.stringify(c.countries.map((x) => x.toUpperCase())), c.isActive ? 1 : 0, c.sortOrder, Number(req.params.id));
    // A typed-in ID that does not exist must not silently "succeed":
    // previously this always returned {ok:true} even when nothing was updated.
    if (info.changes === 0) return res.status(404).json({ error: `Campaign #${req.params.id} does not exist` });
    audit(req, 'campaign.update', { id: req.params.id });
    res.json({ ok: true });
  });

  app.delete('/api/admin/campaigns/:id', adminAuth, (req, res) => {
    const info = db.prepare('DELETE FROM campaigns WHERE id=?').run(Number(req.params.id));
    if (info.changes === 0) return res.status(404).json({ error: `Campaign #${req.params.id} does not exist` });
    audit(req, 'campaign.delete', { id: req.params.id });
    res.json({ ok: true });
  });

  app.get('/api/admin/config', adminAuth, (_req, res) => {
    res.json(db.prepare('SELECT key, value FROM reward_config ORDER BY key').all());
  });

  app.put('/api/admin/config', adminAuth, (req, res) => {
    const body = z.object({ values: z.record(z.string(), z.string().max(500)) }).parse(req.body);
    const allowed = new Set((db.prepare('SELECT key FROM reward_config').all() as Array<{ key: string }>).map((r) => r.key));
    for (const [k, v] of Object.entries(body.values)) {
      if (!allowed.has(k)) return res.status(400).json({ error: `Unknown config key: ${k}` });
      if (k.endsWith('_points') || k.endsWith('_taka') || k.includes('limit') || k.includes('referrals') || k === 'mystery_min' || k === 'mystery_max' || k === 'checkin_points') {
        if (!/^\d+$/.test(v)) return res.status(400).json({ error: `Config ${k} must be a non-negative integer` });
      }
      db.prepare("UPDATE reward_config SET value=?, updated_at=datetime('now') WHERE key=?").run(v, k);
    }
    audit(req, 'config.update', body.values);
    res.json({ ok: true });
  });

  app.get('/api/admin/withdrawals', adminAuth, (req, res) => {
    const status = req.query.status as string | undefined;
    const rows = status
      ? db.prepare(`SELECT w.*, u.first_name, u.username, u.telegram_id FROM withdrawals w JOIN users u ON u.id=w.user_id WHERE w.status=? ORDER BY w.id DESC LIMIT 100`).all(status)
      : db.prepare(`SELECT w.*, u.first_name, u.username, u.telegram_id FROM withdrawals w JOIN users u ON u.id=w.user_id ORDER BY w.id DESC LIMIT 100`).all();
    res.json(rows);
  });

  app.post('/api/admin/withdrawals/:id/status', adminAuth, (req, res) => {
    const body = z.object({ status: z.enum(['approved', 'paid', 'rejected']), note: z.string().max(200).optional() }).parse(req.body);
    try {
      const w = setWithdrawalStatus(db, Number(req.params.id), body.status, body.note);
      audit(req, 'withdrawal.status', { id: req.params.id, status: body.status });
      res.json(w);
    } catch (e) { res.status(400).json({ error: (e as Error).message }); }
  });

  app.get('/api/admin/tasks', adminAuth, (_req, res) => {
    res.json(db.prepare('SELECT * FROM tasks ORDER BY id').all());
  });

  const taskSchema = z.object({
    title: z.string().min(1).max(120),
    description: z.string().max(500).default(''),
    type: z.enum(['join_channel', 'custom']).default('join_channel'),
    targetChat: z.string().max(100).optional().nullable(),
    targetUrl: z.string().url().optional().nullable(),
    rewardTaka: z.number().int().min(0).max(100000),
    cooldownHours: z.number().int().min(0).max(8760).default(12),
    isActive: z.boolean().default(false),
  });

  app.post('/api/admin/tasks', adminAuth, (req, res) => {
    const t = taskSchema.parse(req.body);
    const info = db.prepare('INSERT INTO tasks (title,description,type,target_chat,target_url,reward_taka,cooldown_hours,is_active) VALUES (?,?,?,?,?,?,?,?)')
      .run(t.title, t.description, t.type, t.targetChat ?? null, t.targetUrl ?? null, t.rewardTaka, t.cooldownHours, t.isActive ? 1 : 0);
    audit(req, 'task.create', { id: info.lastInsertRowid });
    res.status(201).json({ id: Number(info.lastInsertRowid) });
  });

  app.put('/api/admin/tasks/:id', adminAuth, (req, res) => {
    const t = taskSchema.parse(req.body);
    db.prepare('UPDATE tasks SET title=?,description=?,type=?,target_chat=?,target_url=?,reward_taka=?,cooldown_hours=?,is_active=? WHERE id=?')
      .run(t.title, t.description, t.type, t.targetChat ?? null, t.targetUrl ?? null, t.rewardTaka, t.cooldownHours, t.isActive ? 1 : 0, Number(req.params.id));
    audit(req, 'task.update', { id: req.params.id });
    res.json({ ok: true });
  });

  app.delete('/api/admin/tasks/:id', adminAuth, (req, res) => {
    db.prepare('DELETE FROM tasks WHERE id=?').run(Number(req.params.id));
    audit(req, 'task.delete', { id: req.params.id });
    res.json({ ok: true });
  });

  app.get('/api/admin/fraud', adminAuth, (_req, res) => {
    res.json(db.prepare('SELECT id, telegram_id, username, first_name, fraud_score, is_banned, created_at FROM users WHERE fraud_score > 0 ORDER BY fraud_score DESC LIMIT 100').all());
  });

  // ---------- Mini App (served by the same origin as the API) ----------
  // The Mini App calls relative /api URLs, so it only works when served
  // from the same service as the API — a split host (API on Railway +
  // Mini App on Cloudflare Pages) would break every API call. Serve the
  // built web app (apps/web/dist) from here when it exists; in tests or
  // before the web build, this block is simply skipped.
  const webDistCandidates = [
    process.env.WEB_DIST,
    resolve(process.cwd(), 'apps/web/dist'),
    resolve(process.cwd(), 'web/dist'),
    join(dirname(fileURLToPath(import.meta.url)), '..', 'web', 'dist'),
    join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'web', 'dist'),
  ].filter((p): p is string => Boolean(p));
  const webDist = webDistCandidates.find((p) => existsSync(join(p, 'index.html')));
  if (webDist) {
    app.use(express.static(webDist));
    // SPA fallback for Mini App routes — never swallow /api or /health.
    app.get('*', (req, res, next) => {
      if (req.path.startsWith('/api') || req.path.startsWith('/health')) return next();
      res.sendFile(join(webDist, 'index.html'));
    });
  }

  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof z.ZodError) return res.status(400).json({ error: 'Invalid input', details: err.issues });
    console.error(err);
    return res.status(500).json({ error: 'Internal server error' });
  });

  return app;
}

export { getConfig };
