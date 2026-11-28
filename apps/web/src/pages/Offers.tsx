import { useEffect, useState } from 'react';
import { api, openExternal, type Campaign } from '../api';

export default function Offers() {
  const [offers, setOffers] = useState<Campaign[]>([]);
  const [loading, setLoading] = useState(true);
  useEffect(() => { api.campaigns().then(setOffers).catch(() => {}).finally(() => setLoading(false)); }, []);
  return (
    <>
      <section className="card">
        <h2>🎯 Sponsored Offers</h2>
        <p className="muted small">These are advertisements from our partners. They are always labelled <b>Sponsored</b>. Opening an offer is completely your choice — ClickGrow never forces clicks and never rewards ad clicks.</p>
      </section>
      {loading && <p className="muted">Loading offers…</p>}
      {!loading && offers.length === 0 && <section className="card"><p className="muted small">No offers available for your region right now. Check back soon!</p></section>}
      {offers.map((o) => (
        <section className="card" key={o.id}>
          <div className="row"><h3 style={{ margin: 0 }}>{o.title}</h3><span className="badge sponsored">Sponsored</span></div>
          {o.imageUrl && <img className="offer" src={o.imageUrl} alt="" loading="lazy" />}
          <p className="muted small">{o.description}</p>
          <p className="muted small">Network: {o.network}</p>
          <button className="btn ghost" onClick={() => openExternal(o.url)}>View offer ↗</button>
        </section>
      ))}
    </>
  );
}
