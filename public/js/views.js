// Views added after the first release: Insights, DNS records and Alerts.
// app.js passes in its shared helpers (ctx) so these modules stay self-contained.

const SEV_BADGE = { critical: 'err', warning: 'warn', info: 'info' };
const SEV_LABEL = { critical: 'Critical', warning: 'Warning', info: 'Info' };
const PALETTE = ['#00f0ff', '#ff2bd6', '#8a5cff', '#39ff88', '#ffb020', '#ff3860', '#8fd3ff', '#7c93a8'];

function duration(ms) {
  const m = Math.round(ms / 60000);
  if (m < 1) return '<1 min';
  if (m < 60) return `${m} min`;
  if (m < 1440) return `${Math.floor(m / 60)} h ${m % 60} min`;
  return `${Math.floor(m / 1440)} d ${Math.floor((m % 1440) / 60)} h`;
}

// =========================================================================== insights

let insightScope = '';
let insightTimer = null;

export async function renderInsights(root, ctx) {
  const { $, esc, api, num, pct, ago, toast, S } = ctx;
  clearInterval(insightTimer);
  const clusters = await api('GET', '/clusters').catch(() => []);
  if (S.view !== 'insights') return;
  root.innerHTML = `
    <div class="page">
      <div class="page-head">
        <div><h1>Insights</h1><div class="subtitle">Top domains and clients across your Pi-holes for the last 24 hours. Each Pi-hole reports only its top 50, so lower rankings are approximate.</div></div>
      </div>
      <div class="toolbar">
        <select id="ins-scope" aria-label="Scope">
          <option value="">All clusters</option>
          ${clusters.map((c) => `<option value="${c.id}" ${String(c.id) === insightScope ? 'selected' : ''}>${esc(c.name)}</option>`).join('')}
        </select>
        <button class="btn" id="ins-refresh">Refresh</button>
        <span class="dim small" id="ins-age"></span>
      </div>
      <div id="ins-body"><div class="panel pad muted">Loading…</div></div>
    </div>`;

  let data = null;
  const load = async (force) => {
    try {
      data = await api('GET', `/insights?${insightScope ? `cluster=${insightScope}&` : ''}${force ? 'refresh=1' : ''}`);
      if (S.view === 'insights') draw();
    } catch (err) {
      if (S.view === 'insights') $('#ins-body').innerHTML = `<div class="panel pad err-text">${esc(err.message)}</div>`;
    }
  };

  const list = (title, rows, { blocked = false, nodes } = {}) => {
    const max = Math.max(1, ...rows.map((r) => r.count));
    return `<div class="panel"><h3>${esc(title)}</h3>
      ${rows.length ? rows.slice(0, 15).map((r) => `
        <div class="ins-row ${blocked ? 'blocked' : ''}" title="${esc(Object.entries(r.nodes).map(([id, n]) => `${nodes.get(Number(id)) || id}: ${n.toLocaleString()}`).join('\n'))}">
          <span class="nm">${esc(r.label)}${r.label !== r.key ? ` <span class="dim">${esc(r.key)}</span>` : ''}</span>
          <span class="ct">${num(r.count)}</span>
          <div class="bar"><i data-w="${((r.count / max) * 100).toFixed(1)}"></i></div>
        </div>`).join('') : '<div class="pad-h dim">No data</div>'}
      <div class="gap-s"></div></div>`;
  };

  function draw() {
    const nodes = new Map(data.nodes.map((n) => [n.id, n.name]));
    const bad = data.nodes.filter((n) => !n.ok);
    const typeTotal = data.queryTypes.reduce((a, t) => a + t.count, 0) || 1;
    $('#ins-age').textContent = `updated ${ago(data.at)}`;
    $('#ins-body').innerHTML = `
      ${!data.nodes.length ? '<div class="panel pad muted">No Pi-holes to show. Add a Pi-hole, or turn on monitoring for one.</div>' : `
      <div class="stats-row">
        <div class="stat"><b>${num(data.totals.queries)}</b><span>Queries (24h)</span></div>
        <div class="stat mag"><b>${num(data.totals.blocked)}</b><span>Blocked</span></div>
        <div class="stat"><b>${pct(data.totals.queries ? (data.totals.blocked / data.totals.queries) * 100 : 0)}</b><span>Blocked (%)</span></div>
        <div class="stat lime"><b>${data.nodes.length - bad.length}/${data.nodes.length}</b><span>Pi-holes reporting</span></div>
      </div>
      ${bad.length ? `<div class="panel pad warn-text mt-l">Couldn't read ${bad.map((n) => `<b>${esc(n.name)}</b> (${esc(n.error)})`).join(', ')}, so the figures below leave ${bad.length === 1 ? 'it' : 'them'} out.</div>` : ''}
      <div class="ins-grid mt-l">
        ${list('Top permitted domains', data.topDomains, { nodes })}
        ${list('Top blocked domains', data.topBlocked, { blocked: true, nodes })}
        ${list('Top clients', data.topClients, { nodes })}
        ${list('Most blocked clients', data.topBlockedClients, { blocked: true, nodes })}
        <div class="panel"><h3>Query types</h3>
          <div class="type-bar">${data.queryTypes.map((t, k) => `<i data-w="${((t.count / typeTotal) * 100).toFixed(2)}" data-bg="${PALETTE[k % PALETTE.length]}" title="${esc(t.type)} · ${t.count.toLocaleString()}"></i>`).join('')}</div>
          <div class="type-legend">${data.queryTypes.map((t, k) => `<span data-bg="${PALETTE[k % PALETTE.length]}">${esc(t.type)} ${((t.count / typeTotal) * 100).toFixed(1)}%</span>`).join('') || 'No data'}</div>
        </div>
        <div class="panel"><h3>Load by Pi-hole</h3>
          <table class="data"><thead><tr><th>Pi-hole</th><th class="right">Queries</th><th class="right">Blocked</th></tr></thead><tbody>
          ${data.nodes.map((n) => `<tr><td>${esc(n.name)}</td><td class="right mono">${n.ok ? num(n.total) : '<span class="err-text">Unreachable</span>'}</td><td class="right mono">${n.ok ? pct(n.total ? (n.blocked / n.total) * 100 : 0) : '—'}</td></tr>`).join('')}
          </tbody></table></div>
      </div>`}`;
    // Inline style attributes are blocked by our CSP; set them through the DOM instead.
    for (const el of root.querySelectorAll('[data-w]')) el.style.width = `${el.dataset.w}%`;
    for (const el of root.querySelectorAll('[data-bg]')) el.style.setProperty('--c', el.dataset.bg);
  }

  $('#ins-scope', root).addEventListener('change', (e) => { insightScope = e.target.value; $('#ins-body').innerHTML = '<div class="panel pad muted">Loading…</div>'; load(false); });
  $('#ins-refresh', root).addEventListener('click', async (e) => { e.target.disabled = true; await load(true); e.target.disabled = false; });
  insightTimer = setInterval(() => { if (S.view === 'insights') load(false); else clearInterval(insightTimer); }, 60000);
  await load(false);
}

// =========================================================================== DNS records

let dnsTarget = '';

export async function renderDns(root, ctx) {
  const { $, $$, esc, api, toast, confirmModal, S } = ctx;
  const [clusters, instances] = await Promise.all([api('GET', '/clusters'), api('GET', '/instances')]);
  if (S.view !== 'dns') return;
  const targets = [
    ...clusters.map((c) => ({ value: `c:${c.id}`, label: `${c.name} (cluster)` })),
    ...instances.filter((i) => !i.cluster_id).map((i) => ({ value: `i:${i.id}`, label: i.name })),
  ];
  if (!targets.some((t) => t.value === dnsTarget)) dnsTarget = targets[0]?.value || '';

  root.innerHTML = `
    <div class="page" id="dns-page">
      <div class="page-head"><div><h1>DNS records</h1>
        <div class="subtitle">Local DNS records and CNAMEs. Edit them once here and pi-warmer writes them to every Pi-hole in the cluster, backing up each one first.</div></div></div>
      ${targets.length ? `<div class="toolbar">
          <select id="dns-target" aria-label="Edit records for">${targets.map((t) => `<option value="${t.value}" ${t.value === dnsTarget ? 'selected' : ''}>${esc(t.label)}</option>`).join('')}</select>
          <input type="text" id="dns-filter" placeholder="Filter" aria-label="Filter records">
        </div>
        <div id="dns-body"><div class="panel pad muted">Loading…</div></div>` : '<div class="panel pad muted">Add a Pi-hole first.</div>'}
    </div>`;
  if (!targets.length) return;
  const page = $('#dns-page', root);

  let loaded = null;
  let baseline = '';
  const query = () => { const [k, id] = dnsTarget.split(':'); return k === 'c' ? `cluster=${id}` : `instance=${id}`; };
  const bodyOf = () => { const [k, id] = dnsTarget.split(':'); return k === 'c' ? { cluster: Number(id) } : { instance: Number(id) }; };

  const hostRow = (r = { ip: '', names: '' }) => `<tr data-kind="host">
    <td><input type="text" data-f="ip" value="${esc(r.ip)}" placeholder="192.168.1.10" spellcheck="false" aria-label="IP address"></td>
    <td><input type="text" data-f="names" value="${esc(r.names)}" placeholder="nas.lan nas" spellcheck="false" aria-label="Host names"></td>
    <td class="act"><button type="button" class="btn sm ghost" data-del title="Remove" aria-label="Remove record">✕</button></td></tr>`;
  const cnameRow = (r = { name: '', target: '', ttl: '' }) => `<tr data-kind="cname">
    <td><input type="text" data-f="name" value="${esc(r.name)}" placeholder="media.lan" spellcheck="false" aria-label="Alias"></td>
    <td><input type="text" data-f="target" value="${esc(r.target)}" placeholder="nas.lan" spellcheck="false" aria-label="Target"></td>
    <td><input type="text" data-f="ttl" value="${esc(r.ttl)}" placeholder="Optional" spellcheck="false" aria-label="TTL"></td>
    <td class="act"><button type="button" class="btn sm ghost" data-del title="Remove" aria-label="Remove CNAME">✕</button></td></tr>`;

  const collect = () => ({
    hosts: $$('tr[data-kind=host]', root).map((tr) => ({ ip: $('[data-f=ip]', tr).value, names: $('[data-f=names]', tr).value })).filter((r) => r.ip.trim() || r.names.trim()),
    cnames: $$('tr[data-kind=cname]', root).map((tr) => ({ name: $('[data-f=name]', tr).value, target: $('[data-f=target]', tr).value, ttl: $('[data-f=ttl]', tr).value })).filter((r) => r.name.trim() || r.target.trim()),
  });
  const dirty = () => JSON.stringify(collect()) !== baseline;
  const syncButtons = () => { const d = dirty(); const s = $('#dns-save', root); if (s) { s.disabled = !d; $('#dns-revert', root).disabled = !d; } };

  const applyFilter = () => {
    const q = $('#dns-filter', root).value.trim().toLowerCase();
    for (const tr of $$('#dns-body tbody tr[data-kind]', root)) {
      tr.hidden = !!q && !$$('input', tr).some((i) => i.value.toLowerCase().includes(q));
    }
  };

  function draw() {
    const t = loaded.target;
    const slaves = loaded.nodes;
    const pill = (n, key, label) => (n.error ? `<span class="badge err plain">${esc(n.name)}: unreachable</span>`
      : n[key] ? `<span class="badge ok plain">${esc(n.name)}: ${label} match</span>`
      : `<span class="badge warn plain">${esc(n.name)}: ${label} differ</span>`);
    $('#dns-body').innerHTML = `
      <div class="panel pad">
        <div class="dim small">${t.clusterName ? `Changes are made on <b>${esc(t.name)}</b>, the primary of <b>${esc(t.clusterName)}</b>${slaves.length ? `, and copied to ${slaves.length} replica${slaves.length === 1 ? '' : 's'}` : ''}.` : `Changes are made on <b>${esc(t.name)}</b>.`}</div>
        ${slaves.length ? `<div class="node-pills">${slaves.map((n) => `${pill(n, 'hosts', 'records')} ${pill(n, 'cnames', 'CNAMEs')}`).join(' ')}</div>` : ''}
        ${slaves.length && (!loaded.synced.hosts || !loaded.synced.cnames) ? `<p class="warn-text small">This cluster doesn't sync ${[!loaded.synced.hosts && 'local DNS records', !loaded.synced.cnames && 'CNAME records'].filter(Boolean).join(' or ')}, so changes only reach the primary. To copy them to the replicas, turn them on in the cluster's sync settings.</p>` : ''}
      </div>
      <div class="panel mt-l"><h3 class="pad-h">Local DNS records <span class="dim small">(A and AAAA)</span></h3>
        <table class="data rec-table"><thead><tr><th>IP address</th><th>Host names (separate with spaces)</th><th></th></tr></thead>
          <tbody id="rows-host">${loaded.hosts.map(hostRow).join('')}</tbody></table>
        <div class="pad-h"><button type="button" class="btn sm" id="add-host">Add record</button></div></div>
      <div class="panel mt-l"><h3 class="pad-h">CNAME records</h3>
        <table class="data rec-table"><thead><tr><th>Alias</th><th>Points to</th><th>TTL</th><th></th></tr></thead>
          <tbody id="rows-cname">${loaded.cnames.map(cnameRow).join('')}</tbody></table>
        <div class="pad-h"><button type="button" class="btn sm" id="add-cname">Add CNAME</button></div>
        <div class="hint pad-h">The target of a CNAME must resolve, usually to one of the local records above. A name can't be both a record and a CNAME.</div></div>
      <div class="form-error" id="dns-error"></div>
      <div class="btn-row mt-l"><button class="btn primary" id="dns-save" disabled>Save changes</button><button class="btn ghost" id="dns-revert" disabled>Discard changes</button></div>`;
    baseline = JSON.stringify(collect());
    applyFilter();
  }

  async function load() {
    $('#dns-body').innerHTML = '<div class="panel pad muted">Loading…</div>';
    try {
      loaded = await api('GET', `/dns-records?${query()}`);
      if (S.view === 'dns') draw();
    } catch (err) {
      if (S.view === 'dns') $('#dns-body').innerHTML = `<div class="panel pad err-text">${esc(err.message)}</div>`;
    }
  }

  const lines = (d) => ({
    hosts: d.hosts.map((r) => `${r.ip.trim()} ${r.names.split(/[\s,]+/).filter(Boolean).join(' ')}`),
    cnames: d.cnames.map((r) => `${r.name.trim()},${r.target.trim()}${r.ttl.trim() ? `,${r.ttl.trim()}` : ''}`),
  });

  async function save() {
    const err = $('#dns-error');
    err.textContent = '';
    const cur = collect();
    const before = lines(JSON.parse(baseline));
    const after = lines(cur);
    const diff = (a, b) => ({ add: b.filter((l) => !a.includes(l)), del: a.filter((l) => !b.includes(l)) });
    const dh = diff(before.hosts, after.hosts), dc = diff(before.cnames, after.cnames);
    const nodeCount = 1 + (loaded.nodes.length && (loaded.synced.hosts || loaded.synced.cnames) ? loaded.nodes.length : 0);
    const list = (d) => [...d.add.map((l) => `<div class="ok-text mono small">+ ${esc(l)}</div>`), ...d.del.map((l) => `<div class="err-text mono small">− ${esc(l)}</div>`)].join('');
    const ok = await confirmModal('Save DNS records',
      `${list(dh)}${list(dc)}<p>These changes are written to ${nodeCount} Pi-hole${nodeCount === 1 ? '' : 's'}. Each one is backed up first, and its DNS service restarts briefly.</p>`, 'Save');
    if (!ok) return;
    const btn = $('#dns-save');
    btn.disabled = true;
    try {
      const r = await api('PUT', '/dns-records', { ...bodyOf(), ...cur });
      const bad = (r.nodes || []).filter((n) => n.status !== 'ok');
      toast(bad.length ? `Saved, with errors: ${bad.map((n) => `${n.name}: ${n.error}`).join('; ')}` : 'DNS records saved', bad.length ? 'warn' : 'ok', bad.length ? 9000 : 4200);
      await load();
    } catch (e) {
      err.textContent = e.message;
      btn.disabled = false;
    }
  }

  page.addEventListener('input', (e) => { if (e.target.closest('#dns-body')) syncButtons(); });
  page.addEventListener('click', (e) => {
    const del = e.target.closest('[data-del]');
    if (del) { del.closest('tr').remove(); syncButtons(); return; }
    if (e.target.id === 'add-host') { $('#rows-host').insertAdjacentHTML('beforeend', hostRow()); $$('#rows-host tr:last-child input', root)[0].focus(); syncButtons(); }
    if (e.target.id === 'add-cname') { $('#rows-cname').insertAdjacentHTML('beforeend', cnameRow()); $$('#rows-cname tr:last-child input', root)[0].focus(); syncButtons(); }
    if (e.target.id === 'dns-save') save();
    if (e.target.id === 'dns-revert') draw();
  });
  $('#dns-filter', root).addEventListener('input', applyFilter);
  $('#dns-target', root).addEventListener('change', async (e) => {
    if (dirty() && !(await confirmModal('Discard changes?', "You haven't saved your changes to these records.", 'Discard', { danger: true }))) { e.target.value = dnsTarget; return; }
    dnsTarget = e.target.value;
    load();
  });
  await load();
}

// =========================================================================== alerts

let alertsCtx = null;

function alertLists(ctx, { active, history }) {
  const { esc, ago, when } = ctx;
  const row = (a, resolved) => `<div class="alert-row">
    <span class="sev ${esc(a.severity)}"></span>
    <div><b>${esc(a.title)}</b>${a.detail ? `<div class="dim small">${esc(a.detail)}</div>` : ''}
      <div class="dim small">${resolved ? `${when(a.opened_at)} to ${when(a.resolved_at)} · lasted ${duration(a.resolved_at - a.opened_at)}` : `Since ${when(a.opened_at)} (${ago(a.opened_at)})`}</div></div>
    <span class="badge plain ${SEV_BADGE[a.severity] || 'info'}">${esc(SEV_LABEL[a.severity] || a.severity)}</span></div>`;
  return {
    active: active.length ? active.map((a) => row(a, false)).join('') : '<div class="pad-h pb dim">No active alerts</div>',
    history: history.length ? history.map((a) => row(a, true)).join('') : '<div class="pad-h pb dim">No resolved alerts</div>',
  };
}

export async function refreshAlerts(ctx) {
  const root = document.querySelector('#alerts-active');
  if (!root || !alertsCtx) return;
  const data = await ctx.api('GET', '/alerts').catch(() => null);
  if (!data) return;
  const html = alertLists(ctx, data);
  document.querySelector('#alerts-active').innerHTML = html.active;
  document.querySelector('#alerts-history').innerHTML = html.history;
  document.querySelector('#alerts-count').textContent = data.active.length ? `(${data.active.length})` : '';
}

export async function renderAlerts(root, ctx) {
  const { $, $$, esc, api, toast, openModal, confirmModal, ago, S } = ctx;
  alertsCtx = ctx;
  const [data, cfg] = await Promise.all([api('GET', '/alerts'), api('GET', '/alerts/config')]);
  if (S.view !== 'alerts') return;
  const lists = alertLists(ctx, data);

  root.innerHTML = `
    <div class="page">
      <div class="page-head"><div><h1>Alerts</h1>
        <div class="subtitle">Choose which problems raise an alert and where pi-warmer sends notifications.</div></div></div>
      <div class="panel"><h3 class="pad-h">Active <span id="alerts-count" class="dim">${data.active.length ? `(${data.active.length})` : ''}</span></h3><div id="alerts-active">${lists.active}</div></div>

      <div class="panel mt-l"><div class="row-h pad-h"><h3 class="m0">Notification channels</h3><button class="btn sm" id="chan-add">Add channel</button></div>
        <div id="chan-list"></div></div>

      <div class="panel mt-l"><h3 class="pad-h">Alert rules</h3>
        <table class="data rules-table"><thead><tr><th>On</th><th>Alert</th><th>Severity</th><th>Delay (min)</th></tr></thead><tbody>
          ${cfg.rules.map((r) => `<tr data-rule="${esc(r.kind)}">
            <td><input type="checkbox" data-f="enabled" ${r.enabled ? 'checked' : ''} aria-label="Enabled"></td>
            <td><b>${esc(r.label)}</b><div class="dim small">${esc(r.hint)}</div></td>
            <td><span class="badge plain ${SEV_BADGE[r.severity]}">${esc(SEV_LABEL[r.severity] || r.severity)}</span></td>
            <td><input type="number" data-f="delay" min="0" max="1440" value="${r.delay}" aria-label="Minutes the problem must last before alerting"></td></tr>`).join('')}
        </tbody></table>
        <div class="pad-h"><div class="hint">Delay is how long a problem must last before you're alerted, so short outages and restarts don't notify you. You also get a message when the problem clears.</div>
        <div class="form-error" id="rules-error"></div><button class="btn primary" id="rules-save">Save</button></div></div>

      <div class="panel mt-l"><div class="row-h pad-h"><h3 class="m0">History</h3><button class="btn sm ghost" id="hist-clear">Clear</button></div>
        <div id="alerts-history">${lists.history}</div></div>
    </div>`;

  let channels = cfg.channels;
  const drawChannels = () => {
    $('#chan-list', root).innerHTML = channels.length ? channels.map((c) => `<div class="chan" data-chan="${c.id}">
      <div class="grow"><b>${esc(c.name)}</b> <span class="badge plain info">${esc(cfg.types[c.type]?.label || c.type)}</span> ${c.enabled ? '' : '<span class="badge plain muted">Off</span>'}
        <div class="dim small mono">${esc(c.summary)}</div>
        ${c.status ? `<div class="small ${c.status.ok ? 'ok-text' : 'err-text'}">${c.status.ok ? `Last message sent ${ago(c.status.at)}` : `Last message failed ${ago(c.status.at)}: ${esc(c.status.error)}`}</div>` : ''}</div>
      <button class="btn sm" data-act="test">Send test</button>
      <button class="btn sm ghost" data-act="edit">Edit</button>
      <button class="btn sm ghost" data-act="delete">Delete</button></div>`).join('')
      : '<div class="pad-h pb dim">No channels. Alerts show on this page, but none are sent until you add a channel such as ntfy, Discord, Slack, Teams or a webhook.</div>';
  };
  drawChannels();
  const reloadChannels = async () => { channels = (await api('GET', '/alerts/config')).channels; drawChannels(); };

  const fieldsHtml = (type, ch) => (cfg.types[type]?.fields || []).map((f) => `
    <label class="field"><span>${esc(f.label)}</span>
      <input type="${f.secret ? 'password' : 'text'}" name="cfg_${esc(f.key)}" autocomplete="off" spellcheck="false"
        value="${f.secret ? '' : esc(ch?.config?.[f.key] ?? f.default ?? '')}"
        placeholder="${f.secret && ch?.has?.[f.key] ? 'Leave blank to keep the saved value' : esc(f.placeholder || '')}"></label>`).join('');

  const readCfg = (form, type) => Object.fromEntries((cfg.types[type]?.fields || []).map((f) => [f.key, form[`cfg_${f.key}`].value]));

  function channelDialog(ch) {
    const firstType = Object.keys(cfg.types)[0];
    openModal({
      title: ch ? `Edit ${ch.name}` : 'Add channel',
      submitLabel: ch ? 'Save' : 'Add channel',
      extraActions: '<button type="button" class="btn" data-act="test">Send test</button>',
      body: `
        ${ch ? '' : `<label class="field"><span>Type</span><select name="type">${Object.entries(cfg.types).map(([k, t]) => `<option value="${k}">${esc(t.label)}</option>`).join('')}</select></label>`}
        <label class="field"><span>Name</span><input type="text" name="name" maxlength="64" value="${esc(ch?.name || '')}" placeholder="Phone" required></label>
        <div id="cfg-fields">${fieldsHtml(ch?.type || firstType, ch)}</div>
        <div class="hint" id="cfg-hint">${esc(cfg.types[ch?.type || firstType]?.hint || '')}</div>
        <label class="check"><input type="checkbox" name="enabled" ${!ch || ch.enabled ? 'checked' : ''}> <span>Send alerts to this channel</span></label>
        <div class="test-result" id="chan-test"></div>`,
      onOpen: (form) => {
        const typeOf = () => ch?.type || form.type.value;
        form.type?.addEventListener('change', () => {
          $('#cfg-fields', form).innerHTML = fieldsHtml(typeOf(), null);
          $('#cfg-hint', form).textContent = cfg.types[typeOf()]?.hint || '';
        });
        const btn = $('[data-act=test]', form);
        btn.addEventListener('click', async () => {
          const out = $('#chan-test', form);
          out.innerHTML = '<span class="badge busy">Sending</span>';
          btn.disabled = true;
          try {
            const r = await api('POST', '/alerts/channels/test', { id: ch?.id, type: typeOf(), config: readCfg(form, typeOf()) });
            out.innerHTML = r.ok ? '<span class="badge ok">Sent</span> Check that the test message arrived.' : `<span class="badge err">Failed</span> <span class="err-text">${esc(r.error)}</span>`;
          } catch (err) {
            out.innerHTML = `<span class="badge err">Failed</span> <span class="err-text">${esc(err.message)}</span>`;
          } finally { btn.disabled = false; }
        });
      },
      onSubmit: async (form) => {
        const type = ch?.type || form.type.value;
        const body = { name: form.name.value, enabled: form.enabled.checked, config: readCfg(form, type) };
        if (ch) await api('PUT', `/alerts/channels/${ch.id}`, body);
        else await api('POST', '/alerts/channels', { ...body, type });
        toast('Channel saved', 'ok');
        await reloadChannels();
      },
    });
  }

  $('#chan-add', root).addEventListener('click', () => channelDialog(null));
  $('#chan-list', root).addEventListener('click', async (e) => {
    const b = e.target.closest('[data-act]');
    if (!b) return;
    const ch = channels.find((c) => c.id === Number(b.closest('[data-chan]').dataset.chan));
    try {
      if (b.dataset.act === 'edit') channelDialog(ch);
      if (b.dataset.act === 'test') {
        b.disabled = true;
        const r = await api('POST', '/alerts/channels/test', { id: ch.id });
        toast(r.ok ? `Test sent to ${ch.name}` : `${ch.name}: ${r.error}`, r.ok ? 'ok' : 'err', r.ok ? 3000 : 8000);
        await reloadChannels();
      }
      if (b.dataset.act === 'delete' && await confirmModal('Delete channel', `Delete <b>${esc(ch.name)}</b>? Alerts are no longer sent to it.`, 'Delete', { danger: true })) {
        await api('DELETE', `/alerts/channels/${ch.id}`);
        toast('Channel deleted', 'ok');
        await reloadChannels();
      }
    } catch (err) { toast(err.message, 'err'); }
  });

  $('#rules-save', root).addEventListener('click', async (e) => {
    const err = $('#rules-error', root);
    err.textContent = '';
    const rules = Object.fromEntries($$('tr[data-rule]', root).map((tr) => [tr.dataset.rule, { enabled: $('[data-f=enabled]', tr).checked, delay: Number($('[data-f=delay]', tr).value) }]));
    e.target.disabled = true;
    try { await api('PUT', '/alerts/rules', rules); toast('Alert rules saved', 'ok'); } catch (ex) { err.textContent = ex.message; } finally { e.target.disabled = false; }
  });
  $('#hist-clear', root).addEventListener('click', async () => {
    if (!(await confirmModal('Clear history', 'Delete all resolved alerts from the history?', 'Clear history', { danger: true }))) return;
    await api('POST', '/alerts/clear');
    refreshAlerts(ctx);
  });
}
