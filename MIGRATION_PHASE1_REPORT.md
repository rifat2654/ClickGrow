# ClickGrow Migration — Phase 1 Report

**Date:** 2026-12-06 · **Branch:** `feat/pg-webhook-migration` (from `main` @ 810df67)
**Scope:** code only. Nothing was deployed; no Render service, Neon project, or
production webhook was created; Railway, production data, and live env vars
were not touched. Zero spend.

## What was built

### 1. Dual-mode data layer (`apps/api/src/db.ts`, rewritten)
One async adapter interface used by every SQL call site in the app:

```
Db { kind, get, all, run, tx, execRaw, hasColumn, sqliteFilePath, close }
```

- `DATABASE_URL` **unset** → SQLite via `node:sqlite` (current production
  behaviour; same file, same DDL, same seed data, same semantics).
- `DATABASE_URL` **set** → Postgres via `pg` (pooled connection string, e.g.
  Neon). `openPgliteDb()` runs the identical adapter against PGlite for tests.

Key design points:

- **SQL is written once, in SQLite dialect.** The PG adapter translates it
  (`translateSql`, unit-tested): `?` → `$n`, `INSERT OR IGNORE` →
  `ON CONFLICT DO NOTHING`, `datetime('now')` / `date('now')` (+ `±N days`
  modifiers) → UTC `to_char(...)` text, 2-arg scalar `MAX(a,b)` →
  `GREATEST`, and `INSERT` into id tables gains `RETURNING id` so
  `lastInsertRowid` works identically.
- **Timestamp parity:** PG timestamp columns are `TEXT` holding the same UTC
  `YYYY-MM-DD HH24:MI:SS` strings SQLite produces, so lexicographic
  comparisons and `substr(created_at,1,10)` behave identically in both modes.
- **Serialization parity (money paths):** SQLite ran every statement on one
  synchronous connection, so multi-statement flows were atomic by
  construction. Both adapters now serialize **all** operations through one
  promise queue, and `db.tx(fn)` occupies a single queue slot for the whole
  transaction (nested `tx` calls join the open transaction). PG therefore
  gets the same mutual exclusion SQLite had — no `FOR UPDATE`, no
  dialect-specific locking SQL. Every multi-statement service flow
  (register, award points/Taka, withdraw request/status, task claim, offer
  view start/claim, referral verification, check-in, spin, mystery box,
  achievements, rapid-referral flagging) runs inside `db.tx`.
- **Append-only ledgers in both modes:** SQLite keeps its existing triggers;
  Postgres gets equivalent `plpgsql` trigger functions raising
  `point_transactions is append-only` / `wallet_transactions is append-only`
  on UPDATE/DELETE. Covered by tests in both modes.
- **PG DDL** mirrors the SQLite schema table-for-table (`SERIAL` primary
  keys, `BIGINT` Telegram IDs with a `pg` int8→`number` type parser so JS
  sees the same numbers as SQLite, `TEXT` timestamps with translated
  defaults, same unique indexes/constraints). The `balance_taka` column
  migration check uses `information_schema` in PG mode, `PRAGMA table_info`
  in SQLite mode.

### 2. Async conversion of the app
`services.ts`, `app.ts`, `bot.ts`, `index.ts`, `backup.ts` were converted to
the async adapter (handlers were already `async`; an `ah()` wrapper restores
Express-4-style forwarding of async rejections to the error middleware).
Behaviour, messages, keyboards, and API shapes are unchanged.

### 3. Backup works in both modes (`apps/api/src/backup.ts`)
- SQLite mode: unchanged — VACUUM INTO snapshot `clickgrow.db` +
  `backup-info.json` in a `.tar.gz`.
- PG mode: logical export `clickgrow.pg.json` (every table's full contents)
  + `backup-info.json` with per-table row counts, same `.tar.gz` shape and
  the same admin endpoint (`GET /api/admin/backup`).

### 4. Webhook mode (`apps/api/src/app.ts`, `config.ts`, `index.ts`)
- `BOT_MODE=polling` (default): unchanged long polling — current production.
- `BOT_MODE=webhook`: grammY `webhookCallback(bot, 'express', { secretToken })`
  is mounted at `WEBHOOK_PATH` (default `/telegram/webhook`) **before** the
  rate limiter. `WEBHOOK_SECRET` (≥16 chars) is required in production
  webhook mode (startup fails closed without it).
- The app **never registers a webhook with Telegram by itself** — a stray
  boot cannot steal updates from the live deployment. Registration is a
  Phase-2 cutover step.

### 5. Deployment blueprint (not applied)
- `render.yaml` at repo root: Render Free web service (Singapore), build
  `npm ci && npm run build`, start `npm --workspace @clickgrow/api run start`,
  health check `/health`, env documented (`DATABASE_URL`, `BOT_TOKEN`,
  `BOT_USERNAME`, `WEBAPP_URL`, `ADMIN_SECRET`, `ADMIN_TELEGRAM_IDS`,
  `BOT_MODE=webhook`, generated `WEBHOOK_SECRET`, `ALLOW_DEV_AUTH=false`).
- `.env.example` documents the dual-mode database and webhook variables.

### Dependencies (owner-confirmed 2026-12-06)
`pg` + `@types/pg` (dependencies), `@electric-sql/pglite` (devDependency,
tests only) — same packages/pattern as the sibling projects
(nagorik-seba, temp-mail-number-bot).

## Files changed
| File | Change |
|---|---|
| `apps/api/src/db.ts` | rewritten: dual-mode async adapter, SQL translator, both DDL sets, seeds |
| `apps/api/src/services.ts` | async conversion; multi-statement flows wrapped in `db.tx` |
| `apps/api/src/app.ts` | async handlers; optional webhook mount; `authenticate()` helper |
| `apps/api/src/bot.ts` | async conversion (all service/db calls awaited) |
| `apps/api/src/index.ts` | async boot; mode-aware DB open; webhook/polling start |
| `apps/api/src/config.ts` | `databaseUrl`, `botMode`, `webhookSecret`, `webhookPath` + production guard |
| `apps/api/src/backup.ts` | dual-mode backup (SQLite snapshot / PG logical export) |
| `apps/api/package.json`, `package-lock.json` | `pg`, `@types/pg`, `@electric-sql/pglite` |
| `apps/api/test/core.test.ts` | async conversion — same 24 scenarios, unchanged expectations |
| `apps/api/test/pg.test.ts` | **new** — PG-mode suite via PGlite (12 tests) |
| `apps/api/test/webhook.test.ts` | **new** — webhook mode suite (4 tests) |
| `render.yaml` | **new** — Render blueprint (not applied) |
| `.env.example` | dual-mode + webhook documentation |

## Test evidence (automated tests — NOT live verification)

Run 2026-12-06 on the branch, `npm test` (vitest):

| Suite | Mode | Result |
|---|---|---|
| `test/core.test.ts` | SQLite (`:memory:`) | **24/24 passed** — the full pre-existing suite |
| `test/pg.test.ts` | Postgres via PGlite | **12/12 passed** |
| `test/webhook.test.ts` | SQLite + webhook HTTP | **4/4 passed** |
| **Total** | | **40/40 passed** |

`npm run build` (tsc + Vite) also passes.

PG-mode coverage mirrors the money paths: registration + referral
verification pays exactly once (50 points + 95 Taka), check-in streak,
both ledgers append-only + no-negative-balance, withdraw deduct →
reject-refunds-once / paid-no-refund, task claim cooldown, spin daily
limit, mystery-box lock, timed-offer wait/claim/cooldown, weekly
leaderboard, API end-to-end on PG, PG backup export with table counts,
and `translateSql` unit checks. Webhook coverage: missing secret → 401,
wrong secret → 401, correct secret + `/start` → 200 and the user row is
registered, and no webhook route exists when the app is built without a
bot (polling deployments).

## Phase 2 — cutover checklist (NOT done in Phase 1)

1. Create the Neon project and the Render service from `render.yaml`
   (owner go-ahead required; set `DATABASE_URL` and all env vars).
2. Download the **live SQLite backup** from the running Railway deployment
   (`GET /api/admin/backup`).
3. Import the backup into Neon, then verify **exact equality** before any
   switch — per-table row counts AND totals:
   - `users` count; `SUM(points_balance)`, `SUM(balance_taka)`,
     `SUM(total_earned)` over users
   - `point_transactions` count + `SUM(amount)`
   - `wallet_transactions` count + `SUM(amount)`
   - `referrals` count by status; `withdrawals` count by status
   - spot-check: owner account balance + referral code, config values
     (`reward_config`), active campaigns/tasks
4. Deploy the branch to Render; smoke-test `/health`, Mini App, admin
   login against Neon data (read-only checks first).
5. Register the Telegram webhook to
   `https://<render-service>.onrender.com/telegram/webhook` with the
   service's `WEBHOOK_SECRET`; send a real `/start` from a test account
   and confirm the reply + the new row in Neon (this is the first **live**
   verification — cold-start message delivery must be checked here).
6. Merge `feat/pg-webhook-migration` → `main` only as part of the cutover
   (merging earlier would deploy the new code to Railway — safe, since
   SQLite/polling remain the defaults, but keep the branch unmerged until
   cutover per the migration rules).
7. Keep Railway **stopped-but-intact for 1 week** as rollback; if anything
   is wrong, delete the Telegram webhook and restart Railway polling.
