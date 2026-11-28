# 🌱 ClickGrow — Telegram Bot + Mini App

A production-ready Telegram community, referral, gamification and CPA offers platform.

## What's inside
- **Telegram Bot** (grammY): /start with referral deep-links, profile, referrals,
  check-in, leaderboard, offers, inline-keyboard menus, Mini App button.
- **Mini App** (React + Vite): Home, Earn Points, Referral, Rewards,
  Leaderboard, My Account, CPA Offers — mobile-first ClickGrow design.
- **API** (Express + TypeScript): verified Telegram `initData` auth, points
  ledger, daily check-in/streaks, spin wheel, mystery box, achievements,
  levels, unlock tiers (5 / 10 / 20 verified referrals), admin API.
- **Admin panel:** open `/admin.html` on the Mini App domain (uses ADMIN_SECRET).
- **Database:** SQLite (Node built-in), append-only points ledger.

## Quick start (local)
```bash
npm install
cp .env.example apps/api/.env     # fill in BOT_TOKEN etc.
npm run build
npm --workspace @clickgrow/api run start   # API + bot on :8080
npm --workspace @clickgrow/web run dev     # Mini App on :5173 (separate terminal)
npm test                                   # 19 automated tests
```

## Verified referral rule
A referral counts only after the invited user completes their **first daily
check-in**. Self-referrals and duplicates are impossible by design.

## Ads policy
Offers are always labelled **Sponsored**, links are optional, and no points are
ever paid for ad clicks. This keeps the platform compliant with CPA network rules.

See `ARCHITECTURE.md`, `DEPLOY_BN.md` (Bengali deployment guide) and
`PROJECT_STATUS.md`.
