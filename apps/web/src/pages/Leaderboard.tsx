import { useEffect, useState } from 'react';
import { api, type LeaderRow } from '../api';

const MEDALS = ['🥇', '🥈', '🥉'];

export default function Leaderboard() {
  const [weekly, setWeekly] = useState<LeaderRow[]>([]);
  const [refs, setRefs] = useState<LeaderRow[]>([]);
  const [loading, setLoading] = useState(true);
  useEffect(() => {
    api.leaderboard().then((r) => { setWeekly(r.weeklyPoints); setRefs(r.topReferrers); }).catch(() => {}).finally(() => setLoading(false));
  }, []);
  return (
    <>
      <section className="card">
        <h2>🏆 Weekly Points</h2>
        {loading && <p className="muted small">Loading…</p>}
        {!loading && weekly.length === 0 && <p className="muted small">No points earned yet this week. Be the first!</p>}
        <div className="list">
          {weekly.map((r, i) => (
            <div className="item row" key={i}><span>{MEDALS[i] ?? `${i + 1}.`} {r.first_name}{r.username ? ` @${r.username}` : ''}</span><b>{r.points} pts</b></div>
          ))}
        </div>
      </section>
      <section className="card">
        <h2>👥 Top Referrers</h2>
        {!loading && refs.length === 0 && <p className="muted small">No verified referrals yet.</p>}
        <div className="list">
          {refs.map((r, i) => (
            <div className="item row" key={i}><span>{MEDALS[i] ?? `${i + 1}.`} {r.first_name}{r.username ? ` @${r.username}` : ''}</span><b>{r.referrals} referrals</b></div>
          ))}
        </div>
      </section>
    </>
  );
}
