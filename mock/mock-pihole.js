// A fleet of fake Pi-hole v6 API servers with simulated DNS traffic, for
// developing and demoing pi-warmer without real hardware.
//
//   MOCK_COUNT=5 MOCK_PORT=8081 MOCK_PASSWORD=mock node mock/mock-pihole.js
//
// Implements the subset of the API pi-warmer uses. The "Teleporter ZIP" is a
// JSON payload behind a ZIP magic header - only this mock understands it.
import http from 'node:http';
import crypto from 'node:crypto';
import dgram from 'node:dgram';

const COUNT = Number(process.env.MOCK_COUNT || 5);
const BASE_PORT = Number(process.env.MOCK_PORT || 8081);
const PASSWORD = process.env.MOCK_PASSWORD ?? 'mock';
const MUTATE = process.env.MOCK_MUTATE !== '0';
const DNS_PORT = Number(process.env.MOCK_DNS_PORT || 5301); // node i answers DNS on DNS_PORT + i

const CLIENTS = [
  // home LAN
  ['192.168.1.10', 'desktop-jarvis'], ['192.168.1.11', 'laptop-nova'], ['192.168.1.20', 'living-room-tv'],
  ['192.168.1.40', 'nas-vault'], ['192.168.1.41', 'printer'], ['192.168.1.50', 'xbox'], ['192.168.1.80', 'homeassistant'],
  // wifi
  ['192.168.10.30', 'phone-orion'], ['192.168.10.31', 'phone-vega'], ['192.168.10.70', 'tablet-lyra'], ['192.168.10.91', 'kindle'],
  // IoT VLAN
  ['192.168.20.21', 'smart-fridge'], ['192.168.20.60', 'thermostat'], ['192.168.20.61', 'doorbell-cam'],
  ['192.168.20.92', 'speaker-kitchen'], ['192.168.20.93', 'speaker-office'], ['192.168.20.94', 'robot-vacuum'],
  // guest network
  ['192.168.50.101', ''], ['192.168.50.102', ''], ['192.168.50.117', ''],
  // WireGuard road warriors
  ['10.8.0.2', 'wg-phone-orion'], ['10.8.0.3', 'wg-laptop-work'], ['10.8.0.7', 'wg-tablet'],
  // branch office over site-to-site VPN
  ['10.20.0.15', 'office-pc-1'], ['10.20.0.16', 'office-pc-2'], ['10.20.1.40', 'office-printer'],
  // cloud VPC resolver forwarders
  ['172.31.12.8', 'aws-bastion'], ['172.31.40.19', 'aws-k8s-node'],
  // IPv6 + loopback
  ['fd00:1::a1', 'desktop-jarvis-v6'], ['fd00:1::b2', 'laptop-nova-v6'], ['127.0.0.1', 'localhost'],
];
// [domain, weight]. Queries are split across these in proportion to weight.
const DOMAINS = [
  ['www.google.com', 9], ['connectivitycheck.gstatic.com', 7], ['api.github.com', 5], ['time.cloudflare.com', 4], ['gateway.icloud.com', 4],
  ['netflix.com', 3.5], ['nas.lan', 3], ['mqtt.home.lan', 2.5], ['update.microsoft.com', 2.5], ['cdn.jsdelivr.net', 2], ['ha.lan', 2], ['open.spotify.com', 1.8],
];
const BLOCKED_DOMAINS = [
  ['googleads.g.doubleclick.net', 8], ['graph.facebook.com', 5], ['telemetry.vendor.io', 4.5], ['app-measurement.com', 4], ['metrics.icloud.com', 3.5],
  ['ads.example.com', 3], ['analytics.tiktok.com', 2.5], ['sentry.io', 2], ['tracker.smart-tv.example', 1.8],
];
const QUERY_TYPES = { A: 0.52, AAAA: 0.26, HTTPS: 0.1, PTR: 0.05, SRV: 0.03, TXT: 0.02, MX: 0.01, NS: 0.01 };

const UPSTREAMS = [['1.1.1.1', 'one.one.one.one'], ['9.9.9.9', 'dns9.quad9.net'], ['8.8.8.8', 'dns.google'], ['208.67.222.222', 'resolver1.opendns.com']];

const now = () => Math.floor(Date.now() / 1000);
const rand = (a, b) => a + Math.random() * (b - a);

function baseGravity(i) {
  const lists = [
    { address: 'https://raw.githubusercontent.com/StevenBlack/hosts/master/hosts', type: 'block', comment: 'Migrated from /etc/pihole/adlists.list' },
    { address: 'https://big.oisd.nl', type: 'block', comment: 'oisd big' },
  ];
  const domains = [
    { domain: 'ads.example.com', type: 'deny', kind: 'exact', comment: '' },
    { domain: '(\\.|^)doubleclick\\.net$', type: 'deny', kind: 'regex', comment: 'regex' },
    { domain: 'safe.example.org', type: 'allow', kind: 'exact', comment: '' },
  ];
  // Make some instances differ so drift shows up straight away.
  if (i % 3 === 0) {
    lists.push({ address: 'https://v.firebog.net/hosts/Easyprivacy.txt', type: 'block', comment: 'firebog privacy' });
    domains.push({ domain: 'telemetry.vendor.io', type: 'deny', kind: 'exact', comment: 'added on master' });
  }
  let id = 1;
  return {
    groups: [{ id: 0, name: 'Default', enabled: true, comment: 'The default group' }, ...(i % 3 === 0 ? [{ id: 1, name: 'Kids', enabled: true, comment: '' }] : [])],
    lists: lists.map((l) => ({ id: id++, enabled: true, groups: [0], date_added: now(), date_modified: now(), ...l })),
    domains: domains.map((d) => ({ id: id++, enabled: true, groups: [0], unicode: d.domain, date_added: now(), date_modified: now(), ...d })),
    clients: i % 3 === 0 ? [{ id: 1, client: '192.168.1.70', name: 'tablet-lyra', comment: 'kids tablet', groups: [0, 1] }] : [],
  };
}

// Latest release is core/web v6.1.0, FTL v6.2. Nodes 0-2 are one FTL release
// behind (update available, same versions); nodes 3/4 differ (mixed versions).
function mockVersion(i) {
  const ftl = i === 3 ? 'v6.2' : 'v6.1';
  const core = i === 4 ? 'v6.0.6' : 'v6.1.0';
  const c = (local, remote) => ({ local: { version: local, branch: 'master', hash: 'abc1234' }, remote: { version: remote, hash: 'def5678' } });
  return { core: c(core, 'v6.1.0'), web: c('v6.1.0', 'v6.1.0'), ftl: c(ftl, 'v6.2'), docker: { local: null, remote: null } };
}

function makeNode(i) {
  const weights = CLIENTS.map(() => Math.pow(Math.random(), 2.2));
  // Each node sees a subset of clients
  const clientIdx = CLIENTS.map((_, k) => k).filter(() => Math.random() > 0.35);
  const upIdx = UPSTREAMS.map((_, k) => k).filter((k) => (k + i) % 3 !== 0);
  const qps = rand(0.5, 6) * (i === 0 ? 2 : 1);
  const n = {
    name: `pihole-${i + 1}`,
    qps,
    base: qps,
    blockedRatio: rand(0.12, 0.32),
    cacheRatio: rand(0.25, 0.4),
    total: 0, blocked: 0, cached: 0, forwarded: 0,
    clientCounts: new Map(),
    upCounts: new Map(),
    clientIdx, upIdx, weights,
    sessions: new Map(),
    downUntil: 0,
    gravity: baseGravity(i),
    config: {
      dns: {
        upstreams: upIdx.map((k) => UPSTREAMS[k][0]),
        hosts: i % 3 === 0 ? ['192.168.1.40 nas.lan', '192.168.1.80 ha.lan', '192.168.1.2 pihole.lan'] : ['192.168.1.40 nas.lan'],
        cnameRecords: [],
        revServers: [],
        dnssec: false,
      },
      misc: { dnsmasq_lines: [] },
      webserver: { api: { pwhash: 'secret-hash', app_sudo: false } },
    },
    gravityUpdated: now() - 3600 * rand(1, 30),
  };
  // Pre-fill roughly 24h of history
  advance(n, 86400 * 0.4);
  return n;
}

function ftlLog(n, message) {
  n.ftlLog ||= [];
  n.ftlNext ||= 0;
  n.ftlLog.push({ id: n.ftlNext++, timestamp: Date.now() / 1000, message });
  if (n.ftlLog.length > 200) n.ftlLog.shift();
}

function advance(n, seconds) {
  n.refused ??= 0;
  if (n.refuseMode) {
    // A flood: far more queries than normal, nearly all refused.
    const flood = n.base * 40 * seconds;
    n.total += flood; n.refused += flood * 0.9; n.forwarded += flood * 0.1;
  }
  const q = n.qps * seconds;
  const blocked = q * n.blockedRatio;
  const cached = q * n.cacheRatio;
  const fwd = q - blocked - cached;
  n.total += q; n.blocked += blocked; n.cached += cached; n.forwarded += fwd;
  const wsum = n.clientIdx.reduce((a, k) => a + n.weights[k], 0) || 1;
  for (const k of n.clientIdx) n.clientCounts.set(k, (n.clientCounts.get(k) || 0) + (q * n.weights[k]) / wsum);
  n.upCounts.set('blocklist', (n.upCounts.get('blocklist') || 0) + blocked);
  n.upCounts.set('cache', (n.upCounts.get('cache') || 0) + cached);
  n.upIdx.forEach((k, j) => n.upCounts.set(k, (n.upCounts.get(k) || 0) + (fwd * (j === 0 ? 0.6 : 0.4 / Math.max(1, n.upIdx.length - 1)))));
}

function send(res, status, data, headers = {}) {
  const body = Buffer.isBuffer(data) ? data : Buffer.from(JSON.stringify(data));
  res.writeHead(status, { 'Content-Type': Buffer.isBuffer(data) ? 'application/zip' : 'application/json', 'Content-Length': body.length, ...headers });
  res.end(body);
}

const unauthorized = (res) => send(res, 401, { error: { key: 'unauthorized', message: 'Unauthorized', hint: null } });

function readBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks)));
  });
}

function parseMultipart(buf, contentType) {
  const boundary = /boundary=(.+)$/.exec(contentType || '')?.[1];
  if (!boundary) return {};
  const out = {};
  const s = buf.toString('latin1');
  for (const part of s.split(`--${boundary}`)) {
    const m = /name="([^"]+)"[^\r\n]*\r\n(?:[^\r\n]+\r\n)*\r\n([\s\S]*)\r\n$/.exec(part);
    if (m) out[m[1]] = Buffer.from(m[2], 'latin1');
  }
  return out;
}

function deepMerge(target, src) {
  for (const [k, v] of Object.entries(src)) {
    if (v && typeof v === 'object' && !Array.isArray(v)) deepMerge((target[k] ??= {}), v);
    else target[k] = v;
  }
}

function makeServer(n, port) {
  return http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    const p = url.pathname;
    const body = await readBody(req);
    await new Promise((r) => setTimeout(r, rand(5, 40)));

    // Chaos controls (no auth): /__refuse/on|off simulates a flood (REFUSED replies), /__dns/on|off silences DNS only.
    const chaos = /^\/__(refuse|dns|throttle)\/(on|off)$/.exec(p);
    if (chaos) {
      if (chaos[1] === 'refuse') n.refuseMode = chaos[2] === 'on';
      else if (chaos[1] === 'throttle') {
        // One client hammering the Pi-hole and rate limited. Like real FTL, the refused
        // queries never reach the counters or query log: only FTL's log says so.
        const on = chaos[2] === 'on';
        if (on && !n.throttleMode) { ftlLog(n, 'Rate-limiting 192.168.1.50 for at least 60 seconds'); n.throttleAt = Date.now(); }
        if (!on && n.throttleMode) ftlLog(n, 'Ending rate-limitation of 192.168.1.50');
        n.throttleMode = on;
      }
      else n.dnsOff = chaos[2] === 'off';
      console.log(`[${n.name}] ${chaos[1]} ${chaos[2]}`);
      return send(res, 200, { ok: true, refuseMode: !!n.refuseMode, dnsOff: !!n.dnsOff });
    }

    if (Date.now() < n.downUntil) return send(res, 503, { error: { message: 'FTL restarting' } });

    if (p === '/api/auth' && req.method === 'POST') {
      let pw = '';
      try { pw = JSON.parse(body.toString()).password; } catch { /* empty */ }
      if (PASSWORD && pw !== PASSWORD) return send(res, 401, { session: { valid: false, totp: false, sid: null, validity: -1, message: 'password incorrect' }, took: 0.001 });
      const sid = crypto.randomBytes(16).toString('base64');
      n.sessions.set(sid, Date.now());
      return send(res, 200, { session: { valid: true, totp: false, sid: PASSWORD ? sid : null, csrf: 'x', validity: 1800, message: 'password correct' }, took: 0.002 });
    }
    const sid = req.headers['x-ftl-sid'];
    if (PASSWORD && !n.sessions.has(sid)) return unauthorized(res);
    if (p === '/api/auth' && req.method === 'DELETE') {
      n.sessions.delete(sid);
      res.writeHead(204).end();
      return;
    }

    const g = n.gravity;
    switch (`${req.method} ${p}`) {
      case 'GET /api/info/version':
        return send(res, 200, { version: mockVersion(nodes.indexOf(n)) });
      case 'GET /api/stats/summary':
        return send(res, 200, {
          queries: {
            total: Math.round(n.total), blocked: Math.round(n.blocked), percent_blocked: (n.blocked / n.total) * 100,
            unique_domains: Math.round(n.total / 37), forwarded: Math.round(n.forwarded), cached: Math.round(n.cached),
            frequency: n.qps, types: {}, status: {}, replies: { REFUSED: Math.round(n.refused || 0), IP: Math.round(n.total - (n.refused || 0)) },
          },
          clients: { active: n.clientIdx.length, total: n.clientIdx.length + 3 },
          gravity: { domains_being_blocked: 120000 + g.lists.length * 81234, last_update: Math.round(n.gravityUpdated) },
          took: 0.003,
        });
      case 'GET /api/stats/upstreams':
        return send(res, 200, {
          upstreams: [...n.upCounts.entries()].map(([k, c]) => (typeof k === 'string'
            ? { ip: k, name: k, port: -1, count: Math.round(c), statistics: { response: 0, variance: 0 } }
            : { ip: UPSTREAMS[k][0], name: UPSTREAMS[k][1], port: 53, count: Math.round(c), statistics: { response: rand(0.008, 0.04), variance: 0.002 } })),
          forwarded_queries: Math.round(n.forwarded), total_queries: Math.round(n.total), took: 0.002,
        });
      case 'GET /api/stats/top_clients': {
        const count = Number(url.searchParams.get('count')) || 10;
        const blockedOnly = url.searchParams.get('blocked') === 'true';
        const list = [...n.clientCounts.entries()].sort((a, b) => b[1] - a[1]).slice(0, count)
          .map(([k, c]) => ({ ip: CLIENTS[k][0], name: CLIENTS[k][1], count: Math.round(blockedOnly ? c * n.blockedRatio * (0.5 + ((k * 13) % 10) / 10) : c) }))
          .sort((a, b) => b.count - a.count);
        return send(res, 200, { clients: list, total_queries: Math.round(n.total), blocked_queries: Math.round(n.blocked), took: 0.002 });
      }
      case 'GET /api/stats/top_domains': {
        const count = Number(url.searchParams.get('count')) || 10;
        const blocked = url.searchParams.get('blocked') === 'true';
        const src = blocked ? BLOCKED_DOMAINS : DOMAINS;
        const base = blocked ? n.blocked : n.total - n.blocked;
        const wsum = src.reduce((a, [, w]) => a + w, 0);
        const list = src.map(([domain, w], k) => ({ domain, count: Math.round((base * w * (0.6 + 0.8 * ((k * 7 + nodes.indexOf(n) * 3) % 5) / 4)) / wsum / 1.6) }))
          .sort((a, b) => b.count - a.count).slice(0, count);
        return send(res, 200, { domains: list, total_queries: Math.round(n.total), blocked_queries: Math.round(n.blocked), took: 0.002 });
      }
      case 'GET /api/stats/query_types':
        return send(res, 200, { types: Object.fromEntries(Object.entries(QUERY_TYPES).map(([t, w]) => [t, Math.round(n.total * w)])), took: 0.001 });
      case 'GET /api/queries': {
        if (url.searchParams.get('reply') !== 'REFUSED') return send(res, 200, { queries: [], cursor: 0, recordsTotal: 0, took: 0.001 });
        const len = Math.min(200, Number(url.searchParams.get('length')) || 100);
        const mk = (ip, name) => ({ time: now(), type: 'A', domain: 'flood.example.net', client: { ip, name }, reply: { type: 'REFUSED', time: 1 }, status: 'UNKNOWN' });
        const out = [];
        if (n.refuseMode) for (let k = 0; k < len; k++) { const [ip, name] = CLIENTS[k % 6]; out.push(mk(ip, name)); }
        return send(res, 200, { queries: out.slice(0, len), cursor: 0, recordsTotal: out.length, took: 0.002 });
      }
      case 'GET /api/logs/ftl': {
        while (n.throttleMode && Date.now() - n.throttleAt >= 60000) {
          n.throttleAt += 60000;
          ftlLog(n, `Still rate-limiting 192.168.1.50 as it made additional ${Math.round(rand(4000, 6000))} queries`);
        }
        const from = Number(url.searchParams.get('nextID')) || 0;
        const log = (n.ftlLog || []).filter((l) => l.id >= from).map(({ timestamp, message }) => ({ timestamp, message, prio: 'INFO' }));
        return send(res, 200, { log, nextID: n.ftlNext || 0, pid: n.pid ||= Math.floor(rand(1000, 9000)), file: '/var/log/pihole/FTL.log', took: 0.001 });
      }
      case 'GET /api/dns/blocking':
        return send(res, 200, { blocking: 'enabled', timer: null, took: 0.001 });
      case 'GET /api/groups': return send(res, 200, { groups: g.groups });
      case 'GET /api/lists': return send(res, 200, { lists: g.lists });
      case 'GET /api/domains': return send(res, 200, { domains: g.domains });
      case 'GET /api/clients': return send(res, 200, { clients: g.clients });
      case 'GET /api/config': return send(res, 200, { config: n.config });
      case 'PATCH /api/config': {
        try { deepMerge(n.config, JSON.parse(body.toString()).config || {}); } catch { return send(res, 400, { error: { message: 'Invalid JSON' } }); }
        return send(res, 200, { config: n.config });
      }
      case 'GET /api/teleporter': {
        const payload = Buffer.from(JSON.stringify({ gravity: g, config: n.config }));
        const zip = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.alloc(36), payload]);
        return send(res, 200, zip, { 'Content-Disposition': `attachment; filename="pi-hole_${n.name}_teleporter.zip"` });
      }
      case 'POST /api/teleporter': {
        const parts = parseMultipart(body, req.headers['content-type']);
        if (!parts.file) return send(res, 400, { error: { message: 'No file' } });
        const data = JSON.parse(parts.file.subarray(40).toString('latin1'));
        const sel = parts.import ? JSON.parse(parts.import.toString()) : null;
        const files = [];
        const want = (t) => !sel || sel.gravity?.[t];
        if (want('group')) { g.groups = data.gravity.groups; files.push('etc/pihole/gravity.db->group'); }
        if (want('adlist')) { g.lists = data.gravity.lists; files.push('etc/pihole/gravity.db->adlist'); }
        if (want('domainlist')) { g.domains = data.gravity.domains; files.push('etc/pihole/gravity.db->domainlist'); }
        if (want('client')) { g.clients = data.gravity.clients; files.push('etc/pihole/gravity.db->client'); }
        if (!sel || sel.config) { n.config = data.config; files.push('etc/pihole/pihole.toml'); }
        console.log(`[${n.name}] teleporter import: ${files.join(', ')}`);
        res.on('finish', () => { n.downUntil = Date.now() + 2500; }); // simulate FTL restart
        return send(res, 200, { files, took: 0.2 });
      }
      case 'POST /api/action/gravity': {
        await new Promise((r) => setTimeout(r, 1500));
        n.gravityUpdated = now();
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end('  [i] Neutrino emissions detected...\n  [✓] Pulling blocklist source list into range\n  [✓] Done.\n');
        return;
      }
      default:
        return send(res, 404, { error: { key: 'not_found', message: 'Not found', hint: p } });
    }
  }).listen(port, () => console.log(`mock ${n.name} -> http://localhost:${port}  (password: ${PASSWORD || '<none>'})`));
}

// Minimal UDP DNS responder so pi-warmer's DNS probes have something to ask.
// Answers every A query with 192.0.2.53, except names starting "pw-" (the
// uncacheable upstream probe) which get NXDOMAIN. Silent while the node is "down".
function makeDns(n, port) {
  const sock = dgram.createSocket('udp4');
  sock.on('message', (msg, rinfo) => {
    if (Date.now() < n.downUntil || n.dnsOff) return;
    if (msg.length < 17) return;
    let off = 12;
    while (off < msg.length && msg[off] !== 0) off += msg[off] + 1;
    const qEnd = off + 5; // root label + QTYPE + QCLASS
    const question = msg.subarray(12, qEnd);
    const name = (() => { const parts = []; let o = 12; while (msg[o]) { parts.push(msg.subarray(o + 1, o + 1 + msg[o]).toString()); o += msg[o] + 1; } return parts.join('.'); })();
    const nx = name.startsWith('pw-') || n.refuseMode;
    const header = Buffer.from(msg.subarray(0, 12));
    header[2] = 0x81 | (msg[2] & 0x01 ? 0x00 : 0); // QR=1, RD copied below
    header[2] = 0x80 | (msg[2] & 0x01);
    header[3] = 0x80 | (n.refuseMode ? 5 : nx ? 3 : 0); // RA, RCODE (5 = REFUSED)
    header.writeUInt16BE(1, 4); // QDCOUNT
    header.writeUInt16BE(nx ? 0 : 1, 6); // ANCOUNT
    header.writeUInt16BE(0, 8); header.writeUInt16BE(0, 10);
    const parts = [header, question];
    if (!nx) {
      const ans = Buffer.alloc(16);
      ans.writeUInt16BE(0xc00c, 0); ans.writeUInt16BE(1, 2); ans.writeUInt16BE(1, 4); ans.writeUInt32BE(60, 6); ans.writeUInt16BE(4, 10);
      Buffer.from([192, 0, 2, 53]).copy(ans, 12);
      parts.push(ans);
    }
    setTimeout(() => sock.send(Buffer.concat(parts), rinfo.port, rinfo.address), nx ? rand(15, 60) : rand(1, 6));
  });
  sock.on('error', (e) => console.error(`[${n.name}] dns: ${e.message}`));
  sock.bind(port, () => console.log(`mock ${n.name} dns -> udp ${port}`));
}

const nodes = Array.from({ length: COUNT }, (_, i) => makeNode(i));
nodes.forEach((n, i) => makeServer(n, BASE_PORT + i));
nodes.forEach((n, i) => makeDns(n, DNS_PORT + i));

// Poor man's chaos controls for demoing alerts:  curl localhost:<http-port>/__dns/off|on


// Traffic simulation: random walk with occasional bursts.
setInterval(() => {
  for (const n of nodes) {
    n.qps = Math.max(0.05, n.qps + (n.base - n.qps) * 0.1 + rand(-0.4, 0.4) * n.base * 0.3);
    if (Math.random() < 0.01) n.qps *= rand(2, 5);
    advance(n, 1);
  }
}, 1000);

// Occasionally add a domain on the first node so cluster drift / auto-sync can be seen.
if (MUTATE) {
  let k = 0;
  setInterval(() => {
    const g = nodes[0].gravity;
    const id = Math.max(0, ...g.domains.map((d) => d.id), ...g.lists.map((l) => l.id)) + 1;
    g.domains.push({ id, domain: `tracker-${++k}.example.net`, unicode: `tracker-${k}.example.net`, type: 'deny', kind: 'exact', enabled: true, comment: 'mock mutation', groups: [0], date_added: now(), date_modified: now() });
    console.log(`[${nodes[0].name}] added tracker-${k}.example.net`);
  }, 3 * 60 * 1000);
}
