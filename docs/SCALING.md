# Scaling ClickGrow later

Current build uses SQLite (Node `node:sqlite`) — perfect for launch and
thousands of daily users on one small server.

When you outgrow it:
1. **Cloudflare Workers + D1:** the schema in `apps/api/src/db.ts` is standard
   SQL; copy the CREATE TABLE statements into a D1 migration. The service
   functions translate 1:1 (D1 uses the same SQLite dialect).
2. **PostgreSQL:** change `INTEGER PRIMARY KEY AUTOINCREMENT` to
   `BIGSERIAL PRIMARY KEY`, `datetime('now')` defaults to `now()`, and swap
   the driver. Business logic in `services.ts` stays unchanged.
3. **Bot webhooks:** for very high traffic, replace grammY long-polling in
   `index.ts` with `webhookCallback` mounted on the Express app and set the
   webhook to `https://your-domain/webhook`.
