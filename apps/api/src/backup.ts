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

/**
 * Build a full backup archive (.tar.gz) of the live database.
 *
 * The database snapshot is made with `VACUUM INTO`, which produces a
 * consistent, standalone copy of a live (WAL-mode) SQLite database —
 * never a naive copy of a file that may be mid-write. Any files stored
 * in an `uploads/` folder next to the database file (on the volume)
 * are included too; ClickGrow currently stores none (campaign images
 * are external URLs), so normally the archive holds just the DB and a
 * manifest.
 */
export function createBackup(db: Db): { filename: string; data: Buffer } {
  const now = new Date();
  const tmp = mkdtempSync(join(tmpdir(), 'clickgrow-backup-'));
  try {
    const snapshotPath = join(tmp, 'clickgrow.db');
    db.exec(`VACUUM INTO '${snapshotPath.replace(/'/g, "''")}'`);
    const dbData = readFileSync(snapshotPath);

    const entries: Array<{ name: string; data: Buffer }> = [{ name: 'clickgrow.db', data: dbData }];

    // Volume-stored uploads, if any ever appear next to the DB file.
    const row = db.prepare('PRAGMA database_list').all()
      .find((r) => (r as { name: string }).name === 'main') as { file?: string } | undefined;
    const dbFile = row?.file ?? '';
    if (dbFile) {
      const uploadsDir = join(dirname(dbFile), 'uploads');
      if (existsSync(uploadsDir) && statSync(uploadsDir).isDirectory()) {
        for (const f of listFilesRecursive(uploadsDir, 'uploads')) {
          entries.push({ name: f.arcName, data: readFileSync(f.full) });
        }
      }
    }

    const manifest = {
      app: 'ClickGrow',
      kind: 'full-backup',
      createdAt: now.toISOString(),
      sourceDatabase: dbFile ? basename(dbFile) : '(in-memory)',
      files: entries.map((e) => ({ name: e.name, bytes: e.data.length })),
      restore:
        'Stop the service, replace the live SQLite database file (DATABASE_PATH) with clickgrow.db from this archive, then start the service again.',
    };
    entries.push({ name: 'backup-info.json', data: Buffer.from(JSON.stringify(manifest, null, 2)) });

    const tar = Buffer.concat([
      ...entries.map((e) => tarEntry(e.name, e.data, now.getTime())),
      Buffer.alloc(1024), // end-of-archive marker
    ]);
    return { filename: `clickgrow-backup-${stamp(now)}.tar.gz`, data: gzipSync(tar) };
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}
