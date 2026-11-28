# ClickGrow — Project Status
_Last updated: 2026-11-28 (Asia/Dhaka)_

## ✅ Done & verified
- [x] Architecture chosen: TypeScript, grammY bot, Express API, React+Vite Mini App, SQLite (node:sqlite)
- [x] Database: users, referrals, append-only points ledger (UPDATE/DELETE blocked by triggers), check-ins, reward claims, campaigns, reward_config, achievements, admin audit log
- [x] Telegram initData server-side verification (HMAC-SHA256, expiry check)
- [x] Referral system: unique links, deep-link tracking, self/duplicate prevention, verified = first check-in, referrer paid once
- [x] Unlock tiers: 5 Exclusive / 10 Mystery / 20 VIP, progress bars (bot + Mini App)
- [x] Rewards: daily check-in + streak bonus, spin wheel (server-decided, 1/day configurable), mystery box (locked until 10 verified referrals), 6 achievement badges, levels
- [x] Leaderboards: weekly points + top referrers
- [x] CPA offers: Adsterra/Monetag/custom, country targeting, active/inactive, https-only URLs, always labelled Sponsored, no forced/incentivised clicks
- [x] Admin: stats, user list, ban/unban, point adjustment (via ledger), campaign CRUD, reward config editor, fraud watch, audit log; panel at /admin.html
- [x] Security: secrets in env only, rate limiting, zod validation, admin secret / admin Telegram IDs, production safety checks
- [x] Bot: /start /profile /referrals /checkin /leaderboard /offers /help + inline keyboards + Web App button
- [x] Mini App: all 7 pages built and compiling
- [x] Tests: 14/14 passing; production build passing; live API smoke test passing

## ✅ Added 2026-11-28 (modelled on @ReferEarn_Money_bot's structure, original ClickGrow wording/code)
- [x] Bengali reply-keyboard main menu in the bot: My Wallet, Balance, Refer & Earn, Withdraw, Withdraw History, My Task, Daily Check-in, Join Group/Channel, Rules (+ Back / Main Menu sub-menus)
- [x] Taka wallet (separate from points) with its own append-only ledger; verified referral pays 130 Taka (configurable)
- [x] Withdraw flow (bot + Mini App): bKash / Nagad / Rocket, mobile-number + amount conversation, min 2,600 Taka + 20 verified referrals enforced server-side, amount held on request, admin Approve / Paid / Reject (reject = automatic refund), withdraw history + admin panel section
- [x] Tasks: join-channel task with real membership verification (Telegram getChatMember) via "Check Join", 50 Taka reward, 12h cooldown (all configurable); admin task CRUD
- [x] Rules / payment-proof / YouTube links are admin-configurable (reward_config)
- [x] Tests now 19/19 passing; build passing; live smoke test of wallet/withdraw/tasks/admin endpoints passing

## ✅ Deploy-ready (added 2026-11-28, after the ReferEarn-style upgrade)
- [x] `railway.json` added — Railway build/start/healthcheck config
- [x] API now honours the host-injected `PORT` env var (was API_PORT-only, would have failed Railway/Render health checks)
- [x] API now serves the built Mini App (`apps/web/dist`) from the same origin, so the Mini App's relative `/api` calls work on one Railway service — no separate Cloudflare Pages host needed; `/admin.html` also served
- [x] Hosting decision researched 2026-11-28: **Railway recommended** (30-day trial, $5 credit, no card; volume keeps SQLite data across redeploys). **Render free ruled out** — no persistent disk, filesystem wiped on restart, so the SQLite database would be lost; Render needs a paid $7/mo service + disk
- [x] Verified after these changes: production build passes, **19/19 tests pass**, live smoke test on a non-default PORT (18099) — `/health` ok, `/` serves the Mini App, `/admin.html` 200, `/api/me` works

## ⏳ Pending — needs Rifat
- [ ] Real BOT_TOKEN from @BotFather (enter via secure box, never in chat)
- [ ] Railway account + Volume mounted at `/data` with `DATABASE_PATH=/data/clickgrow.db` (see DEPLOY_BN.md কাজ ২ — the one step that protects all user data)
- [ ] Adsterra / Monetag Smartlink URLs to activate real campaigns
- [ ] Bot username (must match BOT_USERNAME in .env)
- [ ] Telegram channel link/username for the join task

## 🔜 Next after launch inputs
- [ ] Live bot test with real token, set Menu Button in BotFather
- [ ] Public deployment + HTTPS Mini App URL in .env (WEBAPP_URL)
- [ ] ClickGrow marketing website (project #2, per Rifat)
