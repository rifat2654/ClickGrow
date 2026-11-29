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

function newReferralCode(db: Db): string {
  for (let i = 0; i < 10; i++) {
    const code = 'cg' + randomBytes(5).toString('hex'); // e.g. cg1a2b3c4d5e
    const exists = db.prepare('SELECT 1 FROM users WHERE referral_code = ?').get(code);
    if (!exists) return code;
  }
  throw new Error('Could not generate referral code');
}

export function getUserByTelegramId(db: Db, telegramId: number): UserRow | null {
  return (db.prepare('SELECT * FROM users WHERE telegram_id = ?').get(telegramId) as unknown as UserRow) ?? null;
}
export function getUserById(db: Db, id: number): UserRow | null {
  return (db.prepare('SELECT * FROM users WHERE id = ?').get(id) as unknown as UserRow) ?? null;
}

/**
 * Registers (or refreshes) a Telegram user.
 * - referralCode comes from the /start deep-link payload.
 * - Self-referrals and unknown codes are ignored.
 * - A user can only ever have ONE referrer (UNIQUE + first-write wins).
 */
export function registerUser(db: Db, tg: TelegramUser, referralCode?: string | null): UserRow {
  const existing = getUserByTelegramId(db, tg.id);
  if (existing) {
    db.prepare('UPDATE users SET username=?, first_name=?, last_name=?, language_code=?, updated_at=datetime(\'now\') WHERE id=?')
      .run(tg.username ?? null, tg.first_name, tg.last_name ?? null, tg.language_code ?? null, existing.id);
    return getUserById(db, existing.id)!;
  }

  let referrerId: number | null = null;
  if (referralCode) {
    const referrer = db
      .prepare('SELECT * FROM users WHERE referral_code = ?')
      .get(referralCode.trim()) as UserRow | undefined;
    if (referrer && referrer.telegram_id !== tg.id && !referrer.is_banned) referrerId = referrer.id;
  }

  const code = newReferralCode(db);
  const info = db
    .prepare(
      `INSERT INTO users (telegram_id, username, first_name, last_name, language_code, referral_code, referred_by_user_id)
       VALUES (?,?,?,?,?,?,?)`,
    )
    .run(tg.id, tg.username ?? null, tg.first_name, tg.last_name ?? null, tg.language_code ?? null, code, referrerId);
  const user = getUserById(db, Number(info.lastInsertRowid))!;

  if (referrerId) {
    db.prepare('INSERT OR IGNORE INTO referrals (referrer_user_id, referred_user_id, status) VALUES (?,?, \'pending\')')
      .run(referrerId, user.id);
  }
  return user;
}

/** The ONLY way points change. Writes ledger + balance in one transaction. */
export function awardPoints(db: Db, userId: number, amount: number, type: string, referenceId?: string, note?: string): number {
  db.exec('BEGIN');
  try {
    const user = getUserById(db, userId);
    if (!user) throw new Error('User not found');
    const newBalance = user.points_balance + amount;
    if (newBalance < 0) throw new Error('Insufficient points');
    const newTotal = amount > 0 ? user.total_earned + amount : user.total_earned;
    db.prepare('UPDATE users SET points_balance=?, total_earned=?, level=?, updated_at=datetime(\'now\') WHERE id=?')
      .run(newBalance, newTotal, levelFor(newTotal), userId);
    db.prepare('INSERT INTO point_transactions (user_id, amount, balance_after, type, reference_id, note) VALUES (?,?,?,?,?,?)')
      .run(userId, amount, newBalance, type, referenceId ?? null, note ?? null);
    db.exec('COMMIT');
    return newBalance;
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

/** The ONLY way Taka balance changes. Writes wallet ledger + balance in one transaction. */
export function awardTaka(db: Db, userId: number, amount: number, type: string, referenceId?: string, note?: string): number {
  db.exec('BEGIN');
  try {
    const user = getUserById(db, userId);
    if (!user) throw new Error('User not found');
    const newBalance = user.balance_taka + amount;
    if (newBalance < 0) throw new Error('Insufficient Taka balance');
    db.prepare("UPDATE users SET balance_taka=?, updated_at=datetime('now') WHERE id=?").run(newBalance, userId);
    db.prepare('INSERT INTO wallet_transactions (user_id, amount, balance_after, type, reference_id, note) VALUES (?,?,?,?,?,?)')
      .run(userId, amount, newBalance, type, referenceId ?? null, note ?? null);
    db.exec('COMMIT');
    return newBalance;
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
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
export function requestWithdrawal(db: Db, userId: number, method: WithdrawMethod, accountNumber: string, amount: number): WithdrawalRow {
  const user = getUserById(db, userId);
  if (!user) throw new Error('User not found');
  if (!/^[0-9+\- ]{11,15}$/.test(accountNumber.trim())) throw new Error('সঠিক মোবাইল নম্বর দিন (কমপক্ষে ১১ ডিজিট)।');
  const minAmount = getConfigInt(db, 'min_withdraw_taka');
  const minRefs = getConfigInt(db, 'min_withdraw_referrals');
  if (!Number.isInteger(amount) || amount < minAmount) throw new Error(`সর্বনিম্ন উইথড্র ${minAmount} টাকা।`);
  if (amount > user.balance_taka) throw new Error(`আপনার ব্যালেন্সে এত টাকা নেই (ব্যালেন্স: ${user.balance_taka} টাকা)।`);
  const refsNow = verifiedReferralCount(db, userId);
  if (refsNow < minRefs) throw new Error(`উইথড্র করতে কমপক্ষে ${minRefs}টি ভেরিফাইড রেফার লাগবে (আপনার আছে ${refsNow}টি)।`);
  const pending = db.prepare("SELECT COUNT(*) AS c FROM withdrawals WHERE user_id=? AND status IN ('pending','approved')").get(userId) as { c: number };
  if (pending.c > 0) throw new Error('আপনার একটি উইথড্র রিকোয়েস্ট ইতিমধ্যে অপেক্ষমাণ আছে।');
  awardTaka(db, userId, -amount, 'withdraw_hold', undefined, `Withdraw request via ${method}`);
  const info = db.prepare('INSERT INTO withdrawals (user_id, method, account_number, amount) VALUES (?,?,?,?)')
    .run(userId, method, accountNumber.trim(), amount);
  return db.prepare('SELECT * FROM withdrawals WHERE id=?').get(Number(info.lastInsertRowid)) as unknown as WithdrawalRow;
}

/** Admin decision on a withdrawal. Rejection refunds the held amount exactly once. */
export function setWithdrawalStatus(db: Db, withdrawalId: number, status: 'approved' | 'paid' | 'rejected', adminNote?: string): WithdrawalRow {
  const w = db.prepare('SELECT * FROM withdrawals WHERE id=?').get(withdrawalId) as unknown as WithdrawalRow | undefined;
  if (!w) throw new Error('Withdrawal not found');
  if (w.status === 'paid' || w.status === 'rejected') throw new Error(`Withdrawal already ${w.status}`);
  if (status === 'rejected') awardTaka(db, w.user_id, w.amount, 'withdraw_refund', String(w.id), 'Withdraw request rejected — refund');
  db.prepare("UPDATE withdrawals SET status=?, admin_note=?, processed_at=datetime('now') WHERE id=?")
    .run(status, adminNote ?? null, withdrawalId);
  return db.prepare('SELECT * FROM withdrawals WHERE id=?').get(withdrawalId) as unknown as WithdrawalRow;
}

export interface TaskRow {
  id: number; title: string; description: string; type: string; target_chat: string | null;
  target_url: string | null; reward_taka: number; cooldown_hours: number; is_active: number;
}

/** Claims a task reward after the caller has verified completion (e.g. channel membership). Enforces cooldown. */
export function claimTaskReward(db: Db, userId: number, taskId: number, now = new Date()): { reward: number } {
  const task = db.prepare('SELECT * FROM tasks WHERE id=? AND is_active=1').get(taskId) as unknown as TaskRow | undefined;
  if (!task) throw new Error('Task not available');
  const last = db.prepare('SELECT created_at FROM user_task_claims WHERE user_id=? AND task_id=? ORDER BY id DESC LIMIT 1')
    .get(userId, taskId) as { created_at: string } | undefined;
  if (last) {
    const lastTime = new Date(last.created_at.replace(' ', 'T') + 'Z').getTime();
    const nextAllowed = lastTime + task.cooldown_hours * 3600_000;
    if (now.getTime() < nextAllowed) throw new Error(`Task on cooldown. Try again after ${new Date(nextAllowed).toISOString()}`);
  }
  const stamp = now.toISOString().replace('T', ' ').slice(0, 19);
  db.prepare('INSERT INTO user_task_claims (user_id, task_id, reward_taka, created_at) VALUES (?,?,?,?)').run(userId, taskId, task.reward_taka, stamp);
  if (task.reward_taka > 0) awardTaka(db, userId, task.reward_taka, 'task', String(taskId), task.title);
  return { reward: task.reward_taka };
}

// ---------- timed sponsored-offer views ----------

export interface OfferViewRow {
  id: number; user_id: number; campaign_id: number;
  started_at: string; claimed_at: string | null; points_awarded: number;
}

interface CampaignRow { id: number; title: string; destination_url: string }

function stampOf(d: Date): string { return d.toISOString().replace('T', ' ').slice(0, 19); }
function parseStamp(s: string): number { return new Date(s.replace(' ', 'T') + 'Z').getTime(); }

export function offerCooldownSecondsLeft(db: Db, userId: number, campaignId: number, now = new Date()): number {
  const last = db.prepare(
    'SELECT claimed_at FROM offer_views WHERE user_id=? AND campaign_id=? AND claimed_at IS NOT NULL ORDER BY id DESC LIMIT 1',
  ).get(userId, campaignId) as { claimed_at: string } | undefined;
  if (!last) return 0;
  const next = parseStamp(last.claimed_at) + getConfigInt(db, 'offer_cooldown_hours') * 3600_000;
  return Math.max(0, Math.ceil((next - now.getTime()) / 1000));
}

export function startOfferView(db: Db, userId: number, campaignId: number, now = new Date()):
  { sessionId: number; url: string; waitSeconds: number; rewardPoints: number } {
  const campaign = db.prepare('SELECT * FROM campaigns WHERE id=? AND is_active=1').get(campaignId) as unknown as CampaignRow | undefined;
  if (!campaign) throw new Error('Offer not available');
  const left = offerCooldownSecondsLeft(db, userId, campaignId, now);
  if (left > 0) throw new Error(`Offer on cooldown. Try again in ${Math.ceil(left / 3600)}h`);
  const info = db.prepare('INSERT INTO offer_views (user_id, campaign_id, started_at) VALUES (?,?,?)')
    .run(userId, campaignId, stampOf(now));
  return {
    sessionId: Number(info.lastInsertRowid),
    url: campaign.destination_url,
    waitSeconds: getConfigInt(db, 'offer_wait_seconds'),
    rewardPoints: getConfigInt(db, 'offer_reward_points'),
  };
}

export function claimOfferView(db: Db, userId: number, sessionId: number, now = new Date()):
  { points: number; pointsBalance: number } {
  const s = db.prepare('SELECT * FROM offer_views WHERE id=? AND user_id=?').get(sessionId, userId) as unknown as OfferViewRow | undefined;
  if (!s) throw new Error('Viewing session not found');
  if (s.claimed_at) throw new Error('Reward already claimed for this view');
  const wait = getConfigInt(db, 'offer_wait_seconds');
  const elapsed = (now.getTime() - parseStamp(s.started_at)) / 1000;
  if (elapsed < wait) throw new Error(`Please keep the offer open for ${Math.ceil(wait - elapsed)} more seconds`);
  if (offerCooldownSecondsLeft(db, userId, s.campaign_id, now) > 0) throw new Error('Offer on cooldown');
  const points = getConfigInt(db, 'offer_reward_points');
  const campaign = db.prepare('SELECT title FROM campaigns WHERE id=?').get(s.campaign_id) as { title: string } | undefined;
  const balance = awardPoints(db, userId, points, 'offer_view', String(s.campaign_id), campaign?.title ?? 'Sponsored offer');
  db.prepare('UPDATE offer_views SET claimed_at=?, points_awarded=? WHERE id=?').run(stampOf(now), points, sessionId);
  return { points, pointsBalance: balance };
}

export function verifiedReferralCount(db: Db, userId: number): number {
  const row = db
    .prepare("SELECT COUNT(*) AS c FROM referrals WHERE referrer_user_id = ? AND status = 'verified'")
    .get(userId) as { c: number };
  return row.c;
}

export interface UnlockState {
  verifiedReferrals: number;
  tiers: Array<{ key: string; name: string; required: number; unlocked: boolean; progress: number }>;
}

export function unlockState(db: Db, userId: number): UnlockState {
  const count = verifiedReferralCount(db, userId);
  const tiers = [
    { key: 'exclusive', name: 'Exclusive Features', required: getConfigInt(db, 'unlock_exclusive_referrals') },
    { key: 'mystery', name: 'Mystery Rewards', required: getConfigInt(db, 'unlock_mystery_referrals') },
    { key: 'vip', name: 'VIP Club', required: getConfigInt(db, 'unlock_vip_referrals') },
  ].map((t) => ({
    ...t,
    unlocked: count >= t.required,
    progress: Math.min(100, Math.round((count / t.required) * 100)),
  }));
  return { verifiedReferrals: count, tiers };
}

/** Marks a pending referral verified (after first check-in) and pays the referrer once. */
export function verifyReferralIfPending(db: Db, referredUserId: number): void {
  const ref = db
    .prepare("SELECT * FROM referrals WHERE referred_user_id = ? AND status = 'pending'")
    .get(referredUserId) as { id: number; referrer_user_id: number; reward_paid: number } | undefined;
  if (!ref) return;
  db.prepare("UPDATE referrals SET status='verified', verified_at=datetime('now') WHERE id=?").run(ref.id);
  if (!ref.reward_paid) {
    awardPoints(db, ref.referrer_user_id, getConfigInt(db, 'referral_points'), 'referral', String(ref.id), 'Verified referral reward');
    awardTaka(db, ref.referrer_user_id, getConfigInt(db, 'referral_reward_taka'), 'referral', String(ref.id), 'Verified referral reward (Taka)');
    db.prepare('UPDATE referrals SET reward_paid = 1 WHERE id = ?').run(ref.id);
  }
  checkAchievements(db, ref.referrer_user_id);
}

export interface CheckinResult {
  alreadyCheckedIn: boolean;
  streak: number;
  pointsAwarded: number;
}

export function dailyCheckin(db: Db, userId: number, date = todayUtc()): CheckinResult {
  const user = getUserById(db, userId);
  if (!user) throw new Error('User not found');
  const existing = db.prepare('SELECT * FROM daily_checkins WHERE user_id=? AND checkin_date=?').get(userId, date);
  if (existing) return { alreadyCheckedIn: true, streak: user.current_streak, pointsAwarded: 0 };

  const streak = user.last_checkin_date === yesterdayUtcFrom(date) ? user.current_streak + 1 : 1;
  const base = getConfigInt(db, 'checkin_points');
  const bonus = Math.min(getConfigInt(db, 'streak_bonus_cap'), Math.max(0, streak - 1) * getConfigInt(db, 'streak_bonus_per_day'));
  const points = base + bonus;

  db.prepare('INSERT INTO daily_checkins (user_id, checkin_date, streak_day, points_awarded) VALUES (?,?,?,?)')
    .run(userId, date, streak, points);
  db.prepare('UPDATE users SET current_streak=?, longest_streak=MAX(longest_streak, ?), last_checkin_date=? WHERE id=?')
    .run(streak, streak, date, userId);
  awardPoints(db, userId, points, 'checkin', date, `Daily check-in, streak day ${streak}`);
  verifyReferralIfPending(db, userId);
  checkAchievements(db, userId);
  return { alreadyCheckedIn: false, streak, pointsAwarded: points };
}

function yesterdayUtcFrom(dateStr: string): string {
  return new Date(new Date(dateStr + 'T00:00:00Z').getTime() - 86_400_000).toISOString().slice(0, 10);
}

function claimsToday(db: Db, userId: number, type: 'spin' | 'mystery', date = todayUtc()): number {
  const row = db
    .prepare('SELECT COUNT(*) AS c FROM reward_claims WHERE user_id=? AND reward_type=? AND claim_date=?')
    .get(userId, type, date) as { c: number };
  return row.c;
}

export function spinWheel(db: Db, userId: number, rng: () => number = Math.random): { points: number } {
  if (claimsToday(db, userId, 'spin') >= getConfigInt(db, 'spin_daily_limit'))
    throw new Error('Spin already used today. Come back tomorrow.');
  const prizes = getConfigJson<number[]>(db, 'spin_prizes');
  const weights = getConfigJson<number[]>(db, 'spin_weights');
  const total = weights.reduce((a, b) => a + b, 0);
  let roll = rng() * total;
  let idx = 0;
  for (let i = 0; i < weights.length; i++) {
    roll -= weights[i];
    if (roll <= 0) { idx = i; break; }
    idx = i;
  }
  const points = prizes[idx] ?? 0;
  db.prepare('INSERT INTO reward_claims (user_id, reward_type, points_awarded, claim_date) VALUES (?, \'spin\', ?, ?)')
    .run(userId, points, todayUtc());
  if (points > 0) awardPoints(db, userId, points, 'spin', todayUtc(), 'Spin wheel');
  checkAchievements(db, userId);
  return { points };
}

export function dailyStates(db: Db, userId: number): { checkedInToday: boolean; spinUsedToday: boolean } {
  const user = getUserById(db, userId);
  return {
    checkedInToday: user?.last_checkin_date === todayUtc(),
    spinUsedToday: claimsToday(db, userId, 'spin') >= getConfigInt(db, 'spin_daily_limit'),
  };
}

export function openMysteryBox(db: Db, userId: number, rng: () => number = Math.random): { points: number } {
  const required = getConfigInt(db, 'mystery_required_referrals');
  if (verifiedReferralCount(db, userId) < required)
    throw new Error(`Mystery Box is locked. You need ${required} verified referrals.`);
  if (claimsToday(db, userId, 'mystery') >= getConfigInt(db, 'mystery_daily_limit'))
    throw new Error('Mystery Box already opened today. Come back tomorrow.');
  const min = getConfigInt(db, 'mystery_min');
  const max = getConfigInt(db, 'mystery_max');
  const points = min + Math.floor(rng() * (max - min + 1));
  db.prepare('INSERT INTO reward_claims (user_id, reward_type, points_awarded, claim_date) VALUES (?, \'mystery\', ?, ?)')
    .run(userId, points, todayUtc());
  awardPoints(db, userId, points, 'mystery', todayUtc(), 'Mystery box');
  checkAchievements(db, userId);
  return { points };
}

export function checkAchievements(db: Db, userId: number): string[] {
  const user = getUserById(db, userId);
  if (!user) return [];
  const checkinCount = (db.prepare('SELECT COUNT(*) AS c FROM daily_checkins WHERE user_id=?').get(userId) as { c: number }).c;
  const metrics: Record<string, number> = {
    checkins: checkinCount,
    streak: user.longest_streak,
    verified_referrals: verifiedReferralCount(db, userId),
    total_earned: user.total_earned,
  };
  const all = db.prepare('SELECT * FROM achievements').all() as Array<{
    id: number; code: string; points: number; criteria_type: string; criteria_value: number;
  }>;
  const unlocked: string[] = [];
  for (const a of all) {
    if ((metrics[a.criteria_type] ?? 0) < a.criteria_value) continue;
    const res = db.prepare('INSERT OR IGNORE INTO user_achievements (user_id, achievement_id) VALUES (?,?)').run(userId, a.id);
    if (res.changes > 0) {
      unlocked.push(a.code);
      if (a.points > 0) {
        // Award without re-entering checkAchievements to avoid recursion.
        const u = getUserById(db, userId)!;
        const nb = u.points_balance + a.points;
        const nt = u.total_earned + a.points;
        db.prepare('UPDATE users SET points_balance=?, total_earned=?, level=? WHERE id=?').run(nb, nt, levelFor(nt), userId);
        db.prepare('INSERT INTO point_transactions (user_id, amount, balance_after, type, reference_id, note) VALUES (?,?,?,?,?,?)')
          .run(userId, a.points, nb, 'achievement', a.code, 'Achievement unlocked');
      }
    }
  }
  return unlocked;
}

export function weeklyLeaderboard(db: Db, limit = 20): Array<{ telegram_id: number; username: string | null; first_name: string; points: number }> {
  return db
    .prepare(
      `SELECT u.telegram_id, u.username, u.first_name, COALESCE(SUM(t.amount),0) AS points
       FROM point_transactions t JOIN users u ON u.id = t.user_id
       WHERE t.amount > 0 AND t.created_at >= datetime('now','-7 days')
       GROUP BY u.id ORDER BY points DESC LIMIT ?`,
    )
    .all(limit) as Array<{ telegram_id: number; username: string | null; first_name: string; points: number }>;
}

export function referralLeaderboard(db: Db, limit = 20): Array<{ telegram_id: number; username: string | null; first_name: string; referrals: number }> {
  return db
    .prepare(
      `SELECT u.telegram_id, u.username, u.first_name, COUNT(*) AS referrals
       FROM referrals r JOIN users u ON u.id = r.referrer_user_id
       WHERE r.status='verified' GROUP BY u.id ORDER BY referrals DESC LIMIT ?`,
    )
    .all(limit) as Array<{ telegram_id: number; username: string | null; first_name: string; referrals: number }>;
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
export function flagRapidReferrals(db: Db, referrerUserId: number): void {
  const row = db
    .prepare("SELECT COUNT(*) AS c FROM referrals WHERE referrer_user_id=? AND created_at >= datetime('now','-1 hour')")
    .get(referrerUserId) as { c: number };
  if (row.c >= 10) {
    db.prepare('UPDATE users SET fraud_score = fraud_score + 10 WHERE id=?').run(referrerUserId);
  }
}
