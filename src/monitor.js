// Polls every enabled Pi-hole and builds the live "network snapshot" that drives
// the topology view: per-instance stats plus client -> pi-hole -> upstream flows.
import { bus } from './events.js';
import { getSetting } from './db.js';
import { clientFor } from './pihole.js';
import { Clusters, Instances, Sites } from './store.js';
import { parseIp, parseCidr, contains, autoSubnet } from './cidr.js';
import { publicStatus } from './sync.js';
import { analyseVersion, clusterVersions } from './versions.js';
import { publicProbe } from './probe.js';

const state = new Map(); // instanceId -> live state
let lastSnapshot = null;
let timer = null;
let polling = false;

const CLIENT_FETCH = 250; // top clients requested per Pi-hole (attributed to subnets)
const MAX_SOURCE_NODES = 18; // subnet nodes drawn; the rest are merged per site
const MAX_UPSTREAM_NODES = 10;


const ema = (prev, next, k = 0.35) => (prev == null || !Number.isFinite(prev) ? next : prev + (next - prev) * k);

async function pollOne(inst) {
  const s = state.get(inst.id) || { id: inst.id };
  const c = clientFor(inst);
  const t0 = Date.now();
  try {
    const [summary, upstreams, top, blocking] = await Promise.all([
      c.get('/api/stats/summary'),
      c.get('/api/stats/upstreams'),
      c.get(`/api/stats/top_clients?count=${CLIENT_FETCH}`),
      c.get('/api/dns/blocking').catch(() => null),
    ]);
    if (!s.version || Date.now() - (s.versionAt || 0) > 10 * 60 * 1000) {
      try {
        s.version = analyseVersion(await c.get('/api/info/version'));
        s.versionAt = Date.now();
      } catch { /* optional */ }
    }
    const q = summary?.queries || {};
    const total = Number(q.total) || 0;
    // `frequency` is the recent queries-per-second rate; fall back to the 24h average.
    const qpm = typeof q.frequency === 'number' ? q.frequency * 60 : total / 1440;
    const pct = Number(q.percent_blocked) || (total ? ((Number(q.blocked) || 0) / total) * 100 : 0);

    Object.assign(s, {
      online: true,
      error: null,
      lastSeen: Date.now(),
      latencyMs: Date.now() - t0,
      total,
      blocked: Number(q.blocked) || 0,
      cached: Number(q.cached) || 0,
      forwarded: Number(q.forwarded) || 0,
      blockedPct: pct,
      uniqueDomains: Number(q.unique_domains) || 0,
      activeClients: Number(summary?.clients?.active) || 0,
      gravityDomains: Number(summary?.gravity?.domains_being_blocked) || 0,
      gravityUpdated: Number(summary?.gravity?.last_update) * 1000 || null,
      blocking: blocking?.blocking ?? null,
      qpm: ema(s.qpm, qpm),
    });

    // Flows: distribute the live rate according to each client's / upstream's
    // share of the 24h counts. Stable, always positive, and responsive.
    const topTotal = Math.max(1, Number(top?.total_queries) || total);
    s.clients = (top?.clients || []).map((cl) => ({
      key: cl.ip,
      ip: cl.ip,
      name: cl.name || '',
      rate: (s.qpm * (Number(cl.count) || 0)) / topTotal,
    }));
    const upTotal = Math.max(1, Number(upstreams?.total_queries) || total);
    const ups = (upstreams?.upstreams || []).map((u) => {
      const ip = String(u.ip ?? '');
      const kind = ip === 'blocklist' ? 'blocked' : ip === 'cache' ? 'cache' : 'upstream';
      const port = Number(u.port);
      const key = kind === 'upstream' ? `${ip}${port > 0 && port !== 53 ? `#${port}` : ''}` : kind;
      return {
        key, kind,
        name: kind === 'upstream' ? (u.name && u.name !== ip ? u.name : ip) : kind === 'blocked' ? 'BLOCKED' : 'CACHE',
        ip,
        rate: (s.qpm * (Number(u.count) || 0)) / upTotal,
        responseMs: Number(u.statistics?.response) * 1000 || null,
      };
    });
    if (!ups.some((u) => u.kind === 'blocked') && pct > 0) {
      ups.push({ key: 'blocked', kind: 'blocked', name: 'BLOCKED', ip: 'blocklist', rate: (s.qpm * pct) / 100 });
    }
    s.upstreams = ups;
  } catch (e) {
    s.online = false;
    s.error = e.message;
    s.qpm = 0;
    s.clients = [];
    s.upstreams = [];
  }
  state.set(inst.id, s);
}

// Longest-prefix matcher from client IP to { siteKey, cidr }.
function siteMatcher(siteList) {
  const entries = [];
  for (const site of siteList) {
    for (const c of site.subnets) {
      const p = parseCidr(c);
      if (p) entries.push({ site, p });
    }
  }
  entries.sort((a, b) => b.p.bits - a.p.bits);
  const cache = new Map();
  return (ipStr) => {
    let r = cache.get(ipStr);
    if (r) return r;
    const ip = parseIp(ipStr);
    const m = ip && entries.find((e) => contains(e.p, ip));
    r = m ? { siteKey: `s${m.site.id}`, cidr: m.p.cidr } : { siteKey: 'unmapped', cidr: ip ? autoSubnet(ip) : 'unknown' };
    cache.set(ipStr, r);
    return r;
  };
}

// Aggregate per-client flows into subnet "source" nodes grouped by site.
function buildSources(instances) {
  const siteList = Sites.list();
  const match = siteMatcher(siteList);
  const nodes = new Map();
  const residual = {};
  for (const i of instances) {
    const s = state.get(i.id);
    if (!s?.online || !i.enabled) continue;
    let accounted = 0;
    for (const c of s.clients || []) {
      accounted += c.rate;
      const m = match(c.ip);
      let n = nodes.get(m.cidr);
      if (!n) nodes.set(m.cidr, (n = { id: m.cidr, cidr: m.cidr, siteKey: m.siteKey, rate: 0, links: {}, clients: new Map() }));
      n.rate += c.rate;
      n.links[i.id] = (n.links[i.id] || 0) + c.rate;
      const cl = n.clients.get(c.ip) || { ip: c.ip, label: c.name || c.ip, rate: 0 };
      if (c.name) cl.label = c.name;
      cl.rate += c.rate;
      n.clients.set(c.ip, cl);
    }
    const rest = Math.max(0, (s.qpm || 0) - accounted);
    if (rest > 0.01) residual[i.id] = (residual[i.id] || 0) + rest;
  }

  const finish = (n) => ({
    id: n.id, cidr: n.cidr, siteKey: n.siteKey, label: n.label || n.cidr, rate: n.rate, links: n.links,
    clientCount: n.clients.size, more: n.more || 0, other: !!n.other,
    top: [...n.clients.values()].sort((a, b) => b.rate - a.rate).slice(0, 6),
  });

  const all = [...nodes.values()].sort((a, b) => b.rate - a.rate);
  const discovered = all.filter((n) => n.siteKey === 'unmapped' && n.cidr !== 'unknown').slice(0, 100)
    .map((n) => ({ cidr: n.cidr, rate: n.rate, links: n.links, clientCount: n.clients.size, top: [...n.clients.values()].sort((a, b) => b.rate - a.rate).slice(0, 3) }));

  // Keep the busiest subnets as nodes; fold the rest into one node per site.
  const kept = all.slice(0, MAX_SOURCE_NODES);
  const folded = new Map();
  for (const n of all.slice(MAX_SOURCE_NODES)) {
    let f = folded.get(n.siteKey);
    if (!f) folded.set(n.siteKey, (f = { id: `__more:${n.siteKey}`, cidr: '', siteKey: n.siteKey, rate: 0, links: {}, clients: new Map(), more: 0 }));
    f.more++;
    f.label = `+${f.more} more subnet${f.more > 1 ? 's' : ''}`;
    f.rate += n.rate;
    for (const [k, r] of Object.entries(n.links)) f.links[k] = (f.links[k] || 0) + r;
    for (const [k, c] of n.clients) f.clients.set(k, c);
  }
  const sources = [...kept, ...folded.values()].map(finish);
  if (Object.keys(residual).length) {
    sources.push({
      id: '__other', cidr: '', siteKey: 'unmapped', label: 'Unattributed', other: true, more: 0, clientCount: 0, top: [],
      links: residual, rate: Object.values(residual).reduce((a, b) => a + b, 0),
    });
  }

  const rateBySite = {};
  for (const n of sources) rateBySite[n.siteKey] = (rateBySite[n.siteKey] || 0) + n.rate;
  const sites = siteList
    .filter((s) => rateBySite[`s${s.id}`] > 0)
    .map((s) => ({ key: `s${s.id}`, id: s.id, clusterId: s.cluster_id ?? null, name: s.name, kind: s.kind, color: s.color, rate: rateBySite[`s${s.id}`], subnetCount: s.subnets.length }))
    .sort((a, b) => b.rate - a.rate);
  if (rateBySite.unmapped > 0) {
    sites.push({ key: 'unmapped', id: null, clusterId: null, name: 'Unmapped', kind: 'unmapped', color: '#5a6e82', rate: rateBySite.unmapped, subnetCount: 0 });
  }
  return { sources, sites, discovered };
}

function buildSnapshot() {
  const insts = Instances.list();
  const clusters = Clusters.list();
  const instances = insts.map((i) => {
    const s = state.get(i.id) || {};
    return {
      id: i.id, name: i.name, url: i.url, clusterId: i.cluster_id, role: i.cluster_id ? i.role : null,
      enabled: !!i.enabled, online: !!s.online && !!i.enabled, error: i.enabled ? s.error || null : 'Disabled',
      lastSeen: s.lastSeen || null, latencyMs: s.latencyMs ?? null,
      qpm: s.online ? s.qpm || 0 : 0, total: s.total || 0, blocked: s.blocked || 0, blockedPct: s.blockedPct || 0,
      cached: s.cached || 0, forwarded: s.forwarded || 0, uniqueDomains: s.uniqueDomains || 0,
      activeClients: s.activeClients || 0, gravityDomains: s.gravityDomains || 0, gravityUpdated: s.gravityUpdated || null,
      blocking: s.blocking ?? null, version: s.version || null,
      dns: i.enabled ? publicProbe(i.id) : null,
    };
  });

  const { sources, sites, discovered } = buildSources(instances);

  // Aggregate upstreams / outcomes.
  const upMap = new Map();
  for (const i of instances) {
    const s = state.get(i.id);
    if (!s?.online || !i.enabled) continue;
    for (const u of s.upstreams || []) {
      let node = upMap.get(u.key);
      if (!node) upMap.set(u.key, (node = { id: u.key, label: u.name, kind: u.kind, ip: u.ip, rate: 0, links: {} }));
      node.rate += u.rate;
      node.links[i.id] = (node.links[i.id] || 0) + u.rate;
    }
  }
  const upNodes = [...upMap.values()];
  const real = upNodes.filter((u) => u.kind === 'upstream').sort((a, b) => b.rate - a.rate).slice(0, MAX_UPSTREAM_NODES);
  const upstreamsOut = [...real, ...upNodes.filter((u) => u.kind === 'cache'), ...upNodes.filter((u) => u.kind === 'blocked')];

  const online = instances.filter((i) => i.online);
  const totalQueries = online.reduce((a, i) => a + i.total, 0);
  const totalBlocked = online.reduce((a, i) => a + i.blocked, 0);

  return {
    ts: Date.now(),
    pollInterval: Math.max(2, Number(getSetting('poll_interval', 5))),
    totals: {
      qpm: online.reduce((a, i) => a + i.qpm, 0),
      queries: totalQueries,
      blocked: totalBlocked,
      blockedPct: totalQueries ? (totalBlocked / totalQueries) * 100 : 0,
      online: online.length,
      instances: instances.filter((i) => i.enabled).length,
      updates: instances.filter((i) => i.version?.updateAvailable).length,
    },
    clusters: clusters.map((c) => ({
      id: c.id, name: c.name, color: c.color, syncMode: c.sync_mode, syncInterval: c.sync_interval,
      lastSyncAt: c.last_sync_at, lastSyncStatus: c.last_sync_status, ...publicStatus(c.id),
      versions: clusterVersions(instances.filter((i) => i.clusterId === c.id)),
    })),
    instances,
    sites,
    sources,
    discovered,
    upstreams: upstreamsOut,
  };
}

async function pollAll() {
  if (polling) return;
  polling = true;
  try {
    const insts = Instances.list();
    await Promise.all(insts.filter((i) => i.enabled).map((i) => pollOne(i).catch(() => {})));
    for (const id of state.keys()) if (!insts.some((i) => i.id === id)) state.delete(id);
    lastSnapshot = buildSnapshot();
    bus.emit('snapshot', lastSnapshot);
  } finally {
    polling = false;
  }
}

export function getSnapshot() {
  return lastSnapshot || buildSnapshot();
}

// Rebuild the snapshot right away (e.g. after an instance or cluster change).
export function refreshSnapshot({ poll = false } = {}) {
  if (poll) return pollAll();
  lastSnapshot = buildSnapshot();
  bus.emit('snapshot', lastSnapshot);
}

export function forgetInstance(id) {
  state.delete(id);
}

export function startMonitor() {
  const loop = async () => {
    await pollAll().catch((e) => console.error('[monitor]', e));
    const interval = Math.max(2, Number(getSetting('poll_interval', 5))) * 1000;
    timer = setTimeout(loop, interval);
  };
  loop();
}

export function stopMonitor() {
  clearTimeout(timer);
}
