// Cluster sync engine: drift detection + master -> slave replication.
//
//  * Gravity tables (groups, adlists, domains, clients) are replicated with the
//    Teleporter export/import, always with an explicit import selection.
//  * Selected pihole.toml keys are replicated with PATCH /api/config so that
//    host-specific settings (interfaces, web password, ...) are never copied.
//  * Drift is detected by fingerprinting normalised API data on each node, so
//    nothing is pushed (and no gravity rebuild runs) when a slave is in sync.
import { sha256 } from './crypto.js';
import { bus } from './events.js';
import { clientFor } from './pihole.js';
import { Clusters, Instances, SyncLog } from './store.js';
import { saveBackup } from './backups.js';
import { HttpError } from './http.js';

const running = new Set();
const status = new Map(); // clusterId -> { syncing, lastCheck, drift, progress, error }

export function clusterStatus(id) {
  if (!status.has(id)) status.set(id, { syncing: false, lastCheck: null, checkedAt: null, drift: {}, progress: {}, error: null });
  return status.get(id);
}

const emitStatus = (id) => bus.emit('cluster-status', { clusterId: id, ...publicStatus(id) });

export function publicStatus(id) {
  const s = clusterStatus(id);
  // When the scheduler will next check (or auto-heal) this cluster.
  const c = Clusters.get(id);
  const nextCheckAt = c ? (s.lastCheck ? s.lastCheck + c.sync_interval * 60000 : schedulerStart) : null;
  return { syncing: s.syncing, checkedAt: s.checkedAt, nextCheckAt, drift: s.drift, progress: s.progress, error: s.error };
}

export function isRunning(clusterId) {
  return running.has(clusterId);
}

// Exclusive per-cluster lock shared by syncs and restores.
export function lockCluster(clusterId) {
  if (running.has(clusterId)) throw new HttpError(409, 'A sync or restore is already running for this cluster');
  running.add(clusterId);
}

export function unlockCluster(clusterId) {
  running.delete(clusterId);
}

// Report a per-instance phase (drives the topology animation). Also used by restores.
export function progress(clusterId, instanceId, phase) {
  const s = clusterStatus(clusterId);
  if (phase) s.progress[instanceId] = phase;
  else delete s.progress[instanceId];
  bus.emit('sync-progress', { clusterId, instanceId, phase });
}

const getPath = (obj, key) => key.split('.').reduce((o, k) => (o == null ? undefined : o[k]), obj);
function setPath(obj, key, value) {
  const parts = key.split('.');
  let o = obj;
  for (const p of parts.slice(0, -1)) o = o[p] ??= {};
  o[parts.at(-1)] = value;
}

const cmp = (a, b) => { const x = JSON.stringify(a), y = JSON.stringify(b); return x < y ? -1 : x > y ? 1 : 0; };
const hash = (v) => sha256(JSON.stringify(v ?? null)).slice(0, 16);
// Order of entries in list-like config values is not meaningful for drift purposes
const canonical = (v) => (Array.isArray(v) && v.every((x) => typeof x !== 'object') ? [...v].sort() : v);

function anyGravity(scope) {
  return Object.values(scope.gravity).some(Boolean);
}

export function scopeParts(scope) {
  const parts = [];
  if (anyGravity(scope)) parts.push('group', ...Object.keys(scope.gravity).filter((k) => scope.gravity[k]));
  return parts.concat(scope.config.map((k) => `config:${k}`));
}

// The import selection sent with every Teleporter import. Groups are always
// imported alongside any gravity table so that group IDs stay consistent.
export function importSelection(scope) {
  const g = scope.gravity;
  return {
    config: false,
    dhcp_leases: false,
    gravity: {
      group: anyGravity(scope),
      adlist: g.adlist, adlist_by_group: g.adlist,
      domainlist: g.domainlist, domainlist_by_group: g.domainlist,
      client: g.client, client_by_group: g.client,
    },
  };
}

// Reads gravity tables in a normalised, order-independent form (group IDs are
// replaced by names; IDs and timestamps dropped).
async function readGravity(client, want = { adlist: true, domainlist: true, client: true }) {
  const out = {};
  const groups = (await client.get('/api/groups'))?.groups || [];
  const names = new Map(groups.map((g) => [g.id, g.name]));
  const gn = (ids) => (ids || []).map((id) => names.get(id) ?? `#${id}`).sort();
  out.group = groups.map((g) => [g.name, !!g.enabled, g.comment || '']).sort(cmp);
  if (want.adlist) {
    const lists = (await client.get('/api/lists'))?.lists || [];
    out.adlist = lists.map((l) => [l.address, l.type || 'block', !!l.enabled, l.comment || '', gn(l.groups)]).sort(cmp);
  }
  if (want.domainlist) {
    const domains = (await client.get('/api/domains'))?.domains || [];
    out.domainlist = domains.map((d) => [d.domain, d.type, d.kind, !!d.enabled, d.comment || '', gn(d.groups)]).sort(cmp);
  }
  if (want.client) {
    const clients = (await client.get('/api/clients'))?.clients || [];
    out.client = clients.map((c) => [c.client, c.comment || '', gn(c.groups)]).sort(cmp);
  }
  return out;
}

// What a backup contains: table sizes and a fingerprint of all gravity tables.
// Comparing fingerprints tells whether an instance currently matches a backup.
export async function gravitySummary(client) {
  const g = await readGravity(client);
  return {
    counts: { groups: g.group.length, adlists: g.adlist.length, domains: g.domainlist.length, clients: g.client.length },
    hash: hash(g),
  };
}

async function fingerprint(client, scope) {
  const parts = {};
  const configValues = {};
  if (anyGravity(scope)) {
    const g = await readGravity(client, scope.gravity);
    for (const [k, v] of Object.entries(g)) parts[k] = hash(v);
  }
  if (scope.config.length) {
    const cfg = (await client.get('/api/config'))?.config || {};
    for (const key of scope.config) {
      const v = getPath(cfg, key);
      configValues[key] = v;
      parts[`config:${key}`] = hash(canonical(v));
    }
  }
  return { parts, configValues };
}

const diffParts = (a, b) => Object.keys(a.parts).filter((k) => a.parts[k] !== b.parts[k]);

function loadCluster(clusterId) {
  const cluster = Clusters.get(clusterId);
  if (!cluster) throw new HttpError(404, 'Cluster not found');
  const members = Instances.byCluster(clusterId).filter((i) => i.enabled);
  const master = members.find((m) => m.role === 'master');
  const slaves = members.filter((m) => m.role !== 'master');
  return { cluster, master, slaves };
}

// Compare every slave against the master without changing anything.
export async function checkDrift(clusterId) {
  const st = clusterStatus(clusterId);
  const { cluster, master, slaves } = loadCluster(clusterId);
  st.lastCheck = Date.now();
  if (!master) {
    st.error = 'No master assigned';
    st.drift = {};
    st.checkedAt = Date.now();
    emitStatus(clusterId);
    return publicStatus(clusterId);
  }
  try {
    const mfp = await fingerprint(clientFor(master), cluster.scope);
    const drift = {};
    await Promise.all(slaves.map(async (s) => {
      try {
        drift[s.id] = { parts: diffParts(mfp, await fingerprint(clientFor(s), cluster.scope)) };
      } catch (e) {
        drift[s.id] = { parts: [], error: e.message };
      }
    }));
    st.drift = drift;
    st.error = null;
  } catch (e) {
    st.error = `Master unreachable: ${e.message}`;
  }
  st.checkedAt = Date.now();
  emitStatus(clusterId);
  return publicStatus(clusterId);
}

export async function syncCluster(clusterId, { trigger = 'manual', force = false } = {}) {
  if (running.has(clusterId)) throw new HttpError(409, 'A sync is already running for this cluster');
  running.add(clusterId);
  const st = clusterStatus(clusterId);
  st.syncing = true;
  st.lastCheck = Date.now();
  emitStatus(clusterId);

  const started = Date.now();
  const detail = { force, slaves: [] };
  let cluster;
  let changed = false;
  let overall = 'ok';
  try {
    const loaded = loadCluster(clusterId);
    cluster = loaded.cluster;
    const { master, slaves } = loaded;
    if (!master) throw new Error('Cluster has no master');
    if (!slaves.length) throw new Error('Cluster has no enabled slaves');
    const scope = cluster.scope;
    if (!scopeParts(scope).length) throw new Error('Sync scope is empty - choose what to sync in the cluster settings');
    detail.master = { id: master.id, name: master.name };

    const mc = clientFor(master);
    progress(clusterId, master.id, 'reading');
    const mfp = await fingerprint(mc, scope);
    let masterZip = null;

    for (const slave of slaves) {
      const r = { id: slave.id, name: slave.name, status: 'in-sync', actions: [] };
      detail.slaves.push(r);
      try {
        const sc = clientFor(slave);
        progress(clusterId, slave.id, 'checking');
        const before = await fingerprint(sc, scope);
        const diff = force ? scopeParts(scope) : diffParts(mfp, before);
        r.diff = diff;
        if (!diff.length) {
          st.drift[slave.id] = { parts: [] };
          continue;
        }
        changed = true;
        const gravityDiff = diff.filter((p) => !p.startsWith('config:'));
        const configDiff = diff.filter((p) => p.startsWith('config:')).map((p) => p.slice(7));

        if (gravityDiff.length) {
          if (!masterZip) {
            progress(clusterId, master.id, 'exporting');
            masterZip = await mc.exportTeleporter();
            detail.masterBackup = saveBackup(master, masterZip, 'master-export', { summary: await gravitySummary(mc).catch(() => null) }).id;
          }
          progress(clusterId, slave.id, 'backup');
          r.backup = saveBackup(slave, await sc.exportTeleporter(), 'pre-sync', { summary: await gravitySummary(sc).catch(() => null) }).id;
          progress(clusterId, slave.id, 'importing');
          const res = await sc.importTeleporter(masterZip, importSelection(scope));
          r.actions.push(`Teleporter import (${(res?.files || []).length || 'gravity'} items)`);
          progress(clusterId, slave.id, 'restarting');
          await sc.waitUntilUp();
          if (scope.runGravity && scope.gravity.adlist && (force || gravityDiff.includes('adlist'))) {
            progress(clusterId, slave.id, 'gravity');
            await sc.runGravity();
            r.actions.push('Gravity rebuilt');
          }
        }

        if (configDiff.length) {
          progress(clusterId, slave.id, 'config');
          const patch = {};
          for (const key of configDiff) setPath(patch, key, mfp.configValues[key] ?? null);
          await sc.request('PATCH', '/api/config', { json: { config: patch }, timeout: 60000 });
          r.actions.push(`Config: ${configDiff.join(', ')}`);
          // Some config changes restart FTL's resolver; give it a moment.
          await sc.waitUntilUp(60000).catch(() => {});
        }

        progress(clusterId, slave.id, 'verifying');
        const after = diffParts(mfp, await fingerprint(sc, scope));
        st.drift[slave.id] = { parts: after };
        if (after.length) {
          r.status = 'warning';
          r.error = `Still differs after sync: ${after.join(', ')}`;
        } else {
          r.status = 'synced';
        }
      } catch (e) {
        r.status = 'error';
        r.error = e.message;
        st.drift[slave.id] = { parts: [], error: e.message };
      } finally {
        progress(clusterId, slave.id, null);
      }
    }
    progress(clusterId, master.id, null);

    const statuses = detail.slaves.map((s) => s.status);
    if (statuses.every((s) => s === 'error')) overall = 'error';
    else if (statuses.some((s) => s === 'error' || s === 'warning')) overall = 'partial';
    else if (!changed) overall = 'in-sync';
    st.error = null;
  } catch (e) {
    overall = 'error';
    detail.error = e.message;
    st.error = e.message;
  } finally {
    st.syncing = false;
    st.progress = {};
    st.checkedAt = Date.now();
    running.delete(clusterId);
  }

  // Auto syncs that found nothing to do are not worth a log entry.
  let logId = null;
  if (cluster && (trigger !== 'auto' || changed || overall === 'error' || overall === 'partial')) {
    logId = SyncLog.insert({
      cluster_id: clusterId, cluster_name: cluster.name, trigger, status: overall,
      started_at: started, finished_at: Date.now(), detail,
    });
    SyncLog.prune();
  }
  if (cluster && overall !== 'in-sync') Clusters.recordSync(clusterId, overall);
  emitStatus(clusterId);
  bus.emit('sync-done', { clusterId, status: overall, logId, trigger, changed });
  return { status: overall, detail, logId };
}

// Every 30 s: run a drift check (manual clusters) or a drift-healing sync (auto
// clusters) for each cluster whose interval has elapsed.
let timer = null;
let schedulerStart = null;

export function startScheduler() {
  schedulerStart = Date.now() + 4000;
  const tick = async () => {
    for (const c of Clusters.list()) {
      const st = clusterStatus(c.id);
      if (running.has(c.id)) continue;
      if (st.lastCheck && Date.now() - st.lastCheck < c.sync_interval * 60000) continue;
      st.lastCheck = Date.now();
      const job = c.sync_mode === 'auto' ? syncCluster(c.id, { trigger: 'auto' }) : checkDrift(c.id);
      job.catch((e) => console.error(`[sync] cluster ${c.name}: ${e.message}`));
    }
  };
  setTimeout(tick, 4000);
  timer = setInterval(tick, 5000);
}

export function stopScheduler() {
  clearInterval(timer);
}

export function forgetCluster(id) {
  status.delete(id);
}
