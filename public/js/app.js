import { api } from './api.js';
import { Topology, fmtRate, KIND_LABELS } from './topology.js';
import { runWizard } from './wizard.js';
import { renderInsights, renderDns, renderAlerts, refreshAlerts } from './views.js';

// Phones go to the mobile site (/m/) unless the user picked the desktop one there.
const MOBILE_ROUTES = { network: 'home', instances: 'piholes', log: 'activity', clusters: 'clusters', alerts: 'alerts', insights: 'insights', backups: 'backups' };
const isPhone = () => matchMedia('(max-width: 700px) and (pointer: coarse)').matches;
const toMobile = isPhone() && localStorage.getItem('pw.ui') !== 'desktop';
if (toMobile) {
  const [view, arg] = location.hash.replace(/^#\/?/, '').split('/');
  const to = MOBILE_ROUTES[view || 'network'];
  location.replace(`/m/${to ? `#/${to}${arg && to === 'backups' ? `/${arg}` : ''}` : ''}`);
}

// ------------------------------------------------------------------ state
const S = {
  user: null,
  meta: null,
  snapshot: null,
  progress: {}, // instanceId -> phase
  es: null,
  topo: null,
  selected: null,
  view: null,
  live: false,
};

// ------------------------------------------------------------------ helpers
const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const num = (n) => (n >= 1e6 ? `${(n / 1e6).toFixed(2)}M` : n >= 1e4 ? `${(n / 1e3).toFixed(1)}k` : Math.round(n).toLocaleString());
const pct = (n) => `${(n || 0).toFixed(1)}%`;

function ago(ts) {
  if (!ts) return 'never';
  const s = Math.round((Date.now() - ts) / 1000);
  if (s < 5) return 'just now';
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 86400) return `${Math.round(s / 3600)}h ago`;
  return new Date(ts).toLocaleDateString();
}
const when = (ts) => (ts ? new Date(ts).toLocaleString() : '—');

const PART_LABELS = { group: 'groups', adlist: 'adlists', domainlist: 'domains', client: 'clients' };
const partLabel = (p) => (p.startsWith('config:') ? p.slice(7) : PART_LABELS[p] || p);

export function toast(msg, kind = 'info', ms = 4200) {
  const el = document.createElement('div');
  el.className = `toast ${kind}`;
  el.textContent = msg;
  $('#toasts').append(el);
  setTimeout(() => el.remove(), ms);
}

// Apply CSS custom properties from data attributes (inline style attributes are blocked by our CSP).
function applyColors(root) {
  for (const el of $$('[data-color]', root)) el.style.setProperty('--c', el.dataset.color);
}

// Make a slave its cluster's master; the current master becomes a slave.
async function promoteToMaster(id) {
  const d = S.snapshot?.instances.find((i) => i.id === id);
  const c = d && S.snapshot.clusters.find((x) => x.id === d.clusterId);
  if (!c) return;
  const old = S.snapshot.instances.find((i) => i.clusterId === c.id && i.role === 'master');
  const drift = c.drift?.[id];
  const msg = `<b>${esc(d.name)}</b> becomes the primary of <b>${esc(c.name)}</b>${old ? `, and <b>${esc(old.name)}</b> becomes a replica` : ''}.
    <br><br>The other members then copy ${esc(d.name)}${c.syncMode === 'auto' ? ' at the next check' : ' the next time you sync'}.
    ${drift?.parts?.length ? `<br><br><span class="warn-text">${esc(d.name)} differs from ${esc(old?.name || 'the primary')} (${esc(drift.parts.map(partLabel).join(', '))}). Its settings will overwrite the others. To keep the current settings, sync the cluster first.</span>` : ''}
    ${!d.online ? '<br><br><span class="err-text">This Pi-hole is offline.</span>' : ''}`;
  if (!(await confirmModal('Make primary', msg, 'Make primary'))) return;
  try {
    await api('PUT', `/instances/${id}`, { cluster_id: c.id, role: 'master' });
    toast(`${d.name} is now the primary of ${c.name}`, 'ok');
  } catch (err) {
    toast(err.message, 'err');
  }
}

// ------------------------------------------------------------------ cluster quick actions (network view)
function clusterQuick(clusterId, focusId) {
  const c = S.snapshot?.clusters.find((x) => x.id === clusterId);
  if (!c) return;
  showTip(null);
  const members = S.snapshot.instances.filter((i) => i.clusterId === c.id)
    .sort((a, b) => (a.role === 'master' ? -1 : b.role === 'master' ? 1 : a.name.localeCompare(b.name)));
  const master = members.find((m) => m.role === 'master');
  const slaves = members.filter((m) => m.role !== 'master');
  const drift = c.drift || {};
  const drifting = slaves.filter((m) => drift[m.id]?.parts?.length);
  const rows = members.map((m) => {
    const d = drift[m.id];
    const badge = m.role === 'master' ? masterBadge()
      : !m.online ? '<span class="badge err">Offline</span>'
      : S.snapshot?.instances.find((x) => x.id === m.id)?.refusing ? '<span class="badge err">Refusing queries</span>'
      : d?.error ? '<span class="badge err">Error</span>'
      : d?.parts?.length ? '<span class="badge warn">Drift</span>'
      : d ? '<span class="badge ok">In sync</span>' : '<span class="badge muted">Not checked</span>';
    const sub = m.role === 'master' ? 'Other members copy this one'
      : d?.error ? esc(d.error)
      : d?.parts?.length ? `Differs: ${esc(d.parts.map(partLabel).join(', '))}` : '';
    return `<li class="two-col ${m.id === focusId ? 'focus' : ''}"><div><div class="name">${esc(m.name)} ${updateBadge(m.version)}</div><div class="sub">${sub}</div></div>${badge}</li>`;
  }).join('');
  const canSync = master && slaves.length && !c.syncing;
  const summary = c.syncing ? 'Syncing…'
    : drifting.length ? `${drifting.length} of ${slaves.length} replica${slaves.length === 1 ? '' : 's'} differ${drifting.length === 1 ? 's' : ''} from <b>${esc(master?.name || 'the primary')}</b>. Syncing copies the primary's settings to ${drifting.length === 1 ? 'it' : 'them'}, after backing up each replica.`
    : 'All replicas match the primary.';
  const { form, close } = openModal({
    title: c.name,
    body: `<p class="muted">${summary}</p>
      <ul class="members">${rows}</ul>
      ${c.versions?.mixed?.length ? `<div class="upd-note warn"><b>Mixed Pi-hole versions</b><div class="small">${mixedText(c.versions).map(esc).join('<br>')}</div></div>` : ''}
      <div class="small dim">Checked ${ago(c.checkedAt)} · ${countdown(c.nextCheckAt, c.syncing)}${c.lastSyncAt ? ` · last sync ${ago(c.lastSyncAt)} (${esc((RESULT_LABEL[c.lastSyncStatus] || c.lastSyncStatus || '').toLowerCase())})` : ''}</div>
      <div class="btn-row mt">
      <button type="button" class="btn primary" data-q="sync" ${canSync ? '' : 'disabled'}>Sync now</button>
      <button type="button" class="btn" data-q="force" ${canSync ? '' : 'disabled'} title="Copy everything in the sync scope, even items that already match">Full sync</button>
      <button type="button" class="btn ghost" data-q="check" ${c.syncing ? 'disabled' : ''}>Check now</button>
      <a class="btn ghost" href="#/clusters" data-q="open">Open cluster</a>
      </div>`,
  });
  form.addEventListener('click', async (e) => {
    const b = e.target.closest('[data-q]');
    if (!b) return;
    if (b.dataset.q === 'open') { expanded.add(String(c.id)); saveExpanded(); close(); return; }
    b.disabled = true;
    try {
      if (b.dataset.q === 'check') {
        await api('POST', `/clusters/${c.id}/check`);
        close();
        clusterQuick(c.id, focusId); // reopen with fresh results
        return;
      }
      await api('POST', `/clusters/${c.id}/sync`, { force: b.dataset.q === 'force' });
      toast(`Syncing ${c.name}…`);
      close();
    } catch (err) {
      $('.form-error', form).textContent = err.message;
      b.disabled = false;
    }
  });
}

// ------------------------------------------------------------------ modal
function openModal({ title, body, submitLabel = 'Save', wide = false, danger = false, onSubmit, onOpen, extraActions = '' }) {
  const root = $('#modal-root');
  const wrap = document.createElement('div');
  wrap.className = 'modal-backdrop';
  wrap.innerHTML = `
    <form class="modal panel ${wide ? 'wide' : ''}" novalidate>
      <h2>${esc(title)}</h2>
      <div class="modal-body">${body}</div>
      <div class="form-error"></div>
      <div class="actions">
        ${extraActions}
        <span class="spacer"></span>
        <button type="button" class="btn ghost" data-close>Cancel</button>
        ${onSubmit ? `<button type="submit" class="btn ${danger ? 'danger' : 'primary'}">${esc(submitLabel)}</button>` : ''}
      </div>
    </form>`;
  root.append(wrap);
  const form = $('form', wrap);
  const close = () => { wrap.remove(); document.removeEventListener('keydown', onKey); };
  const onKey = (e) => { if (e.key === 'Escape') close(); };
  document.addEventListener('keydown', onKey);
  wrap.addEventListener('mousedown', (e) => { if (e.target === wrap) close(); });
  $('[data-close]', wrap).addEventListener('click', close);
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
  setTimeout(() => $('input:not([type=hidden]):not([type=checkbox]), select', form)?.focus(), 30);
  return { form, close };
}

// Pass { danger: true } for actions that delete or overwrite data; the button turns red.
function confirmModal(title, message, label = 'OK', { danger = false } = {}) {
  return new Promise((resolve) => {
    let ok = false;
    const { form } = openModal({
      title, body: `<p>${message}</p>`, submitLabel: label, danger,
      onSubmit: () => { ok = true; },
    });
    const obs = new MutationObserver(() => { if (!form.isConnected) { obs.disconnect(); resolve(ok); } });
    obs.observe($('#modal-root'), { childList: true });
  });
}

// ------------------------------------------------------------------ auth
function renderAuth(setup) {
  stopLive();
  $('#app').innerHTML = `
    <div class="auth-wrap">
      <form class="auth-card panel" novalidate>
        <div class="logo">
          <img src="/favicon.svg" alt="">
          <div class="brand"><span>pi-warmer</span></div>
          <p>${setup ? 'Create the administrator account' : 'Sign in to manage your Pi-holes'}</p>
        </div>
        <label class="field"><span>Username</span><input type="text" name="username" autocomplete="username" required></label>
        <label class="field"><span>Password</span><input type="password" name="password" autocomplete="${setup ? 'new-password' : 'current-password'}" required></label>
        ${setup ? '<label class="field"><span>Confirm password</span><input type="password" name="confirm" autocomplete="new-password" required></label>' : ''}
        <div class="form-error"></div>
        <button class="btn primary" type="submit">${setup ? 'Create account' : 'Sign in'}</button>
      </form>
    </div>`;
  const form = $('form');
  $('input', form).focus();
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
const VIEWS = {
  network: { title: 'Network', render: renderNetwork },
  clusters: { title: 'Clusters', render: renderClusters },
  instances: { title: 'Pi-holes', render: renderInstances },
  insights: { title: 'Insights', render: (root) => renderInsights(root, viewCtx()) },
  dns: { title: 'DNS records', render: (root) => renderDns(root, viewCtx()) },
  backups: { title: 'Backups', render: renderBackups },
  alerts: { title: 'Alerts', render: (root) => renderAlerts(root, viewCtx()) },
  log: { title: 'Activity', render: renderLog },
  settings: { title: 'Settings', render: renderSettings },
};

// Shared helpers handed to the view modules in views.js.
const viewCtx = () => ({ S, $, $$, esc, api, toast, openModal, confirmModal, ago, when, num, pct, applyColors, clusterCache, instanceCache, loadData });

function renderShell() {
  $('#app').innerHTML = `
    <div class="shell">
      <header class="topbar">
        <a class="brand" href="#/network"><img src="/favicon.svg" alt=""><span>pi-warmer</span></a>
        <nav class="nav">${Object.entries(VIEWS).map(([k, v]) => `<a href="#/${k}" data-view="${k}">${v.title}</a>`).join('')}</nav>
        <div class="user"><span><i class="live-dot" id="live-dot"></i><span id="live-label">Offline</span></span>
          <span>${esc(S.user.username)}</span>
          <button class="btn sm ghost" id="logout">Sign out</button></div>
      </header>
      <div class="conn-banner" id="conn" hidden role="alert"></div>
      <main id="view"></main>
    </div>
    <a class="btn mobile-link" href="/m/">Mobile site</a>`;
  $('#logout').addEventListener('click', async () => {
    await api('POST', '/auth/logout').catch(() => {});
    S.user = null;
    location.hash = '';
    boot();
  });
}

function route() {
  if (!S.user) return;
  const parts = (location.hash.replace(/^#\/?/, '') || 'network').split('/');
  let name = parts[0];
  if (name === 'sites') name = 'clusters'; // sites now live inside clusters
  const view = VIEWS[name] ? name : 'network';
  for (const a of $$('.nav a')) a.classList.toggle('active', a.dataset.view === view);
  if (S.topo && view !== 'network') { S.topo.destroy(); S.topo = null; }
  S.view = view;
  document.title = `${VIEWS[view].title} · pi-warmer`;
  VIEWS[view].render($('#view'), parts[1]);
}

function setLive(on) {
  S.live = on;
  $('#live-dot')?.classList.toggle('on', on);
  const l = $('#live-label');
  if (l) l.textContent = on ? 'Live' : 'Reconnecting';
}

function startLive() {
  stopLive();
  const es = new EventSource('/api/events');
  S.es = es;
  es.addEventListener('open', () => setLive(true));
  es.addEventListener('error', () => {
    setLive(false);
    connLost('The connection to the server was lost.');
    // A closed stream won't retry on its own (e.g. server restarted, session expired).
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
    const nav = $('.nav a[data-view=alerts]');
    if (nav) { nav.classList.toggle('has-dot', n > 0); nav.classList.toggle('alert', n > 0); nav.title = n ? `${n} active alert${n === 1 ? '' : 's'}` : ''; }
    if (changed && S.view === 'alerts') refreshAlerts(viewCtx());
  });
  es.addEventListener('update', (e) => {
    S.updateAvailable = !!JSON.parse(e.data).available;
    const nav = $('.nav a[data-view=settings]');
    if (nav) { nav.classList.toggle('has-dot', S.updateAvailable); nav.title = S.updateAvailable ? 'A pi-warmer update is available' : ''; }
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
    S.topo?.setProgress(d.instanceId, d.phase);
    if (S.view === 'clusters') updateClusterProgress();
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
    if (S.view === 'log') renderLog($('#view'));
  });
  es.addEventListener('backup-done', (e) => {
    const d = JSON.parse(e.data);
    if (!d.ok) toast(`Scheduled backup${d.cluster ? ` of ${d.cluster}` : ''} failed: ${d.error}`, 'err', 8000);
    if (S.view === 'backups') refreshBackups();
  });
  es.addEventListener('restore-done', (e) => {
    const d = JSON.parse(e.data);
    toast(d.ok ? `${d.target} restored` : `Couldn't restore ${d.target}: ${d.error}`, d.ok ? 'ok' : 'err', 8000);
    if (S.view === 'backups') refreshBackups();
    if (S.view === 'log') renderLog($('#view'));
  });
}

function stopLive() {
  S.es?.close();
  S.es = null;
}

// ---------------------------------------------------------------- connection watchdog
// Data on screen is only trustworthy while snapshots keep arriving. If the
// stream drops, or goes quiet for 3 poll intervals, warn and mark the view stale.
S.lastMsgAt = 0;
S.connLost = false;

function connAlive() {
  S.lastMsgAt = Date.now();
  if (!S.connLost) return;
  S.connLost = false;
  document.body.classList.remove('stale');
  $('#conn')?.setAttribute('hidden', '');
  S.topo?.setStale(false);
  toast('Reconnected', 'ok');
  route(); // reload the current page's data
}

function connLost(reason) {
  if (!S.user) return;
  if (!S.connLost) {
    S.connLost = true;
    S.lostReason = reason;
    document.body.classList.add('stale');
    S.topo?.setStale(true);
  }
  renderConnBanner();
}

function renderConnBanner() {
  const el = $('#conn');
  if (!el || !S.connLost) return;
  const asOf = S.snapshot?.ts;
  el.innerHTML = `<b>Can't reach pi-warmer.</b> ${esc(S.lostReason || '')}
    ${asOf ? `The data shown is from ${new Date(asOf).toLocaleTimeString()} (${ago(asOf)}).` : ''}
    <span class="dim">Reconnecting…</span>`;
  el.removeAttribute('hidden');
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
  if (S.connLost) renderConnBanner(); // keep the "x ago" fresh
}, 2000);

window.addEventListener('pw:network-error', () => connLost("The server isn't responding."));

function onSnapshot() {
  const ups = S.snapshot?.totals?.updates || 0;
  const nav = $('.nav a[data-view=instances]');
  if (nav) { nav.classList.toggle('has-dot', ups > 0); nav.title = ups ? `${ups} Pi-hole update${ups === 1 ? '' : 's'} available` : ''; }
  if (S.view === 'network') updateNetwork();
  else if (S.view === 'clusters') refreshClusterCards();
  else if (S.view === 'instances') updateInstanceStatus();
}

// ------------------------------------------------------------------ network view
function renderNetwork(root) {
  root.innerHTML = `
    <section class="network">
      <canvas id="topo" aria-label="Network topology"></canvas>
      <div class="hud" id="hud"></div>
      <div class="tooltip" id="tip"></div>
      <aside class="side-panel panel" id="side"></aside>
      <div class="legend">
        <span><i class="lg-cyan"></i>Client traffic (site colour)</span>
        <span><i class="lg-violet"></i>Forwarded</span>
        <span><i class="lg-lime"></i>Cache</span>
        <span><i class="lg-mag"></i>Blocked</span>
        <span><i class="lg-amber"></i>Config drift</span>
      </div>
      <div class="perf" id="perf" hidden></div>
      <div class="empty-state" id="empty" hidden>
        <div>
          <h2>No Pi-holes are online</h2>
          <p class="muted">Add a Pi-hole v6 server to see its traffic here.</p>
          <a class="btn primary" href="#/instances">Add Pi-hole</a>
        </div>
      </div>
    </section>`;
  for (const [cls, color] of [['lg-cyan', '#00f0ff'], ['lg-violet', '#8a5cff'], ['lg-lime', '#39ff88'], ['lg-mag', '#ff2bd6'], ['lg-amber', '#ffb020']]) {
    const el = $(`.${cls}`, root);
    el.style.background = color;
    el.style.color = color;
  }
  // Append ?perf to the URL to show a frame-rate readout.
  const perf = new URLSearchParams(location.search).has('perf');
  S.topo = new Topology($('#topo'), {
    onHover: showTip,
    onSelect: selectInstance,
    onCluster: clusterQuick,
    onPerf: perf ? (p) => {
      const el = $('#perf');
      if (!el) return;
      el.hidden = false;
      el.textContent = `${p.fps.toFixed(0)} fps · draw ${p.jsMs.toFixed(1)} ms · ${p.quality ? 'full' : 'reduced'} quality · ${p.particles} particles · ${p.px} @${p.dpr}x`;
    } : null,
  });
  for (const [id, phase] of Object.entries(S.progress)) S.topo.setProgress(Number(id), phase);
  if (S.selected) S.topo.setSelected(S.selected);
  updateNetwork();
}

function updateNetwork() {
  const s = S.snapshot;
  if (!s || !S.topo) return;
  S.topo.update(s);
  const t = s.totals;
  const synced = s.clusters.filter((c) => c.checkedAt && !c.error && !Object.values(c.drift || {}).some((d) => d.error || d.parts?.length)).length;
  $('#hud').innerHTML = `
    <div class="stat"><b>${fmtRate(t.qpm)}</b><span>Queries/min</span></div>
    <div class="stat mag"><b>${pct(t.blockedPct)}</b><span>Blocked (24h)</span></div>
    <div class="stat"><b>${num(t.queries)}</b><span>Queries (24h)</span></div>
    <div class="stat lime"><b>${t.online}/${t.instances}</b><span>Pi-holes online</span></div>
    <div class="stat"><b>${synced}/${s.clusters.length}</b><span>Clusters synced</span></div>`;
  $('#empty').hidden = s.instances.length > 0 && t.online > 0;
  $('#empty h2').textContent = s.instances.length ? 'No Pi-holes are online' : 'No Pi-holes yet';
  if (S.selected) renderSide();
}

function showTip(node, x, y) {
  const tip = $('#tip');
  if (!tip) return;
  if (!node) { tip.classList.remove('show'); return; }
  const d = node.data;
  let html;
  if (node.kind === 'pihole') {
    const cl = S.snapshot.clusters.find((c) => c.id === d.clusterId);
    html = `<div class="t-title">${esc(d.name)}</div><dl class="kv">
      <dt>Status</dt><dd>${d.online ? 'Online' : esc(d.error || 'Offline')}</dd>
      ${cl ? `<dt>Cluster</dt><dd>${esc(cl.name)} · ${roleName(d.role)}</dd>` : ''}
      <dt>Rate</dt><dd>${fmtRate(d.qpm)} q/m</dd>
      <dt>Queries 24h</dt><dd>${num(d.total)}</dd>
      <dt>Blocked</dt><dd>${pct(d.blockedPct)}</dd>
      <dt>Latency</dt><dd>${d.latencyMs ?? '—'} ms</dd></dl>
      <div class="dim small">Select for details</div>`;
  } else if (node.kind === 'source') {
    const site = node.site;
    const links = Object.entries(d.links || {}).sort((a, b) => b[1] - a[1])
      .map(([id, r]) => `<dt>→ ${esc(S.snapshot.instances.find((i) => i.id === Number(id))?.name || id)}</dt><dd>${fmtRate(r)} q/m</dd>`).join('');
    const top = (d.top || []).map((c) => `<dt>${esc(c.label)}</dt><dd>${fmtRate(c.rate)} q/m</dd>`).join('');
    html = `<div class="t-title">${esc(d.label)}</div>
      <div class="dim small">${site ? `${esc(site.name)} · ${esc(KIND_LABELS[site.kind] || site.kind)}` : ''}${site?.kind === 'unmapped' && !d.other ? ' · assign it to a site on the Clusters page' : ''}</div>
      <dl class="kv"><dt>Rate</dt><dd>${fmtRate(d.rate)} q/m</dd>${d.clientCount ? `<dt>Clients seen</dt><dd>${d.clientCount}</dd>` : ''}${links}</dl>
      ${top ? `<div class="tip-sub">Busiest clients</div><dl class="kv">${top}</dl>` : ''}
      ${d.other ? '<div class="dim small">Queries from clients outside the top-client lists that Pi-hole reports.</div>' : ''}`;
  } else {
    const links = Object.entries(d.links || {}).sort((a, b) => b[1] - a[1])
      .map(([id, r]) => `<dt>${esc(S.snapshot.instances.find((i) => i.id === Number(id))?.name || id)}</dt><dd>${fmtRate(r)} q/m</dd>`).join('');
    html = `<div class="t-title">${esc(d.label)}</div>
      ${d.ip && d.ip !== d.label && !['blocklist', 'cache'].includes(d.ip) ? `<div class="dim small mono">${esc(d.ip)}</div>` : ''}
      <dl class="kv"><dt>Total</dt><dd>${fmtRate(d.rate)} q/m</dd>${links}</dl>`;
  }
  tip.innerHTML = html;
  tip.classList.add('show');
  const pw = tip.offsetWidth, ph = tip.offsetHeight;
  const W = tip.parentElement.clientWidth, H = tip.parentElement.clientHeight;
  tip.style.left = `${Math.min(W - pw - 10, x + 16)}px`;
  tip.style.top = `${Math.min(H - ph - 10, Math.max(10, y - ph / 2))}px`;
}

function selectInstance(id) {
  S.selected = id;
  S.topo?.setSelected(id);
  renderSide();
}

function renderSide() {
  const side = $('#side');
  if (!side) return;
  const d = S.snapshot?.instances.find((i) => i.id === S.selected);
  if (!d) { side.classList.remove('open'); return; }
  const cl = S.snapshot.clusters.find((c) => c.id === d.clusterId);
  const drift = cl?.drift?.[d.id];
  side.innerHTML = `
    <button class="btn sm ghost close" data-act="close" aria-label="Close">✕</button>
    <h2>${esc(d.name)}</h2>
    <div class="btn-row">
      ${d.online ? (d.refusing ? '<span class="badge err">Refusing queries</span>' : '<span class="badge ok">Online</span>') : `<span class="badge err">${d.enabled ? 'Offline' : 'Disabled'}</span>`}
      ${d.online && d.dns && !d.dns.ok ? '<span class="badge err">DNS not answering</span>' : ''}
      ${d.role === 'master' ? masterBadge() : d.role ? '<span class="badge info">Replica</span>' : ''}
      ${updateBadge(d.version)}
      ${d.blocking && d.blocking !== 'enabled' ? `<span class="badge warn">Blocking ${esc(d.blocking)}</span>` : ''}
    </div>
    ${d.error && d.enabled ? `<p class="err-text">${esc(d.error)}</p>` : ''}
    ${d.throttled ? `<p class="warn-text">Rate-limited client${d.throttled.length > 1 ? 's' : ''}: ${d.throttled.map((t) => `${esc(t.name || t.ip)}${t.count != null ? ` (${num(t.count)} ${t.rateLimited ? 'queries' : 'refused'}/min)` : ''}`).join(', ')}.</p>` : ''}
    ${d.refusing ? `<p class="err-text">Refusing ${Math.round(d.refusing.ratio * 100)}% of new queries (${num(d.refusing.count)} in ${d.refusing.windowSec}s). It may be overloaded or rate-limiting.${d.refusing.topClient ? ` Most refused: ${esc(d.refusing.topClient.name || d.refusing.topClient.ip)} (${Math.round(d.refusing.topClient.share * 100)}%).` : ''}</p>` : ''}
    ${d.version?.updateAvailable ? `<div class="upd-note"><b>Update available</b><div>${d.version.updates.map(esc).join('<br>')}</div><div class="dim small">${esc(UPDATE_HOW)}</div></div>` : ''}
    <dl class="kv">
      <dt>Cluster</dt><dd>${cl ? esc(cl.name) : '—'}</dd>
      ${drift ? `<dt>Sync</dt><dd>${drift.error ? 'Unreachable' : drift.parts.length ? `Differs: ${drift.parts.map(partLabel).join(', ')}` : 'In sync'}</dd>` : ''}
      <dt>Live rate</dt><dd>${fmtRate(d.qpm)} q/m</dd>
      <dt>Queries 24h</dt><dd>${num(d.total)}</dd>
      <dt>Blocked 24h</dt><dd>${num(d.blocked)} (${pct(d.blockedPct)})</dd>
      <dt>Cached</dt><dd>${num(d.cached)}</dd>
      <dt>Forwarded</dt><dd>${num(d.forwarded)}</dd>
      <dt>Active clients</dt><dd>${d.activeClients}</dd>
      <dt>Gravity domains</dt><dd>${num(d.gravityDomains)}</dd>
      <dt>Gravity updated</dt><dd>${ago(d.gravityUpdated)}</dd>
      ${d.version?.docker ? `<dt>Docker image</dt><dd>${esc(d.version.docker.local)}${d.version.docker.update ? ` <span class="upd-text">→ ${esc(d.version.docker.remote)}</span>` : ''}</dd>` : ''}
      ${['core', 'web', 'ftl'].map((k) => { const c = d.version?.[k]; return `<dt>${c?.label || k.toUpperCase()}</dt><dd>${esc(c?.local || '—')}${c?.update && !d.version.docker ? ` <span class="upd-text">→ ${esc(c.remote)}</span>` : ''}</dd>`; }).join('')}
      <dt>API latency</dt><dd>${d.latencyMs ?? '—'} ms</dd>
      ${dnsRows(d)}
      <dt>Last seen</dt><dd>${ago(d.lastSeen)}</dd>
    </dl>
    <div class="btn-row">
      ${d.role === 'slave' && cl ? '<button class="btn sm" data-act="promote">Make primary</button>' : ''}
      <a class="btn sm" href="${esc(d.url)}/admin/" target="_blank" rel="noopener noreferrer">Open Pi-hole admin ↗</a>
    </div>`;
  side.classList.add('open');
  $('[data-act=close]', side).addEventListener('click', () => selectInstance(null));
  $('[data-act=promote]', side)?.addEventListener('click', () => promoteToMaster(d.id));
}

// ------------------------------------------------------------------ clusters view (cluster › sites › networks)
let clusterCache = [];
let instanceCache = [];
let siteCache = [];
// Cluster boxes start closed; remember the ones the user opened.
const expanded = new Set(JSON.parse(localStorage.getItem('pw.expanded') || '[]'));
const saveExpanded = () => localStorage.setItem('pw.expanded', JSON.stringify([...expanded]));
const CROWN = '<svg class="crown" viewBox="0 0 24 24" aria-hidden="true"><path d="M2 19V7l5.5 4.5L12 4l4.5 7.5L22 7v12z"/></svg>';
const masterBadge = () => `<span class="badge master plain">${CROWN} Primary</span>`;
// Roles are stored as master/slave; the UI calls them primary/replica.
const roleName = (r) => (r === 'master' ? 'primary' : r === 'slave' ? 'replica' : esc(r));

async function loadData() {
  [clusterCache, instanceCache, siteCache] = await Promise.all([api('GET', '/clusters'), api('GET', '/instances'), api('GET', '/sites')]);
  if (!S.meta) S.meta = await api('GET', '/meta');
}

async function renderClusters(root) {
  root.innerHTML = `
    <div class="page">
      <div class="page-head">
        <div><h1>Clusters</h1><div class="subtitle">In each cluster, the replicas copy the primary's settings. Sites are the networks a cluster serves.</div></div>
        <div class="btn-row"><button class="btn" data-act="new-site">Add site</button><button class="btn primary" data-act="new-cluster">Add cluster</button></div>
      </div>
      <div id="cluster-list"><div class="muted">Loading…</div></div>
    </div>`;
  $('[data-act=new-cluster]', root).addEventListener('click', () => editCluster(null));
  $('[data-act=new-site]', root).addEventListener('click', () => editSite(null));
  $('#cluster-list', root).addEventListener('click', onClusterAction);
  await loadData();
  drawClusterCards();
}

const liveCluster = (id) => S.snapshot?.clusters.find((c) => c.id === id);

// "next check in 3:42", kept ticking by the 1 s timer below.
function countdownText(at) {
  const s = Math.round((at - Date.now()) / 1000);
  if (s <= 0) return 'checking…';
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
  return `next check in ${h ? `${h}:${String(m).padStart(2, '0')}` : m}:${String(sec).padStart(2, '0')}`;
}
const countdown = (at, syncing) => (syncing ? '<span class="countdown">syncing…</span>'
  : at ? `<span class="countdown" data-at="${at}">${countdownText(at)}</span>` : '');
setInterval(() => {
  for (const el of $$('.countdown[data-at]')) el.textContent = countdownText(Number(el.dataset.at));
}, 1000);

// ---- Pi-hole versions (read-only: updates are run on the host, not through the API)
const UPDATE_HOW = 'To update, run "pihole -up" on the Pi-hole host, or pull the new image if it runs in Docker.';
const versionText = (v) => (!v ? '—' : v.docker ? `docker ${v.docker.local}` : [v.core?.local, v.ftl?.local && `FTL ${v.ftl.local}`].filter(Boolean).join(' · ') || '—');
const updateBadge = (v) => (v?.updateAvailable
  ? `<span class="badge upd plain" title="${esc(`${v.updates.join('\n')}\n\n${UPDATE_HOW}`)}">Update available</span>` : '');
function mixedText(cv) {
  return (cv?.mixed || []).map((m) => `${m.component}: ${Object.entries(m.versions).map(([ver, names]) => `${ver} (${names.join(', ')})`).join(' vs ')}`);
}
const liveSite = (site) => S.snapshot?.sites.find((x) => x.key === `s${site.id}`);
const sourcesFor = (site) => (S.snapshot?.sources || []).filter((src) => src.siteKey === `s${site.id}`);

// Discovered (unmapped) networks, keyed by the cluster(s) whose Pi-holes they reach ('none' = no cluster).
function discoveredByCluster() {
  const instCluster = new Map((S.snapshot?.instances || []).map((i) => [String(i.id), i.clusterId]));
  const out = new Map();
  for (const d of S.snapshot?.discovered || []) {
    const ids = new Set(Object.keys(d.links || {}).map((k) => instCluster.get(k)).filter(Boolean));
    for (const k of ids.size ? ids : ['none']) {
      if (!out.has(k)) out.set(k, []);
      out.get(k).push(d);
    }
  }
  return out;
}

function siteBlock(site) {
  const live = liveSite(site);
  const srcs = sourcesFor(site);
  const kind = S.meta.siteKinds[site.kind]?.label || site.kind;
  return `<div class="site-block" data-site="${site.id}" data-color="${esc(site.color)}">
    <div class="site-head">
      <span class="kind-pill">${esc(kind)}</span><b>${esc(site.name)}</b>
      <span class="spacer"></span>
      <span class="mono small rate">${live ? fmtRate(live.rate) : '0'} q/m</span>
      <button class="btn sm ghost" data-act="edit-site">Edit</button>
      <button class="btn sm ghost" data-act="delete-site">Delete</button>
    </div>
    <ul class="nets">${site.subnets.map((c) => {
      const src = srcs.find((x) => x.cidr === c);
      return `<li><span class="mono">${esc(c)}</span><span class="mono small muted">${src ? `${src.clientCount} client${src.clientCount === 1 ? '' : 's'} · ${fmtRate(src.rate)} q/m` : 'idle'}</span></li>`;
    }).join('') || '<li><span class="dim small">No networks</span></li>'}</ul>
  </div>`;
}

function discoveredBlock(list, clusterId) {
  if (!list?.length) return '';
  const own = siteCache.filter((s) => s.cluster_id === clusterId);
  const others = siteCache.filter((s) => s.cluster_id !== clusterId);
  const opt = (s) => `<option value="${s.id}">${esc(s.name)}</option>`;
  const options = own.length && others.length
    ? `<optgroup label="This cluster">${own.map(opt).join('')}</optgroup><optgroup label="Other sites">${others.map(opt).join('')}</optgroup>`
    : siteCache.map(opt).join('');
  return `<div class="disc">
    <h4>Networks not in a site</h4>
    ${list.map((d) => `<div class="disc-row" data-cidr="${esc(d.cidr)}">
      <span class="mono">${esc(d.cidr)}</span>
      <span class="mono small muted">${fmtRate(d.rate)} q/m</span>
      <span class="small dim ellip">${d.top.map((c) => esc(c.label)).join(', ')}</span>
      <span class="btn-row end">${siteCache.length ? `<select class="sel-sm">${options}</select><button class="btn sm" data-act="assign">Assign</button>` : ''}
        <button class="btn sm ghost" data-act="new-from">New site</button></span>
    </div>`).join('')}
  </div>`;
}

function clusterBox(c, disc) {
  const live = liveCluster(c.id) || c.status || {};
  const drift = live.drift || {};
  const syncing = live.syncing;
  const open = expanded.has(String(c.id));
  const members = c.members.map((m) => {
    const inst = S.snapshot?.instances.find((i) => i.id === m.id);
    const dr = drift[m.id];
    let badge;
    if (m.role === 'master') badge = masterBadge();
    else if (!dr) badge = '<span class="badge muted">Not checked</span>';
    else if (dr.error) badge = '<span class="badge err">Error</span>';
    else if (dr.parts.length) badge = '<span class="badge warn">Drift</span>';
    else badge = '<span class="badge ok">In sync</span>';
    const sub = m.role !== 'master' && dr?.parts?.length ? `Differs: ${dr.parts.map(partLabel).join(', ')}` : dr?.error ? esc(dr.error) : esc(inst?.url || '');
    return `<li data-member="${m.id}">
      <div><div class="name">${esc(m.name)} ${inst && !inst.online ? '<span class="badge err plain">Offline</span>' : ''} ${updateBadge(inst?.version)}</div><div class="sub">${sub}</div></div>
      <span class="phase">${esc(S.progress[m.id] || '')}</span>
      ${badge}</li>`;
  }).join('') || '<li><span class="muted">No Pi-holes in this cluster</span></li>';
  const scopeTxt = [
    ...Object.entries(c.scope.gravity).filter(([, v]) => v).map(([k]) => PART_LABELS[k]),
    ...c.scope.config.map((k) => S.meta?.configKeys[k] || k),
  ].join(' · ') || 'nothing selected';
  const hasMaster = c.members.some((m) => m.role === 'master');
  const hasSlaves = c.members.some((m) => m.role !== 'master');
  const canSync = hasMaster && (hasSlaves || !!c.pair_source_id);
  const pairSrc = c.pair_source_id ? clusterCache.find((x) => x.id === c.pair_source_id) : null;
  const pairScopeTxt = c.pair_source_id ? [
    ...Object.entries(c.pair_scope.gravity).filter(([, v]) => v).map(([k]) => PART_LABELS[k]),
    ...c.pair_scope.config.map((k) => S.meta?.configKeys[k] || k),
  ].join(' · ') : '';
  const pairState = live.pair ? (live.pair.error ? `<span class="badge err plain">${esc(live.pair.error)}</span>` : live.pair.parts?.length ? `<span class="badge warn plain">Differs: ${live.pair.parts.map(partLabel).map(esc).join(', ')}</span>` : '<span class="badge ok plain">In sync</span>') : '';
  const sites = siteCache.filter((s) => s.cluster_id === c.id);
  const qpm = (S.snapshot?.instances || []).filter((i) => i.clusterId === c.id).reduce((a, i) => a + i.qpm, 0);
  const status = syncing ? '<span class="badge busy">Syncing</span>' : live.error ? '<span class="badge err">Error</span>'
    : Object.values(drift).some((d) => d.error || d.parts?.length) || live.pair?.error || live.pair?.parts?.length ? '<span class="badge warn">Needs attention</span>'
    : live.checkedAt ? '<span class="badge ok">In sync</span>' : '<span class="badge muted">Not checked</span>';
  return `<section class="panel cluster-box ${open ? 'open' : ''}" data-cluster="${c.id}" data-color="${esc(c.color)}">
    <header class="cbox-head" data-act="toggle">
      <span class="chev">▸</span>
      <div><h2>${esc(c.name)}</h2>
        <div class="cluster-meta">${c.sync_mode === 'auto' ? 'Automatic sync' : 'Manual sync'} · ${countdown(live.nextCheckAt, syncing)}
          · ${c.members.length} Pi-hole${c.members.length === 1 ? '' : 's'} · ${sites.length} site${sites.length === 1 ? '' : 's'}</div></div>
      <span class="spacer"></span>
      ${live.versions?.mixed?.length ? '<span class="badge warn plain" title="Members run different Pi-hole versions">Mixed versions</span>' : ''}
      ${live.versions?.updates?.length ? `<span class="badge upd plain" title="${esc(UPDATE_HOW)}">${live.versions.updates.length} update${live.versions.updates.length === 1 ? '' : 's'}</span>` : ''}
      <span class="stat-mini"><b class="mono">${fmtRate(qpm)}</b> q/m</span>
      ${status}
    </header>
    <div class="cbox-body" ${open ? '' : 'hidden'}>
      <div class="cbox-col">
        <h3>Pi-holes</h3>
        ${live.error ? `<p class="err-text">${esc(live.error)}</p>` : ''}
        <ul class="members">${members}</ul>
        ${live.versions?.mixed?.length ? `<div class="upd-note warn"><b>Mixed Pi-hole versions</b><div class="small">${mixedText(live.versions).map(esc).join('<br>')}</div>
          <div class="dim small">Sync works best when every member runs the same release. Update the older ones to match.</div></div>` : ''}
        <dl class="kv cbox-facts small">
          ${pairSrc ? `<dt>Copies from</dt><dd>${esc(pairSrc.name)} (one-way): ${esc(pairScopeTxt || 'nothing selected')} ${pairState}</dd>` : ''}
          <dt>Syncs</dt><dd>${esc(scopeTxt)}</dd>
          <dt>Last sync</dt><dd>${c.last_sync_at ? `${ago(c.last_sync_at)} (${esc((RESULT_LABEL[c.last_sync_status] || c.last_sync_status || '').toLowerCase())})` : 'Never'} · checked ${ago(live.checkedAt)}</dd>
          <dt>Backups</dt><dd>${c.backup_schedule === 'off' ? 'Not scheduled' : `${SCHEDULE_LABEL[c.backup_schedule]} at ${hourLabel(c.backup_hour)}, next ${until(c.next_backup_at)}`}${c.last_backup_at ? ` · last ${ago(c.last_backup_at)}` : ''} · <a href="#/backups">View backups</a></dd>
        </dl>
        <div class="btn-row mt">
          <button class="btn sm primary" data-act="sync" ${syncing || !canSync ? 'disabled' : ''}>Sync now</button>
          <button class="btn sm" data-act="force" ${syncing || !canSync ? 'disabled' : ''} title="Copy everything in the sync scope, even items that already match">Full sync</button>
          <button class="btn sm" data-act="check" ${syncing ? 'disabled' : ''}>Check now</button>
          <button class="btn sm" data-act="backup-master" ${hasMaster ? '' : 'disabled'}>Back up primary</button>
          <span class="spacer"></span>
          <button class="btn sm ghost" data-act="edit">Edit</button>
          <button class="btn sm ghost" data-act="delete">Delete</button>
        </div>
      </div>
      <div class="cbox-col cbox-sites">
        <h3 class="row-h">Sites and networks <button class="btn sm" data-act="add-site">Add site</button></h3>
        ${sites.map(siteBlock).join('') || '<p class="dim small">No sites. Add the networks this cluster serves, such as LAN, Wi-Fi or VPN.</p>'}
        ${discoveredBlock(disc.get(c.id), c.id)}
      </div>
    </div>
  </section>`;
}

function unassignedBox(disc) {
  const sites = siteCache.filter((s) => !s.cluster_id);
  const loose = instanceCache.filter((i) => !i.cluster_id);
  const list = disc.get('none');
  if (!sites.length && !loose.length && !list?.length) return '';
  const open = expanded.has('none');
  return `<section class="panel cluster-box unassigned ${open ? 'open' : ''}" data-cluster="none" data-color="#5a6e82">
    <header class="cbox-head" data-act="toggle"><span class="chev">▸</span>
      <div><h2>Not in a cluster</h2><div class="cluster-meta">Pi-holes and sites that aren't in a cluster</div></div></header>
    <div class="cbox-body" ${open ? '' : 'hidden'}>
      <div class="cbox-col">
        <h3>Pi-holes</h3>
        <ul class="members">${loose.map((i) => `<li class="two-col"><div><div class="name">${esc(i.name)}</div><div class="sub">${esc(i.url)}</div></div><span class="badge muted">Standalone</span></li>`).join('')
          || '<li><span class="dim small">Every Pi-hole is in a cluster.</span></li>'}</ul>
      </div>
      <div class="cbox-col cbox-sites">
        <h3 class="row-h">Sites and networks <button class="btn sm" data-act="add-site">Add site</button></h3>
        ${sites.map(siteBlock).join('') || '<p class="dim small">No sites.</p>'}
        ${discoveredBlock(list, null)}
      </div>
    </div>
  </section>`;
}

function drawClusterCards() {
  const list = $('#cluster-list');
  if (!list) return;
  // Don't yank a dropdown out from under the user; try again shortly.
  if (document.activeElement?.tagName === 'SELECT' && list.contains(document.activeElement)) {
    refreshClusterCards();
    return;
  }
  const picked = new Map($$('[data-cidr] select', list).map((s) => [`${s.closest('[data-cluster]').dataset.cluster}|${s.closest('[data-cidr]').dataset.cidr}`, s.value]));
  const disc = discoveredByCluster();
  list.innerHTML = (clusterCache.map((c) => clusterBox(c, disc)).join('') + unassignedBox(disc))
    || `<div class="panel pad"><h3>No clusters</h3><p class="muted">Add a cluster, choose its primary Pi-hole and the replicas that copy it, then add the sites it serves.</p></div>`;
  for (const s of $$('[data-cidr] select', list)) {
    const v = picked.get(`${s.closest('[data-cluster]').dataset.cluster}|${s.closest('[data-cidr]').dataset.cidr}`);
    if (v) s.value = v;
  }
  applyColors(list);
}

let refreshTimer = null;
function refreshClusterCards() {
  clearTimeout(refreshTimer);
  refreshTimer = setTimeout(drawClusterCards, 250);
}

function updateClusterProgress() {
  for (const li of $$('[data-member]')) {
    $('.phase', li).textContent = S.progress[li.dataset.member] || '';
  }
}

async function reloadClusters() {
  await loadData();
  drawClusterCards();
}

async function onClusterAction(e) {
  const btn = e.target.closest('[data-act]');
  if (!btn) return;
  const box = btn.closest('[data-cluster]');
  const key = box?.dataset.cluster;
  const id = key === 'none' ? null : Number(key);
  const c = clusterCache.find((x) => x.id === id);
  const site = siteCache.find((s) => s.id === Number(btn.closest('[data-site]')?.dataset.site));
  const cidr = btn.closest('[data-cidr]')?.dataset.cidr;
  try {
    switch (btn.dataset.act) {
      case 'toggle': {
        if (e.target.closest('button, select, a')) return;
        const open = !box.classList.contains('open');
        box.classList.toggle('open', open);
        $('.cbox-body', box).hidden = !open;
        if (open) expanded.add(key);
        else expanded.delete(key);
        saveExpanded();
        break;
      }
      case 'sync':
      case 'force': {
        if (btn.dataset.act === 'force' && !(await confirmModal('Full sync',
          `Copy everything in the sync scope from the primary of <b>${esc(c.name)}</b> to every replica, including items that already match? Each replica is backed up first.`, 'Full sync', { danger: true }))) return;
        btn.disabled = true;
        await api('POST', `/clusters/${id}/sync`, { force: btn.dataset.act === 'force' });
        toast(`Syncing ${c.name}…`);
        break;
      }
      case 'check':
        btn.disabled = true;
        await api('POST', `/clusters/${id}/check`);
        await reloadClusters();
        break;
      case 'edit':
        editCluster(c);
        break;
      case 'delete': {
        // Sites can be handed to another cluster (e.g. when migrating to new Pi-holes);
        // otherwise they stay in pi-warmer outside any cluster.
        const sites = siteCache.filter((s) => s.cluster_id === c.id);
        const others = clusterCache.filter((x) => x.id !== c.id);
        const offerMove = sites.length && others.length;
        openModal({
          title: 'Delete cluster',
          danger: true,
          submitLabel: 'Delete',
          body: `<p>Delete <b>${esc(c.name)}</b>? Its Pi-holes stay in pi-warmer, outside any cluster.${offerMove ? '' : ' Its sites do too.'}</p>
            ${offerMove ? `<label class="field"><span>Move its ${sites.length} site${sites.length > 1 ? 's' : ''} to</span><select name="move">
              <option value="">No cluster (keep them unassigned)</option>
              ${others.map((x) => `<option value="${x.id}">${esc(x.name)}</option>`).join('')}</select></label>` : ''}`,
          onSubmit: async (form) => {
            const to = form.move?.value;
            await api('DELETE', `/clusters/${id}${to ? `?move_sites_to=${to}` : ''}`);
            await reloadClusters();
            toast(to ? `Cluster deleted; sites moved to ${others.find((x) => String(x.id) === to)?.name}` : 'Cluster deleted', 'ok');
          },
        });
        break;
      }
      case 'backup-master': {
        const m = c.members.find((x) => x.role === 'master');
        await takeBackup(m.id, btn);
        await reloadClusters();
        break;
      }
      case 'add-site':
        editSite(null, [], id);
        break;
      case 'edit-site':
        editSite(site);
        break;
      case 'delete-site':
        if (await confirmModal('Delete site', `Delete <b>${esc(site.name)}</b>? Its networks go back to being grouped automatically.`, 'Delete', { danger: true })) {
          await api('DELETE', `/sites/${site.id}`);
          await reloadClusters();
          toast('Site deleted', 'ok');
        }
        break;
      case 'new-from':
        editSite(null, [cidr], id);
        break;
      case 'assign': {
        const target = siteCache.find((s) => s.id === Number($('select', btn.closest('[data-cidr]')).value));
        if (!target) return;
        btn.disabled = true;
        await api('PUT', `/sites/${target.id}`, { subnets: [...target.subnets, cidr] });
        toast(`Added ${cidr} to ${target.name}`, 'ok');
        await reloadClusters();
        break;
      }
      default:
    }
  } catch (err) {
    toast(err.message, 'err');
    btn.disabled = false;
  }
}

function editCluster(c) {
  const meta = S.meta;
  const scope = c?.scope || meta.defaultScope;
  const pscope = c?.pair_source_id ? c.pair_scope : meta.defaultPairScope;
  const available = instanceCache.filter((i) => !i.cluster_id || i.cluster_id === c?.id);
  const masterId = c?.members.find((m) => m.role === 'master')?.id;
  const slaveIds = new Set(c?.members.filter((m) => m.role !== 'master').map((m) => m.id) || []);
  const body = `
    <div class="two">
      <label class="field"><span>Name</span><input type="text" name="name" value="${esc(c?.name || '')}" maxlength="64" required></label>
      <label class="field"><span>Colour</span><input type="color" name="color" value="${esc(c?.color || '#00f0ff')}"></label>
    </div>
    <div class="two">
      <label class="field"><span>Primary</span>
        <select name="master_id"><option value="">None</option>
          ${available.map((i) => `<option value="${i.id}" ${i.id === masterId ? 'selected' : ''}>${esc(i.name)}</option>`).join('')}
        </select></label>
      <div class="field"><span class="lbl">Replicas</span>
        <div id="slave-list">${available.length ? available.map((i) => `
          <label class="check"><input type="checkbox" name="slave" value="${i.id}" ${slaveIds.has(i.id) ? 'checked' : ''}> ${esc(i.name)}</label>`).join('')
          : '<div class="dim small">Every Pi-hole is already in a cluster. Add a Pi-hole first.</div>'}</div>
      </div>
    </div>
    <div class="two">
      <label class="field"><span>Sync mode</span>
        <select name="sync_mode">
          <option value="manual" ${c?.sync_mode !== 'auto' ? 'selected' : ''}>Manual: report differences</option>
          <option value="auto" ${c?.sync_mode === 'auto' ? 'selected' : ''}>Automatic: fix differences</option>
        </select></label>
      <label class="field"><span>Check every (minutes)</span><input type="number" name="sync_interval" min="1" max="1440" value="${c?.sync_interval ?? 15}"></label>
    </div>
    <fieldset><legend>Gravity (via Teleporter)</legend>
      ${Object.entries(meta.gravityParts).map(([k, label]) => `
        <label class="check"><input type="checkbox" name="g_${k}" ${scope.gravity[k] ? 'checked' : ''}> ${esc(label)}</label>`).join('')}
      <label class="check"><input type="checkbox" name="runGravity" ${scope.runGravity ? 'checked' : ''}>
        <span>Update gravity on replicas when adlists change<small>Downloads the lists so new adlists take effect straight away.</small></span></label>
      <div class="hint">Groups are always copied too, so group assignments stay consistent. Copying replaces these tables on the replica.</div>
    </fieldset>
    <fieldset><legend>Configuration keys (via config API)</legend>
      ${Object.entries(meta.configKeys).map(([k, label]) => `
        <label class="check"><input type="checkbox" name="cfg" value="${esc(k)}" ${scope.config.includes(k) ? 'checked' : ''}>
          <span>${esc(label)}<small class="mono">${esc(k)}</small></span></label>`).join('')}
      <div class="hint">Only these keys are copied. Settings that belong to one host, such as interfaces, web password and DHCP, are never changed.</div>
    </fieldset>
    <fieldset><legend>Copy from another cluster</legend>
      <label class="field"><span>Keep this cluster's primary in line with</span>
        <select name="pair_source_id"><option value="">No other cluster</option>
          ${clusterCache.filter((x) => x.id !== c?.id).map((x) => `<option value="${x.id}" ${c?.pair_source_id === x.id ? 'selected' : ''}>${esc(x.name)}</option>`).join('')}
        </select></label>
      <div id="pair-scope" ${c?.pair_source_id ? '' : 'hidden'}>
        <div class="lbl">What to copy</div>
        ${Object.entries(meta.gravityParts).map(([k, label]) => `
          <label class="check"><input type="checkbox" name="pg_${k}" ${pscope.gravity[k] ? 'checked' : ''}> ${esc(label)}</label>`).join('')}
        ${Object.entries(meta.configKeys).map(([k, label]) => `
          <label class="check"><input type="checkbox" name="pcfg" value="${esc(k)}" ${pscope.config.includes(k) ? 'checked' : ''}>
            <span>${esc(label)}<small class="mono">${esc(k)}</small></span></label>`).join('')}
        <label class="check"><input type="checkbox" name="prunGravity" ${pscope.runGravity ? 'checked' : ''}> Update gravity on this primary when adlists change</label>
      </div>
      <div class="hint">Copying is one-way. This cluster's primary is backed up, then updated to match the other cluster's primary, and its replicas follow as usual. Anything copied is overwritten here, so make those changes on the other cluster. Everything else stays local.</div>
    </fieldset>
    <fieldset><legend>Scheduled backups of the primary</legend>
      <div class="three">
        <label class="field"><span>Schedule</span><select name="backup_schedule">${Object.entries(SCHEDULE_LABEL).map(([k, v]) => `<option value="${k}" ${(c?.backup_schedule || 'off') === k ? 'selected' : ''}>${v}</option>`).join('')}</select></label>
        <label class="field"><span>At</span><select name="backup_hour">${Array.from({ length: 24 }, (_, h) => `<option value="${h}" ${(c?.backup_hour ?? 3) === h ? 'selected' : ''}>${hourLabel(h)}</option>`).join('')}</select></label>
        <label class="field"><span>Keep</span><input type="number" name="backup_keep" min="1" max="365" value="${c?.backup_keep ?? 8}"></label>
      </div>
      <div class="hint">If a change goes wrong, restore the primary from a backup, then sync.</div>
    </fieldset>`;
  openModal({
    title: c ? `Edit ${c.name}` : 'Add cluster',
    body, wide: true, submitLabel: c ? 'Save' : 'Add cluster',
    onOpen: (form) => {
      // A Pi-hole can't be master and slave at once. When the master changes,
      // the former master stays in the cluster as a slave (ticked by default).
      let prev = form.master_id.value;
      const sync = () => {
        const m = form.master_id.value;
        for (const cb of $$('input[name=slave]', form)) {
          const isMaster = cb.value === m;
          if (prev && cb.value === prev && !isMaster) cb.checked = true;
          cb.disabled = isMaster;
          if (isMaster) cb.checked = false;
          cb.closest('label').classList.toggle('is-master', isMaster);
        }
        prev = m;
      };
      form.master_id.addEventListener('change', sync);
      sync();
      form.pair_source_id.addEventListener('change', () => { $('#pair-scope', form).hidden = !form.pair_source_id.value; });
    },
    onSubmit: async (form) => {
      const fd = new FormData(form);
      const data = {
        name: fd.get('name'),
        color: fd.get('color'),
        master_id: fd.get('master_id') || null,
        slave_ids: fd.getAll('slave').map(Number),
        sync_mode: fd.get('sync_mode'),
        sync_interval: Number(fd.get('sync_interval')),
        backup_schedule: fd.get('backup_schedule'),
        backup_hour: Number(fd.get('backup_hour')),
        backup_keep: Number(fd.get('backup_keep')),
        pair_source_id: fd.get('pair_source_id') ? Number(fd.get('pair_source_id')) : null,
        pair_scope: {
          gravity: Object.fromEntries(Object.keys(meta.gravityParts).map((k) => [k, fd.has(`pg_${k}`)])),
          config: fd.getAll('pcfg'),
          runGravity: fd.has('prunGravity'),
        },
        scope: {
          gravity: Object.fromEntries(Object.keys(meta.gravityParts).map((k) => [k, fd.has(`g_${k}`)])),
          config: fd.getAll('cfg'),
          runGravity: fd.has('runGravity'),
        },
      };
      await api(c ? 'PUT' : 'POST', c ? `/clusters/${c.id}` : '/clusters', data);
      toast(c ? 'Cluster saved' : 'Cluster added', 'ok');
      await loadData();
      drawClusterCards();
    },
  });
}

// ------------------------------------------------------------------ instances view
async function renderInstances(root) {
  root.innerHTML = `
    <div class="page">
      <div class="page-head">
        <div><h1>Pi-holes</h1><div class="subtitle">The Pi-hole v6 servers that pi-warmer monitors and syncs.</div></div>
        <button class="btn primary" data-act="new">Add Pi-hole</button>
      </div>
      <div class="panel"><table class="data">
        <thead><tr><th>Name</th><th>Status</th><th>Cluster</th><th class="right">Rate</th><th class="right">Blocked</th><th>Version</th><th></th></tr></thead>
        <tbody id="inst-body"><tr><td colspan="7" class="muted">Loading…</td></tr></tbody>
      </table></div>
    </div>`;
  $('[data-act=new]', root).addEventListener('click', () => editInstance(null));
  $('#inst-body', root).addEventListener('click', onInstanceAction);
  await loadData();
  drawInstances();
}

function drawInstances() {
  const body = $('#inst-body');
  if (!body) return;
  if (!instanceCache.length) {
    body.innerHTML = '<tr><td colspan="7" class="muted">No Pi-holes. Select <b>Add Pi-hole</b> to add one.</td></tr>';
    return;
  }
  body.innerHTML = instanceCache.map((i) => {
    const cl = clusterCache.find((c) => c.id === i.cluster_id);
    return `<tr data-inst="${i.id}">
      <td><div><b>${esc(i.name)}</b></div><div class="dim small mono">${esc(i.url)}</div></td>
      <td class="st"></td>
      <td>${cl ? `<span class="badge ${i.role === 'master' ? 'master' : 'info'} plain">${i.role === 'master' ? CROWN : ''}${esc(cl.name)} · ${roleName(i.role)}</span>` : '<span class="dim">—</span>'}</td>
      <td class="right mono rate nw"></td>
      <td class="right mono blk nw"></td>
      <td class="mono small ver"></td>
      <td class="right"><div class="btn-row end nowrap">
        <a class="btn sm ghost" href="${esc(i.url)}/admin/" target="_blank" rel="noopener noreferrer" title="Open the ${esc(i.name)} admin page in a new tab">Open ↗</a>
        <button class="btn sm ghost" data-act="backup">Back up</button>
        <a class="btn sm ghost" href="#/backups/${i.id}">Backups</a>
        <button class="btn sm ghost" data-act="edit">Edit</button>
        <button class="btn sm ghost" data-act="delete">Remove</button></div></td>
    </tr>`;
  }).join('');
  updateInstanceStatus();
}

// DNS probe summary shown beside an instance's status.
function dnsBadge(d) {
  const p = d.dns;
  if (!p) return '';
  if (!p.ok) return ` <span class="badge err plain">DNS: ${esc(p.error)}</span>`;
  const up = p.upstream && !p.upstream.ok ? ` <span class="badge warn plain">upstream: ${esc(p.upstream.error)}</span>` : '';
  return ` <span class="dim small">· DNS ${p.ms} ms</span>${up}`;
}

function dnsRows(d) {
  const p = d.dns;
  if (!p) return '<dt>DNS probe</dt><dd class="dim">Not run yet</dd>';
  return `<dt>DNS probe</dt><dd>${p.ok ? `answers in ${p.ms} ms` : `<span class="err-text">${esc(p.error)}</span>`} <span class="dim small">${ago(p.at)}</span></dd>
    ${p.upstream ? `<dt>New lookups</dt><dd>${p.upstream.ok ? `${p.upstream.ms} ms` : `<span class="err-text">${esc(p.upstream.error)}</span>`}</dd>` : ''}`;
}

function updateInstanceStatus() {
  for (const tr of $$('#inst-body tr[data-inst]')) {
    const d = S.snapshot?.instances.find((i) => i.id === Number(tr.dataset.inst));
    if (!d) continue;
    $('.st', tr).innerHTML = !d.enabled ? '<span class="badge muted">Disabled</span>'
      : d.online ? `${d.refusing ? '<span class="badge err">Refusing queries</span>' : '<span class="badge ok">Online</span>'} <span class="dim small">API ${d.latencyMs} ms</span>${dnsBadge(d)}${d.refusing ? `<div class="err-text">${Math.round(d.refusing.ratio * 100)}% of new queries refused (${num(d.refusing.count)} in ${d.refusing.windowSec}s)</div>` : ''}${d.throttled ? `<div class="warn-text small">${d.throttled.length} client${d.throttled.length > 1 ? 's' : ''} rate-limited: ${d.throttled.map((t) => esc(t.name || t.ip)).join(', ')}</div>` : ''}`
      : `<span class="badge err">Offline</span><div class="err-text">${esc(d.error || '')}</div>`;
    $('.rate', tr).textContent = d.online ? `${fmtRate(d.qpm)} q/m` : '—';
    $('.blk', tr).textContent = d.online ? pct(d.blockedPct) : '—';
    $('.ver', tr).innerHTML = `${esc(versionText(d.version))} ${updateBadge(d.version)}`;
  }
}

async function onInstanceAction(e) {
  const btn = e.target.closest('[data-act]');
  if (!btn) return;
  const id = Number(btn.closest('[data-inst]').dataset.inst);
  const inst = instanceCache.find((i) => i.id === id);
  try {
    if (btn.dataset.act === 'edit') editInstance(inst);
    if (btn.dataset.act === 'backup') await takeBackup(inst.id, btn);
    if (btn.dataset.act === 'delete') {
      if (await confirmModal('Remove Pi-hole', `Remove <b>${esc(inst.name)}</b> from pi-warmer? The Pi-hole itself isn't changed, but its backups are deleted.`, 'Remove', { danger: true })) {
        await api('DELETE', `/instances/${id}`);
        await loadData();
        drawInstances();
        toast('Pi-hole removed', 'ok');
      }
    }
  } catch (err) {
    toast(err.message, 'err');
  }
}

function editInstance(inst) {
  const body = `
    <label class="field"><span>Name</span><input type="text" name="name" value="${esc(inst?.name || '')}" maxlength="64" placeholder="pihole-kitchen" required></label>
    <label class="field"><span>URL</span><input type="text" name="url" value="${esc(inst?.url || '')}" placeholder="https://192.168.1.2" required>
      <div class="hint">Base address of the Pi-hole web server (with or without /admin).</div></label>
    <label class="field"><span>Password</span>
      <input type="password" name="password" autocomplete="new-password" placeholder="${inst?.has_password ? 'Leave blank to keep the current password' : 'Web interface or app password'}">
      <div class="hint">Use the web password, or an app password with <span class="mono">webserver.api.app_sudo</span> turned on. Sync needs one of these.</div></label>
    ${inst?.has_password ? '<label class="check"><input type="checkbox" name="clear_password"> Remove the saved password (this Pi-hole has no password)</label>' : ''}
    <label class="check"><input type="checkbox" name="verify_tls" ${inst?.verify_tls ? 'checked' : ''}>
      <span>Verify TLS certificate<small>Leave this off if the Pi-hole uses its default self-signed certificate.</small></span></label>
    <label class="check"><input type="checkbox" name="enabled" ${!inst || inst.enabled ? 'checked' : ''}> <span>Monitor and sync this Pi-hole</span></label>
    <fieldset><legend>DNS probe</legend>
      <div class="two">
        <label class="field"><span>DNS address</span><input type="text" name="dns_host" value="${esc(inst?.dns_host || '')}" placeholder="Same as the URL"></label>
        <label class="field"><span>DNS port</span><input type="number" name="dns_port" min="1" max="65535" value="${inst?.dns_port || 53}"></label>
      </div>
      <div class="hint">pi-warmer sends a DNS query to this address to check that the Pi-hole answers DNS, not just its API. Change it only if DNS listens on a different address.</div>
    </fieldset>
    <fieldset><legend>Cluster</legend>
      <div class="two">
        <label class="field"><span>Cluster</span><select name="cluster_id">
          <option value="">None</option>
          ${clusterCache.map((c) => `<option value="${c.id}" ${inst?.cluster_id === c.id ? 'selected' : ''}>${esc(c.name)}</option>`).join('')}
        </select></label>
        <label class="field"><span>Role</span><select name="role">
          <option value="slave" ${inst?.role !== 'master' ? 'selected' : ''}>Replica: copies the primary</option>
          <option value="master" ${inst?.role === 'master' ? 'selected' : ''}>Primary: where you make changes</option>
        </select></label>
      </div>
      <div class="hint" id="role-hint"></div>
    </fieldset>
    <div class="test-result" id="test-result"></div>`;
  openModal({
    title: inst ? `Edit ${inst.name}` : 'Add Pi-hole',
    body,
    submitLabel: inst ? 'Save' : 'Add Pi-hole',
    extraActions: '<button type="button" class="btn" data-act="test">Test connection</button>',
    onOpen: (form) => {
      const roleHint = () => {
        const c = clusterCache.find((x) => x.id === Number(form.cluster_id.value));
        form.role.disabled = !c;
        const master = c?.members.find((m) => m.role === 'master' && m.id !== inst?.id);
        $('#role-hint', form).innerHTML = !c ? 'A Pi-hole outside a cluster is monitored but never synced.'
          : form.role.value === 'master' && master ? `<b>${esc(master.name)}</b> is the current primary and becomes a replica. The other replicas then copy this Pi-hole.`
          : form.role.value === 'slave' && !master ? `${esc(c.name)} has no primary yet, so nothing is copied to this Pi-hole until it has one.`
          : form.role.value === 'slave' ? `The next sync overwrites its lists and synced settings with those from <b>${esc(master.name)}</b>.` : '';
      };
      form.cluster_id.addEventListener('change', roleHint);
      form.role.addEventListener('change', roleHint);
      roleHint();
      const btn = $('[data-act=test]', form);
      btn.addEventListener('click', async () => {
        const out = $('#test-result', form);
        out.innerHTML = '<span class="badge busy">Testing</span>';
        btn.disabled = true;
        try {
          const r = await api('POST', '/instances/test', {
            id: inst?.id, url: form.url.value, password: form.password.value, verify_tls: form.verify_tls.checked,
          });
          out.innerHTML = r.ok
            ? `<span class="badge ok">Connected</span> Pi-hole ${esc(r.version)} · ${r.latencyMs} ms
               ${r.teleporter.ok ? ' · Teleporter available' : `<div class="err-text">Teleporter isn't available (${esc(r.teleporter.error)}), so this Pi-hole can't be synced or backed up.</div>`}`
            : `<span class="badge err">Failed</span> <span class="err-text">${esc(r.error)}</span>`;
        } catch (err) {
          out.innerHTML = `<span class="badge err">Failed</span> <span class="err-text">${esc(err.message)}</span>`;
        } finally {
          btn.disabled = false;
        }
      });
    },
    onSubmit: async (form) => {
      const data = {
        name: form.name.value,
        url: form.url.value,
        password: form.password.value,
        verify_tls: form.verify_tls.checked,
        enabled: form.enabled.checked,
        dns_host: form.dns_host.value,
        dns_port: form.dns_port.value ? Number(form.dns_port.value) : 53,
        clear_password: form.clear_password?.checked || false,
        cluster_id: form.cluster_id.value ? Number(form.cluster_id.value) : null,
        role: form.role.value,
      };
      await api(inst ? 'PUT' : 'POST', inst ? `/instances/${inst.id}` : '/instances', data);
      toast(inst ? 'Pi-hole saved' : 'Pi-hole added', 'ok');
      await loadData();
      drawInstances();
    },
  });
}

// ------------------------------------------------------------------ backups view
const KIND_INFO = {
  scheduled: { label: 'Scheduled', cls: 'info' },
  manual: { label: 'Manual', cls: 'ok' },
  'pre-sync': { label: 'Before sync', cls: 'muted' },
  'master-export': { label: 'Sync source', cls: 'muted' },
  'pre-restore': { label: 'Before restore', cls: 'warn' },
  'pre-edit': { label: 'Before DNS edit', cls: 'muted' },
};
const SCHEDULE_LABEL = { off: 'Off', daily: 'Daily', weekly: 'Weekly', fortnightly: 'Fortnightly' };
const hourLabel = (h) => `${String(h).padStart(2, '0')}:00`;
const bytes = (n) => (n >= 1073741824 ? `${(n / 1073741824).toFixed(1)} GB` : n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.round(n / 1024)} KB`);

// Disk space bar for the data directory, with a tick at the backup pause limit.
function diskMeter(d, { here = false } = {}) {
  if (d.total == null) return '<p class="small dim">Disk space isn\'t available on this system.</p>';
  const used = 100 - d.freePct;
  const cls = d.paused ? 'err' : d.freePct < d.minFreePct * 2 ? 'warn' : 'ok';
  return `<div class="disk">
    <div class="disk-bar ${cls}" role="meter" aria-label="Disk space used" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${used.toFixed(0)}">
      <i data-w="${used.toFixed(1)}"></i>${d.minFreePct > 0 ? `<b class="disk-limit" data-left="${100 - d.minFreePct}" title="Backups pause above this point"></b>` : ''}</div>
    <div class="small"><b>${bytes(d.free)}</b> free of ${bytes(d.total)} (${d.freePct.toFixed(1)}%)${d.backupsBytes != null ? ` · backups use ${bytes(d.backupsBytes)}` : ''}</div>
    ${d.paused ? `<p class="small err-text">Scheduled and manual backups are paused because free space is below ${d.minFreePct}%. Free up space, or lower the limit${here ? ' below' : ' in Settings'}.</p>` : ''}
  </div>`;
}
function sizeDisk(root) {
  for (const el of $$('.disk-bar i[data-w]', root)) el.style.width = `${el.dataset.w}%`;
  for (const el of $$('.disk-limit[data-left]', root)) el.style.left = `${el.dataset.left}%`;
}
const kb = (n) => (n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${(n / 1024).toFixed(1)} KB`);
function until(ts) {
  if (!ts) return '—';
  const s = Math.round((ts - Date.now()) / 1000);
  if (s <= 60) return 'due now';
  if (s < 3600) return `in ${Math.round(s / 60)}m`;
  if (s < 86400) return `in ${Math.round(s / 3600)}h`;
  return `in ${Math.round(s / 86400)}d`;
}
const contents = (sum) => (sum?.counts
  ? [['adlist', sum.counts.adlists], ['domain', sum.counts.domains], ['client', sum.counts.clients], ['group', sum.counts.groups]]
    .map(([w, n]) => `${n} ${w}${n === 1 ? '' : 's'}`).join(' · ')
  : '<span class="dim">Not recorded</span>');

const B = { list: [], current: {}, filter: { instance: '', kinds: new Set(Object.keys(KIND_INFO)) } };

async function renderBackups(root, arg) {
  if (arg) B.filter.instance = String(Number(arg) || '');
  root.innerHTML = `
    <div class="page wide">
      <div class="page-head">
        <div><h1>Backups</h1><div class="subtitle">Teleporter backups of your Pi-holes. To undo a change, restore a backup to the primary, then sync the cluster.</div></div>
        <div class="btn-row"><select id="bk-now-inst" class="sel-sm"></select><button class="btn primary" data-act="backup-now">Back up now</button></div>
      </div>
      <div class="panel pad" id="bk-disk"><h3>Disk space</h3><div class="muted small">Loading…</div></div>
      <div class="panel mt-l">
        <div class="pad-h"><h3>Scheduled backups</h3><div class="small dim">Each cluster's primary is backed up on its schedule, and the oldest scheduled backups are removed beyond the number to keep. Manual and pinned backups are never removed automatically. Changes save as you make them.</div></div>
        <div class="tbl-scroll"><table class="data bk-table"><thead><tr><th>Cluster</th><th>Primary</th><th>Schedule</th><th>Time</th><th>Keep</th><th>Last</th><th>Next</th><th></th></tr></thead>
        <tbody id="bk-sched"><tr><td colspan="8" class="muted">Loading…</td></tr></tbody></table></div>
      </div>
      <div class="panel mt-l">
        <div class="pad-h row-h wrap"><h3>History</h3>
          <div class="btn-row"><select id="bk-filter" class="sel-sm"></select>
            <span class="kind-filters" id="bk-kinds"></span></div></div>
        <div class="tbl-scroll"><table class="data bk-table"><thead><tr><th>Date</th><th>Pi-hole</th><th>Type</th><th>Contents</th><th>Note</th><th class="right">Size</th><th></th></tr></thead>
        <tbody id="bk-body"><tr><td colspan="7" class="muted">Loading…</td></tr></tbody></table></div>
      </div>
    </div>`;
  root.addEventListener('click', onBackupAction);
  root.addEventListener('change', (e) => {
    if (e.target.closest('#bk-sched [data-cluster]')) { saveSchedule(e.target.closest('[data-cluster]')); return; }
    if (e.target.id === 'bk-filter') { B.filter.instance = e.target.value; drawBackupList(); }
    if (e.target.dataset.kind) {
      if (e.target.checked) B.filter.kinds.add(e.target.dataset.kind);
      else B.filter.kinds.delete(e.target.dataset.kind);
      drawBackupList();
    }
  });
  await loadBackups();
}

async function loadBackups() {
  await loadData();
  [B.list, B.current, B.disk] = await Promise.all([api('GET', '/backups?limit=1000'), api('GET', '/backups/current').catch(() => ({})), api('GET', '/disk').catch(() => null)]);
  if (S.view !== 'backups') return;
  const diskEl = $('#bk-disk');
  if (diskEl) {
    diskEl.innerHTML = `<h3>Disk space</h3>${B.disk ? diskMeter(B.disk) : '<p class="small dim">Couldn\'t read disk space.</p>'}`;
    sizeDisk(diskEl);
  }
  const paused = !!B.disk?.paused;
  for (const b of $$('[data-act=backup-now]')) { b.disabled = paused; b.title = paused ? 'Backups are paused: low disk space' : ''; }
  const opts = instanceCache.map((i) => `<option value="${i.id}">${esc(i.name)}</option>`).join('');
  $('#bk-now-inst').innerHTML = opts;
  $('#bk-filter').innerHTML = `<option value="">All Pi-holes</option>${opts}`;
  $('#bk-filter').value = B.filter.instance;
  $('#bk-kinds').innerHTML = Object.entries(KIND_INFO).map(([k, v]) => `
    <label class="chip"><input type="checkbox" data-kind="${k}" ${B.filter.kinds.has(k) ? 'checked' : ''}> ${esc(v.label)}</label>`).join('');
  drawSchedules();
  drawBackupList();
}

function drawSchedules() {
  const body = $('#bk-sched');
  if (!body) return;
  body.innerHTML = clusterCache.map((c) => {
    const master = c.members.find((m) => m.role === 'master');
    return `<tr data-cluster="${c.id}">
      <td class="nw"><b>${esc(c.name)}</b></td>
      <td class="nw">${master ? `${CROWN}${esc(master.name)}` : '<span class="dim">No primary</span>'}</td>
      <td><select name="backup_schedule" class="sel-sm">${Object.entries(SCHEDULE_LABEL).map(([k, v]) => `<option value="${k}" ${c.backup_schedule === k ? 'selected' : ''}>${v}</option>`).join('')}</select></td>
      <td><select name="backup_hour" class="sel-sm">${Array.from({ length: 24 }, (_, h) => `<option value="${h}" ${c.backup_hour === h ? 'selected' : ''}>${hourLabel(h)}</option>`).join('')}</select></td>
      <td><input type="number" name="backup_keep" min="1" max="365" value="${c.backup_keep}" class="num-sm"></td>
      <td class="small nw">${c.last_backup_at ? ago(c.last_backup_at) : '<span class="dim">Never</span>'}</td>
      <td class="small nw">${c.backup_schedule === 'off' ? '<span class="dim">—</span>' : until(c.next_backup_at)}</td>
      <td class="right"><button class="btn sm" data-act="backup-inst" data-inst="${master?.id || ''}" ${master && !B.disk?.paused ? '' : 'disabled'}>Back up now</button></td>
    </tr>`;
  }).join('') || '<tr><td colspan="8" class="muted">Add a cluster to schedule backups. You can still back up any Pi-hole with <b>Back up now</b>.</td></tr>';
}

function drawBackupList() {
  const body = $('#bk-body');
  if (!body) return;
  const rows = B.list.filter((b) => (!B.filter.instance || String(b.instance_id) === B.filter.instance) && B.filter.kinds.has(b.kind));
  if (!rows.length) {
    body.innerHTML = '<tr><td colspan="7" class="muted">No backups match these filters.</td></tr>';
    return;
  }
  body.innerHTML = rows.map((b) => {
    const k = KIND_INFO[b.kind] || { label: b.kind, cls: 'muted' };
    const cur = B.current[b.instance_id];
    const matches = b.summary?.hash && cur?.hash === b.summary.hash;
    const cl = clusterCache.find((c) => c.id === b.cluster_id);
    return `<tr data-backup="${b.id}">
      <td class="small nw"><div>${when(b.created_at)}</div><div class="dim">${ago(b.created_at)}</div></td>
      <td class="nw"><div>${esc(b.instance_name)}</div>${cl ? `<div class="dim small">${esc(cl.name)}</div>` : ''}</td>
      <td class="nw"><span class="badge plain ${k.cls}">${esc(k.label)}</span>${b.pinned ? ' <span class="badge plain warn" title="Pinned backups are never removed automatically">Pinned</span>' : ''}</td>
      <td class="small bk-contents">${contents(b.summary)}${matches ? ' <span class="badge ok plain" title="This Pi-hole has exactly these lists, domains, clients and groups now">Matches now</span>' : ''}</td>
      <td class="small">${b.note ? `${esc(b.note)} <button class="link-btn" data-act="note">Edit</button>` : '<button class="link-btn" data-act="note">Add note</button>'}</td>
      <td class="right mono small nw">${kb(b.size)}</td>
      <td class="right"><div class="btn-row end">
        <button class="btn sm" data-act="restore">Restore…</button>
        <a class="btn sm ghost" href="/api/backups/${b.id}/download" download title="Download the Teleporter ZIP file">Download</a>
        <button class="btn sm ghost" data-act="pin">${b.pinned ? 'Unpin' : 'Pin'}</button>
        <button class="btn sm ghost" data-act="delete-backup" ${b.pinned ? 'disabled title="Unpin this backup to delete it"' : ''}>Delete</button>
      </div></td></tr>`;
  }).join('');
}

let backupsTimer = null;
function refreshBackups() {
  clearTimeout(backupsTimer);
  backupsTimer = setTimeout(() => { if (S.view === 'backups') loadBackups(); }, 400);
}

async function takeBackup(instId, btn) {
  const inst = instanceCache.find((i) => i.id === Number(instId));
  if (!inst) return;
  if (btn) btn.disabled = true;
  try {
    toast(`Backing up ${inst.name}…`);
    await api('POST', `/instances/${inst.id}/backups`, {});
    toast(`${inst.name} backed up`, 'ok');
  } catch (err) {
    toast(`Couldn't back up ${inst.name}: ${err.message}`, 'err');
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function onBackupAction(e) {
  const btn = e.target.closest('[data-act]');
  if (!btn) return;
  const b = B.list.find((x) => x.id === Number(btn.closest('[data-backup]')?.dataset.backup));
  try {
    switch (btn.dataset.act) {
      case 'backup-now':
        await takeBackup($('#bk-now-inst').value, btn);
        break;
      case 'backup-inst':
        await takeBackup(btn.dataset.inst, btn);
        break;
      case 'restore':
        restoreDialog(b);
        break;
      case 'pin':
        await api('PATCH', `/backups/${b.id}`, { pinned: !b.pinned });
        toast(b.pinned ? 'Backup unpinned' : 'Backup pinned', 'ok', 2000);
        await loadBackups();
        break;
      case 'note':
        openModal({
          title: b.note ? 'Edit note' : 'Add note',
          body: `<label class="field"><span>Note</span><input type="text" name="note" maxlength="200" value="${esc(b.note || '')}" placeholder="Known good before the VLAN change"></label>`,
          onSubmit: async (form) => {
            await api('PATCH', `/backups/${b.id}`, { note: form.note.value });
            toast('Note saved', 'ok', 2000);
            await loadBackups();
          },
        });
        break;
      case 'delete-backup':
        if (await confirmModal('Delete backup', `Delete the backup of <b>${esc(b.instance_name)}</b> from ${when(b.created_at)}?`, 'Delete', { danger: true })) {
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
}

// Schedule rows in the Backups table save as soon as a value changes.
async function saveSchedule(tr) {
  try {
    await api('PUT', `/clusters/${tr.dataset.cluster}`, {
      backup_schedule: $('[name=backup_schedule]', tr).value,
      backup_hour: Number($('[name=backup_hour]', tr).value),
      backup_keep: Number($('[name=backup_keep]', tr).value),
    });
    toast('Backup schedule saved', 'ok', 2000);
    await loadBackups();
  } catch (err) {
    toast(err.message, 'err');
  }
}

function restoreDialog(b) {
  const source = instanceCache.find((i) => i.id === b.instance_id);
  openModal({
    title: 'Restore backup',
    submitLabel: 'Restore',
    danger: true,
    body: `
      <div class="restore-src">
        <div><b>${esc(b.instance_name)}</b> · ${when(b.created_at)} · <span class="badge plain ${KIND_INFO[b.kind]?.cls || 'muted'}">${esc(KIND_INFO[b.kind]?.label || b.kind)}</span></div>
        <div class="small muted">${contents(b.summary)}</div>
        ${b.note ? `<div class="small">“${esc(b.note)}”</div>` : ''}
      </div>
      <label class="field"><span>Restore to</span>
        <select name="target">${instanceCache.map((i) => `<option value="${i.id}" ${i.id === b.instance_id ? 'selected' : ''}>${esc(i.name)}${i.role === 'master' && i.cluster_id ? ' (primary)' : ''}</option>`).join('')}</select></label>
      <fieldset><legend>What to restore</legend>
        <label class="check"><input type="radio" name="mode" value="gravity" checked>
          <span>Lists and clients<small>Groups, adlists, allowed and denied domains, and clients. You can restore these to any Pi-hole.</small></span></label>
        <label class="check"><input type="radio" name="mode" value="full">
          <span>Everything, including settings (pihole.toml)<small>Only for the Pi-hole this backup came from, because it includes that host's network settings and web password.</small></span></label>
      </fieldset>
      <label class="check"><input type="checkbox" name="run_gravity" checked>
        <span>Update gravity afterwards<small>Downloads the adlists so the restored lists take effect straight away.</small></span></label>
      <label class="check" id="sync-after-row"><input type="checkbox" name="sync_after" checked>
        <span>Sync the cluster afterwards<small>Copies the restored primary to its replicas.</small></span></label>
      <p class="hint">pi-warmer backs up the Pi-hole first, so you can undo the restore.</p>`,
    onOpen: (form) => {
      const update = () => {
        const target = instanceCache.find((i) => i.id === Number(form.target.value));
        const full = $('input[value=full]', form);
        full.disabled = target?.id !== source?.id;
        if (full.disabled && full.checked) $('input[value=gravity]', form).checked = true;
        $('#sync-after-row', form).hidden = !(target?.cluster_id && target.role === 'master');
      };
      form.target.addEventListener('change', update);
      update();
    },
    onSubmit: async (form) => {
      const target = instanceCache.find((i) => i.id === Number(form.target.value));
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

// ------------------------------------------------------------------ site editor
function editSite(site, presetSubnets = [], presetCluster = null) {
  const kinds = S.meta.siteKinds;
  const kind = site?.kind || 'lan';
  openModal({
    title: site ? `Edit ${site.name}` : 'Add site',
    submitLabel: site ? 'Save' : 'Add site',
    body: `
      <div class="two">
        <label class="field"><span>Name</span><input type="text" name="name" maxlength="64" value="${esc(site?.name || '')}" placeholder="Home LAN" required></label>
        <label class="field"><span>Type</span><select name="kind">${Object.entries(kinds).map(([k, v]) => `<option value="${k}" ${k === kind ? 'selected' : ''}>${esc(v.label)}</option>`).join('')}</select></label>
      </div>
      <div class="two">
        <label class="field"><span>Cluster</span><select name="cluster_id"><option value="">None</option>
          ${clusterCache.map((c) => `<option value="${c.id}" ${(site ? site.cluster_id : presetCluster) === c.id ? 'selected' : ''}>${esc(c.name)}</option>`).join('')}</select></label>
        <label class="field"><span>Colour</span><input type="color" name="color" value="${esc(site?.color || kinds[kind].color)}"></label>
      </div>
      <label class="field"><span>Networks (one per line)</span>
        <textarea name="subnets" rows="6" class="mono" placeholder="192.168.1.0/24&#10;fd00:1::/64">${esc([...(site?.subnets || []), ...presetSubnets].join('\n'))}</textarea>
        <div class="hint">Use CIDR notation, IPv4 or IPv6. If networks in different sites overlap, the most specific one is used.</div></label>`,
    onOpen: (form) => {
      // Follow the type's colour until the user picks one themselves
      let touched = !!site;
      form.color.addEventListener('input', () => { touched = true; });
      form.kind.addEventListener('change', () => { if (!touched) form.color.value = kinds[form.kind.value].color; });
    },
    onSubmit: async (form) => {
      await api(site ? 'PUT' : 'POST', site ? `/sites/${site.id}` : '/sites', {
        name: form.name.value,
        kind: form.kind.value,
        color: form.color.value,
        cluster_id: form.cluster_id.value ? Number(form.cluster_id.value) : null,
        subnets: form.subnets.value.split(/[\s,]+/).filter(Boolean),
      });
      toast(site ? 'Site saved' : 'Site added', 'ok');
      await reloadClusters();
    },
  });
}

// ------------------------------------------------------------------ sync log
async function renderLog(root) {
  const log = await api('GET', '/sync-log?limit=200');
  if (S.view !== 'log') return;
  const statusBadge = (s) => ({ ok: 'ok', 'in-sync': 'ok', partial: 'warn', error: 'err' }[s] || 'muted');
  const TRIGGERS = { auto: 'Automatic sync', manual: 'Sync', 'manual-force': 'Full sync', restore: 'Restore', backup: 'Scheduled backup', 'dns-edit': 'DNS edit' };
  root.innerHTML = `
    <div class="page">
      <div class="page-head"><div><h1>Activity</h1><div class="subtitle">Syncs that changed something, restores, DNS edits and scheduled backups.</div></div>
        <button class="btn" data-act="refresh">Refresh</button></div>
      <div class="panel"><table class="data">
        <thead><tr><th>Date</th><th>Cluster</th><th>Event</th><th>Result</th><th>Details</th></tr></thead>
        <tbody>${log.length ? log.map((l) => `
          <tr>
            <td class="small"><div>${when(l.started_at)}</div><div class="dim">${l.finished_at ? `${((l.finished_at - l.started_at) / 1000).toFixed(1)}s` : ''}</div></td>
            <td>${esc(l.cluster_name)}</td>
            <td class="nw">${esc(TRIGGERS[l.trigger] || l.trigger)}</td>
            <td><span class="badge ${statusBadge(l.status)}">${esc(RESULT_LABEL[l.status] || l.status)}</span></td>
            <td>${activityDetail(l, statusBadge)}</td>
          </tr>`).join('') : '<tr><td colspan="5" class="muted">Nothing recorded yet.</td></tr>'}
        </tbody></table></div>
    </div>`;
  $('[data-act=refresh]', root).addEventListener('click', () => renderLog(root));
}

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
const RESULT_LABEL = { ok: 'Done', 'in-sync': 'In sync', synced: 'Synced', partial: 'Some errors', warning: 'Warning', error: 'Failed' };

function activityDetail(l, statusBadge) {
  const d = l.detail;
  if (d.restore) {
    const r = d.restore;
    return `<div>Restored <b>${esc(r.target)}</b> from the ${when(r.backupAt)} backup of ${esc(r.backupOf)} (${r.mode === 'full' ? 'everything' : 'lists and clients'})</div>
      ${r.actions?.length ? `<div class="dim small">${r.actions.map(esc).join(' → ')}</div>` : ''}
      ${r.error ? `<div class="err-text">${esc(r.error)}</div>` : ''}`;
  }
  if (d.dnsEdit) {
    const e = d.dnsEdit;
    const lines = Object.entries(e.changes || {}).map(([w, c]) => `${w === 'hosts' ? 'Local DNS' : 'CNAME'}: +${c.added.length} / −${c.removed.length}`).join(' · ');
    return `<div>Edited local DNS on <b>${esc(e.target)}</b> <span class="dim">${esc(lines)}</span></div>
      <details><summary>${plural((e.nodes || []).length, 'Pi-hole')}</summary><div class="log-detail">
        ${Object.entries(e.changes || {}).map(([w, c]) => [...c.added.map((l) => `<div class="mono small ok-text">+ ${esc(l)}</div>`), ...c.removed.map((l) => `<div class="mono small err-text">− ${esc(l)}</div>`)].join('')).join('')}
        ${(e.nodes || []).map((n) => `<div><b>${esc(n.name)}</b> <span class="badge plain ${n.status === 'ok' ? 'ok' : n.status === 'warning' ? 'warn' : 'err'}">${esc(RESULT_LABEL[n.status] || n.status)}</span>${n.error ? ` <span class="err-text">${esc(n.error)}</span>` : ''}</div>`).join('')}
        ${e.notSynced?.length ? `<div class="dim">${e.notSynced.map((w) => (w === 'hosts' ? 'Local DNS records' : 'CNAMEs')).join(' and ')} aren't synced in this cluster, so only the primary changed.</div>` : ''}
      </div></details>
      ${e.error ? `<div class="err-text">${esc(e.error)}</div>` : ''}`;
  }
  if (d.backup) {
    const b = d.backup;
    return `<div>${esc(SCHEDULE_LABEL[b.schedule] || '')} backup of ${b.instance ? `<b>${esc(b.instance)}</b>` : 'the primary'}</div>
      ${b.error ? `<div class="err-text">${esc(b.error)}</div>` : ''}`;
  }
  const pairLine = d.pair ? `<div>Copied from <b>${esc(d.pair.source)}</b> to <b>${esc(d.pair.name)}</b>
      <span class="badge plain ${statusBadge(d.pair.status === 'synced' ? 'ok' : d.pair.status === 'warning' ? 'partial' : d.pair.status)}">${esc(RESULT_LABEL[d.pair.status] || d.pair.status)}</span>
      ${d.pair.diff?.length ? `<span class="dim">Differed: ${esc(d.pair.diff.map(partLabel).join(', '))}</span>` : ''}
      ${d.pair.actions?.length ? `<div class="dim small">${d.pair.actions.map(esc).join(' → ')}</div>` : ''}
      ${d.pair.error ? `<div class="err-text">${esc(d.pair.error)}</div>` : ''}</div>` : '';
  return `${pairLine}${d.error ? `<div class="err-text">${esc(d.error)}</div>` : ''}
              <details><summary>${plural((l.detail.slaves || []).length, 'replica')}${l.detail.master ? ` · primary ${esc(l.detail.master.name)}` : ''}</summary>
                <div class="log-detail">${(l.detail.slaves || []).map((s) => `
                  <div><b>${esc(s.name)}</b> <span class="badge plain ${statusBadge(s.status === 'synced' ? 'ok' : s.status === 'warning' ? 'partial' : s.status)}">${esc(RESULT_LABEL[s.status] || s.status)}</span>
                  ${s.diff?.length ? `<span class="dim">Differed: ${esc(s.diff.map(partLabel).join(', '))}</span>` : ''}
                  ${s.actions?.length ? `<div class="dim">${s.actions.map(esc).join(' → ')}</div>` : ''}
                  ${s.error ? `<div class="err-text">${esc(s.error)}</div>` : ''}</div>`).join('') || '<div class="dim">No replicas were synced.</div>'}
                </div></details>`;
}

// ------------------------------------------------------------------ settings
async function renderSettings(root) {
  const [settings, upd, disk] = await Promise.all([api('GET', '/settings'), api('GET', '/update'), api('GET', '/disk').catch(() => null)]);
  root.innerHTML = `
    <div class="page">
      <div class="page-head"><div><h1>Settings</h1></div></div>
      <div class="grid">
        <form class="panel pad" id="f-settings">
          <h3>Monitoring</h3>
          <label class="field"><span>Poll interval (seconds)</span><input type="number" name="poll_interval" min="2" max="300" value="${settings.poll_interval}"></label>
          <h3 class="mt">DNS checks</h3>
          <label class="check"><input type="checkbox" name="probe_enabled" ${settings.probe_enabled ? 'checked' : ''}> <span>Check that each Pi-hole answers DNS queries</span></label>
          <label class="field"><span>Check every (seconds)</span><input type="number" name="probe_interval" min="10" max="300" value="${settings.probe_interval}"></label>
          <label class="field"><span>Domain to look up</span><input type="text" name="probe_domain" value="${esc(settings.probe_domain)}">
            <div class="hint">Use a domain every Pi-hole can resolve. Each check also looks up a unique subdomain to test the upstream servers.</div></label>
          <div class="form-error"></div>
          <button class="btn primary" type="submit">Save</button>
        </form>
        <form class="panel pad" id="f-backups">
          <h3>Backups and disk space</h3>
          <div id="set-disk">${disk ? diskMeter(disk, { here: true }) : '<p class="small dim">Couldn\'t read disk space.</p>'}</div>
          <label class="field"><span>Pause backups when free space is below (%)</span><input type="number" name="backup_min_free_pct" min="0" max="90" value="${settings.backup_min_free_pct}">
            <div class="hint">Scheduled and manual backups pause below this limit. Backups taken before a change still run. Enter 0 to never pause.</div></label>
          <label class="field"><span>Automatic backups to keep per Pi-hole</span><input type="number" name="backup_retention" min="1" max="100" value="${settings.backup_retention}">
            <div class="hint">The backups pi-warmer takes before a sync, restore or DNS edit.</div></label>
          <div class="form-error"></div>
          <button class="btn primary" type="submit">Save</button>
        </form>
        <form class="panel pad" id="f-password">
          <h3>Change password</h3>
          <p class="small muted">Signed in as <b>${esc(S.user.username)}</b></p>
          <label class="field"><span>Current password</span><input type="password" name="current" autocomplete="current-password"></label>
          <label class="field"><span>New password</span><input type="password" name="next" autocomplete="new-password"></label>
          <label class="field"><span>Confirm new password</span><input type="password" name="confirm" autocomplete="new-password"></label>
          <div class="form-error"></div>
          <button class="btn primary" type="submit">Change password</button>
        </form>
        <div class="panel pad" id="updates"></div>
        <div class="panel pad">
          <h3>About</h3>
          <p class="muted small">pi-warmer keeps Pi-hole v6 servers in sync. In each cluster it compares the replicas with the primary's groups,
          adlists, domains, clients and chosen settings, and copies any differences using Teleporter and the Pi-hole API.
          It backs up each replica before changing it.</p>
          <button class="btn" data-act="wizard">Run setup again</button>
        </div>
      </div>
    </div>`;
  const bind = (sel, fn) => {
    const f = $(sel, root);
    f.addEventListener('submit', async (e) => {
      e.preventDefault();
      $('.form-error', f).textContent = '';
      try { await fn(f); } catch (err) { $('.form-error', f).textContent = err.message; }
    });
  };
  $('[data-act=wizard]', root).addEventListener('click', startWizard);
  sizeDisk(root);
  drawUpdates($('#updates', root), upd);
  bind('#f-settings', async (f) => {
    await api('PUT', '/settings', {
      poll_interval: Number(f.poll_interval.value),
      probe_enabled: f.probe_enabled.checked, probe_interval: Number(f.probe_interval.value), probe_domain: f.probe_domain.value,
    });
    toast('Settings saved', 'ok');
  });
  bind('#f-backups', async (f) => {
    await api('PUT', '/settings', { backup_retention: Number(f.backup_retention.value), backup_min_free_pct: Number(f.backup_min_free_pct.value) });
    toast('Settings saved', 'ok');
    const d = await api('GET', '/disk').catch(() => null);
    if (d) { $('#set-disk', root).innerHTML = diskMeter(d, { here: true }); sizeDisk(root); }
  });
  bind('#f-password', async (f) => {
    if (f.next.value !== f.confirm.value) throw new Error("The new passwords don't match.");
    await api('POST', '/auth/password', { current: f.current.value, next: f.next.value });
    f.reset();
    toast('Password changed', 'ok');
  });
}

// ------------------------------------------------------------------ pi-warmer updates
const shortSha = (sha) => (sha ? sha.slice(0, 7) : '?');

function updateCommand(u) {
  if (u.mode === 'service') return `sudo ${u.appDir}/scripts/install.sh update`;
  return `cd ${u.appDir}\ngit pull\n# then restart pi-warmer`;
}

const UPDATE_STATES = { running: ['busy', 'Updating'], ok: ['ok', 'Updated'], failed: ['err', 'Update failed'], 'rolled-back': ['warn', 'Rolled back'] };

function lastUpdateLine(st) {
  if (!st || st.state === 'running') return '';
  const [cls, label] = UPDATE_STATES[st.state] || ['muted', st.state];
  const range = st.from && st.to && st.from !== st.to ? ` <code>${shortSha(st.from)}</code> → <code>${shortSha(st.to)}</code>` : '';
  const msg = st.state === 'ok' ? '' : `<br><span class="${st.state === 'failed' ? 'err-text' : 'warn-text'}">${esc(st.message)}</span>`;
  return `<p class="small">Last update: <span class="badge ${cls}">${label}</span>${range} <span class="dim">${ago(st.finished_at)}</span>${msg}</p>`;
}

const updating = (u) => !!u.pending || u.status?.state === 'running';

function drawUpdates(el, u) {
  const c = u.check;
  const here = u.current ? `${esc(u.current.branch || 'detached')} @ <code>${shortSha(u.current.sha)}</code>` : 'unknown commit';
  let status;
  if (updating(u)) {
    const stuck = u.pending && Date.now() - u.pending.requested_at > 60000;
    status = `<p class="small"><span class="badge busy">Updating</span> pi-warmer downloads the update and restarts. This page reloads when it's back.</p>
      ${stuck ? `<p class="warn-text small">The updater hasn't started after a minute. On the server, check <code>systemctl status pi-warmer-update.path</code>.</p>` : ''}`;
  } else if (!c) status = '<p class="muted small">Not checked yet.</p>';
  else if (c.error) status = `<p class="err-text small">${esc(c.error)}</p><p class="dim small">Last tried ${ago(c.checked_at)}.</p>`;
  else if (!c.available) status = `<p class="small"><span class="badge ok">Up to date</span> <span class="dim">Checked ${ago(c.checked_at)}.</span></p>`;
  else {
    status = `<p class="small"><span class="badge upd">Update available</span>
        ${c.behind ? `${c.behind} new commit${c.behind === 1 ? '' : 's'} on ${esc(c.branch)}` : `${esc(c.branch)} is now at <code>${shortSha(c.latest)}</code>`}.
        <span class="dim">Checked ${ago(c.checked_at)}.</span></p>
      ${c.diverged ? '<p class="warn-text small">This copy has changes that are not on GitHub. Updating replaces them.</p>' : ''}
      <ul class="commit-list small">${c.commits.map((x) => `<li><code>${shortSha(x.sha)}</code> ${esc(x.message)}${x.date ? ` <span class="dim">${ago(x.date)}</span>` : ''}</li>`).join('')}</ul>
      ${c.behind > c.commits.length ? `<p class="dim small">…and ${c.behind - c.commits.length} older.</p>` : ''}
      ${u.mode === 'systemd' ? '' : `<p class="muted small">To update, run:</p><pre class="cmd">${esc(updateCommand(u))}</pre>
        ${u.mode === 'service' ? '<p class="dim small">Running the install script also turns on one-click updates on this page.</p>' : ''}`}`;
  }
  const canApply = u.mode === 'systemd' && c?.available && !updating(u);
  el.innerHTML = `
    <h3>Updates</h3>
    <dl class="kv small"><dt>Version</dt><dd>${esc(u.version || '?')}</dd><dt>Running</dt><dd>${here}</dd>${u.repo ? `<dt>Source</dt><dd>${esc(u.repo)}</dd>` : ''}</dl>
    ${status}
    ${updating(u) ? '' : lastUpdateLine(u.status)}
    <label class="check"><input type="checkbox" data-act="auto" ${u.autoCheck ? 'checked' : ''}> Check GitHub for updates once a day</label>
    ${u.mode === 'systemd' ? `<label class="check"><input type="checkbox" data-act="auto-install" ${u.autoInstall ? 'checked' : ''}> Install updates automatically</label>
    <p class="dim small">pi-warmer installs an update within an hour of finding it, once no sync is running. A version that fails to start is not tried again, and a copy with local changes is never updated automatically.</p>` : ''}
    <div class="form-error"></div>
    <div class="upd-actions">
      ${canApply ? '<button class="btn primary" data-act="apply">Update now</button>' : ''}
      ${updating(u) ? (u.pending ? '<button class="btn" data-act="cancel">Cancel</button>' : '') : '<button class="btn" data-act="check">Check now</button>'}
    </div>`;
  const err = $('.form-error', el);
  const act = (name, fn) => $(`[data-act=${name}]`, el)?.addEventListener('click', async (e) => {
    e.target.disabled = true;
    try { await fn(e); } catch (x) { err.textContent = x.message; e.target.disabled = false; }
  });
  act('check', async (e) => {
    e.target.textContent = 'Checking…';
    drawUpdates(el, await api('POST', '/update/check'));
  });
  act('apply', async () => {
    const n = c.behind || 1;
    const ok = await confirmModal('Update pi-warmer',
      `pi-warmer downloads ${n} new commit${n === 1 ? '' : 's'} from <b>${esc(u.repo)}</b> and restarts. Monitoring, syncs and scheduled backups pause for up to a minute.`,
      'Update now');
    if (!ok) { $('[data-act=apply]', el).disabled = false; return; }
    const next = await api('POST', '/update/apply');
    drawUpdates(el, next);
    watchUpdate(el, next.pending.requested_at);
  });
  act('cancel', async () => drawUpdates(el, await api('DELETE', '/update/request')));
  $('[data-act=auto]', el).addEventListener('change', async (e) => {
    err.textContent = '';
    try { await api('PUT', '/settings', { update_auto_check: e.target.checked }); toast('Changes saved', 'ok', 2000); } catch (x) { err.textContent = x.message; e.target.checked = !e.target.checked; }
  });
  $('[data-act=auto-install]', el)?.addEventListener('change', async (e) => {
    err.textContent = '';
    try { await api('PUT', '/settings', { update_auto_install: e.target.checked }); toast('Changes saved', 'ok', 2000); } catch (x) { err.textContent = x.message; e.target.checked = !e.target.checked; }
  });
  if (updating(u)) watchUpdate(el, u.pending?.requested_at || u.status.started_at);
}

// Poll while the updater works. The server goes away while it restarts, so
// failed requests are expected; the update is done once the updater reports a
// finished run that started after the request.
let updateWatch = null;
function watchUpdate(el, since) {
  if (updateWatch) return;
  const giveUp = Date.now() + 20 * 60 * 1000;
  updateWatch = setInterval(async () => {
    let u;
    try { u = await api('GET', '/update'); } catch { return; }
    const st = u.status;
    const done = !u.pending && st && st.state !== 'running' && st.started_at >= since - 5000;
    if (!done) {
      if (Date.now() > giveUp) { clearInterval(updateWatch); updateWatch = null; }
      if (el.isConnected) drawUpdates(el, u);
      return;
    }
    clearInterval(updateWatch);
    updateWatch = null;
    if (st.state === 'ok') {
      toast(st.from === st.to ? 'pi-warmer was already up to date' : `pi-warmer updated to ${shortSha(st.to)}. Reloading…`, 'ok');
      // The browser still has the old page; load the new one.
      if (st.from !== st.to) { setTimeout(() => location.reload(), 1500); return; }
    } else {
      toast(`pi-warmer update ${st.state === 'rolled-back' ? 'was rolled back' : 'failed'}: ${st.message}`, 'err', 10000);
    }
    if (el.isConnected) drawUpdates(el, u);
  }, 2000);
}

// ------------------------------------------------------------------ boot
let routed = false;
async function boot() {
  let st;
  try {
    st = await api('GET', '/auth/status');
  } catch {
    $('#app').innerHTML = '<div class="auth-wrap"><div class="panel pad">Can\'t reach the pi-warmer server. Trying again…</div></div>';
    setTimeout(boot, 3000);
    return;
  }
  if (!st.user) {
    S.user = null;
    renderAuth(st.setupRequired);
    return;
  }
  S.user = st.user;
  S.meta = await api('GET', '/meta');
  renderShell();
  startLive();
  if (!routed) { window.addEventListener('hashchange', route); routed = true; }
  route();
  if (st.onboarding) startWizard();
}

function startWizard() {
  if ($('.wizard')) return;
  runWizard({ meta: S.meta, toast, onDone: () => route() });
}

window.addEventListener('pw:unauthorized', () => { if (S.user) { S.user = null; boot(); } });
if (!toMobile) boot();
