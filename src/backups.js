// Backup catalogue: Teleporter ZIPs on disk (data/backups/instance-<id>/) with
// their metadata in the `backups` table.
//
// Kinds:
//   scheduled      daily/weekly/fortnightly backup of a cluster's master
//   manual         taken on demand from the UI (never auto-pruned)
//   pre-sync       slave snapshot taken right before a sync changes it
//   master-export  the master export that a sync pushed to slaves
//   pre-restore    target snapshot taken right before a restore
//   pre-edit       snapshot taken right before the DNS record editor changes a Pi-hole
import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.js';
import { db, getSetting } from './db.js';
import { HttpError } from './http.js';

export const BACKUP_KINDS = ['scheduled', 'manual', 'pre-sync', 'master-export', 'pre-restore', 'pre-edit'];
const AUTOMATIC = ['pre-sync', 'master-export', 'pre-restore', 'pre-edit'];

const root = path.join(config.dataDir, 'backups');
const FILE_RE = /^[\w-]+\.zip$/;
const dirFor = (instanceId) => path.join(root, `instance-${Number(instanceId)}`);
const safeJson = (s) => { try { return JSON.parse(s); } catch { return null; } };

const hydrate = (r) => r && { ...r, pinned: !!r.pinned, summary: safeJson(r.summary) };

export function saveBackup(inst, buf, kind, { note = null, summary = null } = {}) {
  if (!BACKUP_KINDS.includes(kind)) throw new Error(`Unknown backup kind ${kind}`);
  const dir = dirFor(inst.id);
  fs.mkdirSync(dir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const file = `${stamp}_${kind}.zip`;
  fs.writeFileSync(path.join(dir, file), buf);
  const r = db.prepare(`INSERT INTO backups(instance_id, instance_name, cluster_id, kind, file, size, created_at, note, summary)
    VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(inst.id, inst.name, inst.cluster_id ?? null, kind, file, buf.length, Date.now(), note ? String(note).slice(0, 200) : null, summary ? JSON.stringify(summary) : null);
  prune(inst.id);
  return getBackup(Number(r.lastInsertRowid));
}

// Retention: scheduled backups keep the cluster's `backup_keep` newest, automatic
// (sync/restore) snapshots keep the global `backup_retention`. Manual and pinned
// backups are never removed automatically.
function prune(instanceId) {
  const rows = listBackups({ instanceId, limit: 10000 }).filter((b) => !b.pinned);
  const inst = db.prepare('SELECT cluster_id FROM instances WHERE id = ?').get(instanceId);
  const keepScheduled = inst?.cluster_id
    ? db.prepare('SELECT backup_keep FROM clusters WHERE id = ?').get(inst.cluster_id)?.backup_keep ?? 8
    : 8;
  const keepAuto = Number(getSetting('backup_retention', 10));
  const doomed = [
    ...rows.filter((b) => b.kind === 'scheduled').slice(keepScheduled),
    ...rows.filter((b) => AUTOMATIC.includes(b.kind)).slice(keepAuto),
  ];
  for (const b of doomed) deleteBackup(b.id);
}

export function listBackups({ instanceId, clusterId, limit = 500 } = {}) {
  const where = [];
  const args = [];
  if (instanceId) { where.push('instance_id = ?'); args.push(instanceId); }
  if (clusterId) { where.push('cluster_id = ?'); args.push(clusterId); }
  const sql = `SELECT * FROM backups ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY created_at DESC LIMIT ?`;
  return db.prepare(sql).all(...args, limit).map(hydrate);
}

export function getBackup(id) {
  return hydrate(db.prepare('SELECT * FROM backups WHERE id = ?').get(id));
}

export function backupFile(b) {
  if (!b || !FILE_RE.test(b.file)) throw new HttpError(404, 'Backup not found');
  const file = path.join(dirFor(b.instance_id), b.file);
  if (!fs.existsSync(file)) throw new HttpError(404, 'Backup file is missing from disk');
  return file;
}

export function updateBackup(id, { pinned, note }) {
  const b = getBackup(id);
  if (!b) throw new HttpError(404, 'Backup not found');
  if (pinned !== undefined) db.prepare('UPDATE backups SET pinned = ? WHERE id = ?').run(pinned ? 1 : 0, id);
  if (note !== undefined) db.prepare('UPDATE backups SET note = ? WHERE id = ?').run(note ? String(note).slice(0, 200) : null, id);
  return getBackup(id);
}

export function deleteBackup(id) {
  const b = getBackup(id);
  if (!b) throw new HttpError(404, 'Backup not found');
  if (FILE_RE.test(b.file)) fs.rmSync(path.join(dirFor(b.instance_id), b.file), { force: true });
  db.prepare('DELETE FROM backups WHERE id = ?').run(id);
}

export function removeBackups(instanceId) {
  db.prepare('DELETE FROM backups WHERE instance_id = ?').run(instanceId);
  fs.rmSync(dirFor(instanceId), { recursive: true, force: true });
}

// Adopt ZIPs written by earlier versions (before the catalogue existed).
export function indexExistingBackups() {
  if (!fs.existsSync(root)) return;
  const known = new Set(db.prepare('SELECT instance_id, file FROM backups').all().map((r) => `${r.instance_id}/${r.file}`));
  for (const dir of fs.readdirSync(root)) {
    const id = Number(/^instance-(\d+)$/.exec(dir)?.[1]);
    if (!id) continue;
    const inst = db.prepare('SELECT * FROM instances WHERE id = ?').get(id);
    for (const file of fs.readdirSync(path.join(root, dir)).filter((f) => FILE_RE.test(f))) {
      if (known.has(`${id}/${file}`)) continue;
      const st = fs.statSync(path.join(root, dir, file));
      const kind = BACKUP_KINDS.find((k) => file.endsWith(`_${k}.zip`)) || 'manual';
      db.prepare(`INSERT INTO backups(instance_id, instance_name, cluster_id, kind, file, size, created_at)
        VALUES(?, ?, ?, ?, ?, ?, ?)`).run(id, inst?.name || `instance ${id}`, inst?.cluster_id ?? null, kind, file, st.size, Math.round(st.mtimeMs));
    }
  }
}
