import { useEffect, useState } from 'react';
import { api, type Profile, type ReferralHistoryRow } from '../api';

interface Props { profile: Profile; notify: (s: string) => void }

export default function Referral({ profile, notify }: Props) {
  const [history, setHistory] = useState<ReferralHistoryRow[]>([]);
  useEffect(() => { api.referrals().then((r) => setHistory(r.history)).catch(() => {}); }, []);

  async function copy() {
    try { await navigator.clipboard.writeText(profile.referralLink); notify('Referral link copied 📋'); }
    catch { notify('Copy failed — long-press the link to copy it'); }
  }
  const shareUrl = `https://t.me/share/url?url=${encodeURIComponent(profile.referralLink)}&text=${encodeURIComponent('Join me on ClickGrow and earn daily rewards! 🌱')}`;

  return (
    <>
      <section className="card">
        <h2>👥 Invite & Earn</h2>
        <p className="muted small">You earn referral points when a friend joins with your link <b>and</b> completes their first daily check-in. That keeps the community real and fraud-free.</p>
        <input className="linkbox" readOnly value={profile.referralLink} onFocus={(e) => e.target.select()} />
        <div className="list" style={{ marginTop: 10 }}>
          <button className="btn" onClick={copy}>📋 Copy my link</button>
          <a className="btn ghost" style={{ textAlign: 'center', textDecoration: 'none', display: 'block' }} href={shareUrl} target="_blank" rel="noreferrer">📣 Share on Telegram</a>
        </div>
      </section>
      <section className="card">
        <h3>Unlock progress</h3>
        {profile.unlocks.map((t) => (
          <div key={t.key} style={{ marginBottom: 12 }}>
            <div className="row"><span>{t.unlocked ? '🔓' : '🔒'} {t.name}</span><span className="badge">{profile.verifiedReferrals}/{t.required}</span></div>
            <div className="bar"><div style={{ width: `${t.progress}%` }} /></div>
          </div>
        ))}
      </section>
      <section className="card">
        <h3>Referral history</h3>
        {history.length === 0 && <p className="muted small">No referrals yet. Share your link to get started!</p>}
        <div className="list">
          {history.map((h, i) => (
            <div className="item row" key={i}>
              <span>{h.first_name}{h.username ? ` @${h.username}` : ''}</span>
              <span className={h.status === 'verified' ? 'badge unlocked' : 'badge'}>{h.status}</span>
            </div>
          ))}
        </div>
      </section>
    </>
  );
}
