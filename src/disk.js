// Free space on the disk that holds pi-warmer's data directory. Scheduled and
// manual backups pause while free space is below `backup_min_free_pct`, so
// backups can't fill the disk. Safety backups taken before a sync, restore or
// DNS edit still run: they are small, pruned automatically, and are what makes
// those changes undoable.
import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.js';
import { getSetting } from './db.js';
import { HttpError } from './http.js';

export const DEFAULT_MIN_FREE_PCT = 10;

function dirSize(dir) {
  let n = 0;
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return 0; }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    try { n += e.isDirectory() ? dirSize(p) : fs.statSync(p).size; } catch { /* removed meanwhile */ }
  }
  return n;
}

export function diskStatus({ withBackups = false } = {}) {
  const minFreePct = Number(getSetting('backup_min_free_pct', DEFAULT_MIN_FREE_PCT));
  let total = null, free = null;
  try {
    const s = fs.statfsSync(config.dataDir);
    total = s.blocks * s.bsize;
    free = s.bavail * s.bsize;
  } catch { /* not supported on this platform */ }
  const freePct = total ? (free / total) * 100 : null;
  return {
    total, free, freePct, minFreePct,
    paused: minFreePct > 0 && freePct != null && freePct < minFreePct,
    ...(withBackups ? { backupsBytes: dirSize(path.join(config.dataDir, 'backups')) } : {}),
  };
}

export function assertBackupSpace() {
  const d = diskStatus();
  if (d.paused) {
    throw new HttpError(507, `Backups are paused because only ${d.freePct.toFixed(1)}% of the disk is free (the limit is ${d.minFreePct}%). Free up space, or lower the limit in Settings.`);
  }
}
