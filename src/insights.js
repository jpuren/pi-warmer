// Aggregated query insights: merge each Pi-hole's own top lists into one view
// for a cluster (or the whole fleet). Read-only, API only. Results are cached for
// a minute because every refresh costs several requests per Pi-hole.
import { clientFor } from './pihole.js';
import { Clusters, Instances } from './store.js';
import { HttpError } from './http.js';

const TOP = 50; // entries requested from each Pi-hole
const TTL = 60000;
const cache = new Map(); // scope -> { at, data }

async function nodeData(inst) {
  const c = clientFor(inst);
  const q = (path) => c.get(path, { timeout: 15000 });
  const [domains, blockedDomains, clients, blockedClients, types] = await Promise.all([
    q(`/api/stats/top_domains?count=${TOP}`),
    q(`/api/stats/top_domains?blocked=true&count=${TOP}`),
    q(`/api/stats/top_clients?count=${TOP}`),
    q(`/api/stats/top_clients?blocked=true&count=${TOP}`),
    q('/api/stats/query_types').catch(() => null),
  ]);
  return {
    domains: domains?.domains || [],
    blockedDomains: blockedDomains?.domains || [],
    clients: clients?.clients || [],
    blockedClients: blockedClients?.clients || [],
    types: types?.types || {},
    total: Number(domains?.total_queries) || 0,
    blocked: Number(domains?.blocked_queries) || 0,
  };
}

function merge(results, { key, label }) {
  const m = new Map();
  for (const { inst, data } of results) {
    for (const row of data) {
      const k = key(row);
      if (!k) continue;
      let e = m.get(k);
      if (!e) m.set(k, (e = { key: k, label: label(row), count: 0, nodes: {} }));
      const n = Number(row.count) || 0;
      e.count += n;
      e.nodes[inst.id] = (e.nodes[inst.id] || 0) + n;
      const l = label(row);
      if (l && l !== k) e.label = l; // prefer a host name over a bare IP
    }
  }
  return [...m.values()].sort((a, b) => b.count - a.count).slice(0, 25);
}

export async function getInsights({ clusterId = null, force = false } = {}) {
  let insts = Instances.list().filter((i) => i.enabled);
  let scopeName = 'All Pi-holes';
  if (clusterId) {
    const c = Clusters.get(clusterId);
    if (!c) throw new HttpError(404, 'Cluster not found');
    scopeName = c.name;
    insts = insts.filter((i) => i.cluster_id === clusterId);
  }
  const scope = clusterId ? `c${clusterId}` : 'all';
  const hit = cache.get(scope);
  if (!force && hit && Date.now() - hit.at < TTL) return hit.data;

  const settled = await Promise.all(insts.map(async (inst) => {
    try { return { inst, data: await nodeData(inst) }; } catch (e) { return { inst, error: e.message }; }
  }));
  const good = settled.filter((r) => r.data);

  const pick = (field) => good.map((r) => ({ inst: r.inst, data: r.data[field] }));
  const types = {};
  for (const r of good) for (const [t, n] of Object.entries(r.data.types)) types[t] = (types[t] || 0) + (Number(n) || 0);

  const data = {
    scope: scopeName,
    clusterId,
    at: Date.now(),
    nodes: settled.map((r) => ({ id: r.inst.id, name: r.inst.name, ok: !!r.data, error: r.error || null, total: r.data?.total ?? null, blocked: r.data?.blocked ?? null })),
    totals: {
      queries: good.reduce((a, r) => a + r.data.total, 0),
      blocked: good.reduce((a, r) => a + r.data.blocked, 0),
    },
    topDomains: merge(pick('domains'), { key: (r) => r.domain, label: (r) => r.domain }),
    topBlocked: merge(pick('blockedDomains'), { key: (r) => r.domain, label: (r) => r.domain }),
    topClients: merge(pick('clients'), { key: (r) => r.ip, label: (r) => r.name || r.ip }),
    topBlockedClients: merge(pick('blockedClients'), { key: (r) => r.ip, label: (r) => r.name || r.ip }),
    queryTypes: Object.entries(types).filter(([, n]) => n > 0).sort((a, b) => b[1] - a[1]).map(([type, count]) => ({ type, count })),
  };
  cache.set(scope, { at: Date.now(), data });
  return data;
}

export function forgetInsights() {
  cache.clear();
}
