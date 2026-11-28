import { useEffect, useState } from 'react';
import { api, type Profile, type Tx, type WalletInfo, type Withdrawal } from '../api';

interface Props { profile: Profile; setProfile: (p: Profile) => void; notify: (s: string) => void }

export default function Account({ profile, setProfile, notify }: Props) {
  const [txs, setTxs] = useState<Tx[]>([]);
  const [wallet, setWallet] = useState<WalletInfo | null>(null);
  const [withdrawals, setWithdrawals] = useState<Withdrawal[]>([]);
  const [method, setMethod] = useState('bkash');
  const [number, setNumber] = useState('');
  const [amount, setAmount] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => { api.transactions().then(setTxs).catch(() => {}); }, [profile.points]);
  const loadWallet = () => { api.wallet().then(setWallet).catch(() => {}); api.withdrawals().then(setWithdrawals).catch(() => {}); };
  useEffect(loadWallet, [profile.balanceTaka]);

  async function submitWithdraw() {
    setBusy(true);
    try {
      const r = await api.withdraw(method, number, Number(amount));
      setProfile(r.profile);
      notify(`✅ Withdraw request #${r.withdrawal.id} sent — status: pending`);
      setNumber(''); setAmount('');
      loadWallet();
    } catch (e) { notify((e as Error).message); }
    finally { setBusy(false); }
  }

  return (
    <>
      <section className="card">
        <h2>💼 My Wallet</h2>
        <div className="row"><span className="muted">Taka balance</span><b>{profile.balanceTaka} ৳</b></div>
        {wallet && <p className="muted small">Withdraw needs at least {wallet.minWithdrawReferrals} verified referrals (you have {wallet.verifiedReferrals}) and {wallet.minWithdrawTaka} ৳. Per verified referral: {wallet.referralRewardTaka} ৳.<br />{wallet.notice}</p>}
        <div className="list" style={{ marginTop: 10 }}>
          <select value={method} onChange={(e) => setMethod(e.target.value)} style={{ padding: 10, borderRadius: 10, background: '#0a1626', color: 'var(--text)', border: '1px solid #1d2f4d' }}>
            <option value="bkash">বিকাশ (bKash)</option>
            <option value="nagad">নগদ (Nagad)</option>
            <option value="rocket">রকেট (Rocket)</option>
          </select>
          <input className="linkbox" placeholder="Mobile number (01XXXXXXXXX)" value={number} onChange={(e) => setNumber(e.target.value)} inputMode="tel" />
          <input className="linkbox" placeholder="Amount (Taka)" value={amount} onChange={(e) => setAmount(e.target.value)} inputMode="numeric" />
          <button className="btn" disabled={busy || !number || !amount} onClick={submitWithdraw}>{busy ? 'Sending…' : '💰 Request Withdraw'}</button>
        </div>
        {withdrawals.length > 0 && (
          <div className="list" style={{ marginTop: 12 }}>
            {withdrawals.map((w) => (
              <div className="item row" key={w.id}><span>#{w.id} · {w.method} · {w.account_number}</span><span className="badge">{w.amount} ৳ · {w.status}</span></div>
            ))}
          </div>
        )}
      </section>
      <section className="card">
        <h2>👤 My Account</h2>
        <div className="list">
          <div className="row"><span className="muted">Name</span><b>{profile.firstName} {profile.lastName ?? ''}</b></div>
          <div className="row"><span className="muted">Username</span><b>{profile.username ? `@${profile.username}` : '—'}</b></div>
          <div className="row"><span className="muted">Telegram ID</span><b>{profile.telegramId}</b></div>
          <div className="row"><span className="muted">Level</span><b>{profile.level}</b></div>
          <div className="row"><span className="muted">Points</span><b>{profile.points}</b></div>
          <div className="row"><span className="muted">Total earned</span><b>{profile.totalEarned}</b></div>
          <div className="row"><span className="muted">Best streak</span><b>{profile.longestStreak} day(s)</b></div>
          <div className="row"><span className="muted">Referral code</span><b>{profile.referralCode}</b></div>
        </div>
      </section>
      <section className="card">
        <h3>🧾 Points history</h3>
        {txs.length === 0 && <p className="muted small">No transactions yet. Do a daily check-in to earn your first points!</p>}
        <div className="list">
          {txs.map((t) => (
            <div className="item row" key={t.id}>
              <span><b>{t.type}</b>{t.note ? <><br /><span className="muted small">{t.note}</span></> : null}<br /><span className="muted small">{new Date(t.created_at + 'Z').toLocaleString()}</span></span>
              <b style={{ color: t.amount >= 0 ? '#16c784' : '#ff6b6b' }}>{t.amount >= 0 ? '+' : ''}{t.amount}</b>
            </div>
          ))}
        </div>
      </section>
    </>
  );
}
