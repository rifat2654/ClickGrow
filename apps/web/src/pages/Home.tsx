import type { Profile } from '../api';
import type { Tab } from '../App';

interface Props { profile: Profile; go: (t: Tab) => void }

export default function Home({ profile, go }: Props) {
  const nextTier = profile.unlocks.find((t) => !t.unlocked);
  return (
    <>
      <section className="hero">
        <h1>Hi, {profile.firstName} 👋</h1>
        <p>Grow daily. Earn points. Unlock real rewards.</p>
      </section>
      <div className="grid2">
        <div className="stat"><b>{profile.points}</b><span className="muted small">Points balance</span></div>
        <div className="stat"><b>{profile.currentStreak} 🔥</b><span className="muted small">Day streak</span></div>
        <div className="stat"><b>{profile.verifiedReferrals}</b><span className="muted small">Verified referrals</span></div>
        <div className="stat"><b>Level {profile.level}</b><span className="muted small">{profile.totalEarned} total earned</span></div>
      </div>
      <section className="card">
        <div className="row"><h3 style={{ margin: 0 }}>💼 Wallet</h3><b>{profile.balanceTaka} ৳</b></div>
        <p className="muted small">Earn Taka for every verified referral and from tasks. Withdraw via bKash, Nagad or Rocket.</p>
        <button className="btn ghost" onClick={() => go('account')}>💰 Withdraw</button>
      </section>
      {nextTier && (
        <section className="card">
          <h3>🔒 Next unlock: {nextTier.name}</h3>
          <div className="bar"><div style={{ width: `${nextTier.progress}%` }} /></div>
          <p className="muted small">{profile.verifiedReferrals}/{nextTier.required} verified referrals ({nextTier.progress}%)</p>
          <button className="btn" onClick={() => go('referral')}>Invite friends</button>
        </section>
      )}
      <section className="card">
        <h3>Quick actions</h3>
        <div className="list">
          <button className="btn" onClick={() => go('earn')}>✅ Daily check-in & spin</button>
          <button className="btn ghost" onClick={() => go('offers')}>🎯 View sponsored offers</button>
          <button className="btn ghost" onClick={() => go('board')}>🏆 See the leaderboard</button>
        </div>
      </section>
    </>
  );
}
