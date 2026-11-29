declare global {
  interface Window {
    Telegram?: {
      WebApp?: {
        initData: string;
        initDataUnsafe?: { start_param?: string; user?: { id: number; first_name: string; username?: string } };
        ready: () => void;
        expand: () => void;
        openLink: (url: string) => void;
      };
    };
  }
}

const DEV_ID = import.meta.env.VITE_DEV_TELEGRAM_ID as string | undefined;

function headers(): Record<string, string> {
  const initData = window.Telegram?.WebApp?.initData;
  if (initData) return { 'x-telegram-init-data': initData };
  if (DEV_ID) return { 'x-dev-telegram-id': DEV_ID, 'x-dev-name': 'Rifat (Dev)' };
  return {};
}

async function call<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, {
    ...init,
    headers: { 'Content-Type': 'application/json', ...headers(), ...(init?.headers ?? {}) },
  });
  const data = (await res.json().catch(() => ({}))) as T & { error?: string };
  if (!res.ok) throw new Error((data as { error?: string }).error ?? `Request failed (${res.status})`);
  return data;
}

export interface Tier { key: string; name: string; required: number; unlocked: boolean; progress: number }
export interface Profile {
  telegramId: number; username: string | null; firstName: string; lastName: string | null;
  points: number; balanceTaka: number; totalEarned: number; level: number; currentStreak: number; longestStreak: number;
  referralCode: string; referralLink: string; verifiedReferrals: number; unlocks: Tier[];
  checkedInToday: boolean; spinUsedToday: boolean;
}
export interface AppConfig { checkinPoints: number; referralPoints: number; spinDailyLimit: number; spinPrizes: number[]; mysteryRequiredReferrals: number; offerRewardPoints: number; offerWaitSeconds: number; offerCooldownHours: number }
export interface Campaign { id: number; network: string; title: string; description: string; imageUrl: string | null; url: string; sponsored: boolean; label: string }
export interface LeaderRow { first_name: string; username: string | null; points?: number; referrals?: number }
export interface Tx { id: number; amount: number; type: string; note: string | null; created_at: string; balance_after: number }
export interface Achievement { id: number; name: string; description: string; icon: string; points: number; unlocked: number; criteria_value: number }
export interface ReferralHistoryRow { status: string; created_at: string; verified_at: string | null; first_name: string; username: string | null }

export interface WalletInfo { balanceTaka: number; verifiedReferrals: number; minWithdrawTaka: number; minWithdrawReferrals: number; referralRewardTaka: number; notice: string; history: Array<{ id: number; amount: number; type: string; note: string | null; created_at: string }> }
export interface Withdrawal { id: number; method: string; account_number: string; amount: number; status: string; created_at: string }
export interface TaskItem { id: number; title: string; description: string; type: string; targetUrl: string | null; rewardTaka: number; cooldownHours: number }

export const api = {
  me: () => call<Profile>('/api/me'),
  config: () => call<AppConfig>('/api/config'),
  registerReferral: (referralCode: string) => call<Profile>('/api/register-referral', { method: 'POST', body: JSON.stringify({ referralCode }) }),
  checkin: () => call<{ alreadyCheckedIn: boolean; streak: number; pointsAwarded: number; profile: Profile }>('/api/checkin', { method: 'POST', body: '{}' }),
  spin: () => call<{ points: number; profile: Profile }>('/api/spin', { method: 'POST', body: '{}' }),
  mystery: () => call<{ points: number; profile: Profile }>('/api/mystery', { method: 'POST', body: '{}' }),
  referrals: () => call<{ verified: number; history: ReferralHistoryRow[]; unlocks: { verifiedReferrals: number; tiers: Tier[] } }>('/api/referrals'),
  leaderboard: () => call<{ weeklyPoints: LeaderRow[]; topReferrers: LeaderRow[] }>('/api/leaderboard'),
  campaigns: () => call<Campaign[]>('/api/campaigns'),
  offerStatus: () => call<Array<{ campaignId: number; cooldownSecondsLeft: number }>>('/api/offers/status'),
  startOffer: (id: number) => call<{ sessionId: number; url: string; waitSeconds: number; rewardPoints: number }>(`/api/campaigns/${id}/start`, { method: 'POST', body: '{}' }),
  claimOffer: (id: number, sessionId: number) => call<{ points: number; pointsBalance: number }>(`/api/campaigns/${id}/claim`, { method: 'POST', body: JSON.stringify({ sessionId }) }),
  transactions: () => call<Tx[]>('/api/transactions'),
  achievements: () => call<Achievement[]>('/api/achievements'),
  wallet: () => call<WalletInfo>('/api/wallet'),
  withdrawals: () => call<Withdrawal[]>('/api/withdrawals'),
  withdraw: (method: string, accountNumber: string, amount: number) => call<{ withdrawal: Withdrawal; profile: Profile }>('/api/withdraw', { method: 'POST', body: JSON.stringify({ method, accountNumber, amount }) }),
  tasks: () => call<TaskItem[]>('/api/tasks'),
  checkJoin: (id: number) => call<{ reward: number; profile: Profile }>(`/api/tasks/${id}/check-join`, { method: 'POST', body: '{}' }),
};

export function tgStartParam(): string | undefined {
  return window.Telegram?.WebApp?.initDataUnsafe?.start_param;
}
export function tgReady() {
  window.Telegram?.WebApp?.ready();
  window.Telegram?.WebApp?.expand();
}
export function openExternal(url: string) {
  if (window.Telegram?.WebApp) window.Telegram.WebApp.openLink(url);
  else window.open(url, '_blank', 'noopener');
}
