// Cluster map for the mobile Home screen: a cut-down, static take on the desktop
// network map that reads top to bottom. Each cluster is a card. Client traffic
// comes in at the top and fans out to the cluster's Pi-holes, with each line's
// width and brightness showing that Pi-hole's load. Dashed links underneath run
// from the primary to each replica, coloured by sync state. Plain SVG, redrawn
// when new data arrives: no animation, no per-site or per-upstream detail.

const COL = { lime: '#39ff88', amber: '#ffb020', red: '#ff3860', grey: '#5a6e82', white: '#e1faff', gold: '#ffcd46' };
const TOP = 72; // room for the clients point and the lines fanning out of it
const ROW_H = 132; // one row of Pi-holes with their labels and sync links
const ROW_H_MULTI = 150; // rows sit further apart when lines run between them
const GUTTER = 12; // side room for the lines to lower rows
const R = 21; // labels sit under the largest hexagon so a row's labels line up
const SLOT = 84; // width given to each Pi-hole

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmtRate = (r) => (r >= 1000 ? `${(r / 1000).toFixed(1)}k` : r >= 10 ? Math.round(r).toString() : (r || 0).toFixed(1));
const clip = (s, n) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const f = (n) => n.toFixed(1);
const hex = (x, y, r) => Array.from({ length: 6 }, (_, i) => {
  const a = (Math.PI / 3) * i + Math.PI / 6;
  return `${f(x + r * Math.cos(a))},${f(y + r * Math.sin(a))}`;
}).join(' ');

function syncColour(drift) {
  if (!drift) return COL.grey;
  if (drift.error) return COL.red;
  if (drift.parts?.length) return COL.amber;
  return COL.lime;
}

// Load as 0..1 on a log scale against the busiest Pi-hole anywhere, so clusters compare fairly.
const loadOf = (qpm, max) => (qpm > 0 ? Math.max(0.06, Math.log1p(qpm) / Math.log1p(max)) : 0);

// Pi-holes go in rows, as many to a row as fit. When a cluster needs more than
// one row, a gutter on each side carries the lines to the lower rows: client
// traffic down the left, sync down the right, so no line crosses a row above.
function layout(members, width) {
  let perRow = Math.max(1, Math.min(members.length, Math.floor((width - 8) / SLOT)));
  const multi = perRow < members.length;
  const gutter = multi ? GUTTER : 0;
  const usable = width - 8 - 2 * gutter;
  if (multi) perRow = Math.max(1, Math.floor(usable / SLOT));
  const rowH = multi ? ROW_H_MULTI : ROW_H;
  const pos = new Map();
  members.forEach((m, i) => {
    const row = Math.floor(i / perRow), col = i % perRow;
    const inRow = Math.min(perRow, members.length - row * perRow);
    const step = Math.min(SLOT * 1.4, usable / inRow);
    pos.set(m.id, { x: width / 2 + (col - (inRow - 1) / 2) * step, y: TOP + 24 + row * rowH, r: m.role === 'master' ? 21 : 18, row });
  });
  return { pos, rows: Math.ceil(members.length / perRow), multi, rowH };
}

const line = (d, colour, k) => `<path d="${d}" fill="none" stroke="${esc(colour)}" stroke-width="${f(2 + 12 * k)}" opacity="${(0.05 + 0.13 * k).toFixed(2)}" stroke-linecap="round"/>`
  + `<path d="${d}" fill="none" stroke="${esc(colour)}" stroke-width="${f(0.8 + 4 * k)}" opacity="${(0.25 + 0.7 * k).toFixed(2)}" stroke-linecap="round"/>`;
const deadLine = (d, colour = COL.red) => `<path d="${d}" fill="none" stroke="${colour}" stroke-width="1.2" stroke-dasharray="3 4" opacity="0.55"/>`;
const dashed = (d, colour, strong) => `<path d="${d}" fill="none" stroke="${esc(colour)}" stroke-width="1.6" stroke-dasharray="4 4" opacity="${strong ? 0.9 : 0.4}"/>`;
const arrow = (x, y, colour, strong) => `<path d="M${f(x)},${y - 2} l-4,7 l8,0 z" fill="${esc(colour)}" opacity="${strong ? 0.9 : 0.5}"/>`;

function clusterSvg(c, members, width, max, progress) {
  const colour = c ? c.color : COL.grey;
  const { pos, rows, multi, rowH } = layout(members, width);
  const master = c && members.find((m) => m.role === 'master');
  const replicas = master ? members.filter((m) => m !== master) : [];
  const rowY = (row) => TOP + 24 + row * rowH;
  let height = rowY(rows - 1) + R + 40;
  const hubX = width / 2, hubY = 16;
  const live = (m) => (m.online ? m.qpm : 0);
  const total = members.reduce((a, m) => a + live(m), 0);
  const left = 7, right = width - 7; // gutter lines, when there are several rows
  const out = [];

  // Client traffic: a line from the clients point into each Pi-hole, wider and brighter with load.
  // Lower rows are fed from a trunk down the left gutter, which branches above each row.
  if (multi) {
    const below = members.filter((m) => pos.get(m.id).row > 0).reduce((a, m) => a + live(m), 0);
    const end = rowY(rows - 1) - R - 26;
    const d = `M${f(hubX)},${hubY + 6} C${f(hubX)},${hubY + 30} ${left},${hubY + 14} ${left},${hubY + 46} L${left},${f(end)}`;
    out.push(below ? line(d, colour, Math.min(1.2, loadOf(below, max))) : deadLine(d));
  }
  for (const m of members) {
    const p = pos.get(m.id);
    const top = p.y - p.r - 3;
    let d;
    if (p.row === 0) {
      const dy = (top - hubY) * 0.55;
      d = `M${f(hubX)},${hubY + 6} C${f(hubX)},${f(hubY + 6 + dy)} ${f(p.x)},${f(top - dy)} ${f(p.x)},${f(top)}`;
    } else {
      const jy = rowY(p.row) - R - 26;
      d = `M${left},${f(jy)} C${f(left + (p.x - left) * 0.7)},${f(jy)} ${f(p.x)},${f(top - 16)} ${f(p.x)},${f(top)}`;
    }
    out.push(m.online ? line(d, colour, loadOf(m.qpm, max)) : deadLine(d, m.enabled ? COL.red : COL.grey));
  }
  out.push(`<circle cx="${f(hubX)}" cy="${hubY}" r="6" fill="#060c1a" stroke="${esc(colour)}" stroke-width="1.6"/>`);
  out.push(`<circle cx="${f(hubX)}" cy="${hubY}" r="2.6" fill="${esc(colour)}"/>`);
  out.push(`<text x="${f(hubX + 12)}" y="${hubY + 4}" class="m-hub">Clients · ${fmtRate(total)} q/m</text>`);

  // Sync links: dashed, from under the primary's label to under each replica's,
  // coloured by that replica's sync state. Replicas on lower rows hang off a bus
  // down the right gutter.
  if (master) {
    const a = pos.get(master.id);
    const y0 = a.y + R + 38;
    // Lower-row branches run side by side, the nearest to the bus on top.
    const lower = replicas.filter((m) => pos.get(m.id).row !== a.row).sort((p, q) => pos.get(q.id).x - pos.get(p.id).x);
    const lane = new Map(), used = {};
    for (const m of lower) {
      const row = pos.get(m.id).row;
      lane.set(m.id, (used[row] = (used[row] ?? -1) + 1));
    }
    if (lower.length) {
      const end = Math.max(...lower.map((m) => pos.get(m.id).y + R + 50 + lane.get(m.id) * 6));
      height = Math.max(height, end + 10);
      out.push(dashed(`M${f(a.x)},${y0} Q${f(right)},${y0} ${f(right)},${y0 + 24} L${f(right)},${end}`, colour, false));
    }
    for (const m of replicas) {
      const b = pos.get(m.id);
      const drift = c.drift?.[m.id];
      const busy = !!progress[m.id];
      const col = busy ? COL.white : syncColour(drift);
      const y1 = b.y + R + 38;
      if (b.row === a.row) {
        const dip = y1 + 8 + Math.min(multi ? 22 : 40, Math.abs(b.x - a.x) * 0.14);
        height = Math.max(height, (dip + y1) / 2 + 12);
        out.push(dashed(`M${f(a.x)},${y0} Q${f((a.x + b.x) / 2)},${f(dip)} ${f(b.x)},${y1}`, col, drift || busy));
      } else {
        const yl = y1 + 12 + lane.get(m.id) * 6;
        out.push(dashed(`M${f(right)},${yl} L${f(b.x + 14)},${yl} Q${f(b.x)},${yl} ${f(b.x)},${y1}`, col, drift || busy));
      }
      out.push(arrow(b.x, y1, col, drift || busy));
    }
    out.push(`<circle cx="${f(a.x)}" cy="${y0}" r="2.5" fill="${esc(colour)}"/>`);
  }

  // Pi-holes: a hexagon in the cluster colour (red when down), a status light,
  // a crown on the primary and a sync dot on each replica.
  for (const m of members) {
    const p = pos.get(m.id);
    const down = !m.online || !!m.refusing;
    const drift = c?.drift?.[m.id];
    const warn = !down && (m.dns?.ok === false || !!m.throttled || !!drift?.error || !!drift?.parts?.length);
    const stroke = !m.enabled ? COL.grey : down ? COL.red : colour;
    const k = m.online ? loadOf(m.qpm, max) : 0;
    const phase = progress[m.id];
    let sub, subCol;
    if (phase) { sub = `⟳ ${phase}`; subCol = COL.white; }
    else if (!m.online) { sub = m.enabled ? 'offline' : 'disabled'; subCol = m.enabled ? COL.red : COL.grey; }
    else if (m.refusing) { sub = 'refusing'; subCol = COL.red; }
    else if (drift?.error) { sub = 'sync error'; subCol = COL.red; }
    else if (drift?.parts?.length) { sub = 'drift'; subCol = COL.amber; }
    else { sub = `${fmtRate(m.qpm)} q/m`; subCol = m.role === 'master' ? COL.gold : '#9fb4c8'; }
    const light = !m.enabled ? COL.grey : down ? COL.red : warn ? COL.amber : COL.lime;
    const ink = !m.enabled ? COL.grey : down ? COL.red : COL.white;
    out.push(`<g class="m-node" data-inst="${m.id}" role="button" tabindex="0" aria-label="${esc(m.name)}">
      <rect x="${f(p.x - SLOT / 2 + 2)}" y="${f(p.y - p.r - 6)}" width="${SLOT - 4}" height="${p.r + R + 44}" fill="transparent"/>
      ${k ? `<polygon points="${hex(p.x, p.y, p.r + 5)}" fill="${esc(stroke)}" opacity="${(0.05 + 0.2 * k).toFixed(2)}"/>` : ''}
      <polygon points="${hex(p.x, p.y, p.r)}" fill="#060c1a" stroke="${esc(stroke)}" stroke-width="${m.role === 'master' ? 2.4 : 1.6}" opacity="${m.enabled ? 1 : 0.5}"/>
      <rect x="${f(p.x - 8)}" y="${f(p.y - 6.5)}" width="16" height="5.5" rx="1.2" fill="none" stroke="${ink}" stroke-width="1.1" opacity="0.85"/>
      <rect x="${f(p.x - 8)}" y="${f(p.y + 1)}" width="16" height="5.5" rx="1.2" fill="none" stroke="${ink}" stroke-width="1.1" opacity="0.85"/>
      <circle cx="${f(p.x - 4.5)}" cy="${f(p.y - 3.7)}" r="1.5" fill="${light}"/>
      <circle cx="${f(p.x - 4.5)}" cy="${f(p.y + 3.8)}" r="1.5" fill="${light}"/>
      ${m.role === 'master' && c ? `<path transform="translate(${f(p.x + p.r * 0.72)},${f(p.y - p.r * 0.86)}) rotate(20) scale(0.55)" d="M-10,6 V-4 L-5,1 L0,-8 L5,1 L10,-4 V6 Z" fill="${COL.gold}" stroke="#5a3200" stroke-width="1.5"/>` : ''}
      ${m.role === 'slave' && master ? `<circle cx="${f(p.x + p.r * 0.72)}" cy="${f(p.y - p.r * 0.82)}" r="4.5" fill="#060c1a" stroke="${syncColour(drift)}" stroke-width="1.8"/>` : ''}
      <text x="${f(p.x)}" y="${p.y + R + 16}" class="m-name">${esc(clip(m.name, 12))}</text>
      <text x="${f(p.x)}" y="${p.y + R + 30}" class="m-sub" fill="${subCol}">${esc(clip(sub, 14))}</text>
    </g>`);
  }
  return `<svg class="m-svg" width="${width}" height="${Math.ceil(height)}" viewBox="0 0 ${width} ${Math.ceil(height)}" role="img" aria-label="${esc(c ? c.name : 'Pi-holes not in a cluster')}">${out.join('')}</svg>`;
}

const drawn = new WeakMap();

// Draw every cluster into el, one card each, top to bottom.
// Pi-holes carry data-inst, so the page's tap handler opens their details.
export function drawClusterMap(el, snapshot, { progress = {}, badge = () => '' } = {}) {
  const width = Math.floor(el.clientWidth);
  if (!snapshot || width < 120) return;
  const max = Math.max(1, ...snapshot.instances.map((i) => (i.online ? i.qpm : 0)));
  const clusters = [...snapshot.clusters].sort((a, b) => a.name.localeCompare(b.name));
  const known = new Set(clusters.map((c) => c.id));
  const byRole = (a, b) => (a.role === 'master' ? -1 : b.role === 'master' ? 1 : a.name.localeCompare(b.name));
  const cards = [];
  for (const c of clusters) {
    const members = snapshot.instances.filter((i) => i.clusterId === c.id).sort(byRole);
    if (!members.length) continue;
    const src = c.pairSourceId ? snapshot.clusters.find((x) => x.id === c.pairSourceId) : null;
    const pair = !src ? '' : c.pair?.error ? ' · <span class="err-text">error</span>'
      : c.pair?.parts?.length ? ' · <span class="warn-text">differs</span>' : c.pair ? ' · <span class="ok-text">in sync</span>' : '';
    cards.push(`<section class="m-cluster" data-color="${esc(c.color)}">
      <a class="m-head" href="#/clusters/${c.id}"><i class="swatch"></i><span class="m-title">${esc(c.name)}</span>${badge(c)}<span class="chev">›</span></a>
      ${src ? `<div class="m-pair">⇣ Copies from <b>${esc(src.name)}</b>${pair}</div>` : ''}
      ${clusterSvg(c, members, width, max, progress)}</section>`);
  }
  const loose = snapshot.instances.filter((i) => !i.clusterId || !known.has(i.clusterId)).sort((a, b) => a.name.localeCompare(b.name));
  if (loose.length) {
    cards.push(`<section class="m-cluster loose" data-color="${COL.grey}">
      <div class="m-head"><i class="swatch"></i><span class="m-title">Not in a cluster</span></div>
      ${clusterSvg(null, loose, width, max, progress)}</section>`);
  }
  const html = cards.join('');
  if (html === drawn.get(el)) return; // nothing changed: keep the DOM, and any tap in progress
  drawn.set(el, html);
  el.innerHTML = html;
  for (const s of el.querySelectorAll('[data-color]')) s.style.setProperty('--c', s.dataset.color);
}
