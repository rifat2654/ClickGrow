import { gzipSync } from 'node:zlib';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import type { Db } from './db.js';

// ---------- minimal ustar writer (Node built-ins only) ----------
function tarHeader(name: string, size: number, mtimeMs: number): Buffer {
  const h = Buffer.alloc(512);
  h.write(name, 0, 100, 'utf8');
  h.write('0000644\0', 100, 8); // mode
  h.write('0000000\0', 108, 8); // uid
  h.write('0000000\0', 116, 8); // gid
  h.write(`${size.toString(8).padStart(11, '0')}\0`, 124, 12);
  h.write(`${Math.floor(mtimeMs / 1000).toString(8).padStart(11, '0')}\0`, 136, 12);
  h.write('        ', 148, 8); // checksum field (spaces while summing)
  h.write('0', 156, 1); // regular file
  h.write('ustar\0', 257, 6);
  h.write('00', 263, 2);
  let sum = 0;
  for (const b of h) sum += b;
  h.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8);
  return h;
}

function tarEntry(name: string, data: Buffer, mtimeMs: number): Buffer {
  const pad = (512 - (data.length % 512)) % 512;
  return Buffer.concat([tarHeader(name, data.length, mtimeMs), data, Buffer.alloc(pad)]);
}

function stamp(d: Date): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

function listFilesRecursive(dir: string, base: string): Array<{ arcName: string; full: string }> {
  const out: Array<{ arcName: string; full: string }> = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    const arcName = `${base}/${entry.name}`;
    if (entry.isDirectory()) out.push(...listFilesRecursive(full, arcName));
    else if (entry.isFile()) out.push({ arcName, full });
  }
  return out;
}

// All tables, in foreign-key-safe order (parents before children). Used by
// the Postgres-mode logical export below.
const ALL_TABLES = [
  'users', 'achievements', 'reward_config', 'campaigns', 'tasks',
  'referrals', 'point_transactions', 'daily_checkins', 'reward_claims',
  'user_achievements', 'admin_audit_log', 'wallet_transactions',
  'withdrawals', 'user_task_claims', 'offer_views',
];

/**
 * Build a full backup archive (.tar.gz) of the live database.
 *
 * SQLite mode: the snapshot is made with `VACUUM INTO`, which produces a
 * consistent, standalone copy of a live (WAL-mode) SQLite database —
 * never a naive copy of a file that may be mid-write. Any files stored
 * in an `uploads/` folder next to the database file (on the volume)
 * are included too; ClickGrow currently stores none (campaign images
 * are external URLs), so normally the archive holds just the DB and a
 * manifest.
 *
 * Postgres mode: there is no database file, so the snapshot is a logical
 * export — every table's rows as JSON (clickgrow.pg.json), with per-table
 * row counts in the manifest so a restore can be verified against them.
 */
export async function createBackup(db: Db): Promise<{ filename: string; data: Buffer }> {
  const now = new Date();
  const entries: Array<{ name: string; data: Buffer }> = [];
  let sourceDatabase: string;
  let restore: string;
  let tableCounts: Record<string, number> | undefined;

  if (db.kind === 'sqlite') {
    const tmp = mkdtempSync(join(tmpdir(), 'clickgrow-backup-'));
    try {
      const snapshotPath = join(tmp, 'clickgrow.db');
      await db.execRaw(`VACUUM INTO '${snapshotPath.replace(/'/g, "''")}'`);
      entries.push({ name: 'clickgrow.db', data: readFileSync(snapshotPath) });
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }

    // Volume-stored uploads, if any ever appear next to the DB file.
    const dbFile = db.sqliteFilePath() ?? '';
    sourceDatabase = dbFile ? basename(dbFile) : '(in-memory)';
    if (dbFile) {
      const uploadsDir = join(dirname(dbFile), 'uploads');
      if (existsSync(uploadsDir) && statSync(uploadsDir).isDirectory()) {
        for (const f of listFilesRecursive(uploadsDir, 'uploads')) {
          entries.push({ name: f.arcName, data: readFileSync(f.full) });
        }
      }
    }
    restore =
      'Stop the service, replace the live SQLite database file (DATABASE_PATH) with clickgrow.db from this archive, then start the service again.';
  } else {
    const tables: Record<string, unknown[]> = {};
    tableCounts = {};
    for (const t of ALL_TABLES) {
      const rows = await db.all(`SELECT * FROM ${t}`);
      tables[t] = rows;
      tableCounts[t] = rows.length;
    }
    const dump = { app: 'ClickGrow', kind: 'postgres-logical-export', exportedAt: now.toISOString(), tables };
    entries.push({ name: 'clickgrow.pg.json', data: Buffer.from(JSON.stringify(dump, null, 2)) });
    sourceDatabase = 'postgres (DATABASE_URL)';
    restore =
      'Load clickgrow.pg.json into the target Postgres database with the Phase-2 import tooling: insert tables in the archived FK order, reset each SERIAL sequence to MAX(id), then verify per-table row counts and ledger/balance totals against this manifest before switching traffic.';
  }

  const manifest = {
    app: 'ClickGrow',
    kind: 'full-backup',
    createdAt: now.toISOString(),
    sourceDatabase,
    ...(tableCounts ? { tableCounts } : {}),
    files: entries.map((e) => ({ name: e.name, bytes: e.data.length })),
    restore,
  };
  entries.push({ name: 'backup-info.json', data: Buffer.from(JSON.stringify(manifest, null, 2)) });

  const tar = Buffer.concat([
    ...entries.map((e) => tarEntry(e.name, e.data, now.getTime())),
    Buffer.alloc(1024), // end-of-archive marker
  ]);
  return { filename: `clickgrow-backup-${stamp(now)}.tar.gz`, data: gzipSync(tar) };
}
