# ClickGrow — Technical Architecture

## Chosen stack (verified in this environment: Node.js v24, npm 10)
- **Language:** TypeScript everywhere
- **Bot:** grammY (Telegram Bot API, long-polling locally / webhook-ready)
- **API:** Express (Node), modular routes + services
- **Mini App:** React + Vite, mobile-first, uses Telegram WebApp `initData`
- **Database:** SQLite via Node's built-in `node:sqlite` (zero native deps).
  Schema is standard SQL and portable to Cloudflare D1 / PostgreSQL
  (see `docs/SCALING.md`). Points are stored in an **append-only ledger**.
- **Auth:** Telegram `initData` verified server-side with HMAC-SHA256
  per Telegram's official algorithm. Bot token never leaves the server.

## Layout
```
apps/api/src/config.ts          env + secrets
apps/api/src/db.ts              schema, migrations, seed data
apps/api/src/telegramVerify.ts  initData verification
apps/api/src/services.ts        users, referrals, points ledger, rewards, unlocks
apps/api/src/app.ts             Express API (user + admin routes, rate limiting)
apps/api/src/bot.ts             grammY bot: /start, menus, inline keyboards
apps/api/src/index.ts           entrypoint (API + bot)
apps/web/src/                   React Mini App: Home, Earn, Referral, Rewards,
                                Leaderboard, Account, Offers
```

## Key rules enforced in code
1. Points change **only** through `awardPoints()` which writes a ledger row
   and updates the balance in one DB transaction. UPDATE/DELETE on the
   ledger table is blocked by SQLite triggers.
2. A referral is created once (`referred_user_id` UNIQUE), never for oneself,
   and only counts as **verified** after the invited user does their first
   daily check-in. Only verified referrals count for unlocks / rewards.
3. Referral reward is paid to the referrer **once**, at verification time.
4. Spin / mystery box / check-in are server-decided, once-per-day limited
   by config, and check unlock tiers server-side (client cannot fake it).
5. Campaign URLs must be `https://`; offers are always labelled "Sponsored".
   No forced clicks, no misleading buttons — offer cards just link out.
6. Rate limiting on the API; stricter checks on reward claims.
7. Admin routes require `x-admin-secret` **or** a Telegram ID listed in
   `ADMIN_TELEGRAM_IDS`. Every admin action writes an audit log row.

## Unlock tiers (configurable in `reward_config`)
| Verified referrals | Unlock |
|---|---|
| 5  | Exclusive Features |
| 10 | Mystery Rewards |
| 20 | VIP Club |
