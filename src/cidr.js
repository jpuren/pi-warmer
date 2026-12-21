// IPv4 / IPv6 address + CIDR helpers (BigInt based, no dependencies).

function parseV4(s) {
  const parts = s.split('.');
  if (parts.length !== 4) return null;
  let n = 0n;
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p) || Number(p) > 255) return null;
    n = (n << 8n) | BigInt(p);
  }
  return n;
}

function parseV6(s) {
  s = s.replace(/%.*$/, ''); // zone id
  // embedded IPv4 tail (::ffff:1.2.3.4)
  const v4tail = /(\d+\.\d+\.\d+\.\d+)$/.exec(s);
  if (v4tail) {
    const v4 = parseV4(v4tail[1]);
    if (v4 == null) return null;
    s = `${s.slice(0, -v4tail[1].length)}${(v4 >> 16n).toString(16)}:${(v4 & 0xffffn).toString(16)}`;
  }
  const halves = s.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(':') : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const missing = 8 - head.length - tail.length;
  if (halves.length === 1 ? missing !== 0 : missing < 1) return null;
  const groups = [...head, ...Array(halves.length === 2 ? missing : 0).fill('0'), ...tail];
  let n = 0n;
  for (const g of groups) {
    if (!/^[0-9a-f]{1,4}$/i.test(g)) return null;
    n = (n << 16n) | BigInt(parseInt(g, 16));
  }
  return n;
}

// Returns { v: 4|6, n: BigInt } or null. IPv4-mapped IPv6 is treated as IPv4.
export function parseIp(ip) {
  const s = String(ip || '').trim();
  if (s.includes(':')) {
    const n = parseV6(s);
    if (n == null) return null;
    if (n >> 32n === 0xffffn) return { v: 4, n: n & 0xffffffffn };
    return { v: 6, n };
  }
  const n = parseV4(s);
  return n == null ? null : { v: 4, n };
}

const width = (v) => (v === 4 ? 32 : 128);

function fmtV4(n) {
  return [24n, 16n, 8n, 0n].map((sh) => Number((n >> sh) & 255n)).join('.');
}

function fmtV6(n) {
  const groups = [];
  for (let i = 7; i >= 0; i--) groups.push(Number((n >> BigInt(i * 16)) & 0xffffn).toString(16));
  // compress the longest run of zero groups
  let best = -1, bestLen = 0;
  for (let i = 0; i < 8;) {
    if (groups[i] !== '0') { i++; continue; }
    let j = i;
    while (j < 8 && groups[j] === '0') j++;
    if (j - i > bestLen && j - i > 1) { best = i; bestLen = j - i; }
    i = j;
  }
  if (best < 0) return groups.join(':');
  return `${groups.slice(0, best).join(':')}::${groups.slice(best + bestLen).join(':')}`;
}

export const formatIp = (v, n) => (v === 4 ? fmtV4(n) : fmtV6(n));

function mask(v, bits) {
  const w = BigInt(width(v));
  return ((1n << w) - 1n) ^ ((1n << (w - BigInt(bits))) - 1n);
}

// Parses "10.0.0.0/8", "fd00::/8" or a bare address. Returns normalised network.
export function parseCidr(str) {
  const [addr, len] = String(str || '').trim().split('/');
  const ip = parseIp(addr);
  if (!ip) return null;
  const bits = len === undefined ? width(ip.v) : Number(len);
  if (!Number.isInteger(bits) || bits < 0 || bits > width(ip.v) || (len !== undefined && !/^\d+$/.test(len))) return null;
  const net = ip.n & mask(ip.v, bits);
  return { v: ip.v, net, bits, cidr: `${formatIp(ip.v, net)}/${bits}` };
}

export function contains(cidr, ip) {
  return cidr.v === ip.v && (ip.n & mask(cidr.v, cidr.bits)) === cidr.net;
}

// Default grouping for addresses that are not in any site: /24 (IPv4) or /64 (IPv6).
export function autoSubnet(ip) {
  if (ip.v === 4 && ip.n >> 24n === 127n) return '127.0.0.0/8';
  if (ip.v === 6 && ip.n === 1n) return '::1/128';
  const bits = ip.v === 4 ? 24 : 64;
  return `${formatIp(ip.v, ip.n & mask(ip.v, bits))}/${bits}`;
}
