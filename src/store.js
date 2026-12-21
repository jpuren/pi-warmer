import { db, transaction } from './db.js';
import { encrypt } from './crypto.js';
import { HttpError } from './http.js';
import { normalizeUrl } from './pihole.js';
import { parseCidr } from './cidr.js';

// Configuration keys that can be synced via PATCH /api/config (instead of
// importing pihole.toml wholesale, which would also copy host-specific settings
// such as the web interface password hash).
export const CONFIG_KEYS = {
  'dns.hosts': 'Local DNS records',
  'dns.cnameRecords': 'Local CNAME records',
  'dns.upstreams': 'Upstream DNS servers',
  'dns.revServers': 'Conditional forwarding',
  'dns.dnssec': 'DNSSEC',
  'misc.dnsmasq_lines': 'Custom dnsmasq lines',
};

export const GRAVITY_PARTS = {
  adlist: 'Adlists (subscribed blocklists/allowlists)',
  domainlist: 'Domains (allow/deny, exact/regex)',
  client: 'Clients & client groups',
};

export const DEFAULT_SCOPE = {
  gravity: { adlist: true, domainlist: true, client: true },
  config: ['dns.hosts', 'dns.cnameRecords'],
  runGravity: true,
};

// What a paired cluster copies from its source by default: lists and clients, but not
// local DNS records (each site usually has its own names).
export const DEFAULT_PAIR_SCOPE = {
  gravity: { adlist: true, domainlist: true, client: true },
  config: [],
  runGravity: true,
};

export function normalizeScope(s) {
  const src = s && typeof s === 'object' ? s : DEFAULT_SCOPE;
  const g = src.gravity && typeof src.gravity === 'object' ? src.gravity : {};
  return {
    gravity: Object.fromEntries(Object.keys(GRAVITY_PARTS).map((k) => [k, !!g[k]])),
    config: Array.isArray(src.config) ? src.config.filter((k) => k in CONFIG_KEYS) : [],
    runGravity: src.runGravity !== false,
  };
}

const safeJson = (s) => { try { return JSON.parse(s); } catch { return null; } };
const toId = (v) => { const n = Number(v); return Number.isInteger(n) && n > 0 ? n : null; };

// Optional DNS probe overrides: the address and port pi-warmer queries over plain DNS.
function dnsHost(v) {
  const s = String(v ?? '').trim();
  if (!s) return null;
  if (s.length > 253 || /[\s/]/.test(s)) throw new HttpError(400, 'DNS probe host must be a host name or IP address');
  return s;
}
function dnsPort(v) {
  if (v === undefined || v === null || v === '') return 53;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1 || n > 65535) throw new HttpError(400, 'DNS probe port must be 1-65535');
  return n;
}

function validateInstance(d, cur = {}) {
  const name = String(d.name ?? cur.name ?? '').trim();
  if (!name || name.length > 64) throw new HttpError(400, 'Name is required (max 64 characters)');
  let url;
  try { url = normalizeUrl(d.url ?? cur.url); } catch (e) { throw new HttpError(400, `Invalid URL: ${e.message}`); }
  return {
    name,
    url,
    verify_tls: d.verify_tls === undefined ? !!cur.verify_tls : !!d.verify_tls,
    enabled: d.enabled === undefined ? (cur.enabled === undefined ? true : !!cur.enabled) : !!d.enabled,
    dns_host: dnsHost(d.dns_host === undefined ? cur.dns_host : d.dns_host),
    dns_port: dnsPort(d.dns_port === undefined ? cur.dns_port : d.dns_port),
  };
}

export const Instances = {
  list: () => db.prepare('SELECT * FROM instances ORDER BY name COLLATE NOCASE').all(),
  get: (id) => db.prepare('SELECT * FROM instances WHERE id = ?').get(id),
  byCluster: (cid) => db.prepare("SELECT * FROM instances WHERE cluster_id = ? ORDER BY role = 'master' DESC, name COLLATE NOCASE").all(cid),

  create(d) {
    const v = validateInstance(d);
    const pw = d.password ? encrypt(d.password) : null;
    const r = db.prepare('INSERT INTO instances(name, url, password_enc, verify_tls, enabled, dns_host, dns_port, created_at) VALUES(?, ?, ?, ?, ?, ?, ?, ?)')
      .run(v.name, v.url, pw, v.verify_tls ? 1 : 0, v.enabled ? 1 : 0, v.dns_host, v.dns_port, Date.now());
    return this.get(Number(r.lastInsertRowid));
  },

  // Move an instance into a cluster (or out of all clusters). Making it master
  // demotes the cluster's current master to slave.
  setMembership(id, clusterId, role) {
    const inst = this.get(id);
    if (!inst) throw new HttpError(404, 'Instance not found');
    if (clusterId == null) {
      db.prepare("UPDATE instances SET cluster_id = NULL, role = 'slave' WHERE id = ?").run(id);
      return;
    }
    if (role !== 'master' && role !== 'slave') throw new HttpError(400, 'Role must be master or slave');
    if (role === 'master') db.prepare("UPDATE instances SET role = 'slave' WHERE cluster_id = ? AND role = 'master' AND id != ?").run(clusterId, id);
    db.prepare('UPDATE instances SET cluster_id = ?, role = ? WHERE id = ?').run(clusterId, role, id);
  },

  update(id, d) {
    const cur = this.get(id);
    if (!cur) throw new HttpError(404, 'Instance not found');
    const v = validateInstance(d, cur);
    let pw = cur.password_enc;
    if (d.clear_password) pw = null;
    else if (typeof d.password === 'string' && d.password !== '') pw = encrypt(d.password);
    db.prepare('UPDATE instances SET name = ?, url = ?, password_enc = ?, verify_tls = ?, enabled = ?, dns_host = ?, dns_port = ? WHERE id = ?')
      .run(v.name, v.url, pw, v.verify_tls ? 1 : 0, v.enabled ? 1 : 0, v.dns_host, v.dns_port, id);
    return this.get(id);
  },

  remove(id) {
    if (!db.prepare('DELETE FROM instances WHERE id = ?').run(id).changes) throw new HttpError(404, 'Instance not found');
  },
};

export function publicInstance(row) {
  if (!row) return row;
  const { password_enc, ...rest } = row;
  return { ...rest, has_password: !!password_enc, verify_tls: !!row.verify_tls, enabled: !!row.enabled };
}

function hydrateCluster(r) {
  if (!r) return r;
  const ps = safeJson(r.pair_scope);
  return { ...r, scope: normalizeScope(safeJson(r.scope)), pair_scope: normalizeScope(ps && Object.keys(ps).length ? ps : DEFAULT_PAIR_SCOPE) };
}

const scopeEmpty = (sc) => !Object.values(sc.gravity).some(Boolean) && !sc.config.length;

// Follow pair_source_id upwards: a cluster may not (indirectly) be its own source.
function pairLoops(id, sourceId) {
  const seen = new Set();
  for (let cur = sourceId; cur && !seen.has(cur); cur = db.prepare('SELECT pair_source_id FROM clusters WHERE id = ?').get(cur)?.pair_source_id) {
    if (cur === id) return true;
    seen.add(cur);
  }
  return false;
}

function validateCluster(d, cur = {}, id = null) {
  const name = String(d.name ?? cur.name ?? '').trim();
  if (!name || name.length > 64) throw new HttpError(400, 'Cluster name is required (max 64 characters)');
  const color = String(d.color ?? cur.color ?? '#00f0ff');
  if (!/^#[0-9a-f]{6}$/i.test(color)) throw new HttpError(400, 'Color must be a hex value like #00f0ff');
  const sync_mode = String(d.sync_mode ?? cur.sync_mode ?? 'manual');
  if (!['auto', 'manual'].includes(sync_mode)) throw new HttpError(400, 'sync_mode must be auto or manual');
  const sync_interval = Number(d.sync_interval ?? cur.sync_interval ?? 15);
  if (!Number.isInteger(sync_interval) || sync_interval < 1 || sync_interval > 1440) throw new HttpError(400, 'Sync interval must be 1-1440 minutes');
  const scope = normalizeScope(d.scope ?? cur.scope);
  const backup_schedule = String(d.backup_schedule ?? cur.backup_schedule ?? 'off');
  if (!['off', 'daily', 'weekly', 'fortnightly'].includes(backup_schedule)) throw new HttpError(400, 'Backup schedule must be off, daily, weekly or fortnightly');
  const backup_hour = Number(d.backup_hour ?? cur.backup_hour ?? 3);
  if (!Number.isInteger(backup_hour) || backup_hour < 0 || backup_hour > 23) throw new HttpError(400, 'Backup hour must be 0-23');
  const backup_keep = Number(d.backup_keep ?? cur.backup_keep ?? 8);
  if (!Number.isInteger(backup_keep) || backup_keep < 1 || backup_keep > 365) throw new HttpError(400, 'Backups to keep must be 1-365');
  let pair_source_id = d.pair_source_id === undefined ? cur.pair_source_id ?? null : (d.pair_source_id === null || d.pair_source_id === '' ? null : toId(d.pair_source_id));
  const pair_scope = normalizeScope(d.pair_scope ?? cur.pair_scope ?? DEFAULT_PAIR_SCOPE);
  if (pair_source_id != null) {
    if (!db.prepare('SELECT 1 FROM clusters WHERE id = ?').get(pair_source_id)) throw new HttpError(400, 'The cluster to pair with does not exist');
    if (id && pair_source_id === id) throw new HttpError(400, 'A cluster cannot be paired with itself');
    if (id && pairLoops(id, pair_source_id)) throw new HttpError(400, 'That pairing would form a loop (the other cluster is already copied from this one)');
    if (scopeEmpty(pair_scope)) throw new HttpError(400, 'Choose what the pairing should copy');
  }
  return { name, color, sync_mode, sync_interval, scope, backup_schedule, backup_hour, backup_keep, pair_source_id, pair_scope };
}

export const Clusters = {
  list: () => db.prepare('SELECT * FROM clusters ORDER BY name COLLATE NOCASE').all().map(hydrateCluster),
  get: (id) => hydrateCluster(db.prepare('SELECT * FROM clusters WHERE id = ?').get(id)),

  save(id, d) {
    const cur = id ? this.get(id) : null;
    if (id && !cur) throw new HttpError(404, 'Cluster not found');
    const v = validateCluster(d, cur || {}, id);
    return transaction(() => {
      let cid = id;
      try {
        if (cur) {
          db.prepare('UPDATE clusters SET name = ?, color = ?, sync_mode = ?, sync_interval = ?, scope = ?, backup_schedule = ?, backup_hour = ?, backup_keep = ?, pair_source_id = ?, pair_scope = ? WHERE id = ?')
            .run(v.name, v.color, v.sync_mode, v.sync_interval, JSON.stringify(v.scope), v.backup_schedule, v.backup_hour, v.backup_keep, v.pair_source_id, JSON.stringify(v.pair_scope), id);
        } else {
          cid = Number(db.prepare('INSERT INTO clusters(name, color, sync_mode, sync_interval, scope, backup_schedule, backup_hour, backup_keep, pair_source_id, pair_scope, created_at) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
            .run(v.name, v.color, v.sync_mode, v.sync_interval, JSON.stringify(v.scope), v.backup_schedule, v.backup_hour, v.backup_keep, v.pair_source_id, JSON.stringify(v.pair_scope), Date.now()).lastInsertRowid);
        }
      } catch (e) {
        if (/UNIQUE/.test(e.message)) throw new HttpError(409, 'A cluster with that name already exists');
        throw e;
      }
      if (d.master_id !== undefined || d.slave_ids !== undefined) setMembers(cid, d.master_id, d.slave_ids);
      return this.get(cid);
    });
  },

  // moveSitesTo: another cluster to hand this one's sites to (default: none).
  remove(id, { moveSitesTo = null } = {}) {
    if (moveSitesTo != null && (moveSitesTo === id || !this.get(moveSitesTo))) throw new HttpError(400, 'Choose another existing cluster to move the sites to');
    transaction(() => {
      db.prepare("UPDATE instances SET cluster_id = NULL, role = 'slave' WHERE cluster_id = ?").run(id);
      db.prepare('UPDATE sites SET cluster_id = ? WHERE cluster_id = ?').run(moveSitesTo, id);
      if (!db.prepare('DELETE FROM clusters WHERE id = ?').run(id).changes) throw new HttpError(404, 'Cluster not found');
    });
  },

  recordSync(id, status) {
    db.prepare('UPDATE clusters SET last_sync_at = ?, last_sync_status = ? WHERE id = ?').run(Date.now(), status, id);
  },
};

function setMembers(cid, masterId, slaveIds) {
  const master = masterId == null || masterId === '' ? null : toId(masterId);
  const slaves = [...new Set((Array.isArray(slaveIds) ? slaveIds : []).map(toId).filter(Boolean))].filter((s) => s !== master);
  for (const id of [master, ...slaves].filter(Boolean)) {
    const inst = Instances.get(id);
    if (!inst) throw new HttpError(400, `Instance ${id} does not exist`);
    if (inst.cluster_id && inst.cluster_id !== cid) throw new HttpError(409, `"${inst.name}" already belongs to another cluster`);
  }
  db.prepare("UPDATE instances SET cluster_id = NULL, role = 'slave' WHERE cluster_id = ?").run(cid);
  if (master) db.prepare("UPDATE instances SET cluster_id = ?, role = 'master' WHERE id = ?").run(cid, master);
  for (const s of slaves) db.prepare("UPDATE instances SET cluster_id = ?, role = 'slave' WHERE id = ?").run(cid, s);
}

// Network sites: named groups of subnets that DNS clients are mapped into.
export const SITE_KINDS = {
  lan: { label: 'LAN', color: '#00f0ff' },
  vpn: { label: 'VPN', color: '#8a5cff' },
  wifi: { label: 'Wi-Fi', color: '#3d9bff' },
  iot: { label: 'IoT', color: '#39ff88' },
  guest: { label: 'Guest', color: '#ffb020' },
  offsite: { label: 'Offsite', color: '#ff7a45' },
  cloud: { label: 'Cloud', color: '#7ad7ff' },
  dmz: { label: 'DMZ', color: '#ff3860' },
  other: { label: 'Other', color: '#a0b4c8' },
};

function validateSite(d, cur = {}) {
  const name = String(d.name ?? cur.name ?? '').trim();
  if (!name || name.length > 64) throw new HttpError(400, 'Site name is required (max 64 characters)');
  const kind = String(d.kind ?? cur.kind ?? 'lan');
  if (!(kind in SITE_KINDS)) throw new HttpError(400, `Unknown site type "${kind}"`);
  const color = String(d.color ?? cur.color ?? SITE_KINDS[kind].color);
  if (!/^#[0-9a-f]{6}$/i.test(color)) throw new HttpError(400, 'Color must be a hex value like #00f0ff');
  const raw = Array.isArray(d.subnets) ? d.subnets : cur.subnets || [];
  const subnets = [];
  for (const s of raw.map((x) => String(x).trim()).filter(Boolean)) {
    const p = parseCidr(s);
    if (!p) throw new HttpError(400, `Invalid subnet "${s}" - use CIDR notation like 192.168.1.0/24`);
    if (!subnets.includes(p.cidr)) subnets.push(p.cidr);
  }
  if (subnets.length > 256) throw new HttpError(400, 'Too many subnets (max 256 per site)');
  let cluster_id = cur.cluster_id ?? null;
  if (d.cluster_id !== undefined) {
    cluster_id = d.cluster_id === null || d.cluster_id === '' ? null : toId(d.cluster_id);
    if (d.cluster_id !== null && d.cluster_id !== '' && (!cluster_id || !Clusters.get(cluster_id))) throw new HttpError(400, 'Unknown cluster');
  }
  return { name, kind, color, subnets, cluster_id };
}

const hydrateSite = (r) => r && { ...r, subnets: safeJson(r.subnets) || [] };

export const Sites = {
  list: () => db.prepare('SELECT * FROM sites ORDER BY name COLLATE NOCASE').all().map(hydrateSite),
  get: (id) => hydrateSite(db.prepare('SELECT * FROM sites WHERE id = ?').get(id)),

  save(id, d) {
    const cur = id ? this.get(id) : null;
    if (id && !cur) throw new HttpError(404, 'Site not found');
    const v = validateSite(d, cur || {});
    // A subnet may only belong to one site.
    for (const other of this.list()) {
      if (other.id === id) continue;
      const clash = v.subnets.find((s) => other.subnets.includes(s));
      if (clash) throw new HttpError(409, `${clash} already belongs to site "${other.name}"`);
    }
    try {
      if (cur) {
        db.prepare('UPDATE sites SET name = ?, kind = ?, color = ?, subnets = ?, cluster_id = ? WHERE id = ?')
          .run(v.name, v.kind, v.color, JSON.stringify(v.subnets), v.cluster_id, id);
        return this.get(id);
      }
      const r = db.prepare('INSERT INTO sites(name, kind, color, subnets, cluster_id, created_at) VALUES(?, ?, ?, ?, ?, ?)')
        .run(v.name, v.kind, v.color, JSON.stringify(v.subnets), v.cluster_id, Date.now());
      return this.get(Number(r.lastInsertRowid));
    } catch (e) {
      if (/UNIQUE/.test(e.message)) throw new HttpError(409, 'A site with that name already exists');
      throw e;
    }
  },

  remove(id) {
    if (!db.prepare('DELETE FROM sites WHERE id = ?').run(id).changes) throw new HttpError(404, 'Site not found');
  },
};

export const SyncLog = {
  insert(entry) {
    return Number(db.prepare('INSERT INTO sync_log(cluster_id, cluster_name, trigger, status, started_at, finished_at, detail) VALUES(?, ?, ?, ?, ?, ?, ?)')
      .run(entry.cluster_id, entry.cluster_name, entry.trigger, entry.status, entry.started_at, entry.finished_at, JSON.stringify(entry.detail || {})).lastInsertRowid);
  },
  list({ clusterId, limit = 100 } = {}) {
    const rows = clusterId
      ? db.prepare('SELECT * FROM sync_log WHERE cluster_id = ? ORDER BY started_at DESC LIMIT ?').all(clusterId, limit)
      : db.prepare('SELECT * FROM sync_log ORDER BY started_at DESC LIMIT ?').all(limit);
    return rows.map((r) => ({ ...r, detail: safeJson(r.detail) || {} }));
  },
  prune(keep = 1000) {
    db.prepare('DELETE FROM sync_log WHERE id NOT IN (SELECT id FROM sync_log ORDER BY started_at DESC LIMIT ?)').run(keep);
  },
};
