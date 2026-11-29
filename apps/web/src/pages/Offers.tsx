import { useEffect, useState } from 'react';
import { api, openExternal, type Campaign } from '../api';

export default function Offers() {
  const [offers, setOffers] = useState<Campaign[]>([]);
  const [loading, setLoading] = useState(true);
  useEffect(() => { api.campaigns().then(setOffers).catch(() => {}).finally(() => setLoading(false)); }, []);
  return (
    <>
      <section className="card">
        <h2>🎁 Gift Card Offers</h2>
        <p className="muted small">These are advertisements from our partners. They are always labelled <b>Sponsored</b>. Opening an offer is completely your choice — ClickGrow never forces clicks and never rewards ad clicks.</p>
      </section>
      {loading && <p className="muted">Loading offers…</p>}
      {!loading && offers.length === 0 && <section className="card"><p className="muted small">No offers available for your region right now. Check back soon!</p></section>}
      {offers.map((o) => (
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
              <button className="btn primary" onClick={() => openExternal(o.url)}>🎁 View offer ↗</button>
            </div>
          </div>
        </section>
      ))}
    </>
  );
}
