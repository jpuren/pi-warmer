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
  if (!status.has(id)) status.set(id, { syncing: false, lastCheck: null, checkedAt: null, drift: {}, pair: null, progress: {}, error: null });
  return status.get(id);
}

const emitStatus = (id) => bus.emit('cluster-status', { clusterId: id, ...publicStatus(id) });

export function publicStatus(id) {
  const s = clusterStatus(id);
  // When the scheduler will next check (or auto-heal) this cluster.
  const c = Clusters.get(id);
  const nextCheckAt = c ? (s.lastCheck ? s.lastCheck + c.sync_interval * 60000 : schedulerStart) : null;
  return { syncing: s.syncing, checkedAt: s.checkedAt, nextCheckAt, drift: s.drift, pair: s.pair, progress: s.progress, error: s.error };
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

// One-way pairing: this cluster's master is kept in line with another cluster's
// master, using its own scope. Slaves then follow their (updated) master as usual.
function loadPair(cluster) {
  if (!cluster.pair_source_id) return null;
  const source = Clusters.get(cluster.pair_source_id);
  if (!source) return null;
  const master = Instances.byCluster(source.id).find((i) => i.role === 'master' && i.enabled) || null;
  return { source, master, scope: cluster.pair_scope };
}

// Compare every slave against the master (and a paired master against its source
// cluster's master) without changing anything.
export async function checkDrift(clusterId) {
  const st = clusterStatus(clusterId);
  const { cluster, master, slaves } = loadCluster(clusterId);
  st.lastCheck = Date.now();
  if (!master) {
    st.error = 'No primary assigned';
    st.drift = {};
    st.pair = null;
    st.checkedAt = Date.now();
    emitStatus(clusterId);
    return publicStatus(clusterId);
  }
  const pair = loadPair(cluster);
  if (!pair && !slaves.length) {
    // Nothing copies to or from this primary, so there is nothing that can drift
    // and nothing to report: an unreachable primary is the node-down alert's job.
    st.drift = {};
    st.pair = null;
    st.error = null;
    st.checkedAt = Date.now();
    emitStatus(clusterId);
    return publicStatus(clusterId);
  }
  try {
    if (!pair) {
      st.pair = null;
    } else if (!pair.master) {
      st.pair = { source: pair.source.name, parts: [], error: `${pair.source.name} has no enabled primary` };
    } else {
      try {
        const [sfp, bfp] = await Promise.all([fingerprint(clientFor(pair.master), pair.scope), fingerprint(clientFor(master), pair.scope)]);
        st.pair = { source: pair.source.name, parts: diffParts(sfp, bfp) };
      } catch (e) {
        st.pair = { source: pair.source.name, parts: [], error: e.message };
      }
    }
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
    st.error = `Can't reach the primary: ${e.message}`;
  }
  st.checkedAt = Date.now();
  emitStatus(clusterId);
  return publicStatus(clusterId);
}

// The side of a sync that is copied from: an instance, its fingerprint for a
// scope, and (once needed) its Teleporter export.
async function openSource(inst, scope, clusterId) {
  progress(clusterId, inst.id, 'reading');
  const client = clientFor(inst);
  return { inst, client, scope, fp: await fingerprint(client, scope), zip: null, backupId: null };
}

// Bring one target in line with a source for a scope: back up, import, apply
// config, verify. Never throws; problems are reported in the returned `r`.
async function replicate(src, target, scope, { clusterId, force }) {
  const r = { id: target.id, name: target.name, status: 'in-sync', actions: [] };
  let changed = false;
  let remaining = [];
  try {
    const tc = clientFor(target);
    progress(clusterId, target.id, 'checking');
    const before = await fingerprint(tc, scope);
    const diff = force ? scopeParts(scope) : diffParts(src.fp, before);
    r.diff = diff;
    if (!diff.length) return { r, changed, remaining };
    changed = true;
    const gravityDiff = diff.filter((p) => !p.startsWith('config:'));
    const configDiff = diff.filter((p) => p.startsWith('config:')).map((p) => p.slice(7));

    if (gravityDiff.length) {
      if (!src.zip) {
        progress(clusterId, src.inst.id, 'exporting');
        src.zip = await src.client.exportTeleporter();
        src.backupId = saveBackup(src.inst, src.zip, 'master-export', { summary: await gravitySummary(src.client).catch(() => null) }).id;
      }
      progress(clusterId, target.id, 'backup');
      r.backup = saveBackup(target, await tc.exportTeleporter(), 'pre-sync', { summary: await gravitySummary(tc).catch(() => null) }).id;
      progress(clusterId, target.id, 'importing');
      const res = await tc.importTeleporter(src.zip, importSelection(scope));
      r.actions.push(`Teleporter import (${(res?.files || []).length || 'gravity'} items)`);
      progress(clusterId, target.id, 'restarting');
      await tc.waitUntilUp();
      if (scope.runGravity && scope.gravity.adlist && (force || gravityDiff.includes('adlist'))) {
        progress(clusterId, target.id, 'gravity');
        await tc.runGravity();
        r.actions.push('Gravity rebuilt');
      }
    }

    if (configDiff.length) {
      progress(clusterId, target.id, 'config');
      const patch = {};
      for (const key of configDiff) setPath(patch, key, src.fp.configValues[key] ?? null);
      await tc.request('PATCH', '/api/config', { json: { config: patch }, timeout: 60000 });
      r.actions.push(`Config: ${configDiff.join(', ')}`);
      // Some config changes restart FTL's resolver; give it a moment.
      await tc.waitUntilUp(60000).catch(() => {});
    }

    progress(clusterId, target.id, 'verifying');
    remaining = diffParts(src.fp, await fingerprint(tc, scope));
    if (remaining.length) {
      r.status = 'warning';
      r.error = `Still differs after sync: ${remaining.join(', ')}`;
    } else {
      r.status = 'synced';
    }
  } catch (e) {
    r.status = 'error';
    r.error = e.message;
    r.failed = true;
  } finally {
    progress(clusterId, target.id, null);
  }
  return { r, changed, remaining };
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
    // Same wording as checkDrift, so alerts treat both alike.
    if (!master) throw new Error('No primary assigned');
    const pair = loadPair(cluster);
    // A master on its own (no slaves, no pairing) is a valid cluster: nothing to do.
    detail.master = { id: master.id, name: master.name };

    // 1. Pairing: pull this cluster's master in line with the source cluster's master.
    if (pair) {
      const p = (detail.pair = { source: pair.source.name, sourceMaster: pair.master?.name || null, name: master.name, status: 'in-sync', actions: [] });
      try {
        if (!pair.master) throw new Error(`${pair.source.name} has no enabled primary`);
        if (!scopeParts(pair.scope).length) throw new Error('Pairing scope is empty - choose what to copy in the cluster settings');
        const src = await openSource(pair.master, pair.scope, clusterId);
        const res = await replicate(src, master, pair.scope, { clusterId, force });
        Object.assign(p, res.r);
        if (res.changed) changed = true;
        if (src.backupId) p.sourceBackup = src.backupId;
        st.pair = { source: pair.source.name, parts: res.remaining, error: res.r.error || null };
      } catch (e) {
        p.status = 'error';
        p.error = e.message;
        st.pair = { source: pair.source.name, parts: [], error: e.message };
      } finally {
        if (pair.master) progress(clusterId, pair.master.id, null);
      }
    }

    // 2. Slaves follow their master (which has just been brought up to date).
    if (slaves.length) {
      const scope = cluster.scope;
      if (!scopeParts(scope).length) throw new Error('Sync scope is empty - choose what to sync in the cluster settings');
      const src = await openSource(master, scope, clusterId);
      for (const slave of slaves) {
        const res = await replicate(src, slave, scope, { clusterId, force });
        detail.slaves.push(res.r);
        if (res.changed) changed = true;
        st.drift[slave.id] = res.r.failed ? { parts: [], error: res.r.error } : { parts: res.remaining };
      }
      if (src.backupId) detail.masterBackup = src.backupId;
      progress(clusterId, master.id, null);
    }

    const statuses = [...detail.slaves.map((x) => x.status), ...(detail.pair ? [detail.pair.status] : [])];
    if (statuses.every((x) => x === 'error')) overall = 'error';
    else if (statuses.some((x) => x === 'error' || x === 'warning')) overall = 'partial';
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
