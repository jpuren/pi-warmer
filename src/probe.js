// DNS probes. The Pi-hole API can be healthy while FTL no longer answers DNS (or
// its upstreams are broken), so pi-warmer also asks each Pi-hole a real DNS
// question over UDP/TCP 53 from wherever pi-warmer runs. No host access needed.
//
//   cache probe     a fixed name; usually answered from the Pi-hole's cache, so it
//                   shows "is FTL answering DNS at all, and how fast".
//   upstream probe  a unique name that can't be cached; it has to travel to the
//                   upstream resolvers and come back (NXDOMAIN counts as success),
//                   so it shows "can this Pi-hole resolve anything new".
import dns from 'node:dns';
import net from 'node:net';
import { getSetting } from './db.js';
import { Instances } from './store.js';

const state = new Map(); // instanceId -> probe state
let timer = null;
let running = false;

export const probeSettings = () => ({
  probe_enabled: getSetting('probe_enabled', true) !== false,
  probe_interval: Math.min(300, Math.max(10, Number(getSetting('probe_interval', 30)) || 30)),
  probe_domain: String(getSetting('probe_domain', 'example.com') || 'example.com'),
});

// Codes that mean "the server answered" (the name just has no such record).
const ANSWERED = new Set(['ENOTFOUND', 'ENODATA']);

async function targetAddress(inst) {
  let host = inst.dns_host;
  if (!host) {
    try { host = new URL(inst.url).hostname; } catch { throw new Error('Invalid Pi-hole URL'); }
  }
  host = host.replace(/^\[|\]$/g, '');
  if (net.isIP(host)) return host;
  const all = await dns.promises.lookup(host, { all: true });
  if (!all.length) throw new Error(`Cannot look up ${host}`);
  return (all.find((a) => a.family === 4) || all[0]).address;
}

function ask(server, port, name, timeoutMs) {
  const r = new dns.promises.Resolver({ timeout: timeoutMs, tries: 1 });
  r.setServers([net.isIPv6(server) ? `[${server}]:${port}` : `${server}:${port}`]);
  const t0 = performance.now();
  return r.resolve4(name).then(
    () => ({ ok: true, ms: performance.now() - t0 }),
    (e) => {
      const ms = performance.now() - t0;
      if (ANSWERED.has(e.code)) return { ok: true, ms };
      const why = {
        ETIMEOUT: 'no answer (timed out)', ECONNREFUSED: 'connection refused', ESERVFAIL: 'SERVFAIL',
        EREFUSED: 'query refused', ECANCELLED: 'cancelled',
      }[e.code] || e.code || e.message;
      return { ok: false, ms, error: why };
    },
  );
}

export async function probeInstance(inst) {
  const { probe_domain: domain } = probeSettings();
  const prev = state.get(inst.id) || { cacheFails: 0, upstreamFails: 0, history: [] };
  const next = { ...prev, at: Date.now(), domain };
  try {
    const server = await targetAddress(inst);
    const port = inst.dns_port || 53;
    next.server = `${server}:${port}`;
    const cache = await ask(server, port, domain, 2500);
    // Only judge the upstream path once the Pi-hole is answering at all.
    const unique = `pw-${Math.random().toString(36).slice(2, 10)}.${domain}`;
    const upstream = cache.ok ? await ask(server, port, unique, 5000) : { ok: false, ms: null, error: 'skipped (not answering)', skipped: true };
    next.cache = cache;
    next.upstream = upstream;
    next.cacheFails = cache.ok ? 0 : prev.cacheFails + 1;
    next.upstreamFails = upstream.skipped ? 0 : upstream.ok ? 0 : prev.upstreamFails + 1;
    next.error = null;
    next.history = [...prev.history, cache.ok ? Math.round(cache.ms * 10) / 10 : null].slice(-30);
  } catch (e) {
    next.cache = { ok: false, ms: null, error: e.message };
    next.upstream = { ok: false, ms: null, error: 'skipped', skipped: true };
    next.cacheFails = prev.cacheFails + 1;
    next.upstreamFails = 0;
    next.error = e.message;
    next.history = [...prev.history, null].slice(-30);
  }
  state.set(inst.id, next);
  return publicProbe(inst.id);
}

export function publicProbe(id) {
  const s = state.get(id);
  if (!s) return null;
  const { cache, upstream } = s;
  return {
    at: s.at, server: s.server || null, domain: s.domain,
    ok: !!cache?.ok,
    ms: cache?.ok ? Math.round(cache.ms * 10) / 10 : null,
    error: cache?.ok ? null : cache?.error || s.error || 'no answer',
    fails: s.cacheFails,
    upstream: upstream.skipped ? null : { ok: upstream.ok, ms: upstream.ok ? Math.round(upstream.ms) : null, error: upstream.ok ? null : upstream.error, fails: s.upstreamFails },
    history: s.history,
  };
}

async function probeAll() {
  if (running) return;
  running = true;
  try {
    const insts = Instances.list().filter((i) => i.enabled);
    await Promise.all(insts.map((i) => probeInstance(i).catch(() => {})));
    for (const id of state.keys()) if (!insts.some((i) => i.id === id)) state.delete(id);
  } finally {
    running = false;
  }
}

export function forgetProbe(id) {
  state.delete(id);
}

export function startProbes() {
  const loop = async () => {
    const { probe_enabled, probe_interval } = probeSettings();
    if (probe_enabled) await probeAll().catch((e) => console.error('[probe]', e));
    else state.clear();
    timer = setTimeout(loop, probe_interval * 1000);
  };
  timer = setTimeout(loop, 3000);
}

export function stopProbes() {
  clearTimeout(timer);
}
