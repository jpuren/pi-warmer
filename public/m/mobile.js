// pi-warmer mobile. A phone-sized interface on the same API as the desktop site.
// It covers monitoring and everyday actions: status, sync, backups and restore,
// alerts, insights, activity and updates. Setup and editing (Pi-holes, clusters,
// sites, DNS records, alert channels, settings) and the full network map stay on
// the desktop site; Home has a simpler cluster map.
import { api } from '/js/api.js';
import { drawClusterMap } from '/m/map.js';

// ------------------------------------------------------------------ state
const S = {
  user: null,
  snapshot: null,
  progress: {}, // instanceId -> sync phase
  es: null,
  view: null,
  arg: null,
  alertCount: 0,
  updateAvailable: false,
  connLost: false,
  lastMsgAt: 0,
};

// The user chose this site, so stop sending them to the desktop one.
localStorage.removeItem('pw.ui');

// ------------------------------------------------------------------ helpers
const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const num = (n) => (n >= 1e6 ? `${(n / 1e6).toFixed(2)}M` : n >= 1e4 ? `${(n / 1e3).toFixed(1)}k` : Math.round(n || 0).toLocaleString());
const pct = (n) => `${(n || 0).toFixed(1)}%`;
const fmtRate = (r) => (r >= 1000 ? `${(r / 1000).toFixed(1)}k` : r >= 10 ? Math.round(r).toString() : (r || 0).toFixed(1));
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

function ago(ts) {
  if (!ts) return 'never';
  const s = Math.round((Date.now() - ts) / 1000);
  if (s < 5) return 'just now';
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 86400) return `${Math.round(s / 3600)}h ago`;
  return new Date(ts).toLocaleDateString();
}
const when = (ts) => (ts ? new Date(ts).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }) : '—');
function until(ts) {
  if (!ts) return '—';
  const s = Math.round((ts - Date.now()) / 1000);
  if (s <= 60) return 'due now';
  if (s < 3600) return `in ${Math.round(s / 60)}m`;
  if (s < 86400) return `in ${Math.round(s / 3600)}h`;
  return `in ${Math.round(s / 86400)}d`;
}
function duration(ms) {
  const m = Math.round(ms / 60000);
  if (m < 1) return '<1 min';
  if (m < 60) return `${m} min`;
  if (m < 1440) return `${Math.floor(m / 60)} h ${m % 60} min`;
  return `${Math.floor(m / 1440)} d ${Math.floor((m % 1440) / 60)} h`;
}
const kb = (n) => (n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${(n / 1024).toFixed(1)} KB`);
const bytes = (n) => (n >= 1073741824 ? `${(n / 1073741824).toFixed(1)} GB` : n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.round(n / 1024)} KB`);

const PART_LABELS = { group: 'groups', adlist: 'adlists', domainlist: 'domains', client: 'clients' };
const partLabel = (p) => (p.startsWith('config:') ? p.slice(7) : PART_LABELS[p] || p);
const RESULT_LABEL = { ok: 'Done', 'in-sync': 'In sync', synced: 'Synced', partial: 'Some errors', warning: 'Warning', error: 'Failed' };
const SCHEDULE_LABEL = { off: 'Off', daily: 'Daily', weekly: 'Weekly', fortnightly: 'Fortnightly' };
const SEV_BADGE = { critical: 'err', warning: 'warn', info: 'info' };
const SEV_LABEL = { critical: 'Critical', warning: 'Warning', info: 'Info' };
const PALETTE = ['#00f0ff', '#ff2bd6', '#8a5cff', '#39ff88', '#ffb020', '#ff3860', '#8fd3ff', '#7c93a8'];
const UPDATE_HOW = 'To update, run "pihole -up" on the Pi-hole host, or pull the new image if it runs in Docker.';

const CROWN = '<svg class="crown" viewBox="0 0 24 24" aria-hidden="true"><path d="M2 19V7l5.5 4.5L12 4l4.5 7.5L22 7v12z"/></svg>';
const masterBadge = () => `<span class="badge master plain">${CROWN} Primary</span>`;
const roleName = (r) => (r === 'master' ? 'primary' : r === 'slave' ? 'replica' : esc(r));
const updateBadge = (v) => (v?.updateAvailable ? '<span class="badge upd plain">Update</span>' : '');
const versionText = (v) => (!v ? '—' : v.docker ? `docker ${v.docker.local}` : [v.core?.local, v.ftl?.local && `FTL ${v.ftl.local}`].filter(Boolean).join(' · ') || '—');
const mixedText = (cv) => (cv?.mixed || []).map((m) => `${m.component}: ${Object.entries(m.versions).map(([ver, names]) => `${ver} (${names.join(', ')})`).join(' vs ')}`);

// Inline style attributes are blocked by the CSP, so colours and widths are set through the DOM.
function paint(root) {
  for (const el of $$('[data-color]', root)) el.style.setProperty('--c', el.dataset.color);
  for (const el of $$('[data-w]', root)) el.style.width = `${el.dataset.w}%`;
  for (const el of $$('[data-left]', root)) el.style.left = `${el.dataset.left}%`;
}

function toast(msg, kind = 'info', ms = 4000) {
  const el = document.createElement('div');
  el.className = `toast ${kind}`;
  el.textContent = msg;
  $('#toasts').append(el);
  setTimeout(() => el.remove(), ms);
}

// "next check in 3:42", kept ticking by the timer below.
function countdownText(at) {
  const s = Math.round((at - Date.now()) / 1000);
  if (s <= 0) return 'checking…';
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
  return `next check ${h ? `${h}:${String(m).padStart(2, '0')}` : m}:${String(sec).padStart(2, '0')}`;
}
const countdown = (at, syncing) => (syncing ? '<span class="countdown">syncing…</span>'
  : at ? `<span class="countdown" data-at="${at}">${countdownText(at)}</span>` : '');
setInterval(() => { for (const el of $$('.countdown[data-at]')) el.textContent = countdownText(Number(el.dataset.at)); }, 1000);

// ------------------------------------------------------------------ bottom sheet
// Every dialog is a sheet that slides up from the bottom of the screen.
let sheetUpdate = null; // re-renders the open sheet when a snapshot arrives

function openSheet({ title, body, onOpen, update }) {
  closeSheet();
  const wrap = document.createElement('div');
  wrap.className = 'sheet-backdrop';
  wrap.innerHTML = `<div class="sheet" role="dialog" aria-modal="true" aria-label="${esc(title)}">
    <div class="grab"></div>
    <div class="sheet-head"><h2>${esc(title)}</h2><button type="button" class="btn icon ghost" data-close aria-label="Close">✕</button></div>
    <div class="sheet-body">${body}</div></div>`;
  $('#sheet-root').append(wrap);
  document.body.classList.add('sheet-open');
  const sheet = $('.sheet', wrap);
  const close = () => closeSheet(wrap);
  wrap.addEventListener('click', (e) => {
    if (e.target === wrap || e.target.closest('[data-close]')) close();
  });
  // Swipe down on the grab handle or heading to dismiss.
  let y0 = null;
  sheet.addEventListener('touchstart', (e) => { if (sheet.scrollTop <= 0 && e.target.closest('.grab, .sheet-head')) y0 = e.touches[0].clientY; }, { passive: true });
  sheet.addEventListener('touchmove', (e) => {
    if (y0 == null) return;
    const dy = Math.max(0, e.touches[0].clientY - y0);
    sheet.style.transform = `translateY(${dy}px)`;
  }, { passive: true });
  sheet.addEventListener('touchend', (e) => {
    if (y0 == null) return;
    const dy = e.changedTouches[0].clientY - y0;
    y0 = null;
    if (dy > 90) close(); else sheet.style.transform = '';
  });
  sheetUpdate = update ? () => update(sheet, close) : null;
  onOpen?.(sheet, close);
  return { sheet, close };
}

function closeSheet(wrap) {
  const el = wrap || $('#sheet-root .sheet-backdrop');
  if (!el) return;
  el.dispatchEvent(new Event('sheet-closed'));
  el.remove();
  sheetUpdate = null;
  if (!$('#sheet-root .sheet-backdrop')) document.body.classList.remove('sheet-open');
}

function confirmSheet(title, message, label = 'OK', { danger = false } = {}) {
  return new Promise((resolve) => {
    let ok = false;
    const { sheet } = openSheet({
      title,
      body: `<div>${message}</div><div class="actions">
        <button type="button" class="btn ${danger ? 'danger' : 'primary'}" data-ok>${esc(label)}</button>
        <button type="button" class="btn ghost" data-close>Cancel</button></div>`,
    });
    $('[data-ok]', sheet).addEventListener('click', () => { ok = true; closeSheet(); });
    sheet.parentElement.addEventListener('sheet-closed', () => resolve(ok));
  });
}

// A sheet holding a form; onSubmit returns false to keep it open.
function formSheet({ title, body, submitLabel = 'Save', danger = false, onSubmit, onOpen }) {
  return openSheet({
    title,
    body: `<form novalidate>${body}<div class="form-error"></div>
      <div class="actions"><button type="submit" class="btn ${danger ? 'danger' : 'primary'}">${esc(submitLabel)}</button>
      <button type="button" class="btn ghost" data-close>Cancel</button></div></form>`,
    onOpen: (sheet, close) => {
      const form = $('form', sheet);
      form.addEventListener('submit', async (e) => {
        e.preventDefault();
        const btn = $('button[type=submit]', form);
        $('.form-error', form).textContent = '';
        btn.disabled = true;
        try {
          if ((await onSubmit(form)) !== false) close();
        } catch (err) {
          $('.form-error', form).textContent = err.message;
        } finally {
          btn.disabled = false;
        }
      });
      onOpen?.(form, close);
    },
  });
}

// ------------------------------------------------------------------ sign in
function renderAuth(setup) {
  stopLive();
  $('#app').innerHTML = `
    <form class="auth" novalidate>
      <div class="logo"><img src="/favicon.svg" alt=""><h1>pi-warmer</h1>
        <p>${setup ? 'Create the administrator account' : 'Sign in to manage your Pi-holes'}</p></div>
      <label class="field"><span>Username</span><input type="text" name="username" autocomplete="username" autocapitalize="none" autocorrect="off" spellcheck="false" required></label>
      <label class="field"><span>Password</span><input type="password" name="password" autocomplete="${setup ? 'new-password' : 'current-password'}" required></label>
      ${setup ? '<label class="field"><span>Confirm password</span><input type="password" name="confirm" autocomplete="new-password" required></label>' : ''}
      <div class="form-error"></div>
      <button class="btn primary" type="submit">${setup ? 'Create account' : 'Sign in'}</button>
      <div class="alt"><a href="/" data-desktop>Use the desktop site</a></div>
    </form>`;
  const form = $('form');
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = Object.fromEntries(new FormData(form));
    const err = $('.form-error', form);
    err.textContent = '';
    if (setup && f.password !== f.confirm) { err.textContent = "The passwords don't match."; return; }
    try {
      await api('POST', setup ? '/auth/setup' : '/auth/login', { username: f.username, password: f.password });
      boot();
    } catch (ex) {
      err.textContent = ex.message;
    }
  });
}

// ------------------------------------------------------------------ shell
const ICONS = {
  home: '<path d="M3 11l9-7 9 7v9a1 1 0 0 1-1 1h-5v-6h-6v6H4a1 1 0 0 1-1-1z"/>',
  clusters: '<path d="M12 3l9 5-9 5-9-5z"/><path d="M3 13l9 5 9-5"/><path d="M3 17.5l9 5 9-5" opacity=".5"/>',
  piholes: '<rect x="3" y="4" width="18" height="7" rx="2"/><rect x="3" y="13" width="18" height="7" rx="2"/><path d="M7 7.5h.01M7 16.5h.01"/>',
  alerts: '<path d="M6 16V11a6 6 0 0 1 12 0v5l2 2H4z"/><path d="M10 20a2 2 0 0 0 4 0"/>',
  more: '<circle cx="5" cy="12" r="1.3"/><circle cx="12" cy="12" r="1.3"/><circle cx="19" cy="12" r="1.3"/>',
};
const TABS = [['home', 'Home'], ['clusters', 'Clusters'], ['piholes', 'Pi-holes'], ['alerts', 'Alerts'], ['more', 'More']];

const VIEWS = {
  home: { title: 'pi-warmer', tab: 'home', render: renderHome, live: true },
  clusters: { title: 'Clusters', tab: 'clusters', render: renderClusters, live: true },
  piholes: { title: 'Pi-holes', tab: 'piholes', render: renderPiholes, live: true },
  alerts: { title: 'Alerts', tab: 'alerts', render: renderAlerts },
  more: { title: 'More', tab: 'more', render: renderMore },
  insights: { title: 'Insights', tab: 'more', back: 'more', render: renderInsights },
  backups: { title: 'Backups', tab: 'more', back: 'more', render: renderBackups },
  activity: { title: 'Activity', tab: 'more', back: 'more', render: renderActivity },
  updates: { title: 'Updates', tab: 'more', back: 'more', render: renderUpdates },
};

function renderShell() {
  $('#app').innerHTML = `
    <header class="top">
      <a class="btn icon ghost back" id="back" href="#/more" aria-label="Back" hidden>‹</a>
      <img src="/favicon.svg" alt="" id="logo">
      <h1 id="title">pi-warmer</h1>
      <span class="live" id="live"><i></i><span>Offline</span></span>
    </header>
    <div class="conn" id="conn" hidden role="alert"></div>
    <main class="view" id="view"></main>
    <nav class="tabbar">${TABS.map(([k, label]) => `<a href="#/${k}" data-tab="${k}">
      <svg viewBox="0 0 24 24" aria-hidden="true">${ICONS[k]}</svg>${label}<span class="tab-dot" hidden></span></a>`).join('')}</nav>`;
  drawBadges();
}

function route() {
  if (!S.user) return;
  const parts = (location.hash.replace(/^#\/?/, '') || 'home').split('/');
  const name = VIEWS[parts[0]] ? parts[0] : 'home';
  const v = VIEWS[name];
  const changed = S.view !== name || S.arg !== (parts[1] || null);
  S.view = name;
  S.arg = parts[1] || null;
  closeSheet();
  for (const a of $$('.tabbar a')) a.classList.toggle('on', a.dataset.tab === v.tab);
  $('#title').textContent = v.title;
  $('#back').hidden = !v.back;
  $('#logo').hidden = !!v.back;
  document.title = name === 'home' ? 'pi-warmer' : `${v.title} · pi-warmer`;
  if (changed) {
    // A fresh container per screen, so listeners from the last screen don't linger.
    const fresh = document.createElement('main');
    fresh.className = 'view';
    fresh.id = 'view';
    $('#view').replaceWith(fresh);
    window.scrollTo(0, 0);
  }
  v.render($('#view'), S.arg);
}

// Snapshot-driven views redraw when new data arrives.
function onSnapshot() {
  drawBadges();
  if (VIEWS[S.view]?.live) VIEWS[S.view].render($('#view'), S.arg, true);
  sheetUpdate?.();
}

function drawBadges() {
  const set = (tab, text, cls = '') => {
    const dot = $(`.tabbar a[data-tab=${tab}] .tab-dot`);
    if (!dot) return;
    dot.hidden = !text;
    dot.className = `tab-dot dot ${cls}`;
    dot.textContent = text === true ? '' : text || '';
  };
  set('alerts', S.alertCount ? (S.alertCount > 99 ? '99+' : String(S.alertCount)) : '');
  set('more', S.updateAvailable, 'blue');
}

// ------------------------------------------------------------------ live data
function setLive(on) {
  const el = $('#live');
  if (!el) return;
  el.classList.toggle('on', on);
  $('span', el).textContent = on ? 'Live' : 'Reconnecting';
}

function startLive() {
  stopLive();
  const es = new EventSource('/api/events');
  S.es = es;
  es.addEventListener('open', () => setLive(true));
  es.addEventListener('error', () => {
    setLive(false);
    connLost('The connection to the server was lost.');
    if (es.readyState === EventSource.CLOSED) scheduleReconnect();
  });
  es.addEventListener('snapshot', (e) => {
    S.snapshot = JSON.parse(e.data);
    connAlive();
    onSnapshot();
  });
  es.addEventListener('alerts', (e) => {
    const n = JSON.parse(e.data).active;
    const changed = n !== S.alertCount;
    S.alertCount = n;
    drawBadges();
    if (changed && S.view === 'alerts') renderAlerts($('#view'));
    if (changed && S.view === 'home') renderHome($('#view'), null, true);
  });
  es.addEventListener('update', (e) => {
    S.updateAvailable = !!JSON.parse(e.data).available;
    drawBadges();
  });
  es.addEventListener('cluster-status', (e) => {
    const d = JSON.parse(e.data);
    const c = S.snapshot?.clusters.find((x) => x.id === d.clusterId);
    if (c) Object.assign(c, d);
    onSnapshot();
  });
  es.addEventListener('sync-progress', (e) => {
    const d = JSON.parse(e.data);
    if (d.phase) S.progress[d.instanceId] = d.phase;
    else delete S.progress[d.instanceId];
    if (S.view === 'home') drawMap();
    for (const el of $$(`[data-phase="${d.instanceId}"]`)) el.textContent = d.phase || '';
  });
  es.addEventListener('sync-done', (e) => {
    const d = JSON.parse(e.data);
    const name = S.snapshot?.clusters.find((c) => c.id === d.clusterId)?.name || 'Cluster';
    if (d.trigger === 'auto' && !d.changed && d.status !== 'error') return;
    const msg = {
      ok: `${name} synced`, 'in-sync': `${name} was already in sync`,
      partial: `${name} synced with errors. See Activity.`, error: `${name} didn't sync${d.error ? `: ${d.error}` : ''}`,
    }[d.status] || `${name}: ${d.status}`;
    toast(msg, d.status === 'error' ? 'err' : d.status === 'partial' ? 'warn' : 'ok');
    if (S.view === 'activity') renderActivity($('#view'));
  });
  es.addEventListener('backup-done', (e) => {
    const d = JSON.parse(e.data);
    if (!d.ok) toast(`Scheduled backup${d.cluster ? ` of ${d.cluster}` : ''} failed: ${d.error}`, 'err', 8000);
    if (S.view === 'backups') loadBackups();
  });
  es.addEventListener('restore-done', (e) => {
    const d = JSON.parse(e.data);
    toast(d.ok ? `${d.target} restored` : `Couldn't restore ${d.target}: ${d.error}`, d.ok ? 'ok' : 'err', 8000);
    if (S.view === 'backups') loadBackups();
    if (S.view === 'activity') renderActivity($('#view'));
  });
}

function stopLive() {
  S.es?.close();
  S.es = null;
}

// Data is only trustworthy while snapshots keep arriving: warn when they stop.
function connAlive() {
  S.lastMsgAt = Date.now();
  if (!S.connLost) return;
  S.connLost = false;
  document.body.classList.remove('stale');
  $('#conn')?.setAttribute('hidden', '');
  toast('Reconnected', 'ok', 2500);
  if (!VIEWS[S.view]?.live) { S.view = null; route(); } // reload the screen's data
}

function connLost(reason) {
  if (!S.user) return;
  if (!S.connLost) {
    S.connLost = true;
    S.lostReason = reason;
    document.body.classList.add('stale');
  }
  const el = $('#conn');
  if (!el) return;
  const asOf = S.snapshot?.ts;
  el.innerHTML = `<b>Can't reach pi-warmer.</b> ${esc(S.lostReason || '')} ${asOf ? `Showing data from ${ago(asOf)}.` : ''} <span class="dim">Reconnecting…</span>`;
  el.hidden = false;
}

let reconnectTimer = null;
function scheduleReconnect() {
  clearTimeout(reconnectTimer);
  reconnectTimer = setTimeout(async () => {
    try {
      const st = await api('GET', '/auth/status');
      if (!st.user) { boot(); return; }
      startLive();
    } catch {
      scheduleReconnect();
    }
  }, 3000);
}

setInterval(() => {
  if (!S.user || !S.es) return;
  const limit = Math.max(15000, (S.snapshot?.pollInterval || 5) * 3000);
  if (S.lastMsgAt && Date.now() - S.lastMsgAt > limit) connLost('The server stopped sending updates.');
  else if (S.connLost) connLost(S.lostReason);
}, 2000);

// Phones drop the event stream when the app is in the background; reconnect on return.
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && S.user && (!S.es || S.es.readyState === EventSource.CLOSED)) startLive();
});

window.addEventListener('pw:network-error', () => connLost("The server isn't responding."));
window.addEventListener('pw:unauthorized', () => { if (S.user) { S.user = null; boot(); } });

// ------------------------------------------------------------------ shared status helpers
const inst = (id) => S.snapshot?.instances.find((i) => i.id === id);
const clusterOf = (id) => S.snapshot?.clusters.find((c) => c.id === id);

function clusterState(c) {
  const drift = c.drift || {};
  if (c.syncing) return { badge: '<span class="badge busy">Syncing</span>', level: 0 };
  if (c.error) return { badge: '<span class="badge err">Error</span>', level: 2 };
  if (Object.values(drift).some((d) => d.error || d.parts?.length) || c.pair?.error || c.pair?.parts?.length) return { badge: '<span class="badge warn">Needs attention</span>', level: 1 };
  if (c.checkedAt) return { badge: '<span class="badge ok">In sync</span>', level: 0 };
  return { badge: '<span class="badge muted">Not checked</span>', level: 0 };
}

function piholeStatus(d) {
  if (!d.enabled) return '<span class="badge muted">Disabled</span>';
  if (!d.online) return '<span class="badge err">Offline</span>';
  if (d.refusing) return '<span class="badge err">Refusing</span>';
  if (d.dns && !d.dns.ok) return '<span class="badge err">DNS down</span>';
  return '<span class="badge ok">Online</span>';
}

function memberBadge(c, m) {
  const d = (c.drift || {})[m.id];
  if (m.role === 'master') return masterBadge();
  if (!m.online) return '<span class="badge err">Offline</span>';
  if (m.refusing) return '<span class="badge err">Refusing</span>';
  if (d?.error) return '<span class="badge err">Error</span>';
  if (d?.parts?.length) return '<span class="badge warn">Drift</span>';
  if (d) return '<span class="badge ok">In sync</span>';
  return '<span class="badge muted">Not checked</span>';
}

const membersOf = (c) => (S.snapshot?.instances || []).filter((i) => i.clusterId === c.id)
  .sort((a, b) => (a.role === 'master' ? -1 : b.role === 'master' ? 1 : a.name.localeCompare(b.name)));

function loadingView(root) {
  root.innerHTML = '<div class="empty">Loading…</div>';
}

// ------------------------------------------------------------------ home
function renderHome(root) {
  const s = S.snapshot;
  if (!s) { loadingView(root); return; }
  const t = s.totals;
  if (!s.instances.length) {
    root.innerHTML = `<div class="card empty"><h3>No Pi-holes yet</h3>
      <p>Add your Pi-holes and clusters on the desktop site. Setup has more steps than fit comfortably on a phone.</p>
      <a class="btn primary" href="/" data-desktop>Open the desktop site</a></div>`;
    return;
  }
  const items = [];
  if (S.alertCount) items.push({ href: '#/alerts', title: `${plural(S.alertCount, 'active alert')}`, sub: 'Tap to see what is wrong', badge: '<span class="badge err">Alert</span>' });
  for (const d of s.instances) {
    if (!d.enabled) continue;
    if (!d.online) items.push({ inst: d.id, title: d.name, sub: d.error || 'Not responding', badge: '<span class="badge err">Offline</span>' });
    else if (d.refusing) items.push({ inst: d.id, title: d.name, sub: `Refusing ${Math.round(d.refusing.ratio * 100)}% of new queries`, badge: '<span class="badge err">Refusing</span>' });
    else if (d.dns && !d.dns.ok) items.push({ inst: d.id, title: d.name, sub: `DNS: ${d.dns.error}`, badge: '<span class="badge err">DNS down</span>' });
    else if (d.throttled) items.push({ inst: d.id, title: d.name, sub: `Rate-limiting ${d.throttled.map((x) => x.name || x.ip).join(', ')}`, badge: '<span class="badge warn">Rate limit</span>' });
  }
  for (const c of s.clusters) {
    const st = clusterState(c);
    if (!st.level) continue;
    const drifting = Object.values(c.drift || {}).filter((d) => d.parts?.length).length;
    const sub = c.error || (drifting ? `${plural(drifting, 'replica')} out of sync` : c.pair?.error || (c.pair?.parts?.length ? 'Differs from its source cluster' : 'Unreachable member'));
    items.push({ href: `#/clusters/${c.id}`, title: c.name, sub, badge: st.badge });
  }
  if (S.updateAvailable) items.push({ href: '#/updates', title: 'pi-warmer update', sub: 'A new version is available', badge: '<span class="badge upd plain">Update</span>' });
  if (t.updates) items.push({ href: '#/piholes', title: `Pi-hole update${t.updates === 1 ? '' : 's'}`, sub: `${plural(t.updates, 'Pi-hole')} can be updated`, badge: '<span class="badge upd plain">Update</span>' });

  const synced = s.clusters.filter((c) => c.checkedAt && !c.error && !Object.values(c.drift || {}).some((d) => d.error || d.parts?.length)).length;
  // Build the page once; live updates refresh the parts.
  if (!$('#home-map', root)) {
    root.innerHTML = `
      <div class="stats" id="home-stats"></div>
      <div class="sec"><h2>Needs attention</h2></div>
      <div id="home-attn"></div>
      <div class="sec"><h2>Clusters</h2><span class="small muted" id="home-synced"></span></div>
      <div id="home-map" class="cmap"></div>
      <div class="legend">
        <span><i class="fat"></i>Thicker, brighter line = more queries</span>
        <span><i class="dash" data-color="#39ff88"></i>In sync</span><span><i class="dash" data-color="#ffb020"></i>Drift</span><span><i class="dash" data-color="#ff3860"></i>Error</span><span><i class="dash" data-color="#e1faff"></i>Syncing</span>
      </div>
      <p class="small dim center">Tap a Pi-hole or a cluster for details.</p>`;
    paint(root);
    bindInstanceTaps(root);
  }
  $('#home-stats', root).innerHTML = `
    <div class="stat"><b>${fmtRate(t.qpm)}</b><span>Queries / min</span></div>
    <div class="stat mag"><b>${pct(t.blockedPct)}</b><span>Blocked (24h)</span></div>
    <div class="stat"><b>${num(t.queries)}</b><span>Queries (24h)</span></div>
    <div class="stat lime"><b>${t.online}/${t.instances}</b><span>Pi-holes online</span></div>`;
  $('#home-attn', root).innerHTML = items.length ? `<div class="card flush"><div class="rows">${items.map((x) => `
      ${x.inst ? `<button type="button" class="row" data-inst="${x.inst}">` : `<a class="row" href="${x.href}">`}
        <div class="grow"><div class="name">${esc(x.title)}</div><div class="sub">${esc(x.sub)}</div></div>${x.badge}<span class="chev">›</span>
      ${x.inst ? '</button>' : '</a>'}`).join('')}</div></div>`
    : '<div class="card"><span class="badge ok">All good</span> <span class="muted small">Every Pi-hole is online and every cluster is in sync.</span></div>';
  $('#home-synced', root).textContent = s.clusters.length ? `${synced}/${s.clusters.length} clusters in sync` : '';
  drawMap();
}

// ------------------------------------------------------------------ cluster map
function drawMap() {
  const el = $('#home-map');
  if (el && S.snapshot) drawClusterMap(el, S.snapshot, { progress: S.progress, badge: (c) => clusterState(c).badge });
}
// The map is sized to the screen, so redraw it when the phone rotates.
let mapResize = 0;
addEventListener('resize', () => {
  clearTimeout(mapResize);
  mapResize = setTimeout(() => { if (S.view === 'home') drawMap(); }, 150);
});

function bindInstanceTaps(root) {
  if (root.dataset.instBound) return;
  root.dataset.instBound = '1';
  root.addEventListener('click', (e) => {
    const b = e.target.closest('[data-inst]');
    if (b && root.contains(b)) piholeSheet(Number(b.dataset.inst));
  });
}

// ------------------------------------------------------------------ clusters
let clusterRows = []; // from /api/clusters: schedules, last backup, pairing scope
async function fetchClusterRows() {
  clusterRows = await api('GET', '/clusters').catch(() => clusterRows);
}

function renderClusters(root, arg, fromSnapshot) {
  const s = S.snapshot;
  if (!s) { loadingView(root); return; }
  if (!fromSnapshot) fetchClusterRows().then(() => { if (S.view === 'clusters') drawClusters(root); });
  drawClusters(root);
  if (!fromSnapshot && arg) {
    const el = $(`[data-cluster="${CSS.escape(arg)}"]`, root);
    if (el) requestAnimationFrame(() => el.scrollIntoView({ block: 'start' }));
  }
}

function drawClusters(root) {
  const s = S.snapshot;
  if (!s.clusters.length) {
    root.innerHTML = `<div class="card empty"><h3>No clusters</h3><p>Create clusters on the desktop site: choose a primary Pi-hole and the replicas that copy it.</p>
      <a class="btn" href="/#/clusters" data-desktop>Open the desktop site</a></div>`;
    return;
  }
  root.innerHTML = `<p class="lead">In each cluster, the replicas copy the primary's settings.</p>${s.clusters.map(clusterCard).join('')}`;
  paint(root);
  bindClusterActions(root);
}

function clusterCard(c) {
  const members = membersOf(c);
  const row = clusterRows.find((x) => x.id === c.id);
  const master = members.find((m) => m.role === 'master');
  const hasSlaves = members.some((m) => m.role !== 'master');
  const canSync = master && (hasSlaves || !!c.pairSourceId) && !c.syncing;
  const qpm = members.reduce((a, i) => a + i.qpm, 0);
  const pairSrc = c.pairSourceId ? clusterOf(c.pairSourceId) : null;
  const pair = c.pair ? (c.pair.error ? `<span class="err-text">${esc(c.pair.error)}</span>`
    : c.pair.parts?.length ? `<span class="warn-text">differs: ${esc(c.pair.parts.map(partLabel).join(', '))}</span>` : '<span class="ok-text">in sync</span>') : '';
  return `<section class="card accent" data-cluster="${c.id}" data-color="${esc(c.color)}">
    <div class="card-head"><div><h3>${esc(c.name)}</h3>
      <div class="meta"><span class="nw">${c.syncMode === 'auto' ? 'Automatic' : 'Manual'}</span> · <span class="nw">${countdown(c.nextCheckAt, c.syncing)}</span> · <span class="nw">${fmtRate(qpm)} q/m</span></div></div>
      ${clusterState(c).badge}</div>
    ${c.error ? `<div class="notice err note"><b>Error</b> ${esc(c.error)}</div>` : ''}
    ${pairSrc ? `<div class="small muted note">Copies from <b>${esc(pairSrc.name)}</b>${pair ? ` · ${pair}` : ''}</div>` : ''}
    ${c.versions?.mixed?.length ? `<div class="notice warn note"><b>Mixed Pi-hole versions</b><div class="small">${mixedText(c.versions).map(esc).join('<br>')}</div></div>` : ''}
    <div class="members rows">${members.map((m) => {
      const d = (c.drift || {})[m.id];
      const sub = m.role === 'master' ? 'Other members copy this one'
        : d?.error ? d.error : d?.parts?.length ? `Differs: ${d.parts.map(partLabel).join(', ')}` : m.online ? `${fmtRate(m.qpm)} q/m` : (m.error || 'Offline');
      return `<button type="button" class="row" data-inst="${m.id}">
        <div class="grow"><div class="name">${esc(m.name)}</div><div class="sub">${esc(sub)} <span class="phase" data-phase="${m.id}">${esc(S.progress[m.id] || '')}</span></div></div>
        ${memberBadge(c, m)}<span class="chev">›</span></button>`;
    }).join('') || '<div class="row"><span class="muted small">No Pi-holes in this cluster</span></div>'}</div>
    <dl class="kv small">
      <dt>Last sync</dt><dd>${c.lastSyncAt ? `${ago(c.lastSyncAt)} (${esc((RESULT_LABEL[c.lastSyncStatus] || c.lastSyncStatus || '').toLowerCase())})` : 'Never'}</dd>
      <dt>Checked</dt><dd>${ago(c.checkedAt)}</dd>
      ${row ? `<dt>Backups</dt><dd>${row.backup_schedule === 'off' ? 'Not scheduled' : `${SCHEDULE_LABEL[row.backup_schedule]}, next ${until(row.next_backup_at)}`}</dd>` : ''}
    </dl>
    <div class="btn-row">
      <button type="button" class="btn primary" data-act="sync" ${canSync ? '' : 'disabled'}>Sync now</button>
      <button type="button" class="btn" data-act="check" ${c.syncing ? 'disabled' : ''}>Check</button>
      <button type="button" class="btn icon" data-act="more" aria-label="More actions for ${esc(c.name)}">⋯</button>
    </div>
  </section>`;
}

function bindClusterActions(root) {
  bindInstanceTaps(root);
  if (root.dataset.clusterBound) return;
  root.dataset.clusterBound = '1';
  root.addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-act]');
    if (!btn || !root.contains(btn) || S.view !== 'clusters') return;
    const c = clusterOf(Number(btn.closest('[data-cluster]')?.dataset.cluster));
    if (!c) return;
    try {
      if (btn.dataset.act === 'sync') {
        btn.disabled = true;
        await api('POST', `/clusters/${c.id}/sync`, { force: false });
        toast(`Syncing ${c.name}…`);
      } else if (btn.dataset.act === 'check') {
        btn.disabled = true;
        btn.textContent = 'Checking…';
        await api('POST', `/clusters/${c.id}/check`);
        toast(`${c.name} checked`, 'ok', 2000);
        renderClusters(root, null, true);
      } else if (btn.dataset.act === 'more') {
        clusterMoreSheet(c);
      }
    } catch (err) {
      toast(err.message, 'err');
      btn.disabled = false;
    }
  });
}

function clusterMoreSheet(c) {
  const members = membersOf(c);
  const master = members.find((m) => m.role === 'master');
  const canSync = master && (members.length > 1 || !!c.pairSourceId) && !c.syncing;
  const { sheet, close } = openSheet({
    title: c.name,
    body: `<div class="btn-col">
      <button type="button" class="btn" data-q="force" ${canSync ? '' : 'disabled'}>Full sync…</button>
      <button type="button" class="btn" data-q="backup" ${master ? '' : 'disabled'}>Back up primary${master ? ` (${esc(master.name)})` : ''}</button>
      <a class="btn" href="#/backups${master ? `/${master.id}` : ''}">View backups</a>
      <a class="btn ghost" href="/#/clusters" data-desktop>Edit on the desktop site</a></div>
      <p class="small dim mt">Full sync copies everything in the sync scope, even items that already match.</p>`,
  });
  sheet.addEventListener('click', async (e) => {
    const b = e.target.closest('[data-q]');
    if (!b) return;
    if (b.dataset.q === 'force') {
      close();
      if (!(await confirmSheet('Full sync', `Copy everything in the sync scope from the primary of <b>${esc(c.name)}</b> to every replica, including items that already match? Each replica is backed up first.`, 'Full sync', { danger: true }))) return;
      try {
        await api('POST', `/clusters/${c.id}/sync`, { force: true });
        toast(`Syncing ${c.name}…`);
      } catch (err) { toast(err.message, 'err'); }
    }
    if (b.dataset.q === 'backup') {
      close();
      await takeBackup(master.id, master.name);
    }
  });
}

async function takeBackup(id, name) {
  try {
    toast(`Backing up ${name}…`);
    await api('POST', `/instances/${id}/backups`, {});
    toast(`${name} backed up`, 'ok');
    if (S.view === 'backups') loadBackups();
  } catch (err) {
    toast(`Couldn't back up ${name}: ${err.message}`, 'err', 7000);
  }
}

// ------------------------------------------------------------------ Pi-holes
function renderPiholes(root) {
  const s = S.snapshot;
  if (!s) { loadingView(root); return; }
  if (!s.instances.length) {
    root.innerHTML = `<div class="card empty"><h3>No Pi-holes</h3><p>Add Pi-holes on the desktop site.</p>
      <a class="btn" href="/#/instances" data-desktop>Open the desktop site</a></div>`;
    return;
  }
  const list = [...s.instances].sort((a, b) => a.name.localeCompare(b.name));
  root.innerHTML = `<div class="card flush"><div class="rows">${list.map((d) => {
    const c = clusterOf(d.clusterId);
    const where = c ? `${c.name} · ${roleName(d.role)}` : 'No cluster';
    const sub = !d.enabled ? 'Monitoring is off'
      : !d.online ? (d.error || 'Offline')
      : `${where} · ${pct(d.blockedPct)} blocked`;
    return `<button type="button" class="row" data-inst="${d.id}">
      <div class="grow"><div class="name">${d.role === 'master' ? CROWN : ''} ${esc(d.name)}</div><div class="sub">${esc(sub)}</div></div>
      <div class="end">${piholeStatus(d)}<span class="small mono muted">${d.online ? `${fmtRate(d.qpm)} q/m` : ''}</span></div>
      <span class="chev">›</span></button>`;
  }).join('')}</div></div>
  <p class="small dim center">Add, edit and remove Pi-holes on the <a href="/#/instances" data-desktop>desktop site</a>.</p>`;
  bindInstanceTaps(root);
}

function piholeBody(d) {
  const cl = clusterOf(d.clusterId);
  const drift = cl?.drift?.[d.id];
  const p = d.dns;
  return `
    <div class="badges">
      ${piholeStatus(d)}
      ${d.role === 'master' ? masterBadge() : d.role ? '<span class="badge info">Replica</span>' : ''}
      ${updateBadge(d.version)}
      ${d.blocking && d.blocking !== 'enabled' ? `<span class="badge warn">Blocking ${esc(d.blocking)}</span>` : ''}
    </div>
    ${d.error && d.enabled ? `<p class="err-text small mt">${esc(d.error)}</p>` : ''}
    ${d.throttled ? `<p class="warn-text small mt">Rate-limited client${d.throttled.length > 1 ? 's' : ''}: ${d.throttled.map((t) => `${esc(t.name || t.ip)}${t.count != null ? ` (${num(t.count)} ${t.rateLimited ? 'queries' : 'refused'}/min)` : ''}`).join(', ')}.</p>` : ''}
    ${d.refusing ? `<p class="err-text small mt">Refusing ${Math.round(d.refusing.ratio * 100)}% of new queries (${num(d.refusing.count)} in ${d.refusing.windowSec}s).${d.refusing.topClient ? ` Most refused: ${esc(d.refusing.topClient.name || d.refusing.topClient.ip)}.` : ''}</p>` : ''}
    ${d.version?.updateAvailable ? `<div class="notice mt"><b>Update available</b><div class="small">${d.version.updates.map(esc).join('<br>')}</div><div class="dim small">${esc(UPDATE_HOW)}</div></div>` : ''}
    <dl class="kv">
      <dt>Cluster</dt><dd>${cl ? `${esc(cl.name)} · ${roleName(d.role)}` : '—'}</dd>
      ${drift ? `<dt>Sync</dt><dd>${drift.error ? 'Unreachable' : drift.parts.length ? `Differs: ${esc(drift.parts.map(partLabel).join(', '))}` : 'In sync'}</dd>` : ''}
      <dt>Live rate</dt><dd class="mono">${fmtRate(d.qpm)} q/m</dd>
      <dt>Queries 24h</dt><dd class="mono">${num(d.total)}</dd>
      <dt>Blocked 24h</dt><dd class="mono">${num(d.blocked)} (${pct(d.blockedPct)})</dd>
      <dt>Cached</dt><dd class="mono">${num(d.cached)}</dd>
      <dt>Forwarded</dt><dd class="mono">${num(d.forwarded)}</dd>
      <dt>Active clients</dt><dd class="mono">${d.activeClients}</dd>
      <dt>Gravity domains</dt><dd class="mono">${num(d.gravityDomains)}</dd>
      <dt>Gravity updated</dt><dd>${ago(d.gravityUpdated)}</dd>
      <dt>Version</dt><dd class="small">${esc(versionText(d.version))}</dd>
      <dt>API latency</dt><dd class="mono">${d.latencyMs ?? '—'} ms</dd>
      <dt>DNS probe</dt><dd>${!p ? '<span class="dim">Not run yet</span>' : p.ok ? `${p.ms} ms` : `<span class="err-text">${esc(p.error)}</span>`}</dd>
      ${p?.upstream ? `<dt>New lookups</dt><dd>${p.upstream.ok ? `${p.upstream.ms} ms` : `<span class="err-text">${esc(p.upstream.error)}</span>`}</dd>` : ''}
      <dt>Last seen</dt><dd>${ago(d.lastSeen)}</dd>
    </dl>
    <div class="actions">
      ${d.role === 'slave' && cl ? '<button type="button" class="btn" data-a="promote">Make primary…</button>' : ''}
      <button type="button" class="btn" data-a="backup">Back up now</button>
      <a class="btn" href="#/backups/${d.id}">Backups</a>
      <a class="btn ghost" href="${esc(d.url)}/admin/" target="_blank" rel="noopener noreferrer">Open Pi-hole admin ↗</a>
    </div>`;
}

function piholeSheet(id) {
  const d = inst(id);
  if (!d) return;
  openSheet({
    title: d.name,
    body: piholeBody(d),
    onOpen: (sheet, close) => {
      sheet.addEventListener('click', async (e) => {
        const b = e.target.closest('[data-a]');
        if (!b) return;
        const cur = inst(id);
        if (!cur) return;
        if (b.dataset.a === 'backup') { b.disabled = true; await takeBackup(cur.id, cur.name); b.disabled = false; }
        if (b.dataset.a === 'promote') { close(); promoteToMaster(cur.id); }
      });
    },
    update: (sheet, close) => {
      const cur = inst(id);
      if (!cur) { close(); return; }
      $('.sheet-body', sheet).innerHTML = piholeBody(cur);
    },
  });
}

async function promoteToMaster(id) {
  const d = inst(id);
  const c = d && clusterOf(d.clusterId);
  if (!c) return;
  const old = S.snapshot.instances.find((i) => i.clusterId === c.id && i.role === 'master');
  const drift = c.drift?.[id];
  const msg = `<p><b>${esc(d.name)}</b> becomes the primary of <b>${esc(c.name)}</b>${old ? `, and <b>${esc(old.name)}</b> becomes a replica` : ''}.</p>
    <p>The other members then copy ${esc(d.name)}${c.syncMode === 'auto' ? ' at the next check' : ' the next time you sync'}.</p>
    ${drift?.parts?.length ? `<p class="warn-text">${esc(d.name)} differs from ${esc(old?.name || 'the primary')} (${esc(drift.parts.map(partLabel).join(', '))}). Its settings will overwrite the others. To keep the current settings, sync the cluster first.</p>` : ''}
    ${!d.online ? '<p class="err-text">This Pi-hole is offline.</p>' : ''}`;
  if (!(await confirmSheet('Make primary', msg, 'Make primary'))) return;
  try {
    await api('PUT', `/instances/${id}`, { cluster_id: c.id, role: 'master' });
    toast(`${d.name} is now the primary of ${c.name}`, 'ok');
  } catch (err) {
    toast(err.message, 'err');
  }
}

// ------------------------------------------------------------------ alerts
async function renderAlerts(root) {
  if (!root.querySelector('#alerts-active')) loadingView(root);
  const data = await api('GET', '/alerts').catch((err) => { root.innerHTML = `<div class="card err-text">${esc(err.message)}</div>`; return null; });
  if (!data || S.view !== 'alerts') return;
  const row = (a, resolved) => `<div class="row alert">
    <span class="sev ${esc(a.severity)}"></span>
    <div class="grow"><div class="name">${esc(a.title)}</div>${a.detail ? `<div class="sub">${esc(a.detail)}</div>` : ''}
      <div class="sub dim">${resolved ? `${when(a.opened_at)} · lasted ${duration(a.resolved_at - a.opened_at)}` : `Since ${when(a.opened_at)} (${ago(a.opened_at)})`}</div></div>
    <span class="badge plain ${SEV_BADGE[a.severity] || 'info'}">${esc(SEV_LABEL[a.severity] || a.severity)}</span></div>`;
  root.innerHTML = `
    <div class="sec"><h2>Active${data.active.length ? ` (${data.active.length})` : ''}</h2></div>
    <div class="card flush" id="alerts-active">${data.active.length ? `<div class="rows">${data.active.map((a) => row(a, false)).join('')}</div>`
      : '<div class="row"><span class="badge ok">All clear</span><span class="muted small">No active alerts</span></div>'}</div>
    <div class="sec"><h2>History</h2>${data.history.length ? '<button type="button" class="btn sm ghost" id="hist-clear">Clear</button>' : ''}</div>
    <div class="card flush">${data.history.length ? `<div class="rows">${data.history.map((a) => row(a, true)).join('')}</div>` : '<div class="row muted small">No resolved alerts</div>'}</div>
    <p class="small dim center">Alert rules and notification channels are set on the <a href="/#/alerts" data-desktop>desktop site</a>.</p>`;
  $('#hist-clear', root)?.addEventListener('click', async () => {
    if (!(await confirmSheet('Clear history', 'Delete all resolved alerts from the history?', 'Clear history', { danger: true }))) return;
    try { await api('POST', '/alerts/clear'); renderAlerts(root); } catch (err) { toast(err.message, 'err'); }
  });
}

// ------------------------------------------------------------------ more
function renderMore(root) {
  const items = [
    ['#/insights', 'Insights', 'Top domains and clients for the last 24 hours'],
    ['#/backups', 'Backups', 'Back up, restore, pin and download'],
    ['#/activity', 'Activity', 'Syncs, restores, DNS edits and scheduled backups'],
    ['#/updates', 'Updates', S.updateAvailable ? 'A pi-warmer update is available' : 'pi-warmer version and updates'],
  ];
  root.innerHTML = `
    <div class="card flush"><div class="rows">${items.map(([href, t, sub]) => `<a class="row" href="${href}">
      <div class="grow"><div class="name">${t}</div><div class="sub">${esc(sub)}</div></div>
      ${href === '#/updates' && S.updateAvailable ? '<span class="badge upd plain">New</span>' : ''}<span class="chev">›</span></a>`).join('')}</div></div>
    <div class="sec"><h2>Desktop only</h2></div>
    <div class="card"><p class="small muted m0">The full network map (sites and upstreams), DNS records, adding and editing Pi-holes, clusters and sites, alert rules and channels, backup schedules and settings are on the desktop site.</p>
      <a class="btn block mt" href="/" data-desktop>Open the desktop site</a></div>
    <div class="sec"><h2>Account</h2></div>
    <div class="card"><div class="small muted">Signed in as <b>${esc(S.user.username)}</b></div>
      <button type="button" class="btn block mt" id="logout">Sign out</button></div>`;
  $('#logout', root).addEventListener('click', async () => {
    await api('POST', '/auth/logout').catch(() => {});
    S.user = null;
    location.hash = '';
    boot();
  });
}

// ------------------------------------------------------------------ insights
const INS = { scope: '', tab: 'topDomains', data: null, timer: null };
const INS_TABS = [['topDomains', 'Domains'], ['topBlocked', 'Blocked'], ['topClients', 'Clients'], ['topBlockedClients', 'Blocked clients']];

async function renderInsights(root) {
  clearInterval(INS.timer);
  const clusters = S.snapshot?.clusters || await api('GET', '/clusters').catch(() => []);
  root.innerHTML = `
    <div class="toolbar">
      <select id="ins-scope" aria-label="Scope"><option value="">All clusters</option>
        ${clusters.map((c) => `<option value="${c.id}" ${String(c.id) === INS.scope ? 'selected' : ''}>${esc(c.name)}</option>`).join('')}</select>
      <button type="button" class="btn" id="ins-refresh">Refresh</button>
    </div>
    <div id="ins-body"><div class="empty">Loading…</div></div>`;
  const load = async (force) => {
    try {
      INS.data = await api('GET', `/insights?${INS.scope ? `cluster=${INS.scope}&` : ''}${force ? 'refresh=1' : ''}`);
      if (S.view === 'insights') drawInsights();
    } catch (err) {
      if (S.view === 'insights') $('#ins-body').innerHTML = `<div class="card err-text">${esc(err.message)}</div>`;
    }
  };
  $('#ins-scope', root).addEventListener('change', (e) => { INS.scope = e.target.value; $('#ins-body').innerHTML = '<div class="empty">Loading…</div>'; load(false); });
  $('#ins-refresh', root).addEventListener('click', async (e) => { e.target.disabled = true; await load(true); e.target.disabled = false; });
  root.addEventListener('click', (e) => {
    const b = e.target.closest('[data-ins-tab]');
    if (!b || S.view !== 'insights') return;
    INS.tab = b.dataset.insTab;
    drawInsights();
  });
  INS.timer = setInterval(() => { if (S.view === 'insights') load(false); else clearInterval(INS.timer); }, 60000);
  await load(false);
}

function drawInsights() {
  const data = INS.data;
  const body = $('#ins-body');
  if (!data || !body) return;
  if (!data.nodes.length) { body.innerHTML = '<div class="card muted">No Pi-holes to show.</div>'; return; }
  const bad = data.nodes.filter((n) => !n.ok);
  const typeTotal = data.queryTypes.reduce((a, t) => a + t.count, 0) || 1;
  const rows = (data[INS.tab] || []).slice(0, 25);
  const max = Math.max(1, ...rows.map((r) => r.count));
  const blocked = INS.tab === 'topBlocked' || INS.tab === 'topBlockedClients';
  body.innerHTML = `
    <div class="stats">
      <div class="stat"><b>${num(data.totals.queries)}</b><span>Queries (24h)</span></div>
      <div class="stat mag"><b>${num(data.totals.blocked)}</b><span>Blocked</span></div>
      <div class="stat"><b>${pct(data.totals.queries ? (data.totals.blocked / data.totals.queries) * 100 : 0)}</b><span>Blocked (%)</span></div>
      <div class="stat lime"><b>${data.nodes.length - bad.length}/${data.nodes.length}</b><span>Reporting</span></div>
    </div>
    ${bad.length ? `<div class="notice warn mt"><b>Missing data</b> <span class="small">Couldn't read ${bad.map((n) => esc(n.name)).join(', ')}.</span></div>` : ''}
    <div class="sec"><h2>Top 25</h2><span class="small dim">updated ${ago(data.at)}</span></div>
    <div class="seg" role="tablist">${INS_TABS.map(([k, l]) => `<button type="button" role="tab" data-ins-tab="${k}" class="${k === INS.tab ? 'on' : ''}" aria-selected="${k === INS.tab}">${l}</button>`).join('')}</div>
    <div class="card flush ins-list ${blocked ? 'blocked' : ''}">${rows.length ? rows.map((r) => `
      <div class="ins-row"><div class="line"><span class="nm">${esc(r.label)}${r.label !== r.key ? ` <span class="dim">${esc(r.key)}</span>` : ''}</span><span class="ct">${num(r.count)}</span></div>
        <div class="bar"><i data-w="${((r.count / max) * 100).toFixed(1)}"></i></div></div>`).join('') : '<div class="ins-row dim">No data</div>'}</div>
    <div class="sec"><h2>Query types</h2></div>
    <div class="card">
      <div class="type-bar">${data.queryTypes.map((t, k) => `<i data-w="${((t.count / typeTotal) * 100).toFixed(2)}" data-color="${PALETTE[k % PALETTE.length]}"></i>`).join('')}</div>
      <div class="type-legend">${data.queryTypes.map((t, k) => `<span data-color="${PALETTE[k % PALETTE.length]}">${esc(t.type)} ${((t.count / typeTotal) * 100).toFixed(1)}%</span>`).join('') || 'No data'}</div>
    </div>
    <div class="sec"><h2>Load by Pi-hole</h2></div>
    <div class="card flush"><div class="rows">${data.nodes.map((n) => `<div class="row">
      <div class="grow"><div class="name">${esc(n.name)}</div></div>
      ${n.ok ? `<div class="end"><span class="num">${num(n.total)}</span><span class="small muted">${pct(n.total ? (n.blocked / n.total) * 100 : 0)} blocked</span></div>` : '<span class="badge err">Unreachable</span>'}</div>`).join('')}</div></div>`;
  paint(body);
}

// ------------------------------------------------------------------ backups
const KIND_INFO = {
  scheduled: { label: 'Scheduled', cls: 'info' },
  manual: { label: 'Manual', cls: 'ok' },
  'pre-sync': { label: 'Before sync', cls: 'muted' },
  'master-export': { label: 'Sync source', cls: 'muted' },
  'pre-restore': { label: 'Before restore', cls: 'warn' },
  'pre-edit': { label: 'Before DNS edit', cls: 'muted' },
};
const B = { list: [], current: {}, disk: null, instances: [], filter: '', kind: '', shown: 40 };
const contents = (sum) => (sum?.counts
  ? [['adlist', sum.counts.adlists], ['domain', sum.counts.domains], ['client', sum.counts.clients], ['group', sum.counts.groups]]
    .map(([w, n]) => plural(n, w)).join(' · ')
  : 'Contents not recorded');

async function renderBackups(root, arg) {
  if (arg) B.filter = String(Number(arg) || '');
  B.shown = 40;
  root.innerHTML = `
    <div class="card" id="bk-disk"><h3>Disk space</h3><div class="muted small mt">Loading…</div></div>
    <div class="card"><h3>Back up now</h3>
      <div class="toolbar mt"><select id="bk-now-inst" aria-label="Pi-hole to back up"></select>
      <button type="button" class="btn primary" id="bk-now">Back up</button></div></div>
    <div class="sec"><h2>History</h2></div>
    <div class="toolbar"><select id="bk-filter" aria-label="Show backups of"></select></div>
    <div class="chips" id="bk-kinds"></div>
    <div id="bk-list"><div class="empty">Loading…</div></div>
    <p class="small dim center">Backup schedules are set on the <a href="/#/backups" data-desktop>desktop site</a>.</p>`;
  root.addEventListener('change', (e) => {
    if (S.view !== 'backups') return;
    if (e.target.id === 'bk-filter') { B.filter = e.target.value; B.shown = 40; drawBackupList(); }
  });
  root.addEventListener('click', (e) => {
    if (S.view !== 'backups') return;
    const chip = e.target.closest('[data-kind]');
    if (chip) { B.kind = chip.dataset.kind; B.shown = 40; drawKinds(); drawBackupList(); return; }
    if (e.target.id === 'bk-now') {
      const i = B.instances.find((x) => String(x.id) === $('#bk-now-inst').value);
      if (i) { e.target.disabled = true; takeBackup(i.id, i.name).finally(() => { e.target.disabled = !!B.disk?.paused; }); }
      return;
    }
    if (e.target.id === 'bk-more') { B.shown += 40; drawBackupList(); return; }
    const row = e.target.closest('[data-backup]');
    if (row) backupSheet(Number(row.dataset.backup));
  });
  await loadBackups();
}

async function loadBackups() {
  try {
    [B.list, B.current, B.disk, B.instances] = await Promise.all([
      api('GET', '/backups?limit=1000'), api('GET', '/backups/current').catch(() => ({})),
      api('GET', '/disk').catch(() => null), api('GET', '/instances'),
    ]);
  } catch (err) {
    if (S.view === 'backups') $('#bk-list').innerHTML = `<div class="card err-text">${esc(err.message)}</div>`;
    return;
  }
  if (S.view !== 'backups') return;
  const d = B.disk;
  const diskEl = $('#bk-disk');
  if (!d || d.total == null) diskEl.innerHTML = '<h3>Disk space</h3><p class="small dim m0 mt">Disk space isn\'t available on this system.</p>';
  else {
    const used = 100 - d.freePct;
    const cls = d.paused ? 'err' : d.freePct < d.minFreePct * 2 ? 'warn' : 'ok';
    diskEl.innerHTML = `<h3>Disk space</h3>
      <div class="disk-bar ${cls}" role="meter" aria-label="Disk space used" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${used.toFixed(0)}">
        <i data-w="${used.toFixed(1)}"></i>${d.minFreePct > 0 ? `<b class="disk-limit" data-left="${100 - d.minFreePct}"></b>` : ''}</div>
      <div class="small"><b>${bytes(d.free)}</b> free of ${bytes(d.total)}${d.backupsBytes != null ? ` · backups use ${bytes(d.backupsBytes)}` : ''}</div>
      ${d.paused ? `<p class="small err-text m0 mt">Backups are paused because free space is below ${d.minFreePct}%.</p>` : ''}`;
    paint(diskEl);
  }
  const opts = B.instances.map((i) => `<option value="${i.id}">${esc(i.name)}</option>`).join('');
  const nowSel = $('#bk-now-inst');
  const keep = nowSel.value || B.filter;
  nowSel.innerHTML = opts || '<option value="">No Pi-holes</option>';
  if (keep && B.instances.some((i) => String(i.id) === keep)) nowSel.value = keep;
  $('#bk-now').disabled = !B.instances.length || !!d?.paused;
  $('#bk-filter').innerHTML = `<option value="">All Pi-holes</option>${opts}`;
  $('#bk-filter').value = B.filter;
  drawKinds();
  drawBackupList();
}

function drawKinds() {
  const el = $('#bk-kinds');
  if (!el) return;
  const present = new Set(B.list.map((b) => b.kind));
  el.innerHTML = [['', 'All'], ...Object.entries(KIND_INFO).filter(([k]) => present.has(k)).map(([k, v]) => [k, v.label])]
    .map(([k, l]) => `<button type="button" class="chip ${B.kind === k ? 'on' : ''}" data-kind="${k}">${esc(l)}</button>`).join('');
}

function drawBackupList() {
  const el = $('#bk-list');
  if (!el) return;
  const rows = B.list.filter((b) => (!B.filter || String(b.instance_id) === B.filter) && (!B.kind || b.kind === B.kind));
  if (!rows.length) { el.innerHTML = '<div class="card muted small">No backups match.</div>'; return; }
  el.innerHTML = `<div class="card flush"><div class="rows">${rows.slice(0, B.shown).map((b) => {
    const k = KIND_INFO[b.kind] || { label: b.kind, cls: 'muted' };
    const cur = B.current[b.instance_id];
    const matches = b.summary?.hash && cur?.hash === b.summary.hash;
    return `<button type="button" class="row" data-backup="${b.id}">
      <div class="grow"><div class="name">${esc(b.instance_name)}</div>
        <div class="sub">${when(b.created_at)} · ${kb(b.size)}</div>
        ${b.note ? `<div class="sub">“${esc(b.note)}”</div>` : ''}
        <div class="badges"><span class="badge plain ${k.cls}">${esc(k.label)}</span>${b.pinned ? '<span class="badge plain warn">Pinned</span>' : ''}${matches ? '<span class="badge plain ok">Matches now</span>' : ''}</div></div>
      <span class="chev">›</span></button>`;
  }).join('')}</div></div>
  ${rows.length > B.shown ? `<button type="button" class="btn block" id="bk-more">Show more (${rows.length - B.shown} left)</button>` : ''}`;
}

function backupSheet(id) {
  const b = B.list.find((x) => x.id === id);
  if (!b) return;
  const k = KIND_INFO[b.kind] || { label: b.kind, cls: 'muted' };
  const cl = S.snapshot?.clusters.find((c) => c.id === b.cluster_id);
  const { sheet, close } = openSheet({
    title: `Backup of ${b.instance_name}`,
    body: `<div class="badges"><span class="badge plain ${k.cls}">${esc(k.label)}</span>${b.pinned ? '<span class="badge plain warn">Pinned</span>' : ''}</div>
      <dl class="kv">
        <dt>Taken</dt><dd>${when(b.created_at)}<div class="small dim">${ago(b.created_at)}</div></dd>
        ${cl ? `<dt>Cluster</dt><dd>${esc(cl.name)}</dd>` : ''}
        <dt>Contents</dt><dd class="small">${contents(b.summary)}</dd>
        <dt>Size</dt><dd class="mono">${kb(b.size)}</dd>
        ${b.note ? `<dt>Note</dt><dd>${esc(b.note)}</dd>` : ''}
      </dl>
      <div class="actions">
        <button type="button" class="btn primary" data-b="restore">Restore…</button>
        <a class="btn" href="/api/backups/${b.id}/download" download>Download ZIP</a>
        <button type="button" class="btn" data-b="pin">${b.pinned ? 'Unpin' : 'Pin (never remove automatically)'}</button>
        <button type="button" class="btn" data-b="note">${b.note ? 'Edit note' : 'Add note'}</button>
        <button type="button" class="btn ghost" data-b="delete" ${b.pinned ? 'disabled' : ''}>${b.pinned ? 'Unpin to delete' : 'Delete'}</button>
      </div>`,
  });
  sheet.addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-b]');
    if (!btn) return;
    try {
      switch (btn.dataset.b) {
        case 'restore': close(); restoreSheet(b); break;
        case 'pin':
          btn.disabled = true;
          await api('PATCH', `/backups/${b.id}`, { pinned: !b.pinned });
          toast(b.pinned ? 'Backup unpinned' : 'Backup pinned', 'ok', 2000);
          close();
          await loadBackups();
          break;
        case 'note':
          close();
          formSheet({
            title: b.note ? 'Edit note' : 'Add note',
            body: `<label class="field"><span>Note</span><input type="text" name="note" maxlength="200" value="${esc(b.note || '')}" placeholder="Known good before the VLAN change"></label>`,
            onSubmit: async (form) => {
              await api('PATCH', `/backups/${b.id}`, { note: form.note.value });
              toast('Note saved', 'ok', 2000);
              await loadBackups();
            },
          });
          break;
        case 'delete':
          close();
          if (await confirmSheet('Delete backup', `Delete the backup of <b>${esc(b.instance_name)}</b> from ${when(b.created_at)}?`, 'Delete', { danger: true })) {
            await api('DELETE', `/backups/${b.id}`);
            toast('Backup deleted', 'ok');
            await loadBackups();
          }
          break;
        default:
      }
    } catch (err) {
      toast(err.message, 'err');
    }
  });
}

function restoreSheet(b) {
  const source = B.instances.find((i) => i.id === b.instance_id);
  formSheet({
    title: 'Restore backup',
    submitLabel: 'Restore',
    danger: true,
    body: `
      <div class="notice"><b>${esc(b.instance_name)}</b> · ${when(b.created_at)}<div class="small muted">${contents(b.summary)}</div></div>
      <label class="field mt"><span>Restore to</span>
        <select name="target">${B.instances.map((i) => `<option value="${i.id}" ${i.id === b.instance_id ? 'selected' : ''}>${esc(i.name)}${i.role === 'master' && i.cluster_id ? ' (primary)' : ''}</option>`).join('')}</select></label>
      <fieldset><legend>What to restore</legend>
        <label class="check"><input type="radio" name="mode" value="gravity" checked>
          <span>Lists and clients<small>Groups, adlists, allowed and denied domains, and clients. Works on any Pi-hole.</small></span></label>
        <label class="check" id="full-row"><input type="radio" name="mode" value="full">
          <span>Everything, including settings<small>Only for the Pi-hole this backup came from, because it includes its network settings and web password.</small></span></label>
      </fieldset>
      <label class="check"><input type="checkbox" name="run_gravity" checked>
        <span>Update gravity afterwards<small>Downloads the adlists so the restored lists take effect straight away.</small></span></label>
      <label class="check" id="sync-after-row"><input type="checkbox" name="sync_after" checked>
        <span>Sync the cluster afterwards<small>Copies the restored primary to its replicas.</small></span></label>
      <p class="small dim">pi-warmer backs up the Pi-hole first, so you can undo the restore.</p>`,
    onOpen: (form) => {
      const update = () => {
        const target = B.instances.find((i) => i.id === Number(form.target.value));
        const full = $('input[value=full]', form);
        full.disabled = target?.id !== source?.id;
        $('#full-row', form).classList.toggle('disabled', full.disabled);
        if (full.disabled && full.checked) $('input[value=gravity]', form).checked = true;
        $('#sync-after-row', form).hidden = !(target?.cluster_id && target.role === 'master');
      };
      form.target.addEventListener('change', update);
      update();
    },
    onSubmit: async (form) => {
      const target = B.instances.find((i) => i.id === Number(form.target.value));
      await api('POST', `/backups/${b.id}/restore`, {
        target_id: target.id,
        mode: form.mode.value,
        run_gravity: form.run_gravity.checked,
        sync_after: !$('#sync-after-row', form).hidden && form.sync_after.checked,
      });
      toast(`Restoring ${target.name}…`);
    },
  });
}

// ------------------------------------------------------------------ activity
const TRIGGERS = { auto: 'Automatic sync', manual: 'Sync', 'manual-force': 'Full sync', restore: 'Restore', backup: 'Scheduled backup', 'dns-edit': 'DNS edit' };
const statusBadge = (s) => ({ ok: 'ok', 'in-sync': 'ok', synced: 'ok', partial: 'warn', warning: 'warn', error: 'err' }[s] || 'muted');

async function renderActivity(root) {
  if (!root.querySelector('#act-list')) loadingView(root);
  let log;
  try { log = await api('GET', '/sync-log?limit=100'); } catch (err) { root.innerHTML = `<div class="card err-text">${esc(err.message)}</div>`; return; }
  if (S.view !== 'activity') return;
  root.innerHTML = `<div id="act-list">${log.length ? log.map((l) => `
    <div class="card">
      <div class="card-head"><div><h3>${esc(TRIGGERS[l.trigger] || l.trigger)}</h3>
        <div class="meta">${esc(l.cluster_name || '')} · ${when(l.started_at)}${l.finished_at ? ` · ${((l.finished_at - l.started_at) / 1000).toFixed(1)}s` : ''}</div></div>
        <span class="badge ${statusBadge(l.status)}">${esc(RESULT_LABEL[l.status] || l.status)}</span></div>
      <div class="small mt">${activityDetail(l)}</div>
    </div>`).join('') : '<div class="card muted">Nothing recorded yet.</div>'}</div>`;
}

function activityDetail(l) {
  const d = l.detail || {};
  if (d.restore) {
    const r = d.restore;
    return `<div>Restored <b>${esc(r.target)}</b> from the ${when(r.backupAt)} backup of ${esc(r.backupOf)} (${r.mode === 'full' ? 'everything' : 'lists and clients'})</div>
      ${r.error ? `<div class="err-text">${esc(r.error)}</div>` : ''}`;
  }
  if (d.dnsEdit) {
    const e = d.dnsEdit;
    const lines = Object.entries(e.changes || {}).map(([w, c]) => `${w === 'hosts' ? 'Local DNS' : 'CNAME'}: +${c.added.length} / −${c.removed.length}`).join(' · ');
    return `<div>Edited local DNS on <b>${esc(e.target)}</b> <span class="dim">${esc(lines)}</span></div>
      <details><summary>Details</summary><div class="log-detail">
        ${Object.values(e.changes || {}).map((c) => [...c.added.map((x) => `<div class="mono ok-text">+ ${esc(x)}</div>`), ...c.removed.map((x) => `<div class="mono err-text">− ${esc(x)}</div>`)].join('')).join('')}
        ${(e.nodes || []).map((n) => `<div><b>${esc(n.name)}</b> <span class="badge plain ${statusBadge(n.status)}">${esc(RESULT_LABEL[n.status] || n.status)}</span>${n.error ? ` <span class="err-text">${esc(n.error)}</span>` : ''}</div>`).join('')}
      </div></details>
      ${e.error ? `<div class="err-text">${esc(e.error)}</div>` : ''}`;
  }
  if (d.backup) {
    const b = d.backup;
    return `<div>${esc(SCHEDULE_LABEL[b.schedule] || '')} backup of ${b.instance ? `<b>${esc(b.instance)}</b>` : 'the primary'}</div>
      ${b.error ? `<div class="err-text">${esc(b.error)}</div>` : ''}`;
  }
  const slaves = d.slaves || [];
  const pairLine = d.pair ? `<div>Copied from <b>${esc(d.pair.source)}</b> to <b>${esc(d.pair.name)}</b>
      <span class="badge plain ${statusBadge(d.pair.status)}">${esc(RESULT_LABEL[d.pair.status] || d.pair.status)}</span>
      ${d.pair.error ? `<div class="err-text">${esc(d.pair.error)}</div>` : ''}</div>` : '';
  return `${pairLine}${d.error ? `<div class="err-text">${esc(d.error)}</div>` : ''}
    <details><summary>${plural(slaves.length, 'replica')}${d.master ? ` · primary ${esc(d.master.name)}` : ''}</summary>
      <div class="log-detail">${slaves.map((s) => `
        <div><b>${esc(s.name)}</b> <span class="badge plain ${statusBadge(s.status)}">${esc(RESULT_LABEL[s.status] || s.status)}</span>
        ${s.diff?.length ? `<div class="dim">Differed: ${esc(s.diff.map(partLabel).join(', '))}</div>` : ''}
        ${s.error ? `<div class="err-text">${esc(s.error)}</div>` : ''}</div>`).join('') || '<div class="dim">No replicas were synced.</div>'}
      </div></details>`;
}

// ------------------------------------------------------------------ pi-warmer updates
const shortSha = (sha) => (sha ? sha.slice(0, 7) : '?');
const UPDATE_STATES = { running: ['busy', 'Updating'], ok: ['ok', 'Updated'], failed: ['err', 'Update failed'], 'rolled-back': ['warn', 'Rolled back'] };
const updating = (u) => !!u.pending || u.status?.state === 'running';

async function renderUpdates(root) {
  loadingView(root);
  try {
    const u = await api('GET', '/update');
    if (S.view === 'updates') drawUpdates(root, u);
  } catch (err) {
    root.innerHTML = `<div class="card err-text">${esc(err.message)}</div>`;
  }
}

function drawUpdates(root, u) {
  const c = u.check;
  let status;
  if (updating(u)) status = '<p><span class="badge busy">Updating</span></p><p class="small muted">pi-warmer downloads the update and restarts. This page reloads when it\'s back.</p>';
  else if (!c) status = '<p class="muted small">Not checked yet.</p>';
  else if (c.error) status = `<p class="err-text small">${esc(c.error)}</p><p class="dim small">Last tried ${ago(c.checked_at)}.</p>`;
  else if (!c.available) status = `<p><span class="badge ok">Up to date</span> <span class="small dim">Checked ${ago(c.checked_at)}.</span></p>`;
  else {
    status = `<p><span class="badge upd">Update available</span></p>
      <p class="small">${c.behind ? `${plural(c.behind, 'new commit')} on ${esc(c.branch)}` : `${esc(c.branch)} is now at <code>${shortSha(c.latest)}</code>`}. <span class="dim">Checked ${ago(c.checked_at)}.</span></p>
      ${c.diverged ? '<p class="warn-text small">This copy has changes that are not on GitHub. Updating replaces them.</p>' : ''}
      <ul class="commit-list">${c.commits.map((x) => `<li><code>${shortSha(x.sha)}</code> ${esc(x.message)}${x.date ? ` <span class="dim">${ago(x.date)}</span>` : ''}</li>`).join('')}</ul>
      ${u.mode === 'systemd' ? '' : `<p class="muted small">To update, run this on the server:</p><pre class="cmd">${esc(u.mode === 'service' ? `sudo ${u.appDir}/scripts/install.sh update` : `cd ${u.appDir}\ngit pull\n# then restart pi-warmer`)}</pre>`}`;
  }
  const last = u.status && u.status.state !== 'running' && !updating(u) ? (() => {
    const [cls, label] = UPDATE_STATES[u.status.state] || ['muted', u.status.state];
    return `<p class="small">Last update: <span class="badge ${cls}">${label}</span> <span class="dim">${ago(u.status.finished_at)}</span>
      ${u.status.state !== 'ok' ? `<br><span class="${u.status.state === 'failed' ? 'err-text' : 'warn-text'}">${esc(u.status.message)}</span>` : ''}</p>`;
  })() : '';
  const canApply = u.mode === 'systemd' && c?.available && !updating(u);
  root.innerHTML = `
    <div class="card">
      <dl class="kv m0"><dt>Version</dt><dd>${esc(u.version || '?')}</dd>
        <dt>Running</dt><dd>${u.current ? `${esc(u.current.branch || 'detached')} @ <code>${shortSha(u.current.sha)}</code>` : 'unknown'}</dd></dl>
    </div>
    <div class="card">${status}${last}
      <div class="form-error" id="upd-error"></div>
      <div class="btn-col mt">
        ${canApply ? '<button type="button" class="btn primary" data-u="apply">Update now</button>' : ''}
        ${updating(u) ? (u.pending ? '<button type="button" class="btn" data-u="cancel">Cancel</button>' : '') : '<button type="button" class="btn" data-u="check">Check now</button>'}
      </div></div>
    <p class="small dim center">Automatic update settings are on the <a href="/#/settings" data-desktop>desktop site</a>.</p>`;
  root.onclick = async (e) => {
    const b = e.target.closest('[data-u]');
    if (!b || S.view !== 'updates') return;
    const err = $('#upd-error', root);
    err.textContent = '';
    b.disabled = true;
    try {
      if (b.dataset.u === 'check') { b.textContent = 'Checking…'; drawUpdates(root, await api('POST', '/update/check')); }
      if (b.dataset.u === 'cancel') drawUpdates(root, await api('DELETE', '/update/request'));
      if (b.dataset.u === 'apply') {
        const n = c.behind || 1;
        if (!(await confirmSheet('Update pi-warmer', `pi-warmer downloads ${plural(n, 'new commit')} from <b>${esc(u.repo)}</b> and restarts. Monitoring, syncs and scheduled backups pause for up to a minute.`, 'Update now'))) { b.disabled = false; return; }
        const next = await api('POST', '/update/apply');
        drawUpdates(root, next);
        watchUpdate(root, next.pending.requested_at);
      }
    } catch (x) {
      err.textContent = x.message;
      b.disabled = false;
    }
  };
  if (updating(u)) watchUpdate(root, u.pending?.requested_at || u.status.started_at);
}

// The server goes away while it restarts, so failed requests are expected here.
let updateWatch = null;
function watchUpdate(root, since) {
  if (updateWatch) return;
  const giveUp = Date.now() + 20 * 60 * 1000;
  updateWatch = setInterval(async () => {
    let u;
    try { u = await api('GET', '/update'); } catch { return; }
    const st = u.status;
    const done = !u.pending && st && st.state !== 'running' && st.started_at >= since - 5000;
    if (!done) {
      if (Date.now() > giveUp) { clearInterval(updateWatch); updateWatch = null; }
      if (S.view === 'updates') drawUpdates(root, u);
      return;
    }
    clearInterval(updateWatch);
    updateWatch = null;
    if (st.state === 'ok') {
      toast(st.from === st.to ? 'pi-warmer was already up to date' : 'pi-warmer updated. Reloading…', 'ok');
      if (st.from !== st.to) { setTimeout(() => location.reload(), 1500); return; }
    } else {
      toast(`pi-warmer update ${st.state === 'rolled-back' ? 'was rolled back' : 'failed'}: ${st.message}`, 'err', 10000);
    }
    if (S.view === 'updates') drawUpdates(root, u);
  }, 2000);
}

// ------------------------------------------------------------------ desktop site links
// Links to the desktop site remember the choice, so a phone isn't sent straight back here.
document.addEventListener('click', (e) => {
  if (e.target.closest('[data-desktop]')) localStorage.setItem('pw.ui', 'desktop');
});

// ------------------------------------------------------------------ boot
let routed = false;
async function boot() {
  let st;
  try {
    st = await api('GET', '/auth/status');
  } catch {
    $('#app').innerHTML = '<div class="auth"><div class="card center">Can\'t reach the pi-warmer server. Trying again…</div></div>';
    setTimeout(boot, 3000);
    return;
  }
  if (!st.user) {
    S.user = null;
    renderAuth(st.setupRequired);
    return;
  }
  S.user = st.user;
  // Prime the screen straight away rather than waiting for the event stream.
  S.snapshot = await api('GET', '/snapshot').catch(() => null);
  renderShell();
  startLive();
  if (!routed) { window.addEventListener('hashchange', route); routed = true; }
  S.view = null;
  route();
}

boot();
