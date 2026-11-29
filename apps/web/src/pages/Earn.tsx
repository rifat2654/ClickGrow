import { useEffect, useRef, useState } from 'react';
import { api, openExternal, type Profile, type TaskItem } from '../api';

interface Props { profile: Profile; setProfile: (p: Profile) => void; notify: (s: string) => void }

const SEG_COLORS = ['#16c784', '#f5b544', '#3b82f6', '#e5484d', '#8b5cf6', '#0ea5b7'];
const DEFAULT_PRIZES = [5, 10, 15, 25, 50, 100];
const SPIN_MS = 4600;

/** Point on the wheel for an angle measured clockwise from the top. */
function polar(cx: number, cy: number, r: number, degClockwiseFromTop: number) {
  const rad = (degClockwiseFromTop * Math.PI) / 180;
  return { x: cx + r * Math.sin(rad), y: cy - r * Math.cos(rad) };
}

function WheelSvg({ prizes, rotation }: { prizes: number[]; rotation: number }) {
  const size = 264;
  const c = size / 2;
  const r = size / 2 - 6;
  const seg = 360 / prizes.length;
  return (
    <svg
      className="wheel-svg"
      viewBox={`0 0 ${size} ${size}`}
      style={{ transform: `rotate(${rotation}deg)` }}
      role="img"
      aria-label="Spin wheel"
    >
      {prizes.map((prize, i) => {
        const a0 = i * seg;
        const a1 = a0 + seg;
        const p0 = polar(c, c, r, a0);
        const p1 = polar(c, c, r, a1);
        const mid = polar(c, c, r * 0.68, a0 + seg / 2);
        return (
          <g key={i}>
            <path
              d={`M ${c} ${c} L ${p0.x} ${p0.y} A ${r} ${r} 0 0 1 ${p1.x} ${p1.y} Z`}
              fill={SEG_COLORS[i % SEG_COLORS.length]}
              stroke="#0b1526"
              strokeWidth="2"
            />
            <text
              x={mid.x}
              y={mid.y}
              fill="#fff"
              fontSize="21"
              fontWeight="800"
              textAnchor="middle"
              dominantBaseline="middle"
              transform={`rotate(${a0 + seg / 2} ${mid.x} ${mid.y})`}
              style={{ textShadow: '0 1px 3px rgba(0,0,0,.5)' }}
            >
              {prize}
            </text>
          </g>
        );
      })}
      <circle cx={c} cy={c} r="27" fill="#0b1526" stroke="#f5b544" strokeWidth="4" />
      <text x={c} y={c} fontSize="24" textAnchor="middle" dominantBaseline="middle">🎯</text>
    </svg>
  );
}

export default function Earn({ profile, setProfile, notify }: Props) {
  const [busy, setBusy] = useState<string | null>(null);
  const [rotation, setRotation] = useState(0);
  const [spinResult, setSpinResult] = useState<number | null>(null);
  const [prizes, setPrizes] = useState<number[]>(DEFAULT_PRIZES);
  const [tasks, setTasks] = useState<TaskItem[]>([]);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => { api.tasks().then(setTasks).catch(() => {}); }, []);
  useEffect(() => {
    api.config().then((cfg) => { if (cfg.spinPrizes?.length >= 2) setPrizes(cfg.spinPrizes); }).catch(() => {});
  }, []);
  useEffect(() => () => { if (timer.current) clearTimeout(timer.current); }, []);

  async function checkJoin(id: number) {
    setBusy(`task${id}`);
    try {
      const r = await api.checkJoin(id);
      setProfile(r.profile);
      notify(`🎁 Task complete! +${r.reward} Taka added to your wallet`);
    } catch (e) { notify((e as Error).message); }
    finally { setBusy(null); }
  }

  async function checkin() {
    setBusy('checkin');
    try {
      const r = await api.checkin();
      setProfile(r.profile);
      notify(r.alreadyCheckedIn ? 'Already checked in today ✅' : `Check-in! +${r.pointsAwarded} points · streak ${r.streak} 🔥`);
    } catch (e) { notify((e as Error).message); }
    finally { setBusy(null); }
  }

  async function spin() {
    if (busy !== null || profile.spinUsedToday) return;
    setBusy('spin');
    setSpinResult(null);
    let result: { points: number; profile: Profile };
    try {
      // The server decides the prize FIRST; the wheel then lands exactly on it.
      result = await api.spin();
    } catch (e) {
      notify((e as Error).message);
      api.me().then(setProfile).catch(() => {});
      setBusy(null);
      return;
    }
    const seg = 360 / prizes.length;
    const idx = Math.max(0, prizes.indexOf(result.points));
    const center = idx * seg + seg / 2; // winning segment centre, clockwise from top
    const jitter = (Math.random() * 2 - 1) * (seg / 2 - 7); // land inside the segment, not on a border
    setRotation((current) => {
      const base = Math.ceil((current + 1) / 360) * 360 + 360 * 5; // at least 5 full turns
      const delta = ((-(center + jitter) - base) % 360 + 360) % 360;
      return base + delta;
    });
    timer.current = setTimeout(() => {
      setProfile(result.profile);
      setSpinResult(result.points);
      notify(`🎡 Spin result: +${result.points} points!`);
      setBusy(null);
    }, SPIN_MS);
  }

  return (
    <>
      <section className="card">
        <h2>✅ Daily Check-in</h2>
        <p className="muted small">Check in every day to grow your streak. Longer streak = bonus points. Current streak: <b>{profile.currentStreak} day(s)</b></p>
        <button className="btn" disabled={busy !== null || profile.checkedInToday} onClick={checkin}>{profile.checkedInToday ? '✅ Checked in today' : busy === 'checkin' ? 'Working…' : 'Check in now'}</button>
      </section>
      <section className="card" style={{ textAlign: 'center' }}>
        <h2>🎡 Spin Wheel</h2>
        <div className="wheel-wrap">
          <div className="wheel-pointer" />
          <WheelSvg prizes={prizes} rotation={rotation} />
        </div>
        <p className="muted small">One free spin per day. Every spin wins — 5 to 100 points. The wheel stops on the prize the server awarded you.</p>
        {spinResult !== null && <p className="spin-result">🎉 You won <b>+{spinResult} points!</b></p>}
        {spinResult === null && profile.spinUsedToday && <p className="muted small">✅ Today's free spin is used. Come back tomorrow for another spin!</p>}
        <button className="btn gold" disabled={busy !== null || profile.spinUsedToday} onClick={spin}>{profile.spinUsedToday ? '✅ Spin used today' : busy === 'spin' ? 'Spinning…' : 'Spin now'}</button>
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
