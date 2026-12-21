import http from 'node:http';
import { config } from './src/config.js';
import { HttpError, sendJson, serveStatic, securityHeaders } from './src/http.js';
import { getSession } from './src/auth.js';
import { buildRouter } from './src/routes.js';
import { startMonitor, stopMonitor } from './src/monitor.js';
import { startScheduler, stopScheduler } from './src/sync.js';
import { logoutAll } from './src/pihole.js';
import { startBackupScheduler, stopBackupScheduler } from './src/backup-jobs.js';
import { indexExistingBackups } from './src/backups.js';
import { startProbes, stopProbes } from './src/probe.js';
import { startAlerts, stopAlerts } from './src/alerts.js';
import { startUpdateChecker, stopUpdateChecker } from './src/updates.js';

const router = buildRouter();

const server = http.createServer(async (req, res) => {
  securityHeaders(res);
  let url;
  try { url = new URL(req.url, 'http://localhost'); } catch { res.writeHead(400).end(); return; }
  const { pathname } = url;
  try {
    if (!pathname.startsWith('/api/')) return serveStatic(req, res, config.publicDir, pathname);

    const match = router.match(req.method, pathname);
    if (!match) throw new HttpError(404, 'Not found');
    const session = getSession(req);
    if (!match.route.opts.public && !session) throw new HttpError(401, 'Not authenticated');
    // CSRF defence on top of SameSite=Strict: state-changing calls need a custom
    // header, which cross-site forms cannot send.
    if (!['GET', 'HEAD'].includes(req.method) && req.headers['x-piwarmer'] !== '1') {
      throw new HttpError(403, 'Missing X-PiWarmer header');
    }
    const result = await match.route.handler({ req, res, params: match.params, query: url.searchParams, session });
    if (result !== undefined && !res.headersSent) sendJson(res, 200, result);
  } catch (err) {
    const status = err instanceof HttpError ? err.status : 500;
    if (status === 500) console.error(err);
    if (!res.headersSent) sendJson(res, status, { error: status === 500 ? 'Internal server error' : err.message });
    else res.end();
  }
});

server.listen(config.port, config.host, () => {
  console.log(`pi-warmer listening on http://${config.host === '0.0.0.0' ? 'localhost' : config.host}:${config.port}`);
  console.log(`data directory: ${config.dataDir}`);
  indexExistingBackups();
  startMonitor();
  startScheduler();
  startBackupScheduler();
  startProbes();
  startAlerts();
  startUpdateChecker();
});

let stopping = false;
async function shutdown() {
  if (stopping) return;
  stopping = true;
  console.log('shutting down...');
  stopMonitor();
  stopScheduler();
  stopBackupScheduler();
  stopProbes();
  stopAlerts();
  stopUpdateChecker();
  server.close();
  // Release our Pi-hole API sessions so we don't hold their limited seats.
  await Promise.race([logoutAll(), new Promise((r) => setTimeout(r, 3000))]);
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
