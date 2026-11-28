import { useEffect, useState } from 'react';
import { api, type Achievement, type Profile } from '../api';

interface Props { profile: Profile; setProfile: (p: Profile) => void; notify: (s: string) => void }

export default function Rewards({ profile, setProfile, notify }: Props) {
  const [achievements, setAchievements] = useState<Achievement[]>([]);
  const [busy, setBusy] = useState(false);
  const mysteryTier = profile.unlocks.find((t) => t.key === 'mystery');

  const load = () => api.achievements().then(setAchievements).catch(() => {});
  useEffect(() => { void load(); }, []);

  async function openBox() {
    setBusy(true);
    try {
      const r = await api.mystery();
      setProfile(r.profile);
      notify(`🎁 Mystery Box: +${r.points} points!`);
      load();
    } catch (e) { notify((e as Error).message); }
    finally { setBusy(false); }
  }

  return (
    <>
      <section className="card" style={{ textAlign: 'center' }}>
        <h2>🎁 Mystery Box</h2>
        {mysteryTier?.unlocked ? (
          <>
            <p className="muted small">Unlocked! Open once a day for a surprise reward.</p>
            <button className="btn gold" disabled={busy} onClick={openBox}>{busy ? 'Opening…' : 'Open Mystery Box'}</button>
          </>
        ) : (
          <>
            <p className="muted small">🔒 Locked — invite {mysteryTier?.required ?? 10} verified friends to unlock Mystery Rewards. You have {profile.verifiedReferrals}.</p>
            <div className="bar"><div style={{ width: `${mysteryTier?.progress ?? 0}%` }} /></div>
          </>
        )}
      </section>
      <section className="card">
        <h3>🔓 Your unlocks</h3>
        <div className="list">
          {profile.unlocks.map((t) => (
            <div className="item row" key={t.key}>
              <span>{t.unlocked ? '🔓' : '🔒'} {t.name}</span>
              <span className={t.unlocked ? 'badge unlocked' : 'badge'}>{t.unlocked ? 'Unlocked' : `${profile.verifiedReferrals}/${t.required}`}</span>
            </div>
          ))}
        </div>
      </section>
      <section className="card">
        <h3>🏅 Achievement badges</h3>
        <div className="list">
          {achievements.map((a) => (
            <div className={`item achievement ${a.unlocked ? '' : 'dim'}`} key={a.id}>
              <span className="icon">{a.icon}</span>
              <div><b>{a.name}</b>{a.points > 0 && <span className="muted small"> · +{a.points} pts</span>}<br /><span className="muted small">{a.description}</span></div>
            </div>
          ))}
          {achievements.length === 0 && <p className="muted small">Loading badges…</p>}
        </div>
      </section>
    </>
  );
}
