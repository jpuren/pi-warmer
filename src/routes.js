import fs from 'node:fs';
import { Router, HttpError, readJson } from './http.js';
import { transaction } from './db.js';
import * as auth from './auth.js';
import { getSetting, setSetting } from './db.js';
import { bus } from './events.js';
import { PiholeClient, dropClient } from './pihole.js';
import { decrypt } from './crypto.js';
import { Instances, Clusters, Sites, SyncLog, publicInstance, CONFIG_KEYS, GRAVITY_PARTS, DEFAULT_SCOPE, DEFAULT_PAIR_SCOPE, SITE_KINDS } from './store.js';
import { syncCluster, checkDrift, publicStatus, forgetCluster, isRunning } from './sync.js';
import { getSnapshot, refreshSnapshot, forgetInstance } from './monitor.js';
import { listBackups, getBackup, backupFile, updateBackup, deleteBackup, removeBackups } from './backups.js';
import { backupInstance, restoreBackup, currentSummaries, nextBackupAt } from './backup-jobs.js';
import { probeSettings, probeInstance, forgetProbe } from './probe.js';
import { alertConfig, listAlerts, clearHistory, saveRules, Channels, publicChannel, testChannel, activeCount } from './alerts.js';
import { getInsights, forgetInsights } from './insights.js';
import { readRecords, saveRecords } from './dns-records.js';
import { updateState, checkForUpdate, updateAvailable, requestUpdate, cancelRequest } from './updates.js';
import { diskStatus, DEFAULT_MIN_FREE_PCT } from './disk.js';

const idParam = (v) => {
  const n = Number(v);
  if (!Number.isInteger(n) || n <= 0) throw new HttpError(400, 'Invalid id');
  return n;
};

const clientIp = (req) => req.socket.remoteAddress || 'unknown';

export function buildRouter() {
  const r = new Router();

  // ---------- auth ----------
  r.on('GET', '/api/auth/status', ({ session }) => ({
    setupRequired: auth.userCount() === 0,
    user: session ? { username: session.username } : null,
    // First-run wizard: shown until completed/skipped, and only on a fresh install.
    onboarding: !!session && !getSetting('onboarding_done', false) && Instances.list().length === 0,
  }), { public: true });

  r.on('POST', '/api/auth/setup', async ({ req, res }) => {
    const { username, password } = await readJson(req);
    const token = auth.createFirstUser(username, password);
    res.setHeader('Set-Cookie', auth.sessionCookie(token));
    return { ok: true };
  }, { public: true });

  r.on('POST', '/api/auth/login', async ({ req, res }) => {
    const { username, password } = await readJson(req);
    const token = auth.login(username, password, clientIp(req));
    res.setHeader('Set-Cookie', auth.sessionCookie(token));
    return { ok: true };
  }, { public: true });

  r.on('POST', '/api/auth/logout', ({ res, session }) => {
    auth.destroySession(session);
    res.setHeader('Set-Cookie', auth.clearCookie());
    return { ok: true };
  }, { public: true });

  r.on('POST', '/api/auth/password', async ({ req, session }) => {
    const { current, next } = await readJson(req);
    auth.changePassword(session, current, next);
    return { ok: true };
  });

  // ---------- meta / settings ----------
  r.on('GET', '/api/meta', () => ({ configKeys: CONFIG_KEYS, gravityParts: GRAVITY_PARTS, defaultScope: DEFAULT_SCOPE, defaultPairScope: DEFAULT_PAIR_SCOPE, siteKinds: SITE_KINDS }));

  r.on('GET', '/api/settings', () => ({
    poll_interval: getSetting('poll_interval', 5),
    backup_retention: getSetting('backup_retention', 10),
    backup_min_free_pct: getSetting('backup_min_free_pct', DEFAULT_MIN_FREE_PCT),
    ...probeSettings(),
  }));

  r.on('GET', '/api/disk', () => diskStatus({ withBackups: true }));

  r.on('PUT', '/api/settings', async ({ req }) => {
    const d = await readJson(req);
    if (d.poll_interval !== undefined) {
      const v = Number(d.poll_interval);
      if (!Number.isInteger(v) || v < 2 || v > 300) throw new HttpError(400, 'Poll interval must be 2-300 seconds');
      setSetting('poll_interval', v);
    }
    if (d.onboarding_done !== undefined) setSetting('onboarding_done', !!d.onboarding_done);
    if (d.backup_retention !== undefined) {
      const v = Number(d.backup_retention);
      if (!Number.isInteger(v) || v < 1 || v > 100) throw new HttpError(400, 'Backup retention must be 1-100');
      setSetting('backup_retention', v);
    }
    if (d.backup_min_free_pct !== undefined) {
      const v = Number(d.backup_min_free_pct);
      if (!Number.isInteger(v) || v < 0 || v > 90) throw new HttpError(400, 'The free space limit must be 0-90%');
      setSetting('backup_min_free_pct', v);
    }
    if (d.probe_enabled !== undefined) setSetting('probe_enabled', !!d.probe_enabled);
    if (d.update_auto_check !== undefined) setSetting('update_auto_check', !!d.update_auto_check);
    if (d.probe_interval !== undefined) {
      const v = Number(d.probe_interval);
      if (!Number.isInteger(v) || v < 10 || v > 300) throw new HttpError(400, 'DNS probe interval must be 10-300 seconds');
      setSetting('probe_interval', v);
    }
    if (d.probe_domain !== undefined) {
      const v = String(d.probe_domain).trim().toLowerCase();
      if (!/^(?=.{1,200}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$/.test(v)) throw new HttpError(400, 'DNS probe name must be a domain such as example.com');
      setSetting('probe_domain', v);
    }
    return { ok: true };
  });

  // ---------- pi-warmer updates ----------
  r.on('GET', '/api/update', () => updateState());

  r.on('POST', '/api/update/check', async () => {
    await checkForUpdate();
    return updateState();
  });

  r.on('POST', '/api/update/apply', ({ session }) => {
    // A restart in the middle of a sync could leave a slave half-imported.
    const syncing = Clusters.list().filter((c) => isRunning(c.id)).map((c) => c.name);
    requestUpdate({ username: session.username, busy: syncing.length ? `Wait for the sync of ${syncing.join(', ')} to finish` : null });
    return updateState();
  });

  r.on('DELETE', '/api/update/request', () => {
    cancelRequest();
    return updateState();
  });

  // ---------- instances ----------
  r.on('GET', '/api/instances', () => Instances.list().map(publicInstance));

  // Optional cluster membership in an instance body: { cluster_id: id|null, role: 'master'|'slave' }.
  // Returns the clusters touched, or null when the body doesn't mention membership.
  function membership(d, cur) {
    if (d.cluster_id === undefined) return null;
    const cid = d.cluster_id === null || d.cluster_id === '' ? null : Number(d.cluster_id);
    if (cid !== null && !Clusters.get(cid)) throw new HttpError(400, 'Unknown cluster');
    const role = cid === null ? 'slave' : d.role || 'slave';
    if (cur && cur.cluster_id === cid && cur.role === role) return null;
    const touched = [...new Set([cur?.cluster_id, cid].filter((x) => x != null))];
    for (const c of touched) if (isRunning(c)) throw new HttpError(409, 'That cluster is syncing; try again when it finishes');
    return { cid, role, touched };
  }
  const afterMembership = (m) => { for (const c of m?.touched || []) checkDrift(c).catch(() => {}); };

  r.on('POST', '/api/instances', async ({ req }) => {
    const d = await readJson(req);
    const m = membership(d, null);
    const inst = transaction(() => {
      const created = Instances.create(d);
      if (m) Instances.setMembership(created.id, m.cid, m.role);
      return Instances.get(created.id);
    });
    refreshSnapshot({ poll: true });
    afterMembership(m);
    return publicInstance(inst);
  });

  r.on('PUT', '/api/instances/:id', async ({ req, params }) => {
    const id = idParam(params.id);
    const d = await readJson(req);
    const cur = Instances.get(id);
    if (!cur) throw new HttpError(404, 'Instance not found');
    const m = membership(d, cur);
    const inst = transaction(() => {
      Instances.update(id, d);
      if (m) Instances.setMembership(id, m.cid, m.role);
      return Instances.get(id);
    });
    refreshSnapshot({ poll: true });
    afterMembership(m);
    return publicInstance(inst);
  });

  r.on('DELETE', '/api/instances/:id', ({ params }) => {
    const id = idParam(params.id);
    Instances.remove(id);
    dropClient(id);
    forgetInstance(id);
    forgetProbe(id);
    forgetInsights();
    removeBackups(id);
    refreshSnapshot();
    return { ok: true };
  });

  // Test connection with the given (unsaved) details; a blank password on an
  // existing instance means "use the stored password".
  r.on('POST', '/api/instances/test', async ({ req }) => {
    const d = await readJson(req);
    let password = d.password || '';
    if (!password && d.id) {
      const cur = Instances.get(idParam(d.id));
      if (cur?.password_enc) password = decrypt(cur.password_enc);
    }
    let c;
    try {
      c = new PiholeClient({ url: d.url, password, insecure: !d.verify_tls });
    } catch (e) {
      throw new HttpError(400, `Invalid URL: ${e.message}`);
    }
    const t0 = Date.now();
    try {
      const v = await c.get('/api/info/version');
      // Sync needs Teleporter access. App passwords get a 403 here unless
      // webserver.api.app_sudo is enabled on the Pi-hole.
      let teleporter = { ok: true };
      try { await c.exportTeleporter(); } catch (e) { teleporter = { ok: false, error: e.message }; }
      return {
        ok: true,
        latencyMs: Date.now() - t0,
        version: v?.version?.core?.local?.version || v?.version?.ftl?.local?.version || 'unknown',
        ftl: v?.version?.ftl?.local?.version || null,
        teleporter,
      };
    } catch (e) {
      return { ok: false, error: e.message };
    } finally {
      c.logout();
    }
  });

  // ---------- backups ----------
  r.on('POST', '/api/instances/:id/backups', async ({ req, params }) => {
    const { note } = await readJson(req);
    return backupInstance(Instances.get(idParam(params.id)), 'manual', { note });
  });

  r.on('GET', '/api/backups/current', () => currentSummaries());

  r.on('GET', '/api/backups', ({ query }) => listBackups({
    instanceId: query.get('instance') ? idParam(query.get('instance')) : null,
    clusterId: query.get('cluster') ? idParam(query.get('cluster')) : null,
    limit: Math.min(2000, Number(query.get('limit')) || 500),
  }));

  r.on('GET', '/api/backups/:id/download', ({ res, params }) => {
    const b = getBackup(idParam(params.id));
    const file = backupFile(b);
    const name = `${b.instance_name.replace(/[^\w.-]+/g, '-')}_${b.file}`;
    res.writeHead(200, {
      'Content-Type': 'application/zip',
      'Content-Disposition': `attachment; filename="${name}"`,
      'Content-Length': fs.statSync(file).size,
    });
    fs.createReadStream(file).pipe(res);
  });

  r.on('PATCH', '/api/backups/:id', async ({ req, params }) => {
    const { pinned, note } = await readJson(req);
    return updateBackup(idParam(params.id), { pinned, note });
  });

  r.on('DELETE', '/api/backups/:id', ({ params }) => {
    deleteBackup(idParam(params.id));
    return { ok: true };
  });

  r.on('POST', '/api/backups/:id/restore', async ({ req, params }) => {
    const d = await readJson(req);
    return restoreBackup(idParam(params.id), {
      targetId: d.target_id ? idParam(d.target_id) : null,
      mode: d.mode,
      runGravity: d.run_gravity !== false,
      syncAfter: !!d.sync_after,
    });
  });

  // ---------- clusters ----------
  r.on('GET', '/api/clusters', () => Clusters.list().map((c) => ({
    ...c,
    members: Instances.byCluster(c.id).map((i) => ({ id: i.id, name: i.name, role: i.role })),
    status: publicStatus(c.id),
    next_backup_at: nextBackupAt(c),
  })));

  r.on('POST', '/api/clusters', async ({ req }) => {
    const c = Clusters.save(null, await readJson(req));
    refreshSnapshot();
    checkDrift(c.id).catch(() => {});
    return c;
  });

  r.on('PUT', '/api/clusters/:id', async ({ req, params }) => {
    const id = idParam(params.id);
    const c = Clusters.save(id, await readJson(req));
    refreshSnapshot();
    checkDrift(id).catch(() => {});
    return c;
  });

  r.on('DELETE', '/api/clusters/:id', ({ params, query }) => {
    const id = idParam(params.id);
    const to = query.get('move_sites_to');
    Clusters.remove(id, { moveSitesTo: to ? idParam(to) : null });
    forgetCluster(id);
    refreshSnapshot();
    return { ok: true };
  });

  r.on('POST', '/api/clusters/:id/sync', async ({ req, params }) => {
    const id = idParam(params.id);
    if (!Clusters.get(id)) throw new HttpError(404, 'Cluster not found');
    const { force } = await readJson(req);
    // Runs in the background; progress is streamed over /api/events.
    syncCluster(id, { trigger: force ? 'manual-force' : 'manual', force: !!force }).catch((e) => {
      bus.emit('sync-done', { clusterId: id, status: 'error', error: e.message, trigger: 'manual' });
    });
    return { started: true };
  });

  r.on('POST', '/api/clusters/:id/check', async ({ params }) => checkDrift(idParam(params.id)));

  // ---------- sites ----------
  r.on('GET', '/api/sites', () => Sites.list());

  r.on('POST', '/api/sites', async ({ req }) => {
    const site = Sites.save(null, await readJson(req));
    refreshSnapshot();
    return site;
  });

  r.on('PUT', '/api/sites/:id', async ({ req, params }) => {
    const site = Sites.save(idParam(params.id), await readJson(req));
    refreshSnapshot();
    return site;
  });

  r.on('DELETE', '/api/sites/:id', ({ params }) => {
    Sites.remove(idParam(params.id));
    refreshSnapshot();
    return { ok: true };
  });

  // ---------- DNS probe ----------
  r.on('POST', '/api/instances/:id/probe', async ({ params }) => {
    const inst = Instances.get(idParam(params.id));
    if (!inst) throw new HttpError(404, 'Instance not found');
    const p = await probeInstance(inst);
    refreshSnapshot();
    return p;
  });

  // ---------- alerts ----------
  r.on('GET', '/api/alerts', () => listAlerts());
  r.on('GET', '/api/alerts/config', () => alertConfig());
  r.on('PUT', '/api/alerts/rules', async ({ req }) => saveRules(await readJson(req)));
  r.on('POST', '/api/alerts/clear', () => { clearHistory(); return { ok: true }; });
  r.on('POST', '/api/alerts/channels', async ({ req }) => Channels.save(null, await readJson(req)));
  r.on('POST', '/api/alerts/channels/test', async ({ req }) => {
    const d = await readJson(req);
    return testChannel({ id: d.id ? idParam(d.id) : null, type: d.type, config: d.config });
  });
  r.on('PUT', '/api/alerts/channels/:id', async ({ req, params }) => Channels.save(idParam(params.id), await readJson(req)));
  r.on('DELETE', '/api/alerts/channels/:id', ({ params }) => { Channels.remove(idParam(params.id)); return { ok: true }; });

  // ---------- query insights ----------
  r.on('GET', '/api/insights', ({ query }) => getInsights({
    clusterId: query.get('cluster') ? idParam(query.get('cluster')) : null,
    force: query.get('refresh') === '1',
  }));

  // ---------- local DNS records ----------
  const recordTarget = (query, body) => {
    const cluster = body?.cluster ?? query?.get('cluster');
    const instance = body?.instance ?? query?.get('instance');
    if (!cluster && !instance) throw new HttpError(400, 'Choose a cluster or an instance');
    return cluster ? { clusterId: idParam(cluster) } : { instanceId: idParam(instance) };
  };
  r.on('GET', '/api/dns-records', ({ query }) => readRecords(recordTarget(query)));
  r.on('PUT', '/api/dns-records', async ({ req }) => {
    const d = await readJson(req);
    return saveRecords(recordTarget(null, d), d);
  });

  // ---------- sync log ----------
  r.on('GET', '/api/sync-log', ({ query }) => SyncLog.list({
    clusterId: query.get('cluster') ? idParam(query.get('cluster')) : null,
    limit: Math.min(500, Number(query.get('limit')) || 100),
  }));

  // ---------- live data ----------
  r.on('GET', '/api/snapshot', () => getSnapshot());

  r.on('GET', '/api/events', ({ req, res }) => {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-store',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    const send = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    send('snapshot', getSnapshot());
    send('alerts', { active: activeCount() });
    send('update', { available: updateAvailable() });
    const handlers = {
      alerts: (d) => send('alerts', d),
      snapshot: (d) => send('snapshot', d),
      'cluster-status': (d) => send('cluster-status', d),
      'sync-progress': (d) => send('sync-progress', d),
      'sync-done': (d) => send('sync-done', d),
      'backup-done': (d) => send('backup-done', d),
      'restore-done': (d) => send('restore-done', d),
      update: (d) => send('update', d),
    };
    for (const [e, h] of Object.entries(handlers)) bus.on(e, h);
    const ping = setInterval(() => res.write(': ping\n\n'), 25000);
    req.on('close', () => {
      clearInterval(ping);
      for (const [e, h] of Object.entries(handlers)) bus.off(e, h);
    });
  });

  return r;
}
