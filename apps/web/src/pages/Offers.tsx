import { useEffect, useRef, useState } from 'react';
import { api, openExternal, type AppConfig, type Campaign } from '../api';

interface ViewState { sessionId: number; endsAt: number }

const storeKey = (id: number) => `cg-offer-${id}`;

function loadView(id: number): ViewState | null {
  try {
    const raw = sessionStorage.getItem(storeKey(id));
    if (!raw) return null;
    const v = JSON.parse(raw) as ViewState;
    return typeof v.sessionId === 'number' && typeof v.endsAt === 'number' ? v : null;
  } catch { return null; }
}

function fmtCooldown(seconds: number): string {
  const h = Math.floor(seconds / 3600);
  const m = Math.ceil((seconds % 3600) / 60);
  return h > 0 ? `${h}h ${m}m` : `${Math.max(1, m)}m`;
}

export default function Offers() {
  const [offers, setOffers] = useState<Campaign[]>([]);
  const [cfg, setCfg] = useState<AppConfig | null>(null);
  const [loading, setLoading] = useState(true);
  const [views, setViews] = useState<Record<number, ViewState | null>>({});
  const [cooldownEnds, setCooldownEnds] = useState<Record<number, number>>({});
  const [busy, setBusy] = useState<number | null>(null);
  const [banner, setBanner] = useState('');
  const [errors, setErrors] = useState<Record<number, string>>({});
  const [, setTick] = useState(0);
  const timer = useRef<ReturnType<typeof setInterval> | null>(null);

  useEffect(() => {
    timer.current = setInterval(() => setTick((t) => t + 1), 1000);
    return () => { if (timer.current) clearInterval(timer.current); };
  }, []);

  useEffect(() => {
    (async () => {
      try {
        const [list, config, status] = await Promise.all([
          api.campaigns(), api.config(), api.offerStatus().catch(() => []),
        ]);
        setOffers(list);
        setCfg(config);
        const v: Record<number, ViewState | null> = {};
        for (const o of list) v[o.id] = loadView(o.id);
        setViews(v);
        const cd: Record<number, number> = {};
        for (const s of status) if (s.cooldownSecondsLeft > 0) cd[s.campaignId] = Date.now() + s.cooldownSecondsLeft * 1000;
        setCooldownEnds(cd);
      } catch { /* page shows the empty state */ } finally { setLoading(false); }
    })();
  }, []);

  const now = Date.now();
  const waitSeconds = cfg?.offerWaitSeconds ?? 30;
  const rewardPoints = cfg?.offerRewardPoints ?? 5;
  const cooldownHours = cfg?.offerCooldownHours ?? 12;

  async function start(o: Campaign) {
    setBusy(o.id);
    setErrors((e) => ({ ...e, [o.id]: '' }));
    try {
      const r = await api.startOffer(o.id);
      const view: ViewState = { sessionId: r.sessionId, endsAt: Date.now() + r.waitSeconds * 1000 };
      try { sessionStorage.setItem(storeKey(o.id), JSON.stringify(view)); } catch { /* private mode */ }
      setViews((v) => ({ ...v, [o.id]: view }));
      openExternal(r.url);
    } catch (err) {
      setErrors((e) => ({ ...e, [o.id]: (err as Error).message }));
    } finally { setBusy(null); }
  }

  async function claim(o: Campaign) {
    const view = views[o.id];
    if (!view) return;
    setBusy(o.id);
    setErrors((e) => ({ ...e, [o.id]: '' }));
    try {
      const r = await api.claimOffer(o.id, view.sessionId);
      try { sessionStorage.removeItem(storeKey(o.id)); } catch { /* ignore */ }
      setViews((v) => ({ ...v, [o.id]: null }));
      setCooldownEnds((c) => ({ ...c, [o.id]: Date.now() + cooldownHours * 3600 * 1000 }));
      setBanner(`🎉 +${r.points} points added! Your new balance is ${r.pointsBalance} points.`);
    } catch (err) {
      setErrors((e) => ({ ...e, [o.id]: (err as Error).message }));
    } finally { setBusy(null); }
  }

  return (
    <>
      <section className="card">
        <h2>🎁 Gift Card Offers</h2>
        <p className="muted small">
          These are advertisements from our partners, always labelled <b>Sponsored</b>.
          Open an offer, stay on the sponsor's page for <b>{waitSeconds} seconds</b>, then come back here and claim <b>{rewardPoints} points</b>.
          Each offer can be claimed once every {cooldownHours} hours.
        </p>
      </section>
      {banner && <section className="card"><p className="spin-result">{banner}</p></section>}
      {loading && <p className="muted">Loading offers…</p>}
      {!loading && offers.length === 0 && <section className="card"><p className="muted small">No offers available for your region right now. Check back soon!</p></section>}
      {offers.map((o) => {
        const view = views[o.id];
        const secondsLeft = view ? Math.ceil((view.endsAt - now) / 1000) : 0;
        const cooldownLeft = Math.ceil(((cooldownEnds[o.id] ?? 0) - now) / 1000);
        return (
          <section className="giftcard" key={o.id}>
            <div className={`giftcard-banner${o.imageUrl ? ' has-img' : ''}`}>
              {o.imageUrl
                ? <img src={o.imageUrl} alt="" loading="lazy" />
                : <span className="giftcard-gift" aria-hidden="true">🎁</span>}
              <span className="badge sponsored giftcard-badge">Sponsored</span>
            </div>
            <div className="giftcard-body">
              <h3>{o.title}</h3>
              <p className="muted small">{o.description}</p>
              <div className="giftcard-perf" aria-hidden="true" />
              <div className="row">
                <span className="muted small">Network: {o.network}</span>
                {cooldownLeft > 0 ? (
                  <button className="btn" disabled>⏳ Again in {fmtCooldown(cooldownLeft)}</button>
                ) : view && secondsLeft > 0 ? (
                  <button className="btn" disabled>⏳ Claim in {secondsLeft}s</button>
                ) : view ? (
                  <button className="btn primary" disabled={busy === o.id} onClick={() => claim(o)}>
                    {busy === o.id ? 'Claiming…' : `🎁 Claim ${rewardPoints} points`}
                  </button>
                ) : (
                  <button className="btn primary" disabled={busy === o.id} onClick={() => start(o)}>
                    {busy === o.id ? 'Opening…' : '🎁 View offer ↗'}
                  </button>
                )}
              </div>
              {view && secondsLeft > 0 && <p className="muted small">Keep the sponsor page open — your reward unlocks in {secondsLeft} seconds. Then return here to claim.</p>}
              {errors[o.id] && <p className="small" style={{ color: '#ff8a8a' }}>{errors[o.id]}</p>}
            </div>
          </section>
        );
      })}
    </>
  );
}
