import { useCallback, useEffect, useState } from 'react';
import { api, tgReady, tgStartParam, type Profile } from './api';
import Home from './pages/Home';
import Earn from './pages/Earn';
import Referral from './pages/Referral';
import Rewards from './pages/Rewards';
import Leaderboard from './pages/Leaderboard';
import Account from './pages/Account';
import Offers from './pages/Offers';

export type Tab = 'home' | 'earn' | 'referral' | 'rewards' | 'board' | 'offers' | 'account';

const NAV: Array<{ key: Tab; label: string; icon: string }> = [
  { key: 'home', label: 'Home', icon: '🏠' },
  { key: 'earn', label: 'Earn', icon: '💰' },
  { key: 'referral', label: 'Referral', icon: '👥' },
  { key: 'rewards', label: 'Rewards', icon: '🎁' },
  { key: 'board', label: 'Ranks', icon: '🏆' },
  { key: 'offers', label: 'Offers', icon: '🎯' },
  { key: 'account', label: 'Account', icon: '👤' },
];

export default function App() {
  const [tab, setTab] = useState<Tab>('home');
  const [profile, setProfile] = useState<Profile | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    try { setProfile(await api.me()); setError(null); }
    catch (e) { setError((e as Error).message); }
  }, []);

  useEffect(() => {
    tgReady();
    (async () => {
      const start = tgStartParam();
      if (start) { try { await api.registerReferral(start); } catch { /* referral is optional */ } }
      await refresh();
    })();
  }, [refresh]);

  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(null), 3200);
    return () => clearTimeout(t);
  }, [toast]);

  if (error && !profile) {
    return (
      <div className="screen center">
        <div className="logo">🌱 ClickGrow</div>
        <p className="muted">Could not load your account: {error}</p>
        <p className="muted small">Open this app from inside Telegram, or set VITE_DEV_TELEGRAM_ID for local development.</p>
        <button className="btn" onClick={refresh}>Retry</button>
      </div>
    );
  }
  if (!profile) return <div className="screen center"><div className="logo">🌱 ClickGrow</div><p className="muted">Loading…</p></div>;

  const ctx = { profile, setProfile, refresh, notify: setToast, go: setTab };

  return (
    <div className="screen">
      <header className="topbar">
        <span className="logo">🌱 ClickGrow</span>
        <span className="balance">💰 {profile.points} pts · Lv {profile.level}</span>
      </header>

      <main className="content">
        {tab === 'home' && <Home {...ctx} />}
        {tab === 'earn' && <Earn {...ctx} />}
        {tab === 'referral' && <Referral {...ctx} />}
        {tab === 'rewards' && <Rewards {...ctx} />}
        {tab === 'board' && <Leaderboard />}
        {tab === 'offers' && <Offers />}
        {tab === 'account' && <Account {...ctx} />}
      </main>

      {toast && <div className="toast">{toast}</div>}

      <nav className="bottomnav">
        {NAV.map((n) => (
          <button key={n.key} className={tab === n.key ? 'navitem active' : 'navitem'} onClick={() => setTab(n.key)}>
            <span>{n.icon}</span><small>{n.label}</small>
          </button>
        ))}
      </nav>
    </div>
  );
}
