// Local DNS records editor: `dns.hosts` (A/AAAA records, "IP name [name…]") and
// `dns.cnameRecords` ("alias,target[,ttl]"), edited once on a cluster's master and
// written to every member that the cluster's sync scope covers.
import { clientFor } from './pihole.js';
import { HttpError } from './http.js';
import { Clusters, Instances, SyncLog } from './store.js';
import { parseIp } from './cidr.js';
import { saveBackup } from './backups.js';
import { checkDrift, lockCluster, unlockCluster, progress } from './sync.js';

const KEYS = { hosts: 'dns.hosts', cnames: 'dns.cnameRecords' };
const HOST_RE = /^(?=.{1,253}\.?$)[a-z0-9_]([a-z0-9_-]{0,61}[a-z0-9_])?(\.[a-z0-9_]([a-z0-9_-]{0,61}[a-z0-9_])?)*\.?$/i;

const getPath = (obj, key) => key.split('.').reduce((o, k) => (o == null ? undefined : o[k]), obj);
const sameSet = (a, b) => JSON.stringify([...a].sort()) === JSON.stringify([...b].sort());

// ---- (de)serialisation ----

export function parseHosts(lines) {
  return (lines || []).map((l) => String(l).trim()).filter(Boolean).map((l) => {
    const [ip, ...names] = l.split(/\s+/);
    return { ip, names: names.join(' ') };
  });
}
export function parseCnames(lines) {
  return (lines || []).map((l) => String(l).trim()).filter(Boolean).map((l) => {
    const [name = '', target = '', ttl = ''] = l.split(',').map((p) => p.trim());
    return { name, target, ttl };
  });
}

// Same entries, whitespace-insensitive, so cosmetic differences don't count as edits.
const normHosts = (lines) => parseHosts(lines).map((r) => `${r.ip} ${r.names.split(/\s+/).filter(Boolean).join(' ')}`);
const normCnames = (lines) => parseCnames(lines).map((r) => `${r.name},${r.target}${r.ttl ? `,${r.ttl}` : ''}`);
const NORM = { hosts: normHosts, cnames: normCnames };

function formatHosts(rows) {
  const seen = new Set();
  return rows.map((r, i) => {
    const ip = String(r.ip ?? '').trim();
    const names = String(r.names ?? '').split(/[\s,]+/).filter(Boolean);
    if (!ip && !names.length) return null;
    if (!parseIp(ip)) throw new HttpError(400, `Local DNS row ${i + 1}: "${ip}" is not a valid IP address`);
    if (!names.length) throw new HttpError(400, `Local DNS row ${i + 1}: ${ip} needs at least one host name`);
    for (const n of names) if (!HOST_RE.test(n)) throw new HttpError(400, `Local DNS row ${i + 1}: "${n}" is not a valid host name`);
    const line = `${ip} ${names.join(' ')}`;
    if (seen.has(line.toLowerCase())) throw new HttpError(400, `Local DNS: "${line}" is listed twice`);
    seen.add(line.toLowerCase());
    return line;
  }).filter(Boolean);
}

function formatCnames(rows, hostLines) {
  const hostNames = new Set(hostLines.flatMap((l) => l.split(' ').slice(1).map((n) => n.toLowerCase().replace(/\.$/, ''))));
  const seen = new Set();
  return rows.map((r, i) => {
    const name = String(r.name ?? '').trim();
    const target = String(r.target ?? '').trim();
    const ttl = String(r.ttl ?? '').trim();
    if (!name && !target) return null;
    if (!HOST_RE.test(name)) throw new HttpError(400, `CNAME row ${i + 1}: "${name}" is not a valid host name`);
    if (!HOST_RE.test(target)) throw new HttpError(400, `CNAME row ${i + 1}: target "${target}" is not a valid host name`);
    if (name.toLowerCase() === target.toLowerCase()) throw new HttpError(400, `CNAME row ${i + 1}: ${name} points at itself`);
    if (ttl && (!/^\d+$/.test(ttl) || Number(ttl) > 2147483647)) throw new HttpError(400, `CNAME row ${i + 1}: TTL must be a whole number of seconds`);
    const k = name.toLowerCase().replace(/\.$/, '');
    if (seen.has(k)) throw new HttpError(400, `CNAME "${name}" is defined twice`);
    if (hostNames.has(k)) throw new HttpError(400, `"${name}" is both a local DNS record and a CNAME - a name can only be one or the other`);
    seen.add(k);
    return `${name},${target}${ttl ? `,${ttl}` : ''}`;
  }).filter(Boolean);
}

// ---- targets ----

// A cluster is edited through its master; a standalone instance edits itself.
function resolveTarget({ clusterId, instanceId }) {
  if (clusterId) {
    const cluster = Clusters.get(clusterId);
    if (!cluster) throw new HttpError(404, 'Cluster not found');
    const members = Instances.byCluster(clusterId).filter((i) => i.enabled);
    const master = members.find((m) => m.role === 'master');
    if (!master) throw new HttpError(400, `${cluster.name} has no enabled primary to edit`);
    return { cluster, master, slaves: members.filter((m) => m.role !== 'master') };
  }
  const inst = Instances.get(instanceId);
  if (!inst) throw new HttpError(404, 'Instance not found');
  if (inst.cluster_id) return resolveTarget({ clusterId: inst.cluster_id });
  return { cluster: null, master: inst, slaves: [] };
}

const synced = (cluster, which) => !!cluster?.scope.config.includes(KEYS[which]);

async function readNode(inst) {
  const cfg = (await clientFor(inst).get('/api/config'))?.config || {};
  return { hosts: getPath(cfg, KEYS.hosts) || [], cnames: getPath(cfg, KEYS.cnames) || [] };
}

export async function readRecords(sel) {
  const { cluster, master, slaves } = resolveTarget(sel);
  const m = await readNode(master).catch((e) => { throw new HttpError(502, `${master.name}: ${e.message}`); });
  const nodes = await Promise.all(slaves.map(async (s) => {
    try {
      const n = await readNode(s);
      return { id: s.id, name: s.name, hosts: sameSet(normHosts(n.hosts), normHosts(m.hosts)), cnames: sameSet(normCnames(n.cnames), normCnames(m.cnames)) };
    } catch (e) {
      return { id: s.id, name: s.name, error: e.message };
    }
  }));
  return {
    target: { instanceId: master.id, name: master.name, clusterId: cluster?.id ?? null, clusterName: cluster?.name ?? null },
    synced: { hosts: synced(cluster, 'hosts'), cnames: synced(cluster, 'cnames') },
    hosts: parseHosts(m.hosts),
    cnames: parseCnames(m.cnames),
    nodes,
  };
}

// ---- saving ----

const diffLines = (before, after) => {
  const b = new Set(before), a = new Set(after);
  return { added: after.filter((l) => !b.has(l)), removed: before.filter((l) => !a.has(l)) };
};

export async function saveRecords(sel, body) {
  const { cluster, master, slaves } = resolveTarget(sel);
  const hostLines = formatHosts(Array.isArray(body.hosts) ? body.hosts : []);
  const cnameLines = formatCnames(Array.isArray(body.cnames) ? body.cnames : [], hostLines);
  const next = { hosts: hostLines, cnames: cnameLines };

  const current = await readNode(master).catch((e) => { throw new HttpError(502, `${master.name}: ${e.message}`); });
  for (const w of ['hosts', 'cnames']) current[w] = NORM[w](current[w]);
  const changed = ['hosts', 'cnames'].filter((w) => !sameSet(current[w], next[w]));
  if (!changed.length) return { changed: false, nodes: [], message: 'Nothing changed' };

  if (cluster) lockCluster(cluster.id);
  const started = Date.now();
  const nodes = [];
  const detail = { dnsEdit: { target: master.name, changes: {}, nodes } };
  for (const w of changed) detail.dnsEdit.changes[w] = diffLines(current[w], next[w]);
  let status = 'ok';

  const writeTo = async (inst, keys, isMaster) => {
    const r = { id: inst.id, name: inst.name, keys, status: 'ok' };
    nodes.push(r);
    try {
      const c = clientFor(inst);
      if (cluster) progress(cluster.id, inst.id, 'backup');
      r.backup = saveBackup(inst, await c.exportTeleporter(), 'pre-edit', { note: 'before editing local DNS records' }).id;
      if (cluster) progress(cluster.id, inst.id, 'config');
      const patch = { dns: {} };
      if (keys.includes('hosts')) patch.dns.hosts = next.hosts;
      if (keys.includes('cnames')) patch.dns.cnameRecords = next.cnames;
      await c.request('PATCH', '/api/config', { json: { config: patch }, timeout: 60000 });
      await c.waitUntilUp(60000).catch(() => {});
      // Read back: Pi-hole may normalise or reject entries silently.
      const after = await readNode(inst);
      const bad = keys.filter((w) => !sameSet(NORM[w](after[w]), next[w]));
      if (bad.length) { r.status = 'warning'; r.error = `Pi-hole stored different ${bad.map((w) => (w === 'hosts' ? 'local DNS records' : 'CNAMEs')).join(' and ')} than requested`; }
    } catch (e) {
      r.status = 'error';
      r.error = e.message;
    } finally {
      if (cluster) progress(cluster.id, inst.id, null);
    }
    if (isMaster && r.status === 'error') throw new Error(`${inst.name}: ${r.error}`);
  };

  try {
    await writeTo(master, changed, true);
    // Slaves only get the keys this cluster actually syncs.
    await Promise.all(slaves.map((s) => {
      const keys = changed.filter((w) => synced(cluster, w));
      return keys.length ? writeTo(s, keys, false) : null;
    }));
    detail.dnsEdit.notSynced = changed.filter((w) => !synced(cluster, w) && slaves.length);
    if (nodes.some((n) => n.status === 'error' || n.status === 'warning')) status = nodes.every((n) => n.status === 'error') ? 'error' : 'partial';
  } catch (e) {
    status = 'error';
    detail.dnsEdit.error = e.message;
  } finally {
    if (cluster) unlockCluster(cluster.id);
  }

  SyncLog.insert({
    cluster_id: cluster?.id ?? null, cluster_name: cluster?.name || master.name, trigger: 'dns-edit', status,
    started_at: started, finished_at: Date.now(), detail,
  });
  if (cluster) checkDrift(cluster.id).catch(() => {});
  if (status === 'error') throw new HttpError(502, detail.dnsEdit.error || 'Could not save');
  return { changed: true, status, nodes, notSynced: detail.dnsEdit.notSynced || [] };
}
