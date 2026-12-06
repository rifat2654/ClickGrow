import { randomBytes } from 'node:crypto';
import type { Db } from './db.js';
import { getConfigInt, getConfigJson } from './db.js';
import type { TelegramUser } from './telegramVerify.js';

export interface UserRow {
  id: number;
  telegram_id: number;
  username: string | null;
  first_name: string;
  last_name: string | null;
  language_code: string | null;
  country: string | null;
  referral_code: string;
  referred_by_user_id: number | null;
  points_balance: number;
  balance_taka: number;
  total_earned: number;
  level: number;
  current_streak: number;
  longest_streak: number;
  last_checkin_date: string | null;
  is_banned: number;
  fraud_score: number;
  created_at: string;
}

export function todayUtc(): string {
  return new Date().toISOString().slice(0, 10);
}
export function yesterdayUtc(): string {
  return new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
}
export function levelFor(totalEarned: number): number {
  return Math.floor(Math.sqrt(totalEarned / 100)) + 1;
}

async function newReferralCode(db: Db): Promise<string> {
  for (let i = 0; i < 10; i++) {
    const code = 'cg' + randomBytes(5).toString('hex'); // e.g. cg1a2b3c4d5e
    const exists = await db.get('SELECT 1 FROM users WHERE referral_code = ?', code);
    if (!exists) return code;
  }
  throw new Error('Could not generate referral code');
}

export async function getUserByTelegramId(db: Db, telegramId: number): Promise<UserRow | null> {
  return (await db.get<UserRow>('SELECT * FROM users WHERE telegram_id = ?', telegramId)) ?? null;
}
export async function getUserById(db: Db, id: number): Promise<UserRow | null> {
  return (await db.get<UserRow>('SELECT * FROM users WHERE id = ?', id)) ?? null;
}

/**
 * Registers (or refreshes) a Telegram user.
 * - referralCode comes from the /start deep-link payload.
 * - Self-referrals and unknown codes are ignored.
 * - A user can only ever have ONE referrer (UNIQUE + first-write wins).
 */
export async function registerUser(db: Db, tg: TelegramUser, referralCode?: string | null): Promise<UserRow> {
  return db.tx(async (tx) => {
    const existing = await getUserByTelegramId(tx, tg.id);
    if (existing) {
      await tx.run(
        "UPDATE users SET username=?, first_name=?, last_name=?, language_code=?, updated_at=datetime('now') WHERE id=?",
        tg.username ?? null, tg.first_name, tg.last_name ?? null, tg.language_code ?? null, existing.id,
      );
      return (await getUserById(tx, existing.id))!;
    }

    let referrerId: number | null = null;
    if (referralCode) {
      const referrer = await tx.get<UserRow>('SELECT * FROM users WHERE referral_code = ?', referralCode.trim());
      if (referrer && referrer.telegram_id !== tg.id && !referrer.is_banned) referrerId = referrer.id;
    }

    const code = await newReferralCode(tx);
    const info = await tx.run(
      `INSERT INTO users (telegram_id, username, first_name, last_name, language_code, referral_code, referred_by_user_id)
       VALUES (?,?,?,?,?,?,?)`,
      tg.id, tg.username ?? null, tg.first_name, tg.last_name ?? null, tg.language_code ?? null, code, referrerId,
    );
    const user = (await getUserById(tx, info.lastInsertRowid!))!;

    if (referrerId) {
      await tx.run("INSERT OR IGNORE INTO referrals (referrer_user_id, referred_user_id, status) VALUES (?,?, 'pending')", referrerId, user.id);
    }
    return user;
  });
}

/** The ONLY way points change. Writes ledger + balance in one transaction. */
export async function awardPoints(db: Db, userId: number, amount: number, type: string, referenceId?: string, note?: string): Promise<number> {
  return db.tx(async (tx) => {
    const user = await getUserById(tx, userId);
    if (!user) throw new Error('User not found');
    const newBalance = user.points_balance + amount;
    if (newBalance < 0) throw new Error('Insufficient points');
    const newTotal = amount > 0 ? user.total_earned + amount : user.total_earned;
    await tx.run(
      "UPDATE users SET points_balance=?, total_earned=?, level=?, updated_at=datetime('now') WHERE id=?",
      newBalance, newTotal, levelFor(newTotal), userId,
    );
    await tx.run(
      'INSERT INTO point_transactions (user_id, amount, balance_after, type, reference_id, note) VALUES (?,?,?,?,?,?)',
      userId, amount, newBalance, type, referenceId ?? null, note ?? null,
    );
    return newBalance;
  });
}

/** The ONLY way Taka balance changes. Writes wallet ledger + balance in one transaction. */
export async function awardTaka(db: Db, userId: number, amount: number, type: string, referenceId?: string, note?: string): Promise<number> {
  return db.tx(async (tx) => {
    const user = await getUserById(tx, userId);
    if (!user) throw new Error('User not found');
    const newBalance = user.balance_taka + amount;
    if (newBalance < 0) throw new Error('Insufficient Taka balance');
    await tx.run("UPDATE users SET balance_taka=?, updated_at=datetime('now') WHERE id=?", newBalance, userId);
    await tx.run(
      'INSERT INTO wallet_transactions (user_id, amount, balance_after, type, reference_id, note) VALUES (?,?,?,?,?,?)',
      userId, amount, newBalance, type, referenceId ?? null, note ?? null,
    );
    return newBalance;
  });
}

export type WithdrawMethod = 'bkash' | 'nagad' | 'rocket';
export interface WithdrawalRow {
  id: number; user_id: number; method: WithdrawMethod; account_number: string;
  amount: number; status: string; admin_note: string | null; created_at: string; processed_at: string | null;
}

/**
 * Creates a withdraw request. Eligibility (server-enforced):
 * verified referrals >= min_withdraw_referrals AND balance >= amount >= min_withdraw_taka.
 * The amount is deducted immediately; a rejection refunds it in full.
 */
export async function requestWithdrawal(db: Db, userId: number, method: WithdrawMethod, accountNumber: string, amount: number): Promise<WithdrawalRow> {
  return db.tx(async (tx) => {
    const user = await getUserById(tx, userId);
    if (!user) throw new Error('User not found');
    if (!/^[0-9+\- ]{11,15}$/.test(accountNumber.trim())) throw new Error('সঠিক মোবাইল নম্বর দিন (কমপক্ষে ১১ ডিজিট)।');
    const minAmount = await getConfigInt(tx, 'min_withdraw_taka');
    const minRefs = await getConfigInt(tx, 'min_withdraw_referrals');
    if (!Number.isInteger(amount) || amount < minAmount) throw new Error(`সর্বনিম্ন উইথড্র ${minAmount} টাকা।`);
    if (amount > user.balance_taka) throw new Error(`আপনার ব্যালেন্সে এত টাকা নেই (ব্যালেন্স: ${user.balance_taka} টাকা)।`);
    const refsNow = await verifiedReferralCount(tx, userId);
    if (refsNow < minRefs) throw new Error(`উইথড্র করতে কমপক্ষে ${minRefs}টি ভেরিফাইড রেফার লাগবে (আপনার আছে ${refsNow}টি)।`);
    const pending = await tx.get<{ c: number }>("SELECT COUNT(*) AS c FROM withdrawals WHERE user_id=? AND status IN ('pending','approved')", userId);
    if ((pending?.c ?? 0) > 0) throw new Error('আপনার একটি উইথড্র রিকোয়েস্ট ইতিমধ্যে অপেক্ষমাণ আছে।');
    await awardTaka(tx, userId, -amount, 'withdraw_hold', undefined, `Withdraw request via ${method}`);
    const info = await tx.run('INSERT INTO withdrawals (user_id, method, account_number, amount) VALUES (?,?,?,?)', userId, method, accountNumber.trim(), amount);
    return (await tx.get<WithdrawalRow>('SELECT * FROM withdrawals WHERE id=?', info.lastInsertRowid!))!;
  });
}

/** Admin decision on a withdrawal. Rejection refunds the held amount exactly once. */
export async function setWithdrawalStatus(db: Db, withdrawalId: number, status: 'approved' | 'paid' | 'rejected', adminNote?: string): Promise<WithdrawalRow> {
  return db.tx(async (tx) => {
    const w = await tx.get<WithdrawalRow>('SELECT * FROM withdrawals WHERE id=?', withdrawalId);
    if (!w) throw new Error('Withdrawal not found');
    if (w.status === 'paid' || w.status === 'rejected') throw new Error(`Withdrawal already ${w.status}`);
    if (status === 'rejected') await awardTaka(tx, w.user_id, w.amount, 'withdraw_refund', String(w.id), 'Withdraw request rejected — refund');
    await tx.run("UPDATE withdrawals SET status=?, admin_note=?, processed_at=datetime('now') WHERE id=?", status, adminNote ?? null, withdrawalId);
    return (await tx.get<WithdrawalRow>('SELECT * FROM withdrawals WHERE id=?', withdrawalId))!;
  });
}

export interface TaskRow {
  id: number; title: string; description: string; type: string; target_chat: string | null;
  target_url: string | null; reward_taka: number; cooldown_hours: number; is_active: number;
}

/** Claims a task reward after the caller has verified completion (e.g. channel membership). Enforces cooldown. */
export async function claimTaskReward(db: Db, userId: number, taskId: number, now = new Date()): Promise<{ reward: number }> {
  return db.tx(async (tx) => {
    const task = await tx.get<TaskRow>('SELECT * FROM tasks WHERE id=? AND is_active=1', taskId);
    if (!task) throw new Error('Task not available');
    const last = await tx.get<{ created_at: string }>('SELECT created_at FROM user_task_claims WHERE user_id=? AND task_id=? ORDER BY id DESC LIMIT 1', userId, taskId);
    if (last) {
      const lastTime = new Date(last.created_at.replace(' ', 'T') + 'Z').getTime();
      const nextAllowed = lastTime + task.cooldown_hours * 3600_000;
      if (now.getTime() < nextAllowed) throw new Error(`Task on cooldown. Try again after ${new Date(nextAllowed).toISOString()}`);
    }
    const stamp = now.toISOString().replace('T', ' ').slice(0, 19);
    await tx.run('INSERT INTO user_task_claims (user_id, task_id, reward_taka, created_at) VALUES (?,?,?,?)', userId, taskId, task.reward_taka, stamp);
    if (task.reward_taka > 0) await awardTaka(tx, userId, task.reward_taka, 'task', String(taskId), task.title);
    return { reward: task.reward_taka };
  });
}

// ---------- timed sponsored-offer views ----------

export interface OfferViewRow {
  id: number; user_id: number; campaign_id: number;
  started_at: string; claimed_at: string | null; points_awarded: number;
}

interface CampaignRow { id: number; title: string; destination_url: string }

function stampOf(d: Date): string { return d.toISOString().replace('T', ' ').slice(0, 19); }
function parseStamp(s: string): number { return new Date(s.replace(' ', 'T') + 'Z').getTime(); }

export async function offerCooldownSecondsLeft(db: Db, userId: number, campaignId: number, now = new Date()): Promise<number> {
  const last = await db.get<{ claimed_at: string }>(
    'SELECT claimed_at FROM offer_views WHERE user_id=? AND campaign_id=? AND claimed_at IS NOT NULL ORDER BY id DESC LIMIT 1',
    userId, campaignId,
  );
  if (!last) return 0;
  const next = parseStamp(last.claimed_at) + (await getConfigInt(db, 'offer_cooldown_hours')) * 3600_000;
  return Math.max(0, Math.ceil((next - now.getTime()) / 1000));
}

export async function startOfferView(db: Db, userId: number, campaignId: number, now = new Date()):
  Promise<{ sessionId: number; url: string; waitSeconds: number; rewardPoints: number }> {
  return db.tx(async (tx) => {
    const campaign = await tx.get<CampaignRow>('SELECT * FROM campaigns WHERE id=? AND is_active=1', campaignId);
    if (!campaign) throw new Error('Offer not available');
    const left = await offerCooldownSecondsLeft(tx, userId, campaignId, now);
    if (left > 0) throw new Error(`Offer on cooldown. Try again in ${Math.ceil(left / 3600)}h`);
    const info = await tx.run('INSERT INTO offer_views (user_id, campaign_id, started_at) VALUES (?,?,?)', userId, campaignId, stampOf(now));
    return {
      sessionId: info.lastInsertRowid!,
      url: campaign.destination_url,
      waitSeconds: await getConfigInt(tx, 'offer_wait_seconds'),
      rewardPoints: await getConfigInt(tx, 'offer_reward_points'),
    };
  });
}

export async function claimOfferView(db: Db, userId: number, sessionId: number, now = new Date()):
  Promise<{ points: number; pointsBalance: number }> {
  return db.tx(async (tx) => {
    const s = await tx.get<OfferViewRow>('SELECT * FROM offer_views WHERE id=? AND user_id=?', sessionId, userId);
    if (!s) throw new Error('Viewing session not found');
    if (s.claimed_at) throw new Error('Reward already claimed for this view');
    const wait = await getConfigInt(tx, 'offer_wait_seconds');
    const elapsed = (now.getTime() - parseStamp(s.started_at)) / 1000;
    if (elapsed < wait) throw new Error(`Please keep the offer open for ${Math.ceil(wait - elapsed)} more seconds`);
    if ((await offerCooldownSecondsLeft(tx, userId, s.campaign_id, now)) > 0) throw new Error('Offer on cooldown');
    const points = await getConfigInt(tx, 'offer_reward_points');
    const campaign = await tx.get<{ title: string }>('SELECT title FROM campaigns WHERE id=?', s.campaign_id);
    const balance = await awardPoints(tx, userId, points, 'offer_view', String(s.campaign_id), campaign?.title ?? 'Sponsored offer');
    await tx.run('UPDATE offer_views SET claimed_at=?, points_awarded=? WHERE id=?', stampOf(now), points, sessionId);
    return { points, pointsBalance: balance };
  });
}

export async function verifiedReferralCount(db: Db, userId: number): Promise<number> {
  const row = await db.get<{ c: number }>("SELECT COUNT(*) AS c FROM referrals WHERE referrer_user_id = ? AND status = 'verified'", userId);
  return row?.c ?? 0;
}

export interface UnlockState {
  verifiedReferrals: number;
  tiers: Array<{ key: string; name: string; required: number; unlocked: boolean; progress: number }>;
}

export async function unlockState(db: Db, userId: number): Promise<UnlockState> {
  const count = await verifiedReferralCount(db, userId);
  const tiers = [
    { key: 'exclusive', name: 'Exclusive Features', required: await getConfigInt(db, 'unlock_exclusive_referrals') },
    { key: 'mystery', name: 'Mystery Rewards', required: await getConfigInt(db, 'unlock_mystery_referrals') },
    { key: 'vip', name: 'VIP Club', required: await getConfigInt(db, 'unlock_vip_referrals') },
  ].map((t) => ({
    ...t,
    unlocked: count >= t.required,
    progress: Math.min(100, Math.round((count / t.required) * 100)),
  }));
  return { verifiedReferrals: count, tiers };
}

/** Marks a pending referral verified (after first check-in) and pays the referrer once. */
export async function verifyReferralIfPending(db: Db, referredUserId: number): Promise<void> {
  await db.tx(async (tx) => {
    const ref = await tx.get<{ id: number; referrer_user_id: number; reward_paid: number }>(
      "SELECT * FROM referrals WHERE referred_user_id = ? AND status = 'pending'",
      referredUserId,
    );
    if (!ref) return;
    await tx.run("UPDATE referrals SET status='verified', verified_at=datetime('now') WHERE id=?", ref.id);
    if (!ref.reward_paid) {
      await awardPoints(tx, ref.referrer_user_id, await getConfigInt(tx, 'referral_points'), 'referral', String(ref.id), 'Verified referral reward');
      await awardTaka(tx, ref.referrer_user_id, await getConfigInt(tx, 'referral_reward_taka'), 'referral', String(ref.id), 'Verified referral reward (Taka)');
      await tx.run('UPDATE referrals SET reward_paid = 1 WHERE id = ?', ref.id);
    }
    await checkAchievements(tx, ref.referrer_user_id);
  });
}

export interface CheckinResult {
  alreadyCheckedIn: boolean;
  streak: number;
  pointsAwarded: number;
}

export async function dailyCheckin(db: Db, userId: number, date = todayUtc()): Promise<CheckinResult> {
  return db.tx(async (tx) => {
    const user = await getUserById(tx, userId);
    if (!user) throw new Error('User not found');
    const existing = await tx.get('SELECT * FROM daily_checkins WHERE user_id=? AND checkin_date=?', userId, date);
    if (existing) return { alreadyCheckedIn: true, streak: user.current_streak, pointsAwarded: 0 };

    const streak = user.last_checkin_date === yesterdayUtcFrom(date) ? user.current_streak + 1 : 1;
    const base = await getConfigInt(tx, 'checkin_points');
    const bonus = Math.min(await getConfigInt(tx, 'streak_bonus_cap'), Math.max(0, streak - 1) * (await getConfigInt(tx, 'streak_bonus_per_day')));
    const points = base + bonus;

    await tx.run('INSERT INTO daily_checkins (user_id, checkin_date, streak_day, points_awarded) VALUES (?,?,?,?)', userId, date, streak, points);
    await tx.run('UPDATE users SET current_streak=?, longest_streak=MAX(longest_streak, ?), last_checkin_date=? WHERE id=?', streak, streak, date, userId);
    await awardPoints(tx, userId, points, 'checkin', date, `Daily check-in, streak day ${streak}`);
    await verifyReferralIfPending(tx, userId);
    await checkAchievements(tx, userId);
    return { alreadyCheckedIn: false, streak, pointsAwarded: points };
  });
}

function yesterdayUtcFrom(dateStr: string): string {
  return new Date(new Date(dateStr + 'T00:00:00Z').getTime() - 86_400_000).toISOString().slice(0, 10);
}

async function claimsToday(db: Db, userId: number, type: 'spin' | 'mystery', date = todayUtc()): Promise<number> {
  const row = await db.get<{ c: number }>('SELECT COUNT(*) AS c FROM reward_claims WHERE user_id=? AND reward_type=? AND claim_date=?', userId, type, date);
  return row?.c ?? 0;
}

export async function spinWheel(db: Db, userId: number, rng: () => number = Math.random): Promise<{ points: number }> {
  return db.tx(async (tx) => {
    if ((await claimsToday(tx, userId, 'spin')) >= (await getConfigInt(tx, 'spin_daily_limit')))
      throw new Error('Spin already used today. Come back tomorrow.');
    const prizes = await getConfigJson<number[]>(tx, 'spin_prizes');
    const weights = await getConfigJson<number[]>(tx, 'spin_weights');
    const total = weights.reduce((a, b) => a + b, 0);
    let roll = rng() * total;
    let idx = 0;
    for (let i = 0; i < weights.length; i++) {
      roll -= weights[i];
      if (roll <= 0) { idx = i; break; }
      idx = i;
    }
    const points = prizes[idx] ?? 0;
    await tx.run("INSERT INTO reward_claims (user_id, reward_type, points_awarded, claim_date) VALUES (?, 'spin', ?, ?)", userId, points, todayUtc());
    if (points > 0) await awardPoints(tx, userId, points, 'spin', todayUtc(), 'Spin wheel');
    await checkAchievements(tx, userId);
    return { points };
  });
}

export async function dailyStates(db: Db, userId: number): Promise<{ checkedInToday: boolean; spinUsedToday: boolean }> {
  const user = await getUserById(db, userId);
  return {
    checkedInToday: user?.last_checkin_date === todayUtc(),
    spinUsedToday: (await claimsToday(db, userId, 'spin')) >= (await getConfigInt(db, 'spin_daily_limit')),
  };
}

export async function openMysteryBox(db: Db, userId: number, rng: () => number = Math.random): Promise<{ points: number }> {
  return db.tx(async (tx) => {
    const required = await getConfigInt(tx, 'mystery_required_referrals');
    if ((await verifiedReferralCount(tx, userId)) < required)
      throw new Error(`Mystery Box is locked. You need ${required} verified referrals.`);
    if ((await claimsToday(tx, userId, 'mystery')) >= (await getConfigInt(tx, 'mystery_daily_limit')))
      throw new Error('Mystery Box already opened today. Come back tomorrow.');
    const min = await getConfigInt(tx, 'mystery_min');
    const max = await getConfigInt(tx, 'mystery_max');
    const points = min + Math.floor(rng() * (max - min + 1));
    await tx.run("INSERT INTO reward_claims (user_id, reward_type, points_awarded, claim_date) VALUES (?, 'mystery', ?, ?)", userId, points, todayUtc());
    await awardPoints(tx, userId, points, 'mystery', todayUtc(), 'Mystery box');
    await checkAchievements(tx, userId);
    return { points };
  });
}

export async function checkAchievements(db: Db, userId: number): Promise<string[]> {
  return db.tx(async (tx) => {
    const user = await getUserById(tx, userId);
    if (!user) return [];
    const checkinCount = (await tx.get<{ c: number }>('SELECT COUNT(*) AS c FROM daily_checkins WHERE user_id=?', userId))?.c ?? 0;
    const metrics: Record<string, number> = {
      checkins: checkinCount,
      streak: user.longest_streak,
      verified_referrals: await verifiedReferralCount(tx, userId),
      total_earned: user.total_earned,
    };
    const all = await tx.all<{ id: number; code: string; points: number; criteria_type: string; criteria_value: number }>('SELECT * FROM achievements');
    const unlocked: string[] = [];
    for (const a of all) {
      if ((metrics[a.criteria_type] ?? 0) < a.criteria_value) continue;
      const res = await tx.run('INSERT OR IGNORE INTO user_achievements (user_id, achievement_id) VALUES (?,?)', userId, a.id);
      if (res.changes > 0) {
        unlocked.push(a.code);
        if (a.points > 0) {
          // Award without re-entering checkAchievements to avoid recursion.
          const u = (await getUserById(tx, userId))!;
          const nb = u.points_balance + a.points;
          const nt = u.total_earned + a.points;
          await tx.run('UPDATE users SET points_balance=?, total_earned=?, level=? WHERE id=?', nb, nt, levelFor(nt), userId);
          await tx.run(
            'INSERT INTO point_transactions (user_id, amount, balance_after, type, reference_id, note) VALUES (?,?,?,?,?,?)',
            userId, a.points, nb, 'achievement', a.code, 'Achievement unlocked',
          );
        }
      }
    }
    return unlocked;
  });
}

export async function weeklyLeaderboard(db: Db, limit = 20): Promise<Array<{ telegram_id: number; username: string | null; first_name: string; points: number }>> {
  return db.all(
    `SELECT u.telegram_id, u.username, u.first_name, COALESCE(SUM(t.amount),0) AS points
       FROM point_transactions t JOIN users u ON u.id = t.user_id
       WHERE t.amount > 0 AND t.created_at >= datetime('now','-7 days')
       GROUP BY u.id ORDER BY points DESC LIMIT ?`,
    limit,
  );
}

export async function referralLeaderboard(db: Db, limit = 20): Promise<Array<{ telegram_id: number; username: string | null; first_name: string; referrals: number }>> {
  return db.all(
    `SELECT u.telegram_id, u.username, u.first_name, COUNT(*) AS referrals
       FROM referrals r JOIN users u ON u.id = r.referrer_user_id
       WHERE r.status='verified' GROUP BY u.id ORDER BY referrals DESC LIMIT ?`,
    limit,
  );
}

export function isValidHttpsUrl(value: string): boolean {
  try {
    const u = new URL(value);
    return u.protocol === 'https:' && !!u.hostname;
  } catch {
    return false;
  }
}

/** Fraud heuristic: many signups referred by one user in a short window raises the referrer's fraud_score. */
export async function flagRapidReferrals(db: Db, referrerUserId: number): Promise<void> {
  await db.tx(async (tx) => {
    const row = await tx.get<{ c: number }>("SELECT COUNT(*) AS c FROM referrals WHERE referrer_user_id=? AND created_at >= datetime('now','-1 hour')", referrerUserId);
    if ((row?.c ?? 0) >= 10) {
      await tx.run('UPDATE users SET fraud_score = fraud_score + 10 WHERE id=?', referrerUserId);
    }
  });
}
