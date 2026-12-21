// First-run onboarding wizard: Pi-holes -> cluster -> sites -> backups.
import { api } from './api.js';

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const STEPS = ['Welcome', 'Pi-holes', 'Cluster', 'Sites', 'Backups', 'Done'];

export function runWizard({ meta, toast, onDone }) {
  const W = { step: 0, instances: [], cluster: null, sites: [], backup: null };
  const root = document.createElement('div');
  root.className = 'wizard';
  document.body.append(root);

  const finish = async (go = '#/network') => {
    await api('PUT', '/settings', { onboarding_done: true }).catch(() => {});
    root.remove();
    location.hash = go;
    onDone?.();
  };

  const shell = (body, { next = 'Continue', back = true, skip = 'Skip this step', nextDisabled = false } = {}) => `
    <div class="wiz-card panel">
      <ol class="wiz-steps">${STEPS.map((s, i) => `<li class="${i < W.step ? 'done' : i === W.step ? 'now' : ''}"><i>${i < W.step ? '✓' : i + 1}</i><span>${s}</span></li>`).join('')}</ol>
      <div class="wiz-body">${body}</div>
      <div class="form-error" id="wiz-err"></div>
      <div class="wiz-actions">
        ${back && W.step > 0 ? '<button class="btn ghost" data-w="back">← Back</button>' : ''}
        <span class="spacer"></span>
        ${skip ? `<button class="btn ghost" data-w="skip">${esc(skip)}</button>` : ''}
        ${next ? `<button class="btn primary" data-w="next" ${nextDisabled ? 'disabled' : ''}>${esc(next)}</button>` : ''}
      </div>
    </div>`;

  const err = (m) => { const e = root.querySelector('#wiz-err'); if (e) e.textContent = m || ''; };
  const go = (n) => { W.step = n; render(); };

  // ---------------------------------------------------------------- steps
  const steps = [
    // 0. welcome
    () => ({
      html: shell(`
        <div class="wiz-hero"><img src="/favicon.svg" alt=""><h2>Let's warm up your resolvers</h2>
          <p class="muted">pi-warmer keeps a group of Pi-hole servers identical and shows their DNS traffic live. This takes about two minutes:</p></div>
        <ul class="wiz-list">
          <li><b>Add your Pi-holes</b><span>Their address and web or app password (stored encrypted).</span></li>
          <li><b>Group them into a cluster</b><span>One master holds the real configuration; the slaves copy it.</span></li>
          <li><b>Map your sites</b><span>Name your networks (LAN, Wi-Fi, VPN…) to see where queries come from.</span></li>
          <li><b>Schedule backups</b><span>Restore points for the master, so you can roll back and re-sync.</span></li>
        </ul>`, { next: 'Start setup', skip: 'Skip setup', back: false }),
      next: () => go(1),
      skip: () => finish(),
    }),

    // 1. pi-holes
    () => ({
      html: shell(`
        <h2>Add your Pi-holes</h2>
        <p class="muted">Add every Pi-hole v6 server you want to manage. Test each one: syncing needs Teleporter access.</p>
        <form class="wiz-form" id="wiz-inst" novalidate>
          <div class="two">
            <label class="field"><span>Name</span><input type="text" name="name" placeholder="pihole-1" maxlength="64"></label>
            <label class="field"><span>Address</span><input type="text" name="url" placeholder="https://192.168.1.2"></label>
          </div>
          <div class="two">
            <label class="field"><span>Password</span><input type="password" name="password" autocomplete="new-password" placeholder="web or app password"></label>
            <label class="check wiz-tls"><input type="checkbox" name="verify_tls"><span>Verify TLS certificate<small>Leave off for Pi-hole's self-signed certificate.</small></span></label>
          </div>
          <div class="btn-row"><button type="button" class="btn" data-w="test">Test</button><button type="submit" class="btn primary">+ Add Pi-hole</button>
            <span class="small" id="wiz-test"></span></div>
          <p class="hint">App passwords need <span class="mono">webserver.api.app_sudo = true</span> on the Pi-hole for backups and sync.</p>
        </form>
        <ul class="wiz-added">${W.instances.map((i) => `<li><span class="badge ${i.teleporter === false ? 'warn' : 'ok'}">${i.teleporter === false ? 'monitor only' : 'ready'}</span>
          <b>${esc(i.name)}</b> <span class="mono small dim">${esc(i.url)}</span>${i.version ? ` <span class="small muted">${esc(i.version)}</span>` : ''}</li>`).join('')
          || '<li class="dim small">No Pi-holes added yet.</li>'}</ul>`,
      { nextDisabled: !W.instances.length, skip: W.instances.length ? null : 'Skip setup' }),
      next: () => go(2),
      skip: () => finish(),
      mount: () => {
        const form = root.querySelector('#wiz-inst');
        const out = root.querySelector('#wiz-test');
        const vals = () => ({ name: form.name.value.trim(), url: form.url.value.trim(), password: form.password.value, verify_tls: form.verify_tls.checked });
        const test = async () => {
          out.innerHTML = '<span class="badge busy">testing</span>';
          const r = await api('POST', '/instances/test', vals());
          out.innerHTML = r.ok
            ? `<span class="badge ok">connected</span> ${esc(r.version)} · ${r.latencyMs} ms${r.teleporter.ok ? '' : ` <span class="err-text">Teleporter blocked: ${esc(r.teleporter.error)}</span>`}`
            : `<span class="badge err">failed</span> <span class="err-text">${esc(r.error)}</span>`;
          return r;
        };
        root.querySelector('[data-w=test]').addEventListener('click', () => test().catch((e) => err(e.message)));
        form.addEventListener('submit', async (e) => {
          e.preventDefault();
          err('');
          const v = vals();
          if (!v.url) return err('Enter the Pi-hole address');
          try {
            const r = await test();
            if (!r.ok) return err(`Can't connect: ${r.error}. Fix the details and try again.`);
            if (!v.name) v.name = new URL(/^https?:/i.test(v.url) ? v.url : `http://${v.url}`).hostname;
            const inst = await api('POST', '/instances', v);
            W.instances.push({ ...inst, version: r.version, teleporter: r.teleporter.ok });
            render();
          } catch (ex) { err(ex.message); }
        });
        form.name.focus();
      },
    }),

    // 2. cluster
    () => {
      const one = W.instances.length < 2;
      if (W.cluster) {
        return {
          html: shell(`<h2>Cluster created</h2><p class="muted"><b>${esc(W.cluster.name)}</b> is set up. You can change its master, slaves and sync settings any time from the Clusters page.</p>`, { skip: null }),
          next: () => go(3),
        };
      }
      return {
        html: shell(`
          <h2>Group them into a cluster</h2>
          <p class="muted">The <b>master</b> is where you make changes. pi-warmer copies its adlists, domains, clients and local DNS records to the <b>slaves</b>.
          ${one ? '<br><span class="warn-text">With one Pi-hole there is nothing to sync yet, but a cluster still gives you scheduled backups. Add slaves later.</span>' : ''}</p>
          <form class="wiz-form" id="wiz-cl" novalidate>
            <div class="two">
              <label class="field"><span>Cluster name</span><input type="text" name="name" value="Home" maxlength="64"></label>
              <label class="field"><span>Master</span><select name="master">${W.instances.map((i) => `<option value="${i.id}">${esc(i.name)}</option>`).join('')}</select></label>
            </div>
            ${one ? '' : `<div class="field"><span class="lbl">Slaves</span><div id="wiz-slaves">${W.instances.map((i) => `<label class="check"><input type="checkbox" name="slave" value="${i.id}" checked> ${esc(i.name)}</label>`).join('')}</div></div>`}
            <fieldset><legend>When slaves drift from the master</legend>
              <label class="check"><input type="radio" name="mode" value="manual" checked><span>Tell me, and I'll sync<small>Recommended to start: drift is flagged and you press Sync.</small></span></label>
              <label class="check"><input type="radio" name="mode" value="auto"><span>Fix it automatically<small>Slaves are re-synced from the master on a schedule.</small></span></label>
            </fieldset>
          </form>`, { next: 'Create cluster' }),
        next: async () => {
          const form = root.querySelector('#wiz-cl');
          const master = Number(form.master.value);
          const slaves = [...form.querySelectorAll('input[name=slave]:checked')].map((x) => Number(x.value)).filter((x) => x !== master);
          W.masterName = W.instances.find((i) => i.id === master)?.name;
          W.cluster = await api('POST', '/clusters', {
            name: form.name.value, master_id: master, slave_ids: slaves, sync_mode: form.mode.value, sync_interval: 15, scope: meta.defaultScope,
          });
          go(3);
        },
        skip: () => go(3),
        mount: () => {
          const form = root.querySelector('#wiz-cl');
          const sync = () => {
            for (const cb of form.querySelectorAll('input[name=slave]')) {
              cb.disabled = cb.value === form.master.value;
              cb.closest('label').hidden = cb.disabled;
              if (cb.disabled) cb.checked = false;
              else if (!cb.dataset.touched) cb.checked = true;
            }
          };
          form.querySelectorAll('input[name=slave]').forEach((cb) => cb.addEventListener('change', () => { cb.dataset.touched = '1'; }));
          form.master.addEventListener('change', sync);
          sync();
        },
      };
    },

    // 3. sites
    () => ({
      html: shell(`
        <h2>Map your sites <span class="dim small">(optional)</span></h2>
        <p class="muted">Sites group your clients by network so the live view shows where queries come from. Anything you don't map is grouped by /24 automatically.</p>
        <div class="wiz-disc" id="wiz-disc"><span class="dim small">Looking for active networks…</span></div>
        <form class="wiz-form" id="wiz-site" novalidate>
          <div class="two">
            <label class="field"><span>Site name</span><input type="text" name="name" placeholder="Home LAN" maxlength="64"></label>
            <label class="field"><span>Type</span><select name="kind">${Object.entries(meta.siteKinds).map(([k, v]) => `<option value="${k}">${esc(v.label)}</option>`).join('')}</select></label>
          </div>
          <label class="field"><span>Networks (one per line)</span><textarea name="subnets" rows="3" class="mono" placeholder="192.168.1.0/24"></textarea></label>
          <button type="submit" class="btn">+ Add site</button>
        </form>
        <ul class="wiz-added">${W.sites.map((s) => `<li><span class="badge plain info">${esc(meta.siteKinds[s.kind]?.label || s.kind)}</span> <b>${esc(s.name)}</b> <span class="mono small dim">${s.subnets.map(esc).join(', ')}</span></li>`).join('')}</ul>`,
      { next: W.sites.length ? 'Continue' : 'Continue without sites', skip: null }),
      next: () => go(4),
      mount: async () => {
        const form = root.querySelector('#wiz-site');
        form.addEventListener('submit', async (e) => {
          e.preventDefault();
          err('');
          try {
            const site = await api('POST', '/sites', {
              name: form.name.value, kind: form.kind.value, color: meta.siteKinds[form.kind.value].color,
              cluster_id: W.cluster?.id ?? null, subnets: form.subnets.value.split(/[\s,]+/).filter(Boolean),
            });
            W.sites.push(site);
            render();
          } catch (ex) { err(ex.message); }
        });
        // Offer the networks the Pi-holes have actually seen as one-click chips.
        try {
          const snap = await api('GET', '/snapshot');
          const box = root.querySelector('#wiz-disc');
          if (!box) return;
          const used = new Set(W.sites.flatMap((s) => s.subnets));
          const found = (snap.discovered || []).filter((d) => !used.has(d.cidr)).slice(0, 12);
          box.innerHTML = found.length
            ? `<span class="small muted">Seen on your Pi-holes (click to add):</span> ${found.map((d) => `<button type="button" class="chip-btn" data-cidr="${esc(d.cidr)}" title="${esc(d.top.map((c) => c.label).join(', '))}">${esc(d.cidr)} <span class="dim">${d.clientCount}</span></button>`).join('')}`
            : '<span class="dim small">No client traffic seen yet. You can map networks later from the Clusters page.</span>';
          box.addEventListener('click', (e) => {
            const b = e.target.closest('[data-cidr]');
            if (!b) return;
            const ta = form.subnets;
            ta.value = [...new Set([...ta.value.split(/\s+/).filter(Boolean), b.dataset.cidr])].join('\n');
            b.classList.add('used');
          });
        } catch { /* optional */ }
      },
    }),

    // 4. backups
    () => {
      if (!W.cluster) {
        return {
          html: shell(`<h2>Backups</h2><p class="muted">Scheduled backups belong to a cluster's master. You skipped creating a cluster, so set them up later from the <b>Backups</b> page. You can still back up any Pi-hole on demand.</p>`, { skip: null }),
          next: () => go(5),
        };
      }
      return {
        html: shell(`
          <h2>Schedule backups</h2>
          <p class="muted">pi-warmer will save Teleporter snapshots of <b>${esc(W.masterName || 'the master')}</b>.
          If a change goes wrong, restore a snapshot to the master and sync it to the slaves.</p>
          <form class="wiz-form" id="wiz-bk" novalidate>
            <div class="three">
              <label class="field"><span>How often</span><select name="schedule"><option value="daily">Daily</option><option value="weekly" selected>Weekly</option><option value="fortnightly">Fortnightly</option><option value="off">Off</option></select></label>
              <label class="field"><span>At</span><select name="hour">${Array.from({ length: 24 }, (_, h) => `<option value="${h}" ${h === 3 ? 'selected' : ''}>${String(h).padStart(2, '0')}:00</option>`).join('')}</select></label>
              <label class="field"><span>Keep</span><input type="number" name="keep" value="8" min="1" max="365"></label>
            </div>
            <label class="check"><input type="checkbox" name="now" checked><span>Take a first backup right now<small>A known-good starting point.</small></span></label>
          </form>`, { next: 'Save' }),
        next: async () => {
          const form = root.querySelector('#wiz-bk');
          await api('PUT', `/clusters/${W.cluster.id}`, { backup_schedule: form.schedule.value, backup_hour: Number(form.hour.value), backup_keep: Number(form.keep.value) });
          W.backup = form.schedule.value;
          if (form.now.checked) {
            const clusters = await api('GET', '/clusters');
            const master = clusters.find((c) => c.id === W.cluster.id)?.members.find((m) => m.role === 'master');
            if (master) {
              root.querySelector('[data-w=next]').textContent = 'Backing up…';
              await api('POST', `/instances/${master.id}/backups`, { note: 'Initial backup (setup wizard)' })
                .then(() => toast('First backup saved', 'ok'))
                .catch((e) => toast(`First backup failed: ${e.message}`, 'err'));
            }
          }
          go(5);
        },
        skip: () => go(5),
      };
    },

    // 5. done
    () => ({
      html: shell(`
        <div class="wiz-hero"><img src="/favicon.svg" alt=""><h2>You're all set</h2></div>
        <ul class="wiz-list">
          <li><b>${W.instances.length} Pi-hole${W.instances.length === 1 ? '' : 's'}</b><span>being monitored</span></li>
          <li><b>${W.cluster ? esc(W.cluster.name) : 'No cluster yet'}</b><span>${W.cluster ? 'checks for drift every 15 minutes' : 'create one from the Clusters page'}</span></li>
          <li><b>${W.sites.length} site${W.sites.length === 1 ? '' : 's'}</b><span>mapped (unmapped networks appear under the cluster)</span></li>
          <li><b>Backups</b><span>${W.backup && W.backup !== 'off' ? `${W.backup} snapshots of the master` : 'on demand from the Backups page'}</span></li>
        </ul>`, { next: 'Open the network view', back: false, skip: null }),
      next: () => finish('#/network'),
    }),
  ];

  let current;
  function render() {
    current = steps[W.step]();
    root.innerHTML = current.html;
    current.mount?.();
  }

  root.addEventListener('click', async (e) => {
    const b = e.target.closest('[data-w]');
    if (!b || !['next', 'back', 'skip'].includes(b.dataset.w)) return;
    err('');
    if (b.dataset.w === 'back') return go(Math.max(0, W.step - 1));
    const fn = b.dataset.w === 'next' ? current.next : current.skip;
    if (!fn) return;
    b.disabled = true;
    try { await fn(); } catch (ex) { err(ex.message); b.disabled = false; }
  });

  render();
}
