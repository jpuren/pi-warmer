// Alerting. Every 15 s the engine asks "what is wrong right now?" (a set of
// conditions, each with a stable key such as `node_down:3`). A condition must hold
// for its rule's delay before an alert opens, and be gone for two checks before it
// resolves, so flapping doesn't spam. Open/resolve transitions are persisted in the
// `alerts` table (surviving restarts) and pushed to the configured channels.
import { db, getSetting, setSetting } from './db.js';
import { encrypt, decrypt } from './crypto.js';
import { bus } from './events.js';
import { HttpError } from './http.js';
import { getSnapshot } from './monitor.js';
import { Clusters } from './store.js';
import { nextBackupAt, scheduledFailures } from './backup-jobs.js';
import { CHANNEL_TYPES, sendNotification } from './notify.js';
import { diskStatus } from './disk.js';

const GRAVITY_STALE_DAYS = 10;
const BACKUP_GRACE_MS = 6 * 3600 * 1000;

export const RULES = {
  node_down: { label: 'Pi-hole unreachable', hint: 'The Pi-hole API stops answering.', severity: 'critical', delay: 2, enabled: true },
  node_refusing: { label: 'Refusing queries', hint: 'Most of the queries a Pi-hole receives are being REFUSED, usually because it is overloaded or rate-limiting a flood. Treated like an outage.', severity: 'critical', delay: 1, enabled: true },
  client_refused: { label: 'Client rate-limited', hint: 'One or a few devices are being REFUSED (rate limiting) while the Pi-hole still answers everyone else. Usually a misbehaving device or a query flood from one client.', severity: 'warning', delay: 0, enabled: true },
  dns_down: { label: 'DNS not answering', hint: "The API is up but the Pi-hole doesn't answer DNS queries. Needs DNS checks turned on in Settings.", severity: 'critical', delay: 2, enabled: true },
  dns_upstream: { label: 'Upstream resolution failing', hint: "Answers cached names but can't resolve new ones, so its upstream DNS servers are probably failing.", severity: 'warning', delay: 5, enabled: true },
  sync_error: { label: 'Sync problem', hint: "A replica (or a paired primary) couldn't be synced, or its primary couldn't be read. Clusters with nothing to sync never raise it.", severity: 'warning', delay: 2, enabled: true },
  drift: { label: 'Cluster drift', hint: "A replica differs from its primary and hasn't been synced, either because the cluster syncs manually or because automatic sync is failing.", severity: 'warning', delay: 15, enabled: true },
  backup_overdue: { label: 'Backup overdue', hint: "A scheduled backup of a cluster's primary didn't finish on time.", severity: 'warning', delay: 0, enabled: true },
  mixed_versions: { label: 'Mixed versions in a cluster', hint: 'Cluster members run different Pi-hole releases.', severity: 'warning', delay: 30, enabled: true },
  blocking_off: { label: 'Blocking disabled', hint: 'Ad blocking is switched off on a Pi-hole.', severity: 'warning', delay: 30, enabled: true },
  gravity_stale: { label: 'Gravity not updated', hint: `Blocklists have not been refreshed for more than ${GRAVITY_STALE_DAYS} days.`, severity: 'warning', delay: 0, enabled: true },
  backup_failed: { label: 'Backup failed', hint: "A cluster's latest scheduled backup failed. Clears when the next one succeeds.", severity: 'warning', delay: 0, enabled: true },
  disk_low: { label: 'Backups paused (low disk space)', hint: 'Free space on the pi-warmer server is below the limit in Settings, so scheduled and manual backups are paused.', severity: 'warning', delay: 0, enabled: true },
  update: { label: 'Pi-hole update available', hint: 'A newer Pi-hole release exists.', severity: 'info', delay: 60, enabled: true },
};

export function getRules() {
  const saved = getSetting('alert_rules', {}) || {};
  return Object.fromEntries(Object.entries(RULES).map(([k, d]) => {
    const s = saved[k] || {};
    return [k, { ...d, enabled: s.enabled === undefined ? d.enabled : !!s.enabled, delay: Number.isFinite(Number(s.delay)) ? Number(s.delay) : d.delay }];
  }));
}

export function saveRules(input) {
  const saved = {};
  for (const [k, v] of Object.entries(input || {})) {
    if (!(k in RULES)) continue;
    const delay = Number(v.delay);
    if (!Number.isInteger(delay) || delay < 0 || delay > 1440) throw new HttpError(400, `${RULES[k].label}: delay must be 0-1440 minutes`);
    saved[k] = { enabled: !!v.enabled, delay };
  }
  setSetting('alert_rules', saved);
  return getRules();
}

// ---------------------------------------------------------------- channels

const channelStatus = new Map(); // channelId -> { at, ok, error }

const parseCfg = (row) => { try { return JSON.parse(decrypt(row.config_enc)); } catch { return {}; } };

function checkUrl(field, v) {
  let u;
  try { u = new URL(v); } catch { throw new HttpError(400, `${field.label}: not a valid URL`); }
  if (!['http:', 'https:'].includes(u.protocol)) throw new HttpError(400, `${field.label}: must be http or https`);
}

// Merge submitted values over the stored config. A blank secret keeps the stored one.
function buildConfig(type, input, existing = {}) {
  const def = CHANNEL_TYPES[type];
  if (!def) throw new HttpError(400, 'Unknown channel type');
  const cfg = {};
  for (const f of def.fields) {
    let v = typeof input?.[f.key] === 'string' ? input[f.key].trim() : '';
    if (!v && f.secret) v = existing[f.key] || '';
    if (!v && !f.secret && existing[f.key] && input?.[f.key] === undefined) v = existing[f.key];
    if (!v && f.default) v = f.default;
    if (!v && f.required) throw new HttpError(400, `${f.label} is required`);
    if (v && f.url) checkUrl(f, v);
    if (v) cfg[f.key] = v;
  }
  return cfg;
}

function summary(type, cfg) {
  try {
    if (type === 'ntfy') return `${new URL(cfg.server).host}/${cfg.topic}`;
    return new URL(cfg.url).host;
  } catch { return ''; }
}

export function publicChannel(row) {
  const cfg = parseCfg(row);
  const def = CHANNEL_TYPES[row.type];
  return {
    id: row.id, name: row.name, type: row.type, enabled: !!row.enabled,
    config: Object.fromEntries((def?.fields || []).filter((f) => !f.secret).map((f) => [f.key, cfg[f.key] || ''])),
    has: Object.fromEntries((def?.fields || []).filter((f) => f.secret).map((f) => [f.key, !!cfg[f.key]])),
    summary: summary(row.type, cfg),
    status: channelStatus.get(row.id) || null,
  };
}

const channelRow = (id) => db.prepare('SELECT * FROM alert_channels WHERE id = ?').get(id);

export const Channels = {
  list: () => db.prepare('SELECT * FROM alert_channels ORDER BY name COLLATE NOCASE').all(),

  save(id, d) {
    const cur = id ? channelRow(id) : null;
    if (id && !cur) throw new HttpError(404, 'Channel not found');
    const name = String(d.name ?? cur?.name ?? '').trim();
    if (!name || name.length > 64) throw new HttpError(400, 'Name is required (max 64 characters)');
    const type = cur ? cur.type : String(d.type || '');
    const cfg = buildConfig(type, d.config, cur ? parseCfg(cur) : {});
    const enabled = d.enabled === undefined ? (cur ? !!cur.enabled : true) : !!d.enabled;
    if (cur) {
      db.prepare('UPDATE alert_channels SET name = ?, config_enc = ?, enabled = ? WHERE id = ?').run(name, encrypt(JSON.stringify(cfg)), enabled ? 1 : 0, id);
      return publicChannel(channelRow(id));
    }
    const r = db.prepare('INSERT INTO alert_channels(name, type, config_enc, enabled, created_at) VALUES(?, ?, ?, ?, ?)')
      .run(name, type, encrypt(JSON.stringify(cfg)), enabled ? 1 : 0, Date.now());
    return publicChannel(channelRow(Number(r.lastInsertRowid)));
  },

  remove(id) {
    if (!db.prepare('DELETE FROM alert_channels WHERE id = ?').run(id).changes) throw new HttpError(404, 'Channel not found');
    channelStatus.delete(id);
  },
};

// Send a test message using submitted (possibly unsaved) values.
export async function testChannel({ id, type, config }) {
  const cur = id ? channelRow(id) : null;
  if (id && !cur) throw new HttpError(404, 'Channel not found');
  const t = cur ? cur.type : type;
  const cfg = buildConfig(t, config, cur ? parseCfg(cur) : {});
  try {
    await sendNotification(t, cfg, { state: 'test', severity: 'info', kind: 'test', title: 'Test notification from pi-warmer', detail: 'If you can read this, alerts will reach this channel.', at: Date.now() });
    if (cur) channelStatus.set(cur.id, { at: Date.now(), ok: true });
    return { ok: true };
  } catch (e) {
    if (cur) channelStatus.set(cur.id, { at: Date.now(), ok: false, error: e.message });
    return { ok: false, error: e.message };
  }
}

async function broadcast(event) {
  const rows = db.prepare('SELECT * FROM alert_channels WHERE enabled = 1').all();
  await Promise.all(rows.map(async (row) => {
    try {
      await sendNotification(row.type, parseCfg(row), event);
      channelStatus.set(row.id, { at: Date.now(), ok: true });
    } catch (e) {
      channelStatus.set(row.id, { at: Date.now(), ok: false, error: e.message });
      console.error(`[alerts] ${row.name}: ${e.message}`);
    }
  }));
}

// ---------------------------------------------------------------- conditions

function gather() {
  const snap = getSnapshot();
  const out = new Map();
  const add = (kind, id, o) => out.set(`${kind}:${id}`, { kind, ...o });
  const byId = new Map(snap.instances.map((i) => [i.id, i]));
  const clusterName = (id) => snap.clusters.find((c) => c.id === id)?.name || null;
  const now = Date.now();

  for (const i of snap.instances) {
    if (!i.enabled) continue;
    const ctx = { instanceId: i.id, clusterId: i.clusterId ?? null, instance: i.name, cluster: clusterName(i.clusterId) };
    if (!i.online) {
      // Before the first poll there is no error yet: don't call that an outage.
      if (i.error) add('node_down', i.id, { ...ctx, title: `${i.name} is unreachable`, detail: i.error });
      continue;
    }
    const d = i.dns;
    if (i.refusing) {
      const r = i.refusing;
      const who = r.topClient ? ` Most refused: ${r.topClient.name ? `${r.topClient.name} (${r.topClient.ip})` : r.topClient.ip}, ${Math.round(r.topClient.share * 100)}% of the refusals.` : '';
      add('node_refusing', i.id, { ...ctx, title: `${i.name} is refusing DNS queries`, detail: `${Math.round(r.ratio * 100)}% of new queries over the last ${r.windowSec}s (${r.count}) were REFUSED: it is overloaded or rate-limiting.${who}` });
    } else if (d && !d.ok && d.fails >= 2) {
      add('dns_down', i.id, { ...ctx, title: /refus/i.test(d.error || '') ? `${i.name} is refusing DNS queries` : `${i.name} is not answering DNS`, detail: `${d.error || 'no answer'} (asked ${d.server || 'it'} for ${d.domain}; its API is still up)` });
    } else if (d?.upstream && !d.upstream.ok && d.upstream.fails >= 3) {
      add('dns_upstream', i.id, { ...ctx, title: `${i.name} cannot resolve new names`, detail: `Cached answers work but a fresh lookup failed: ${d.upstream.error || 'no answer'}. Check its upstream DNS servers.` });
    }
    for (const t of i.throttled || []) {
      const who = t.name ? `${t.name} (${t.ip})` : t.ip;
      const what = t.rateLimited
        ? `${i.name} has been refusing all its queries since ${new Date(t.since).toLocaleTimeString()}${t.count != null ? ` (about ${t.count} queries a minute)` : ''}. Pi-hole does not log rate-limited queries, so they will not appear in its query log.`
        : `${t.count} of its queries were REFUSED in the last minute while ${i.name} still answers other clients.`;
      add('client_refused', `${i.id}:${t.ip}`, { ...ctx, title: `${who} is being rate-limited by ${i.name}`, detail: `${what} Pi-hole refuses clients that exceed its rate limit (dns.rateLimit): check the device, or raise the limit if the traffic is legitimate.` });
    }
    if (i.version?.updateAvailable) add('update', i.id, { ...ctx, title: `Update available for ${i.name}`, detail: i.version.updates.join('; ') });
    if (i.blocking === 'disabled') add('blocking_off', i.id, { ...ctx, title: `Blocking is disabled on ${i.name}`, detail: 'Ad blocking has been switched off.' });
    if (i.gravityUpdated && now - i.gravityUpdated > GRAVITY_STALE_DAYS * 86400000) {
      add('gravity_stale', i.id, { ...ctx, title: `${i.name}: gravity is ${Math.floor((now - i.gravityUpdated) / 86400000)} days old`, detail: 'Blocklists have not been refreshed. Check its update schedule or run gravity.' });
    }
  }

  for (const c of snap.clusters) {
    const ctx = { clusterId: c.id, cluster: c.name };
    if (c.versions?.mixed?.length) {
      add('mixed_versions', c.id, { ...ctx, title: `${c.name}: members run different versions`, detail: c.versions.mixed.map((m) => `${m.component}: ${Object.entries(m.versions).map(([v, n]) => `${v} (${n.join(', ')})`).join(' vs ')}`).join('; ') });
    }
    const problems = [c.error && c.error !== 'No primary assigned' ? c.error : null, c.pair?.error ? `Pairing with ${c.pair.source}: ${c.pair.error}` : null].filter(Boolean);
    if (problems.length) add('sync_error', c.id, { ...ctx, title: `${c.name}: sync problem`, detail: problems.join('; ') });
    if (!c.syncing) {
      const drifting = Object.entries(c.drift || {}).filter(([, v]) => v.parts?.length).map(([id, v]) => `${byId.get(Number(id))?.name || id}: ${v.parts.map((p) => (p.startsWith('config:') ? p.slice(7) : p)).join(', ')}`);
      if (c.pair?.parts?.length) drifting.unshift(`primary vs ${c.pair.source}: ${c.pair.parts.map((p) => (p.startsWith('config:') ? p.slice(7) : p)).join(', ')}`);
      if (drifting.length) add('drift', c.id, { ...ctx, title: `${c.name}: members differ from their source`, detail: drifting.join('; ') });
    }
    const failed = scheduledFailures().get(c.id);
    if (failed) {
      add('backup_failed', c.id, { ...ctx, title: `${c.name}: scheduled backup failed`, detail: `${failed.instance ? `Couldn't back up ${failed.instance}` : "Couldn't take the backup"}: ${failed.error}. pi-warmer tries again in 30 minutes.` });
    }
    const row = Clusters.get(c.id);
    if (row && row.backup_schedule !== 'off') {
      const ref = row.last_backup_at ? nextBackupAt(row) : row.created_at;
      if (ref && now > ref + BACKUP_GRACE_MS) {
        add('backup_overdue', c.id, { ...ctx, title: `${c.name}: scheduled backup is overdue`, detail: row.last_backup_at ? `Last successful backup ${new Date(row.last_backup_at).toLocaleString()}.` : 'No backup has succeeded yet. See Activity for the error.' });
      }
    }
  }
  const disk = diskStatus();
  if (disk.paused) {
    const gb = (n) => `${(n / 1073741824).toFixed(1)} GB`;
    add('disk_low', 'data', {
      instanceId: null, clusterId: null, title: 'Backups paused: low disk space',
      detail: `${gb(disk.free)} of ${gb(disk.total)} free (${disk.freePct.toFixed(1)}%), below the ${disk.minFreePct}% limit. Scheduled and manual backups resume when there is more free space.`,
    });
  }
  return out;
}

// ---------------------------------------------------------------- engine

const pending = new Map(); // key -> first seen
const clearing = new Map(); // key -> consecutive checks the condition has been absent
const startedAt = Date.now();
let timer = null;
let evaluating = false;

const hydrate = (r) => r && ({ ...r, active: r.resolved_at == null });

function eventFor(row, state, extra = {}) {
  const inst = row.instance_id ? db.prepare('SELECT name FROM instances WHERE id = ?').get(row.instance_id)?.name : null;
  const cl = row.cluster_id ? db.prepare('SELECT name FROM clusters WHERE id = ?').get(row.cluster_id)?.name : null;
  return { state, severity: row.severity, kind: row.kind, title: row.title, detail: row.detail, instance: inst, cluster: cl, at: Date.now(), ...extra };
}

function emitCount() {
  bus.emit('alerts', { active: activeCount() });
}

async function evaluate() {
  if (evaluating || Date.now() - startedAt < 25000) return; // let the first poll finish
  evaluating = true;
  try {
    const rules = getRules();
    const all = gather();
    const cond = new Map([...all].filter(([, c]) => rules[c.kind]?.enabled));
    const now = Date.now();
    const open = new Map(db.prepare('SELECT * FROM alerts WHERE resolved_at IS NULL').all().map((a) => [a.key, a]));

    for (const [key, c] of cond) {
      clearing.delete(key);
      const row = open.get(key);
      if (row) {
        if (row.title !== c.title || row.detail !== c.detail) db.prepare('UPDATE alerts SET title = ?, detail = ? WHERE id = ?').run(c.title, c.detail || null, row.id);
        continue;
      }
      const since = pending.get(key) ?? now;
      pending.set(key, since);
      if (now - since < rules[c.kind].delay * 60000) continue;
      pending.delete(key);
      const r = db.prepare('INSERT INTO alerts(key, kind, severity, title, detail, instance_id, cluster_id, opened_at) VALUES(?, ?, ?, ?, ?, ?, ?, ?)')
        .run(key, c.kind, rules[c.kind].severity, c.title, c.detail || null, c.instanceId ?? null, c.clusterId ?? null, now);
      const created = db.prepare('SELECT * FROM alerts WHERE id = ?').get(Number(r.lastInsertRowid));
      broadcast(eventFor(created, 'firing')).catch(() => {});
    }
    for (const key of pending.keys()) if (!cond.has(key)) pending.delete(key);

    for (const [key, row] of open) {
      if (cond.has(key)) continue;
      const misses = (clearing.get(key) || 0) + 1;
      const ruleOff = !rules[row.kind]?.enabled;
      if (misses < 2 && !ruleOff) { clearing.set(key, misses); continue; }
      clearing.delete(key);
      db.prepare('UPDATE alerts SET resolved_at = ? WHERE id = ?').run(now, row.id);
      if (!ruleOff) broadcast(eventFor(row, 'resolved', { durationMs: now - row.opened_at })).catch(() => {});
    }
    emitCount();
  } catch (e) {
    console.error('[alerts]', e);
  } finally {
    evaluating = false;
  }
}

export function activeCount() {
  return db.prepare('SELECT COUNT(*) AS n FROM alerts WHERE resolved_at IS NULL').get().n;
}

export function listAlerts({ limit = 100 } = {}) {
  const active = db.prepare('SELECT * FROM alerts WHERE resolved_at IS NULL ORDER BY opened_at DESC').all().map(hydrate);
  const history = db.prepare('SELECT * FROM alerts WHERE resolved_at IS NOT NULL ORDER BY resolved_at DESC LIMIT ?').all(limit).map(hydrate);
  return { active, history };
}

export function clearHistory() {
  db.prepare('DELETE FROM alerts WHERE resolved_at IS NOT NULL').run();
}

export function alertConfig() {
  return {
    rules: Object.entries(getRules()).map(([kind, r]) => ({ kind, ...r })),
    channels: Channels.list().map(publicChannel),
    types: CHANNEL_TYPES,
  };
}

export function startAlerts() {
  timer = setInterval(() => evaluate(), 15000);
}

export function stopAlerts() {
  clearInterval(timer);
}
