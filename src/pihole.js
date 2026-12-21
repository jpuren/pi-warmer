// Minimal client for the Pi-hole v6 REST API (FTL /api).
import http from 'node:http';
import https from 'node:https';
import crypto from 'node:crypto';
import { decrypt } from './crypto.js';

export class PiholeError extends Error {
  constructor(message, status = 0) {
    super(message);
    this.status = status;
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Raw HTTP(S) request. node:https is used rather than fetch so that self-signed
// Pi-hole certificates can be accepted per instance.
export function rawRequest(urlStr, { method = 'GET', headers = {}, body = null, insecure = false, timeout = 10000 } = {}) {
  return new Promise((resolve, reject) => {
    const url = new URL(urlStr);
    const mod = url.protocol === 'https:' ? https : http;
    const req = mod.request(url, { method, headers, rejectUnauthorized: !insecure, timeout }, (res) => {
      const chunks = [];
      let size = 0;
      res.on('data', (c) => {
        size += c.length;
        if (size > 256 * 1024 * 1024) req.destroy(new Error('Response too large'));
        else chunks.push(c);
      });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error(`Timed out after ${Math.round(timeout / 1000)}s`)));
    req.on('error', (e) => reject(new PiholeError(friendlyNetError(e))));
    if (body) req.write(body);
    req.end();
  });
}

function friendlyNetError(e) {
  switch (e.code) {
    case 'ECONNREFUSED': return 'Connection refused';
    case 'ENOTFOUND': return 'Host not found';
    case 'EHOSTUNREACH': return 'Host unreachable';
    case 'ETIMEDOUT': return 'Connection timed out';
    case 'DEPTH_ZERO_SELF_SIGNED_CERT':
    case 'SELF_SIGNED_CERT_IN_CHAIN':
    case 'UNABLE_TO_VERIFY_LEAF_SIGNATURE':
    case 'ERR_TLS_CERT_ALTNAME_INVALID':
      return `TLS certificate rejected (${e.code}) - disable "verify TLS" for self-signed certs`;
    default: return e.message || String(e);
  }
}

function parseJson(res) {
  if (!res.body.length) return null;
  try { return JSON.parse(res.body.toString('utf8')); } catch { return null; }
}

export function normalizeUrl(input) {
  let s = String(input || '').trim();
  if (!s) throw new Error('URL is required');
  if (!/^https?:\/\//i.test(s)) s = `http://${s}`;
  s = s.replace(/\/+$/, '').replace(/\/admin$/i, '').replace(/\/api$/i, '').replace(/\/+$/, '');
  const u = new URL(s);
  if (!['http:', 'https:'].includes(u.protocol)) throw new Error('URL must be http or https');
  return s;
}

export class PiholeClient {
  constructor({ url, password = '', insecure = true }) {
    this.base = normalizeUrl(url);
    this.password = password;
    this.insecure = insecure;
    this.sid = null;
    this.authed = false;
    this.validity = 300;
    this.expiresAt = 0;
    this.authPromise = null;
  }

  async authenticate() {
    if (this.authPromise) return this.authPromise;
    this.authPromise = (async () => {
      const res = await rawRequest(`${this.base}/api/auth`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ password: this.password || '' }),
        insecure: this.insecure,
      });
      const data = parseJson(res);
      if (res.status === 404) throw new PiholeError('No Pi-hole v6 API found at this URL', 404);
      if (res.status === 429) throw new PiholeError(data?.error?.message || 'Pi-hole API rate limit / session seats exhausted', 429);
      if (res.status >= 400 || !data?.session?.valid) {
        throw new PiholeError(data?.error?.message || data?.session?.message || 'Authentication failed (wrong password?)', res.status || 401);
      }
      this.sid = data.session.sid || null; // null when the Pi-hole has no password
      this.validity = Number(data.session.validity) || 300;
      this.expiresAt = Date.now() + (this.validity - 15) * 1000;
      this.authed = true;
    })().finally(() => { this.authPromise = null; });
    return this.authPromise;
  }

  async request(method, path, { json, body, headers = {}, timeout = 10000, raw = false, retry = true } = {}) {
    if (!this.authed || Date.now() > this.expiresAt) await this.authenticate();
    const h = { Accept: 'application/json', ...headers };
    if (this.sid) h['X-FTL-SID'] = this.sid;
    let payload = body ?? null;
    if (json !== undefined) {
      payload = JSON.stringify(json);
      h['Content-Type'] = 'application/json';
    }
    if (payload) h['Content-Length'] = Buffer.byteLength(payload);
    const res = await rawRequest(this.base + path, { method, headers: h, body: payload, insecure: this.insecure, timeout });
    if (res.status === 401 && retry) {
      this.authed = false;
      return this.request(method, path, { json, body, headers, timeout, raw, retry: false });
    }
    if (res.status >= 400) {
      const d = parseJson(res);
      const msg = d?.error?.message ? `${d.error.message}${d.error.hint ? ` (${d.error.hint})` : ''}` : `HTTP ${res.status}`;
      throw new PiholeError(msg, res.status);
    }
    this.expiresAt = Date.now() + (this.validity - 15) * 1000; // sessions slide on use
    return raw ? res : parseJson(res);
  }

  get(path, opts) { return this.request('GET', path, opts); }

  async logout() {
    if (!this.authed || !this.sid) return;
    this.authed = false;
    try {
      await rawRequest(`${this.base}/api/auth`, { method: 'DELETE', headers: { 'X-FTL-SID': this.sid }, insecure: this.insecure, timeout: 3000 });
    } catch { /* best effort */ }
  }

  // Exports a Teleporter ZIP (pihole.toml, gravity tables, dnsmasq.d, ...).
  async exportTeleporter() {
    const res = await this.request('GET', '/api/teleporter', { raw: true, timeout: 120000, headers: { Accept: 'application/zip' } });
    if (res.body.length < 40 || res.body.readUInt32LE(0) !== 0x04034b50) {
      throw new PiholeError('Teleporter export did not return a ZIP archive');
    }
    return res.body;
  }

  // Imports a Teleporter ZIP. `selection` MUST always be passed: when Pi-hole
  // receives no import selection it restores *everything*, including pihole.toml.
  async importTeleporter(zip, selection) {
    if (!selection || typeof selection !== 'object') throw new Error('Teleporter import selection is required');
    const boundary = `----piwarmer${crypto.randomBytes(12).toString('hex')}`;
    const body = Buffer.concat([
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="import"\r\n\r\n${JSON.stringify(selection)}\r\n`),
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="pi-warmer-sync.zip"\r\nContent-Type: application/zip\r\n\r\n`),
      zip,
      Buffer.from(`\r\n--${boundary}--\r\n`),
    ]);
    return this.request('POST', '/api/teleporter', {
      body,
      headers: { 'Content-Type': `multipart/form-data; boundary=${boundary}` },
      timeout: 180000,
    });
  }

  // FTL restarts after a Teleporter import; wait until the API answers again.
  async waitUntilUp(timeoutMs = 120000) {
    await sleep(3000);
    const deadline = Date.now() + timeoutMs;
    let lastErr;
    while (Date.now() < deadline) {
      try {
        await this.get('/api/info/version', { timeout: 5000 });
        return;
      } catch (e) {
        lastErr = e;
        await sleep(2000);
      }
    }
    throw new PiholeError(`Pi-hole did not come back after restart: ${lastErr?.message || 'timeout'}`);
  }

  // Rebuild gravity (downloads adlists). Streams text until done.
  async runGravity() {
    const res = await this.request('POST', '/api/action/gravity', { raw: true, timeout: 20 * 60 * 1000, headers: { Accept: 'text/plain' } });
    return res.body.toString('utf8');
  }
}

// One long-lived client per instance, so we reuse a Pi-hole session instead of
// burning through its limited API session seats.
const clients = new Map();

export function clientFor(inst) {
  const sig = `${inst.url}|${inst.password_enc || ''}|${inst.verify_tls}`;
  let c = clients.get(inst.id);
  if (!c || c.sig !== sig) {
    c?.logout();
    c = new PiholeClient({ url: inst.url, password: inst.password_enc ? decrypt(inst.password_enc) : '', insecure: !inst.verify_tls });
    c.sig = sig;
    clients.set(inst.id, c);
  }
  return c;
}

export function dropClient(id) {
  clients.get(id)?.logout();
  clients.delete(id);
}

export async function logoutAll() {
  await Promise.all([...clients.values()].map((c) => c.logout()));
  clients.clear();
}
