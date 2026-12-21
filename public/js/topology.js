// Neon network topology: sites/subnets -> Pi-hole clusters -> upstreams / outcomes.
// Link brightness, width and particle density scale with DNS query rate.
//
// Performance notes: glows use pre-rendered sprites (no canvas shadowBlur), the
// static background is cached, device pixel ratio is capped, and quality drops
// automatically when frames take too long (e.g. very high resolutions).

const C = {
  cyan: [0, 240, 255],
  magenta: [255, 43, 214],
  violet: [138, 92, 255],
  lime: [57, 255, 136],
  amber: [255, 176, 32],
  red: [255, 56, 96],
  white: [225, 250, 255],
  grey: [90, 110, 130],
};
const rgba = (c, a) => `rgba(${c[0]},${c[1]},${c[2]},${a})`;
const hexRgb = (hex) => {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex || '');
  if (!m) return C.cyan;
  const n = parseInt(m[1], 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
};
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const lerp = (a, b, t) => a + (b - a) * t;
export const fmtRate = (r) => (r >= 1000 ? `${(r / 1000).toFixed(1)}k` : r >= 10 ? Math.round(r).toString() : r.toFixed(1));

const FONT = '"Segoe UI", system-ui, sans-serif';
const MONO = 'ui-monospace, Consolas, monospace';

// ---------------------------------------------------------------- sprites
const sprites = new Map();
function glowSprite(c, core) {
  const key = `${c}|${core}`;
  let s = sprites.get(key);
  if (s) return s;
  s = document.createElement('canvas');
  s.width = s.height = 64;
  const g = s.getContext('2d');
  const grd = g.createRadialGradient(32, 32, 0, 32, 32, 32);
  if (core) {
    grd.addColorStop(0, 'rgba(255,255,255,1)');
    grd.addColorStop(0.1, rgba(c, 0.95));
    grd.addColorStop(0.3, rgba(c, 0.35));
    grd.addColorStop(1, rgba(c, 0));
  } else {
    grd.addColorStop(0, rgba(c, 0.6));
    grd.addColorStop(0.4, rgba(c, 0.2));
    grd.addColorStop(1, rgba(c, 0));
  }
  g.fillStyle = grd;
  g.fillRect(0, 0, 64, 64);
  sprites.set(key, s);
  return s;
}

function glow(ctx, c, x, y, r, alpha = 1, core = false) {
  if (alpha <= 0.01 || r <= 0) return;
  const prev = ctx.globalAlpha;
  ctx.globalAlpha = prev * Math.min(1, alpha);
  ctx.drawImage(glowSprite(c, core), x - r, y - r, r * 2, r * 2);
  ctx.globalAlpha = prev;
}

const GOLD = [255, 205, 70];
function crown(ctx, x, y, s, tilt = 0) {
  ctx.save();
  ctx.translate(x, y);
  ctx.rotate(tilt);
  ctx.beginPath();
  ctx.moveTo(-s, s * 0.55);
  ctx.lineTo(-s, -s * 0.35);
  ctx.lineTo(-s * 0.5, s * 0.1);
  ctx.lineTo(0, -s * 0.75);
  ctx.lineTo(s * 0.5, s * 0.1);
  ctx.lineTo(s, -s * 0.35);
  ctx.lineTo(s, s * 0.55);
  ctx.closePath();
  ctx.fillStyle = rgba(GOLD, 1);
  ctx.fill();
  ctx.strokeStyle = 'rgba(90,50,0,0.9)';
  ctx.lineWidth = Math.max(0.8, s * 0.14);
  ctx.lineJoin = 'round';
  ctx.stroke();
  ctx.fillStyle = 'rgba(255,248,220,1)';
  for (const [px, py] of [[-s, -s * 0.35], [0, -s * 0.75], [s, -s * 0.35]]) {
    ctx.beginPath(); ctx.arc(px, py, s * 0.17, 0, Math.PI * 2); ctx.fill();
  }
  ctx.restore();
}

function bez(p0, p1, p2, p3, t) {
  const u = 1 - t;
  const a = u * u * u, b = 3 * u * u * t, c = 3 * u * t * t, d = t * t * t;
  return { x: a * p0.x + b * p1.x + c * p2.x + d * p3.x, y: a * p0.y + b * p1.y + c * p2.y + d * p3.y };
}

// A small server (two rack units) drawn on the canvas. The top LED shows overall
// health and the bottom one whether the Pi-hole answers DNS.
function serverGlyph(ctx, x, y, s, { body, top, bottom }) {
  const w = s * 1.15, h = s * 0.4, gap = s * 0.14;
  ctx.lineJoin = 'round';
  [y - h - gap / 2, y + gap / 2].forEach((uy, k) => {
    ctx.beginPath();
    ctx.roundRect(x - w / 2, uy, w, h, s * 0.09);
    ctx.fillStyle = 'rgba(10,20,40,0.92)';
    ctx.fill();
    ctx.lineWidth = Math.max(1.2, s * 0.09);
    ctx.strokeStyle = rgba(body, 0.95);
    ctx.stroke();
    const led = k === 0 ? top : bottom;
    const lx = x - w / 2 + s * 0.2, ly = uy + h / 2;
    glow(ctx, led, lx, ly, s * 0.3, 0.75);
    ctx.fillStyle = rgba(led, 1);
    ctx.beginPath(); ctx.arc(lx, ly, s * 0.075, 0, Math.PI * 2); ctx.fill();
    ctx.strokeStyle = rgba(body, 0.5);
    ctx.lineWidth = Math.max(1, s * 0.06);
    for (let i = 0; i < 3; i++) {
      const vx = x + w * 0.02 + i * s * 0.17;
      ctx.beginPath(); ctx.moveTo(vx, uy + h * 0.28); ctx.lineTo(vx, uy + h * 0.72); ctx.stroke();
    }
  });
}

// Badge for a slave: an arrow pointing down, "this one follows its master".
// The ring colour is its sync state.
function slaveBadge(ctx, x, y, r, c) {
  ctx.beginPath();
  ctx.arc(x, y, r, 0, Math.PI * 2);
  ctx.fillStyle = 'rgba(6,12,26,0.96)';
  ctx.fill();
  ctx.lineWidth = Math.max(1.2, r * 0.22);
  ctx.strokeStyle = rgba(c, 1);
  ctx.stroke();
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ctx.lineWidth = Math.max(1.2, r * 0.24);
  ctx.beginPath();
  ctx.moveTo(x, y - r * 0.5); ctx.lineTo(x, y + r * 0.45);
  ctx.moveTo(x - r * 0.38, y + r * 0.08); ctx.lineTo(x, y + r * 0.48); ctx.lineTo(x + r * 0.38, y + r * 0.08);
  ctx.stroke();
  ctx.lineCap = 'butt';
}

function hexPath(ctx, x, y, r) {
  ctx.beginPath();
  for (let i = 0; i < 6; i++) {
    const a = (Math.PI / 3) * i + Math.PI / 6;
    const px = x + r * Math.cos(a), py = y + r * Math.sin(a);
    if (i) ctx.lineTo(px, py);
    else ctx.moveTo(px, py);
  }
  ctx.closePath();
}

// "next check 4:48" (or "syncing…"), same wording as the Clusters page.
function nextCheckText(cluster) {
  if (cluster.syncing) return 'syncing…';
  if (!cluster.nextCheckAt) return '';
  const sec = Math.round((cluster.nextCheckAt - Date.now()) / 1000);
  if (sec <= 0) return 'checking now…';
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), r = sec % 60;
  const mm = h ? `${h}:${String(m).padStart(2, '0')}` : String(m);
  return `next check in ${mm}:${String(r).padStart(2, '0')}`;
}

function truncate(ctx, text, max) {
  if (ctx.measureText(text).width <= max) return text;
  let t = text;
  while (t.length > 1 && ctx.measureText(`${t}…`).width > max) t = t.slice(0, -1);
  return `${t}…`;
}

function spacing(ctx, px) {
  if ('letterSpacing' in ctx) ctx.letterSpacing = `${px}px`;
}

export const KIND_LABELS = {
  lan: 'LAN', vpn: 'VPN', wifi: 'WI-FI', iot: 'IOT', guest: 'GUEST', offsite: 'OFFSITE', cloud: 'CLOUD', dmz: 'DMZ', other: 'OTHER', unmapped: 'AUTO',
};

export class Topology {
  constructor(canvas, { onHover, onSelect, onCluster, onPerf } = {}) {
    this.onCluster = onCluster || (() => {});
    this.hotspots = [];
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d', { alpha: false });
    this.onHover = onHover || (() => {});
    this.onSelect = onSelect || (() => {});
    this.onPerf = onPerf || null;
    this.nodes = new Map();
    this.links = new Map();
    this.particles = [];
    this.zones = [];
    this.arcs = [];
    this.snapshot = null;
    this.progress = {}; // instanceId -> sync phase
    this.hover = null;
    this.selected = null;
    this.t = 0;
    this.last = performance.now();
    this.reduceMotion = matchMedia('(prefers-reduced-motion: reduce)').matches;
    // Adaptive quality: 1 = full, 0 = reduced (fewer particles, no wide glows, 1x pixels)
    this.quality = 1;
    this.frameMs = 16;
    this.slowFor = 0;
    this.fastFor = 0;
    this.perfAcc = { n: 0, t: 0, js: 0 };

    this.frame = this.frame.bind(this);
    this.resize = this.resize.bind(this);
    this.ro = new ResizeObserver(this.resize);
    this.ro.observe(canvas.parentElement);
    canvas.addEventListener('mousemove', (e) => this.handleMove(e));
    canvas.addEventListener('mouseleave', () => { this.hover = null; this.onHover(null); });
    canvas.addEventListener('click', () => {
      if (this.hotCluster && !this.hover) { this.onCluster(this.hotCluster.cluster.id, this.hotCluster.slaveId); return; }
      if (this.hover?.kind === 'pihole') this.onSelect(this.hover.data.id);
      else this.onSelect(null);
    });
    this.resize();
    this.raf = requestAnimationFrame(this.frame);
  }

  destroy() {
    cancelAnimationFrame(this.raf);
    this.ro.disconnect();
  }

  resize() {
    const r = this.canvas.parentElement.getBoundingClientRect();
    // Cap the backing-store resolution: glow effects don't need native 4K pixels.
    this.dpr = Math.min(window.devicePixelRatio || 1, this.quality ? 1.5 : 1);
    this.W = r.width;
    this.H = r.height;
    this.canvas.width = Math.max(1, Math.round(r.width * this.dpr));
    this.canvas.height = Math.max(1, Math.round(r.height * this.dpr));
    this.canvas.style.width = `${r.width}px`;
    this.canvas.style.height = `${r.height}px`;
    this.bg = null;
    this.layout();
  }

  update(snapshot) {
    this.snapshot = snapshot;
    this.layout();
  }

  setProgress(instanceId, phase) {
    if (phase) this.progress[instanceId] = phase;
    else delete this.progress[instanceId];
  }

  setSelected(id) { this.selected = id; }

  // Stale data (server unreachable): stop new particles, dim, then pause rendering.
  setStale(on) {
    this.stale = on;
    this.staleFrames = 0;
    if (!on && !this.raf) {
      this.last = performance.now();
      this.raf = requestAnimationFrame(this.frame);
    }
  }

  // ------------------------------------------------------------ layout
  // Stack groups of nodes vertically inside [top, bottom], returning zone extents.
  stack(groups, { top, bottom, header, gap, min, max }, placeNode) {
    const n = groups.reduce((a, g) => a + g.items.length, 0);
    const fixed = groups.length * header + Math.max(0, groups.length - 1) * gap;
    const step = clamp((bottom - top - fixed) / Math.max(n, 1), min, max);
    const used = fixed + step * n;
    let y = top + Math.max(0, (bottom - top - used) / 2);
    const zones = [];
    for (const g of groups) {
      const y0 = y;
      y += header;
      for (const it of g.items) {
        placeNode(g, it, y + step / 2, step);
        y += step;
      }
      zones.push({ group: g, y0, y1: y + 6 });
      y += gap;
    }
    return zones;
  }

  layout() {
    const s = this.snapshot;
    if (!s || !this.W) return;
    const { W, H } = this;
    const top = 118, bottom = H - 62;
    const compact = W < 1000;
    const cx = W * (compact ? 0.2 : 0.17), px = W * 0.5, ux = W * (compact ? 0.84 : 0.85);
    this.cols = { cx, px, ux };
    const seen = new Set();
    const place = (id, props, x, y) => {
      let n = this.nodes.get(id);
      if (!n) {
        n = { x: props.kind === 'pihole' ? x : x + (props.kind === 'source' ? -40 : 40), y, a: 0 };
        this.nodes.set(id, n);
      }
      Object.assign(n, props, { id, tx: x, ty: y });
      seen.add(id);
      return n;
    };
    this.zones = [];
    this.arcs = [];

    // --- middle: Pi-holes grouped into cluster zones
    const clusters = [...s.clusters].sort((a, b) => a.name.localeCompare(b.name));
    const known = new Set(clusters.map((c) => c.id));
    const groups = [];
    for (const c of clusters) {
      const items = s.instances.filter((i) => i.clusterId === c.id)
        .sort((a, b) => (a.role === 'master' ? -1 : b.role === 'master' ? 1 : a.name.localeCompare(b.name)));
      if (items.length) groups.push({ cluster: c, items });
    }
    const loose = s.instances.filter((i) => !i.clusterId || !known.has(i.clusterId));
    if (loose.length) groups.push({ cluster: null, items: loose });
    const masters = new Map();
    // Zone width: wide enough for the widest node label (the box stays centred on the nodes).
    const midW = this.zoneWidth(groups);
    this.midW = midW;
    const midZones = this.stack(groups, { top, bottom, header: 40, gap: 22, min: 50, max: 112 }, (g, m, y, step) => {
      const isMaster = g.cluster && m.role === 'master';
      const node = place(`i:${m.id}`, { kind: 'pihole', data: m, cluster: g.cluster, r: (isMaster ? 25 : 19) * clamp(step / 100, 0.75, 1) }, px, y);
      if (isMaster) masters.set(g, node);
    });
    for (const z of midZones) {
      const g = z.group;
      this.zones.push({ kind: 'cluster', cluster: g.cluster, x0: px - midW / 2, w: midW, y0: z.y0, y1: z.y1, color: g.cluster ? hexRgb(g.cluster.color) : C.grey, title: g.cluster ? g.cluster.name : 'Unclustered', dashed: !g.cluster });
      const master = masters.get(g);
      if (master) {
        g.items.filter((m) => m.id !== master.data.id).forEach((slave, idx) => {
          this.arcs.push({ cluster: g.cluster, a: master.id, b: `i:${slave.id}`, idx, slaveId: slave.id });
        });
      }
    }

    // Pairings: source cluster's master -> paired cluster's master.
    this.pairArcs = [];
    const masterOf = new Map();
    for (const [g, node] of masters) masterOf.set(g.cluster.id, node);
    for (const c of clusters) {
      if (!c.pairSourceId) continue;
      const from = masterOf.get(c.pairSourceId), to = masterOf.get(c.id);
      if (from && to) this.pairArcs.push({ cluster: c, a: from.id, b: to.id });
    }

    // --- left: subnets grouped by site (no boxes), ordered like the clusters they use
    const clusterOrder = new Map(clusters.map((c, i) => [c.id, i]));
    const rank = (site) => (site.kind === 'unmapped' ? 1e6 : clusterOrder.has(site.clusterId) ? clusterOrder.get(site.clusterId) : 1e5);
    const siteGroups = s.sites.map((site) => ({
      site,
      items: s.sources.filter((src) => src.siteKey === site.key)
        .sort((a, b) => (a.other || a.more) - (b.other || b.more) || b.rate - a.rate),
    })).filter((g) => g.items.length).sort((a, b) => rank(a.site) - rank(b.site) || b.site.rate - a.site.rate);
    this.siteHeads = [];
    const leftZones = this.stack(siteGroups, { top, bottom, header: 24, gap: 10, min: 28, max: 50 }, (g, src, y) => {
      place(`s:${src.id}`, { kind: 'source', data: src, site: g.site, r: 5 }, cx, y);
    });
    for (const z of leftZones) {
      this.siteHeads.push({ site: z.group.site, y: z.y0 + 16, ids: z.group.items.map((src) => `s:${src.id}`), color: hexRgb(z.group.site.color) });
    }

    // --- right: upstreams / outcomes
    const ups = s.upstreams;
    const st = Math.min(64, (bottom - top) / Math.max(ups.length, 1));
    let yy = top + (bottom - top - st * ups.length) / 2 + st / 2;
    for (const u of ups) {
      place(`u:${u.id}`, { kind: u.kind, data: u, r: 7 }, ux, yy);
      yy += st;
    }

    // Column headings sit a fixed distance above the first thing in their column.
    const firstUp = ups.length ? top + (bottom - top - st * ups.length) / 2 + st / 2 : null;
    this.headTargets = {
      c: leftZones.length ? Math.min(...leftZones.map((z) => z.y0)) - 12 : null,
      p: midZones.length ? Math.min(...midZones.map((z) => z.y0)) - 14 : null,
      u: firstUp !== null ? firstUp - 30 : null,
    };

    for (const id of [...this.nodes.keys()]) if (!seen.has(id)) this.nodes.delete(id);

    // --- links
    const raw = [];
    for (const src of s.sources) {
      const col = src.other ? C.grey : hexRgb(s.sites.find((x) => x.key === src.siteKey)?.color || '#00f0ff');
      for (const [inst, rate] of Object.entries(src.links)) raw.push({ a: `s:${src.id}`, b: `i:${inst}`, rate, color: col });
    }
    for (const u of ups) {
      const color = u.kind === 'blocked' ? C.magenta : u.kind === 'cache' ? C.lime : C.violet;
      for (const [inst, rate] of Object.entries(u.links)) raw.push({ a: `i:${inst}`, b: `u:${u.id}`, rate, color });
    }
    const maxRate = Math.max(1, ...raw.map((l) => l.rate));
    const next = new Map();
    for (const l of raw) {
      if (!this.nodes.has(l.a) || !this.nodes.has(l.b)) continue;
      const key = `${l.a}|${l.b}`;
      const prev = this.links.get(key);
      const target = l.rate > 0 ? clamp(Math.log1p(l.rate) / Math.log1p(maxRate), 0.04, 1) : 0;
      next.set(key, { ...l, key, target, i: prev ? prev.i : 0, acc: prev ? prev.acc : Math.random() });
    }
    this.links = next;

    // --- node intensities
    const maxNode = Math.max(1, ...s.instances.map((i) => i.qpm), ...s.sources.map((c) => c.rate), ...ups.map((u) => u.rate));
    for (const nd of this.nodes.values()) {
      const rate = nd.kind === 'pihole' ? nd.data.qpm : nd.data.rate;
      nd.target = rate > 0 ? clamp(Math.log1p(rate) / Math.log1p(maxNode), 0.05, 1) : 0;
      nd.i ??= 0;
      if (nd.kind === 'source') nd.r = 4.5 + nd.target * 4;
      else if (nd.kind !== 'pihole') nd.r = 7 + nd.target * 5;
    }
  }

  // ------------------------------------------------------------ input
  handleMove(e) {
    const rect = this.canvas.getBoundingClientRect();
    const mx = e.clientX - rect.left, my = e.clientY - rect.top;
    let best = null, bestD = Infinity;
    for (const n of this.nodes.values()) {
      const d = Math.hypot(n.x - mx, n.y - my);
      const reach = n.r + (n.kind === 'pihole' ? 10 : 12);
      if (d < reach && d < bestD) { best = n; bestD = d; }
    }
    // Hovering a subnet's label also counts
    if (!best) {
      for (const n of this.nodes.values()) {
        if (n.kind === 'source' && my > n.y - 14 && my < n.y + 16 && mx < n.x && mx > n.x - 170) { best = n; break; }
      }
    }
    // Cluster headers and drift labels open the cluster's sync options.
    this.hotCluster = best ? null
      : this.hotspots.find((h) => mx >= h.x0 && mx <= h.x1 && my >= h.y0 && my <= h.y1) || null;
    this.hover = best;
    this.canvas.style.cursor = best?.kind === 'pihole' || this.hotCluster ? 'pointer' : 'default';
    this.onHover(best, mx, my);
  }

  // ------------------------------------------------------------ render
  frame(now) {
    const dt = Math.min(0.1, (now - this.last) / 1000);
    this.last = now;
    this.t += dt;
    this.adapt(dt);
    const js0 = performance.now();
    const ctx = this.ctx;
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    this.drawBackground(ctx);

    const k = Math.min(1, dt * 5);
    for (const n of this.nodes.values()) {
      n.x = lerp(n.x, n.tx, k);
      n.y = lerp(n.y, n.ty, k);
      n.a = lerp(n.a, 1, k);
      n.i = lerp(n.i ?? 0, n.target ?? 0, k);
    }

    if (this.snapshot) {
      this.hotspots = [];
      this.drawHeaders(ctx);
      this.drawZones(ctx);
      this.drawSiteHeads(ctx);
      ctx.globalCompositeOperation = 'lighter';
      this.drawLinks(ctx, dt);
      this.drawArcs(ctx);
      this.drawPairArcs(ctx);
      ctx.globalCompositeOperation = 'source-over';
      this.drawNodes(ctx);
    }
    this.reportPerf(dt, performance.now() - js0);
    if (this.stale) {
      ctx.fillStyle = 'rgba(3,5,12,0.55)';
      ctx.fillRect(0, 0, this.W, this.H);
      // let in-flight particles fade for ~1 s, then stop drawing until data returns
      if (++this.staleFrames > 60) { this.raf = null; return; }
    }
    this.raf = requestAnimationFrame(this.frame);
  }

  // Drop to reduced quality after ~1.5 s of slow frames; recover after ~5 s of fast ones.
  adapt(dt) {
    const ms = dt * 1000;
    this.frameMs = lerp(this.frameMs, ms, 0.1);
    if (this.quality && this.frameMs > 26) {
      this.slowFor += dt;
      if (this.slowFor > 1.5) { this.quality = 0; this.slowFor = 0; this.resize(); }
    } else this.slowFor = 0;
    if (!this.quality && this.frameMs < 17.5) {
      this.fastFor += dt;
      if (this.fastFor > 5) { this.quality = 1; this.fastFor = 0; this.resize(); }
    } else this.fastFor = 0;
  }

  reportPerf(dt, jsMs) {
    if (!this.onPerf) return;
    const p = this.perfAcc;
    p.n++; p.t += dt; p.js += jsMs;
    if (p.t >= 1) {
      this.onPerf({ fps: p.n / p.t, jsMs: p.js / p.n, quality: this.quality, particles: this.particles.length, dpr: this.dpr, px: `${this.canvas.width}×${this.canvas.height}` });
      this.perfAcc = { n: 0, t: 0, js: 0 };
    }
  }

  drawBackground(ctx) {
    const { W, H } = this;
    if (!this.bg) {
      // Pre-render the static grid (and the scan line sprite) once per resize.
      const off = document.createElement('canvas');
      off.width = Math.max(1, Math.round(W * this.dpr));
      off.height = Math.max(1, Math.round(H * this.dpr));
      const o = off.getContext('2d');
      o.scale(this.dpr, this.dpr);
      const g = o.createRadialGradient(W / 2, H * 0.45, 0, W / 2, H * 0.45, Math.max(W, H) * 0.75);
      g.addColorStop(0, '#0b1730');
      g.addColorStop(0.55, '#060a16');
      g.addColorStop(1, '#030409');
      o.fillStyle = g;
      o.fillRect(0, 0, W, H);
      o.strokeStyle = 'rgba(0,240,255,0.035)';
      o.lineWidth = 1;
      const step = 44;
      o.beginPath();
      for (let x = (W / 2) % step; x < W; x += step) { o.moveTo(x + 0.5, 0); o.lineTo(x + 0.5, H); }
      for (let y = 0; y < H; y += step) { o.moveTo(0, y + 0.5); o.lineTo(W, y + 0.5); }
      o.stroke();
      o.fillStyle = 'rgba(0,240,255,0.09)';
      for (let x = (W / 2) % (step * 4); x < W; x += step * 4) {
        for (let y = 0; y < H; y += step * 4) o.fillRect(x - 1, y - 1, 2, 2);
      }
      this.bg = off;
      const scan = document.createElement('canvas');
      scan.width = 1;
      scan.height = 120;
      const sc = scan.getContext('2d');
      const sg = sc.createLinearGradient(0, 0, 0, 120);
      sg.addColorStop(0, 'rgba(0,240,255,0)');
      sg.addColorStop(0.5, 'rgba(0,240,255,0.035)');
      sg.addColorStop(1, 'rgba(0,240,255,0)');
      sc.fillStyle = sg;
      sc.fillRect(0, 0, 1, 120);
      this.scan = scan;
    }
    ctx.drawImage(this.bg, 0, 0, W, H);
    if (!this.reduceMotion && this.quality) {
      const y = (this.t * 40) % (H + 200) - 100;
      ctx.drawImage(this.scan, 0, y - 60, W, 120);
    }
  }

  drawHeaders(ctx) {
    const { cx, px, ux } = this.cols;
    const t = this.headTargets || {};
    // ease towards the target so headings glide with the content they label
    this.headY = this.headY || {};
    for (const k of ['c', 'p', 'u']) {
      if (t[k] == null) { this.headY[k] = null; continue; }
      const cur = this.headY[k];
      this.headY[k] = cur == null ? t[k] : cur + (t[k] - cur) * 0.12;
    }
    ctx.font = `600 10.5px ${FONT}`;
    spacing(ctx, 4);
    ctx.textAlign = 'center';
    ctx.fillStyle = 'rgba(160,184,204,0.8)';
    const minY = 96; // stay clear of the HUD
    const draw = (txt, x, y) => { if (y != null) ctx.fillText(txt, x, Math.max(minY, y)); };
    // right-aligned with the site headings' rate column (drawSiteHeads: cx + 12)
    ctx.textAlign = 'right';
    draw('SOURCES · SUBNETS', cx + 12 + 4, this.headY.c); // +4: trailing letter-spacing
    ctx.textAlign = 'center';
    draw('PI-HOLE CLUSTERS', px, this.headY.p);
    draw('UPSTREAM · OUTCOME', ux, this.headY.u);
    spacing(ctx, 0);
  }

  drawZones(ctx) {
    for (const z of this.zones) {
      const col = z.color;
      const x0 = z.x0, y0 = z.y0 + 2, w = z.w, h = z.y1 - z.y0 - 2;
      ctx.beginPath();
      ctx.roundRect(x0, y0, w, h, 10);
      ctx.fillStyle = rgba(col, 0.055);
      ctx.fill();
      if (z.dashed) ctx.setLineDash([4, 5]);
      ctx.strokeStyle = rgba(col, z.dashed ? 0.25 : 0.32);
      ctx.lineWidth = 1;
      ctx.stroke();
      ctx.setLineDash([]);
      // corner brackets
      ctx.strokeStyle = rgba(col, 0.9);
      ctx.lineWidth = 2;
      const b = 9;
      ctx.beginPath();
      ctx.moveTo(x0, y0 + b); ctx.lineTo(x0, y0); ctx.lineTo(x0 + b, y0);
      ctx.moveTo(x0 + w - b, y0 + h); ctx.lineTo(x0 + w, y0 + h); ctx.lineTo(x0 + w, y0 + h - b);
      ctx.stroke();

      // header: title (+ kind pill for sites) and status / rate on the right
      ctx.textAlign = 'left';
      ctx.font = `700 10.5px ${FONT}`;
      spacing(ctx, 2.2);
      let right, rightCol;
      if (z.kind === 'cluster' && z.cluster) {
        const st = this.clusterState(z.cluster);
        right = st.label;
        rightCol = st.color;
      } else if (z.kind === 'site') {
        right = `${fmtRate(z.site.rate)} q/m`;
        rightCol = col;
      }
      const rightW = right ? 70 : 0;
      if (z.kind === 'cluster' && z.cluster) this.hotspots.push({ cluster: z.cluster, x0, x1: x0 + w, y0, y1: y0 + 36 });
      let tx = x0 + 11;
      if (z.kind === 'site') {
        // kind pill
        ctx.font = `700 8px ${FONT}`;
        spacing(ctx, 1.2);
        const kl = KIND_LABELS[z.site.kind] || z.site.kind.toUpperCase();
        const kw = ctx.measureText(kl).width + 10;
        ctx.fillStyle = rgba(col, 0.18);
        ctx.beginPath();
        ctx.roundRect(tx, y0 + 7, kw, 13, 6);
        ctx.fill();
        ctx.fillStyle = rgba(col, 1);
        ctx.fillText(kl, tx + 5, y0 + 16.5);
        tx += kw + 7;
        ctx.font = `700 10.5px ${FONT}`;
        spacing(ctx, 2);
      }
      ctx.fillStyle = rgba(col, 0.95);
      ctx.fillText(truncate(ctx, z.title.toUpperCase(), x0 + w - tx - rightW - 6), tx, y0 + 17);
      if (z.kind === 'cluster' && z.cluster) {
        // live countdown to the next drift check / auto-heal, under the name
        const sub = nextCheckText(z.cluster);
        if (sub) {
          ctx.font = `500 9.5px ${MONO}`;
          spacing(ctx, 0.4);
          ctx.fillStyle = rgba(col, 0.6);
          ctx.fillText(sub, tx, y0 + 30);
        }
      }
      if (right) {
        ctx.textAlign = 'right';
        ctx.font = z.kind === 'site' ? `600 10px ${MONO}` : `700 9px ${FONT}`;
        spacing(ctx, z.kind === 'site' ? 0.5 : 1.5);
        ctx.fillStyle = rgba(rightCol, 0.95);
        ctx.fillText(right, x0 + w - 10, y0 + 17);
      }
      spacing(ctx, 0);
    }
  }

  // Site headings on the left: kind pill, name and rate, plus a faint "bus"
  // line tying the site's subnets together.
  drawSiteHeads(ctx) {
    const { cx } = this.cols;
    for (const h of this.siteHeads || []) {
      const col = h.color;
      const nodes = h.ids.map((id) => this.nodes.get(id)).filter(Boolean);
      if (nodes.length > 1) {
        ctx.strokeStyle = rgba(col, 0.22);
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        ctx.moveTo(cx, nodes[0].y);
        ctx.lineTo(cx, nodes[nodes.length - 1].y);
        ctx.stroke();
      }
      const right = cx + 12;
      ctx.textAlign = 'right';
      ctx.font = `600 10px ${MONO}`;
      ctx.fillStyle = rgba(col, 0.85);
      const rate = `${fmtRate(h.site.rate)} q/m`;
      ctx.fillText(rate, right, h.y);
      let x = right - ctx.measureText(rate).width - 10;
      ctx.font = `700 10.5px ${FONT}`;
      spacing(ctx, 2);
      ctx.fillStyle = rgba(col, 1);
      const name = truncate(ctx, h.site.name.toUpperCase(), Math.max(40, x - 70));
      ctx.fillText(name, x, h.y);
      x -= ctx.measureText(name).width + 8;
      ctx.font = `700 8px ${FONT}`;
      spacing(ctx, 1.2);
      const kl = KIND_LABELS[h.site.kind] || h.site.kind.toUpperCase();
      const kw = ctx.measureText(kl).width + 10;
      ctx.fillStyle = rgba(col, 0.16);
      ctx.beginPath();
      ctx.roundRect(x - kw, h.y - 9.5, kw, 13, 6);
      ctx.fill();
      ctx.textAlign = 'left';
      ctx.fillStyle = rgba(col, 1);
      ctx.fillText(kl, x - kw + 5, h.y);
      spacing(ctx, 0);
    }
  }

  // Label plate sits right of the hexagon: px + ringR + 12, plate padding 6. Measure the
  // widest label (name, or the worst-case status line) and size the zone so it fits.
  zoneWidth(groups) {
    const base = Math.min(250, this.W * 0.22);
    const ctx = this.ctx;
    ctx.save();
    let need = 0;
    for (const g of groups) {
      for (const m of g.items) {
        const isMaster = g.cluster && m.role === 'master';
        ctx.font = `600 12px ${FONT}`;
        spacing(ctx, 1);
        const nameW = ctx.measureText(truncate(ctx, m.name, Math.min(130, this.W * 0.1))).width;
        ctx.font = `600 10px ${MONO}`;
        spacing(ctx, 0.5);
        const subW = Math.max(
          ctx.measureText(`${isMaster ? 'PRIMARY · ' : ''}999.9k q/m`).width + (isMaster ? 13 : 0),
          ctx.measureText('⟳ RESTARTING').width,
        );
        const ringR = (isMaster ? 25 : 19) + 5;
        need = Math.max(need, ringR + 12 + Math.max(nameW, subW) + 6 + 12);
      }
    }
    spacing(ctx, 0);
    ctx.restore();
    // half-width needed right of centre, mirrored; never wider than the middle third
    return Math.max(base, Math.min(need * 2, this.W * 0.36));
  }

  clusterState(cluster) {
    if (cluster.syncing) return { label: '◆ SYNCING', color: C.white };
    if (cluster.error) return { label: '▲ ERROR', color: C.red };
    const d = Object.values(cluster.drift || {});
    if (d.some((x) => x.error)) return { label: '▲ MEMBER ERROR', color: C.red };
    if (d.some((x) => x.parts?.length)) return { label: '◇ DRIFT', color: C.amber };
    if (!cluster.checkedAt) return { label: '○ NOT CHECKED', color: C.grey };
    return { label: `● IN SYNC${cluster.syncMode === 'auto' ? ' · AUTO' : ''}`, color: C.lime };
  }

  linkGeom(l) {
    const a = this.nodes.get(l.a), b = this.nodes.get(l.b);
    if (!a || !b) return null;
    const p0 = { x: a.x + a.r + 2, y: a.y }, p3 = { x: b.x - b.r - 2, y: b.y };
    const dx = (p3.x - p0.x) * 0.55;
    return { p0, p1: { x: p0.x + dx, y: p0.y }, p2: { x: p3.x - dx, y: p3.y }, p3, len: Math.hypot(p3.x - p0.x, p3.y - p0.y) * 1.12 };
  }

  focusFactor(l) {
    const h = this.hover;
    if (!h) return 1;
    return l.a === h.id || l.b === h.id ? 1.6 : 0.25;
  }

  drawLinks(ctx, dt) {
    const k = Math.min(1, dt * 3);
    const hq = this.quality === 1;
    const cap = hq ? 1400 : 450;
    const geoms = new Map();
    for (const l of this.links.values()) {
      l.i = lerp(l.i, l.target, k);
      const g = this.linkGeom(l);
      if (!g) continue;
      geoms.set(l.key, g);
      const f = this.focusFactor(l);
      const i = l.i;
      ctx.beginPath();
      ctx.moveTo(g.p0.x, g.p0.y);
      ctx.bezierCurveTo(g.p1.x, g.p1.y, g.p2.x, g.p2.y, g.p3.x, g.p3.y);
      if (hq) {
        ctx.strokeStyle = rgba(l.color, (0.03 + 0.16 * i) * f);
        ctx.lineWidth = 2 + 11 * i;
        ctx.stroke();
      }
      ctx.strokeStyle = rgba(l.color, (0.12 + 0.6 * i) * f);
      ctx.lineWidth = 0.7 + (hq ? 1.6 : 2.4) * i;
      ctx.stroke();

      if (!this.reduceMotion && !this.stale && l.target > 0) {
        l.acc += dt * (0.25 + (hq ? 7 : 3) * i * i);
        while (l.acc >= 1) {
          l.acc -= 1;
          if (this.particles.length < cap) {
            this.particles.push({ key: l.key, t: 0, v: (90 + 170 * i) * (0.85 + Math.random() * 0.3), s: 0.6 + Math.random() * 0.8 });
          }
        }
      }
    }

    const alive = [];
    for (const p of this.particles) {
      const l = this.links.get(p.key);
      const g = geoms.get(p.key);
      if (!l || !g) continue;
      p.t += (p.v * dt) / Math.max(40, g.len);
      if (p.t >= 1) continue;
      alive.push(p);
      const pt = bez(g.p0, g.p1, g.p2, g.p3, p.t);
      const fade = Math.sin(p.t * Math.PI);
      glow(ctx, l.color, pt.x, pt.y, (4 + 6 * l.i) * p.s, 0.9 * fade * Math.min(1.2, this.focusFactor(l)), true);
    }
    this.particles = alive;
  }

  drawArcs(ctx) {
    const zoneW = this.midW || Math.min(250, this.W * 0.22);
    for (const arc of this.arcs) {
      const a = this.nodes.get(arc.a), b = this.nodes.get(arc.b);
      if (!a || !b) continue;
      const cl = arc.cluster;
      const drift = cl.drift?.[arc.slaveId];
      const phase = this.progress[arc.slaveId];
      let col = C.grey, alpha = 0.35, speed = 8, label = null;
      if (phase) { col = hexRgb(cl.color); alpha = 1; speed = 60; label = phase.toUpperCase(); }
      else if (drift?.error) { col = C.red; alpha = 0.8; label = 'UNREACHABLE'; }
      else if (drift?.parts?.length) { col = C.amber; alpha = 0.85; speed = 16; label = 'DRIFT'; }
      else if (drift) { col = C.lime; alpha = 0.4; }

      const x0 = a.x - a.r * 0.9, x1 = b.x - b.r * 0.9;
      const cxp = a.x - zoneW / 2 + 22 - arc.idx * 4;
      const cy = (a.y + b.y) / 2;
      ctx.setLineDash([5, 6]);
      ctx.lineDashOffset = this.reduceMotion ? 0 : -this.t * speed;
      ctx.beginPath();
      ctx.moveTo(x0, a.y);
      ctx.quadraticCurveTo(cxp, cy, x1, b.y);
      if (this.quality) {
        ctx.strokeStyle = rgba(col, alpha * 0.3);
        ctx.lineWidth = 5;
        ctx.stroke();
      }
      ctx.strokeStyle = rgba(col, alpha);
      ctx.lineWidth = 1.3;
      ctx.stroke();
      ctx.setLineDash([]);
      if (phase && !this.reduceMotion) {
        for (let j = 0; j < 3; j++) {
          const t = (this.t * 0.6 + j / 3) % 1;
          const u = 1 - t;
          glow(ctx, col, u * u * x0 + 2 * u * t * cxp + t * t * x1, u * u * a.y + 2 * u * t * cy + t * t * b.y, 9, 1, true);
        }
      }
      if (label) {
        const mx = 0.25 * x0 + 0.5 * cxp + 0.25 * x1, my = 0.25 * a.y + 0.5 * cy + 0.25 * b.y;
        ctx.globalCompositeOperation = 'source-over';
        ctx.font = `700 8.5px ${FONT}`;
        spacing(ctx, 1.5);
        ctx.textAlign = 'center';
        ctx.fillStyle = 'rgba(4,8,16,0.85)';
        const w = ctx.measureText(label).width + 10;
        ctx.fillRect(mx - w / 2, my - 7, w, 13);
        if (!phase) this.hotspots.push({ cluster: cl, slaveId: arc.slaveId, x0: mx - w / 2 - 4, x1: mx + w / 2 + 4, y0: my - 10, y1: my + 9 });
        ctx.fillStyle = rgba(col, 1);
        ctx.fillText(label, mx, my + 3);
        spacing(ctx, 0);
        ctx.globalCompositeOperation = 'lighter';
      }
    }
  }

  // Pairing between clusters: a curve outside the left edge of the cluster boxes, from the
  // source cluster's master to the paired cluster's master, with an arrowhead at the target.
  drawPairArcs(ctx) {
    const zoneW = this.midW || Math.min(250, this.W * 0.22);
    for (const arc of this.pairArcs || []) {
      const a = this.nodes.get(arc.a), b = this.nodes.get(arc.b);
      if (!a || !b) continue;
      const cl = arc.cluster;
      const phase = cl.syncing ? this.progress[a.data.id] : null;
      let col = C.lime, alpha = 0.55, speed = 10, label = 'PAIRED';
      if (cl.pair?.error) { col = C.red; alpha = 0.85; label = 'PAIR ERROR'; }
      else if (cl.pair?.parts?.length) { col = C.amber; alpha = 0.9; speed = 18; label = 'PAIR DRIFT'; }
      else if (!cl.pair) { col = C.grey; alpha = 0.4; }
      if (phase) { col = hexRgb(cl.color); alpha = 1; speed = 60; label = 'PAIR SYNC'; }

      // anchor dots sit on the left edge of each cluster box, level with its master
      const ex = a.x - zoneW / 2;
      // Anchor dots sit away from the master's row, where the DNS traffic lines enter the box:
      // near the bottom of the upper box and the top of the lower one.
      const za = this.zones.find((z) => z.cluster?.id === a.cluster?.id), zb = this.zones.find((z) => z.cluster?.id === b.cluster?.id);
      const down = a.y < b.y;
      const ya = za ? (down ? za.y1 - 14 : za.y0 + 22) : a.y;
      const yb = zb ? (down ? zb.y0 + 22 : zb.y1 - 14) : b.y;
      const bulge = 30 + (this.pairArcs.indexOf(arc) % 3) * 8;
      const apex = ex - bulge;
      const cxp = 2 * apex - ex;
      const cy = (ya + yb) / 2;

      // thin inner leads: box edge -> master
      ctx.strokeStyle = rgba(col, alpha * 0.8);
      ctx.lineWidth = 0.8;
      ctx.beginPath();
      for (const [y, n] of [[ya, a], [yb, b]]) {
        const mx = n.x - n.r - 6, k = ex + (mx - ex) * 0.55;
        ctx.moveTo(ex, y);
        ctx.bezierCurveTo(k, y, k, n.y, mx, n.y);
      }
      ctx.stroke();

      // outer link between the two boxes
      ctx.setLineDash([7, 5]);
      ctx.lineDashOffset = this.reduceMotion ? 0 : -this.t * speed;
      ctx.beginPath();
      ctx.moveTo(ex, ya);
      ctx.quadraticCurveTo(cxp, cy, ex, yb);
      if (this.quality) {
        ctx.strokeStyle = rgba(col, alpha * 0.3);
        ctx.lineWidth = 6;
        ctx.stroke();
      }
      ctx.strokeStyle = rgba(col, alpha);
      ctx.lineWidth = 1.8;
      ctx.stroke();
      ctx.setLineDash([]);

      // dots on the box edges; arrowhead into the paired cluster's dot
      for (const y of [ya, yb]) {
        ctx.fillStyle = rgba(col, 1);
        ctx.beginPath(); ctx.arc(ex, y, 3.2, 0, Math.PI * 2); ctx.fill();
        glow(ctx, col, ex, y, 9, 0.6);
      }
      const ang = Math.atan2(yb - cy, ex - cxp);
      const hx = ex - 5 * Math.cos(ang), hy = yb - 5 * Math.sin(ang);
      ctx.fillStyle = rgba(col, Math.min(1, alpha + 0.1));
      ctx.beginPath();
      ctx.moveTo(hx, hy);
      ctx.lineTo(hx - 9 * Math.cos(ang - 0.4), hy - 9 * Math.sin(ang - 0.4));
      ctx.lineTo(hx - 9 * Math.cos(ang + 0.4), hy - 9 * Math.sin(ang + 0.4));
      ctx.closePath();
      ctx.fill();

      if (!this.reduceMotion && alpha > 0.5) {
        for (let j = 0; j < 3; j++) {
          const t = (this.t * (phase ? 0.6 : 0.2) + j / 3) % 1;
          const u = 1 - t;
          glow(ctx, col, u * u * ex + 2 * u * t * cxp + t * t * ex, u * u * ya + 2 * u * t * cy + t * t * yb, phase ? 9 : 6, phase ? 1 : 0.7, true);
        }
      }

      // label sits to the left of the curve, outside the boxes
      const lx = apex - 8;
      ctx.globalCompositeOperation = 'source-over';
      ctx.font = `700 8.5px ${FONT}`;
      spacing(ctx, 1.5);
      ctx.textAlign = 'right';
      const w = ctx.measureText(label).width + 10;
      ctx.fillStyle = 'rgba(4,8,16,0.88)';
      ctx.fillRect(lx - w + 5, cy - 7, w, 13);
      this.hotspots.push({ cluster: cl, x0: lx - w, x1: lx + 4, y0: cy - 10, y1: cy + 9 });
      ctx.fillStyle = rgba(col, 1);
      ctx.fillText(label, lx, cy + 3);
      spacing(ctx, 0);
      ctx.globalCompositeOperation = 'lighter';
    }
  }

  drawNodes(ctx) {
    for (const n of this.nodes.values()) {
      ctx.globalAlpha = n.a;
      if (n.kind === 'pihole') this.drawPihole(ctx, n);
      else if (n.kind === 'source') this.drawSource(ctx, n);
      else this.drawUpstream(ctx, n);
    }
    ctx.globalAlpha = 1;
  }

  drawPihole(ctx, n) {
    const d = n.data;
    const hovered = this.hover === n;
    const selected = this.selected === d.id;
    let col = n.cluster ? hexRgb(n.cluster.color) : C.cyan;
    const syncing = this.progress[d.id];
    const bad = !d.online || !!d.refusing; // refusing queries counts as an outage
    if (bad) col = C.red;
    const base = ctx.globalAlpha;
    if (bad) ctx.globalAlpha = base * (0.55 + 0.25 * Math.sin(this.t * 9) * Math.sin(this.t * 3.3));
    const r = n.r * (hovered ? 1.08 : 1);

    glow(ctx, col, n.x, n.y, r * (2.2 + 0.8 * n.i), 0.55 + 0.4 * n.i);
    const ringR = r + 5; // blocked % ring sits just outside the hexagon
    if (d.online && n.i > 0) {
      const pulse = this.reduceMotion ? 0.5 : 0.5 + 0.5 * Math.sin(this.t * (1.5 + n.i * 3) + d.id);
      ctx.strokeStyle = rgba(col, 0.1 + 0.25 * n.i * pulse);
      ctx.lineWidth = 1 + 3 * n.i;
      hexPath(ctx, n.x, n.y, ringR + 6 + 8 * n.i * pulse);
      ctx.stroke();
    }
    if (selected || syncing) {
      ctx.strokeStyle = rgba(syncing ? C.white : col, 0.8);
      ctx.setLineDash([3, 4]);
      ctx.lineDashOffset = -this.t * 20;
      ctx.lineWidth = 1.2;
      ctx.beginPath(); ctx.arc(n.x, n.y, ringR + 13, 0, Math.PI * 2); ctx.stroke();
      ctx.setLineDash([]);
    }

    hexPath(ctx, n.x, n.y, r);
    ctx.fillStyle = 'rgba(6,12,26,0.96)';
    ctx.fill();
    ctx.strokeStyle = rgba(col, 1);
    ctx.lineWidth = d.role === 'master' ? 2.4 : 1.6;
    ctx.stroke();
    if (d.role === 'master') {
      hexPath(ctx, n.x, n.y, r - 4);
      ctx.strokeStyle = rgba(col, 0.35);
      ctx.lineWidth = 1;
      ctx.stroke();
    }

    ctx.lineWidth = 2.5;
    ctx.strokeStyle = 'rgba(124,147,168,0.16)';
    ctx.beginPath(); ctx.arc(n.x, n.y, ringR, 0, Math.PI * 2); ctx.stroke();
    if (d.online && d.blockedPct > 0) {
      ctx.strokeStyle = rgba(C.magenta, 0.95);
      ctx.beginPath();
      ctx.arc(n.x, n.y, ringR, -Math.PI / 2, -Math.PI / 2 + (Math.PI * 2 * Math.min(100, d.blockedPct)) / 100);
      ctx.stroke();
    }

    // Server glyph in the middle; its LEDs show health (top) and whether DNS answers (bottom).
    const dr = n.cluster?.drift?.[d.id];
    const down = !d.online || !!d.refusing;
    const warn = !down && (d.dns?.ok === false || d.dns?.upstream?.ok === false || !!d.throttled || d.blocking === 'disabled' || !!dr?.error || !!dr?.parts?.length);
    const dnsLed = !d.online ? C.grey : !d.dns ? C.grey : !d.dns.ok ? C.red : d.dns.upstream?.ok === false ? C.amber : C.lime;
    const gs = r * 1.05;
    serverGlyph(ctx, n.x, n.y + 1, gs, { body: down ? C.red : C.white, top: down ? C.red : warn ? C.amber : C.lime, bottom: dnsLed });
    if (!d.online) {
      ctx.strokeStyle = rgba(C.red, 0.95);
      ctx.lineWidth = 2.2;
      ctx.beginPath();
      ctx.moveTo(n.x - gs * 0.7, n.y + gs * 0.55); ctx.lineTo(n.x + gs * 0.7, n.y - gs * 0.55);
      ctx.stroke();
    }

    const isMaster = d.role === 'master';
    if (isMaster) {
      // crown perched on the top-right corner of the hexagon
      glow(ctx, GOLD, n.x + r * 0.78, n.y - r * 0.92, r * 0.75, 0.55);
      crown(ctx, n.x + r * 0.78, n.y - r * 0.92, Math.max(5, r * 0.34), 0.35);
    } else if (d.role === 'slave') {
      // slaves wear a "follows the master" badge, ringed in their sync state
      const sc = dr?.error ? C.red : dr?.parts?.length ? C.amber : dr ? C.lime : C.grey;
      slaveBadge(ctx, n.x + r * 0.78, n.y - r * 0.92, Math.max(5, r * 0.32), sc);
    }

    // label plate
    const lx = n.x + ringR + 12;
    let sub, subCol;
    const showCrown = isMaster && !syncing && d.online;
    if (syncing) { sub = `⟳ ${syncing.toUpperCase()}`; subCol = rgba(C.white, 0.95); }
    else if (!d.online) { sub = d.enabled ? 'OFFLINE' : 'DISABLED'; subCol = rgba(C.red, 0.95); }
    else if (d.refusing) { sub = `REFUSING ${Math.round(d.refusing.ratio * 100)}%`; subCol = rgba(C.red, 0.95); }
    else { sub = `${isMaster ? 'PRIMARY · ' : ''}${fmtRate(d.qpm)} q/m`; subCol = isMaster ? rgba(GOLD, 1) : rgba(col, 0.95); }
    const subX = lx + (showCrown ? 13 : 0);
    ctx.textAlign = 'left';
    ctx.font = `600 12px ${FONT}`;
    spacing(ctx, 1);
    const name = truncate(ctx, d.name, Math.min(130, this.W * 0.1));
    const w1 = ctx.measureText(name).width;
    ctx.font = `600 10px ${MONO}`;
    spacing(ctx, 0.5);
    const w2 = ctx.measureText(sub).width + (subX - lx);
    ctx.fillStyle = 'rgba(4,8,18,0.78)';
    ctx.beginPath();
    ctx.roundRect(lx - 6, n.y - 17, Math.max(w1, w2) + 12, 33, 5);
    ctx.fill();
    if (showCrown) crown(ctx, lx + 5, n.y + 7.5, 4.6);
    ctx.fillStyle = subCol;
    ctx.fillText(sub, subX, n.y + 11);
    ctx.font = `600 12px ${FONT}`;
    spacing(ctx, 1);
    ctx.fillStyle = '#eafcff';
    ctx.fillText(name, lx, n.y - 3);
    spacing(ctx, 0);
    ctx.globalAlpha = base;
  }

  drawSource(ctx, n) {
    const d = n.data;
    const hovered = this.hover === n;
    const col = d.other ? C.grey : hexRgb(n.site?.color);
    glow(ctx, col, n.x, n.y, n.r * 3 + 8 * n.i + (hovered ? 6 : 0), 0.5 + 0.5 * n.i);
    ctx.beginPath();
    ctx.arc(n.x, n.y, n.r, 0, Math.PI * 2);
    ctx.fillStyle = 'rgba(6,12,26,1)';
    ctx.fill();
    ctx.strokeStyle = rgba(col, 0.65 + 0.35 * n.i);
    ctx.lineWidth = 1.6;
    ctx.stroke();
    // bright core scaled by traffic
    ctx.fillStyle = rgba(col, 0.35 + 0.6 * n.i);
    ctx.beginPath();
    ctx.arc(n.x, n.y, n.r * 0.45, 0, Math.PI * 2);
    ctx.fill();

    const rx = n.x - n.r - 11;
    const maxW = rx - 26;
    ctx.textAlign = 'right';
    const isSubnet = !d.other && !d.more;
    ctx.font = isSubnet ? `${hovered ? 700 : 600} 11px ${MONO}` : `${hovered ? 700 : 500} 11.5px ${FONT}`;
    ctx.fillStyle = hovered ? '#fff' : `rgba(216,246,255,${0.6 + 0.4 * n.i})`;
    ctx.fillText(truncate(ctx, d.label, maxW), rx, n.y + 1);
    ctx.font = `500 9.5px ${MONO}`;
    ctx.fillStyle = rgba(col, 0.75);
    const meta = d.clientCount ? `${d.clientCount} client${d.clientCount === 1 ? '' : 's'} · ${fmtRate(d.rate)} q/m` : `${fmtRate(d.rate)} q/m`;
    ctx.fillText(truncate(ctx, meta, maxW), rx, n.y + 13);
  }

  drawUpstream(ctx, n) {
    const d = n.data;
    const hovered = this.hover === n;
    const col = d.kind === 'blocked' ? C.magenta : d.kind === 'cache' ? C.lime : C.violet;
    const r = n.r + (hovered ? 2 : 0);
    glow(ctx, col, n.x, n.y, r * 2.6 + 10 * n.i, 0.6 + 0.4 * n.i);
    ctx.save();
    ctx.translate(n.x, n.y);
    ctx.rotate(Math.PI / 4);
    ctx.fillStyle = 'rgba(6,12,26,1)';
    ctx.strokeStyle = rgba(col, 1);
    ctx.lineWidth = 1.6;
    ctx.fillRect(-r * 0.75, -r * 0.75, r * 1.5, r * 1.5);
    ctx.strokeRect(-r * 0.75, -r * 0.75, r * 1.5, r * 1.5);
    ctx.restore();
    ctx.textAlign = 'left';
    ctx.font = `${d.kind === 'upstream' ? 500 : 700} 11.5px ${FONT}`;
    if (d.kind !== 'upstream') spacing(ctx, 2);
    ctx.fillStyle = hovered ? '#fff' : rgba(d.kind === 'upstream' ? C.white : col, 0.9);
    ctx.fillText(truncate(ctx, d.label, this.W - n.x - 40), n.x + r + 12, n.y + 1);
    spacing(ctx, 0);
    ctx.font = `500 9.5px ${MONO}`;
    ctx.fillStyle = rgba(col, 0.7);
    ctx.fillText(`${fmtRate(d.rate)} q/m`, n.x + r + 12, n.y + 13);
  }
}
