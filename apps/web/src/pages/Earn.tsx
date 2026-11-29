import { useEffect, useState } from 'react';
import { api, openExternal, type Profile, type TaskItem } from '../api';

interface Props { profile: Profile; setProfile: (p: Profile) => void; notify: (s: string) => void }

export default function Earn({ profile, setProfile, notify }: Props) {
  const [busy, setBusy] = useState<string | null>(null);
  const [rotation, setRotation] = useState(0);
  const [spinResult, setSpinResult] = useState<number | null>(null);
  const [tasks, setTasks] = useState<TaskItem[]>([]);
  useEffect(() => { api.tasks().then(setTasks).catch(() => {}); }, []);

  async function checkJoin(id: number) {
    setBusy(`task${id}`);
    try {
      const r = await api.checkJoin(id);
      setProfile(r.profile);
      notify(`🎁 Task complete! +${r.reward} Taka added to your wallet`);
    } catch (e) { notify((e as Error).message); }
    finally { setBusy(null); }
  }

  async function act(kind: 'checkin' | 'spin') {
    setBusy(kind);
    try {
      if (kind === 'checkin') {
        const r = await api.checkin();
        setProfile(r.profile);
        notify(r.alreadyCheckedIn ? 'Already checked in today ✅' : `Check-in! +${r.pointsAwarded} points · streak ${r.streak} 🔥`);
      } else {
        setRotation((r) => r + 1440 + Math.floor(Math.random() * 360));
        const r = await api.spin();
        setProfile(r.profile);
        setSpinResult(r.points);
        notify(`🎡 Spin result: +${r.points} points!`);
      }
    } catch (e) { notify((e as Error).message); }
    finally { setBusy(null); }
  }

  return (
    <>
      <section className="card">
        <h2>✅ Daily Check-in</h2>
        <p className="muted small">Check in every day to grow your streak. Longer streak = bonus points. Current streak: <b>{profile.currentStreak} day(s)</b></p>
        <button className="btn" disabled={busy !== null || profile.checkedInToday} onClick={() => act('checkin')}>{profile.checkedInToday ? '✅ Checked in today' : busy === 'checkin' ? 'Working…' : 'Check in now'}</button>
      </section>
      <section className="card" style={{ textAlign: 'center' }}>
        <h2>🎡 Spin Wheel</h2>
        <div className="wheel" style={{ transform: `rotate(${rotation}deg)` }}>🎯</div>
        <p className="muted small">One free spin per day. Every spin wins 5–100 points — the prize is decided securely on the server.</p>
        {spinResult !== null && <p className="spin-result">🎉 You won <b>+{spinResult} points!</b></p>}
        {spinResult === null && profile.spinUsedToday && <p className="muted small">✅ Today's free spin is used. Come back tomorrow for another spin!</p>}
        <button className="btn gold" disabled={busy !== null || profile.spinUsedToday} onClick={() => act('spin')}>{profile.spinUsedToday ? '✅ Spin used today' : busy === 'spin' ? 'Spinning…' : 'Spin now'}</button>
      </section>
      <section className="card">
        <h2>🎁 My Tasks</h2>
        {tasks.length === 0 && <p className="muted small">No active tasks right now. Check back soon!</p>}
        <div className="list">
          {tasks.map((t) => (
            <div className="item" key={t.id}>
              <div className="row"><b>{t.title}</b><span className="badge sponsored">+{t.rewardTaka} ৳</span></div>
              <p className="muted small">{t.description}</p>
              <div className="list">
                {t.targetUrl && <button className="btn ghost" onClick={() => openExternal(t.targetUrl!)}>👉 Join Now</button>}
                {t.type === 'join_channel' && <button className="btn" disabled={busy !== null} onClick={() => checkJoin(t.id)}>{busy === `task${t.id}` ? 'Checking…' : '✳️ Check Join'}</button>}
              </div>
            </div>
          ))}
        </div>
      </section>
      <section className="card">
        <h3>How points work</h3>
        <p className="muted small">Points come from check-ins, spins, mystery boxes, achievements and verified referrals. Every change is recorded in a secure ledger — balances can't be edited by users.</p>
      </section>
    </>
  );
}
