// Backup orchestration: on-demand backups, restores and scheduled master backups.
import fs from 'node:fs';
import { bus } from './events.js';
import { db } from './db.js';
import { HttpError } from './http.js';
import { clientFor } from './pihole.js';
import { Clusters, Instances, SyncLog } from './store.js';
import { saveBackup, getBackup, backupFile } from './backups.js';
import { gravitySummary, progress, lockCluster, unlockCluster, syncCluster, importSelection } from './sync.js';
import { assertBackupSpace, diskStatus } from './disk.js';

export const SCHEDULES = { off: 0, daily: 1, weekly: 7, fortnightly: 14 };

const busy = new Set(); // instance ids with a backup/restore in flight

export async function backupInstance(inst, kind = 'manual', { note } = {}) {
  if (!inst) throw new HttpError(404, 'Instance not found');
  // Safety backups before a change always run; scheduled and manual ones pause when the disk is nearly full.
  if (kind === 'manual' || kind === 'scheduled') assertBackupSpace();
  const c = clientFor(inst);
  const [zip, summary] = await Promise.all([c.exportTeleporter(), gravitySummary(c).catch(() => null)]);
  const b = saveBackup(inst, zip, kind, { note, summary });
  bus.emit('backup-done', { ok: true, instanceId: inst.id, kind, backupId: b.id });
  return b;
}

// Current gravity fingerprint for each enabled instance, so the UI can show
// which backups match what an instance is running right now.
export async function currentSummaries() {
  const out = {};
  await Promise.all(Instances.list().filter((i) => i.enabled).map(async (i) => {
    try {
      out[i.id] = await Promise.race([
        gravitySummary(clientFor(i)),
        new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 8000)),
      ]);
    } catch (e) {
      out[i.id] = { error: e.message };
    }
  }));
  return out;
}

/**
 * Restore a backup onto an instance.
 *  mode 'gravity': groups, adlists, domains and clients (safe across instances)
 *  mode 'full':    also pihole.toml - only allowed onto the instance it came from
 * The target is always backed up first ('pre-restore').
 */
export async function restoreBackup(backupId, { targetId, mode = 'gravity', runGravity = true, syncAfter = false } = {}) {
  const b = getBackup(backupId);
  if (!b) throw new HttpError(404, 'Backup not found');
  const target = Instances.get(targetId || b.instance_id);
  if (!target) throw new HttpError(404, 'Target instance not found');
  if (!['gravity', 'full'].includes(mode)) throw new HttpError(400, 'mode must be gravity or full');
  if (mode === 'full' && target.id !== b.instance_id) {
    throw new HttpError(400, "A full restore (including pihole.toml) can only go back onto the instance it was taken from - it contains that host's network settings and password");
  }
  const zip = fs.readFileSync(backupFile(b));
  if (busy.has(target.id)) throw new HttpError(409, `A backup or restore is already running on ${target.name}`);
  const clusterId = target.cluster_id;
  if (clusterId) lockCluster(clusterId);
  busy.add(target.id);

  const started = Date.now();
  const detail = { restore: { backupId: b.id, backupOf: b.instance_name, backupAt: b.created_at, target: target.name, mode, actions: [] } };
  const run = async () => {
    const actions = detail.restore.actions;
    const phase = (p) => progress(clusterId, target.id, p);
    let status = 'ok';
    try {
      const c = clientFor(target);
      phase('backup');
      const pre = await backupInstance(target, 'pre-restore');
      actions.push(`Safety backup #${pre.id}`);
      phase('restoring');
      const all = { gravity: { adlist: true, domainlist: true, client: true }, config: [] };
      const sel = importSelection(all);
      if (mode === 'full') sel.config = true;
      await c.importTeleporter(zip, sel);
      actions.push(mode === 'full' ? 'Imported gravity tables + pihole.toml' : 'Imported gravity tables');
      phase('restarting');
      await c.waitUntilUp();
      if (runGravity) {
        phase('gravity');
        await c.runGravity();
        actions.push('Gravity rebuilt');
      }
    } catch (e) {
      status = 'error';
      detail.restore.error = e.message;
    } finally {
      phase(null);
      busy.delete(target.id);
      if (clusterId) unlockCluster(clusterId);
    }
    const cluster = clusterId ? Clusters.get(clusterId) : null;
    SyncLog.insert({
      cluster_id: clusterId ?? null, cluster_name: cluster?.name || target.name, trigger: 'restore', status,
      started_at: started, finished_at: Date.now(), detail,
    });
    bus.emit('restore-done', { ok: status === 'ok', target: target.name, error: detail.restore.error });
    // Reverting the master and pushing it to the slaves heals drift cluster-wide.
    if (status === 'ok' && syncAfter && clusterId && target.role === 'master') {
      syncCluster(clusterId, { trigger: 'restore' }).catch(() => {});
    }
  };
  run();
  return { started: true };
}

// ---------------------------------------------------------------- scheduler

// Next scheduled run: `backup_hour` local time, `period` days after the last
// scheduled backup. With no previous backup the first one runs straight away.
export function nextBackupAt(c) {
  const days = SCHEDULES[c.backup_schedule];
  if (!days) return null;
  if (!c.last_backup_at) return Date.now();
  const d = new Date(c.last_backup_at);
  d.setDate(d.getDate() + days);
  d.setHours(c.backup_hour, 0, 0, 0);
  return d.getTime();
}

const lastAttempt = new Map();
const lastFailure = new Map(); // cluster id -> { at, error, instance } while the latest scheduled backup failed
let timer = null;

// Clusters whose most recent scheduled backup failed, for the backup_failed alert.
export const scheduledFailures = () => new Map(lastFailure);

async function runScheduled(c) {
  const master = Instances.byCluster(c.id).find((i) => i.role === 'master' && i.enabled);
  const started = Date.now();
  let status = 'ok', detail;
  try {
    if (!master) throw new Error('This cluster has no enabled primary');
    const b = await backupInstance(master, 'scheduled');
    db.prepare('UPDATE clusters SET last_backup_at = ? WHERE id = ?').run(Date.now(), c.id);
    lastFailure.delete(c.id);
    detail = { backup: { instance: master.name, backupId: b.id, schedule: c.backup_schedule } };
  } catch (e) {
    status = 'error';
    lastFailure.set(c.id, { at: Date.now(), error: e.message, instance: master?.name || null });
    detail = { backup: { instance: master?.name || null, schedule: c.backup_schedule, error: e.message } };
    bus.emit('backup-done', { ok: false, instanceId: master?.id, kind: 'scheduled', error: e.message, cluster: c.name });
  }
  SyncLog.insert({ cluster_id: c.id, cluster_name: c.name, trigger: 'backup', status, started_at: started, finished_at: Date.now(), detail });
}

export function startBackupScheduler() {
  const tick = () => {
    // Low disk space pauses the schedule; the disk_low alert reports it.
    if (diskStatus().paused) return;
    for (const c of Clusters.list()) {
      const due = nextBackupAt(c);
      if (due == null) lastFailure.delete(c.id); // schedule turned off
      if (due == null || Date.now() < due) continue;
      // After a failure, wait 30 minutes before trying again.
      if (Date.now() - (lastAttempt.get(c.id) || 0) < 30 * 60 * 1000) continue;
      lastAttempt.set(c.id, Date.now());
      runScheduled(c).catch((e) => console.error(`[backup] ${c.name}: ${e.message}`));
    }
  };
  setTimeout(tick, 10000);
  timer = setInterval(tick, 60000);
}

export function stopBackupScheduler() {
  clearInterval(timer);
}
