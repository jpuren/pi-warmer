// Self-update.
//
// Checking: the running version is the commit checked out in the app directory,
// read straight from .git (no git binary needed). Once a day, or on request, we
// ask the GitHub API how far that commit is behind the same branch on the origin
// repository. The result is stored in the settings table so it survives restarts.
//
// Applying: the service runs as an unprivileged user and cannot write its own
// code, so it only asks. It writes <data>/update-request; a root systemd path
// unit installed by scripts/install.sh (pi-warmer-update.path) sees the file and
// starts pi-warmer-update.service, which runs `install.sh self-update` and
// restarts pi-warmer. That service reports progress in
// /var/lib/pi-warmer-updater/status.json, which we can read but not write.
//
// Before asking, we snapshot the database into <data>/update-backups/. If the
// new version doesn't come up, the updater puts the previous commit back and
// restores that snapshot, in case the new version had already changed the schema.
//
// Automatic installs are opt-in (update_auto_install). When on, the hourly tick
// requests the update itself once a check finds one, waiting for running syncs
// to finish. It never replaces local changes (a diverged checkout). A version
// that was rolled back is not tried again automatically: a newer commit, or a
// click on Update now, is needed. After any failure it waits a day.
import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.js';
import { db, getSetting, setSetting } from './db.js';
import { rawRequest } from './pihole.js';
import { bus } from './events.js';
import { HttpError } from './http.js';
import { Clusters } from './store.js';
import { isRunning as syncRunning } from './sync.js';

const DEFAULT_REPO = { owner: 'jpuren', repo: 'pi-warmer' };
const CHECK_EVERY_MS = 24 * 3600 * 1000;
const SHA_RE = /^[0-9a-f]{40}$/;
const REQUEST_FILE = path.join(config.dataDir, 'update-request');
const STATUS_FILE = path.join(process.env.PIWARMER_UPDATER_STATE || '/var/lib/pi-warmer-updater', 'status.json');
const BACKUP_DIR = path.join(config.dataDir, 'update-backups');
const BACKUPS_KEPT = 3;

const pkgVersion = (() => {
  try { return JSON.parse(fs.readFileSync(path.join(config.root, 'package.json'), 'utf8')).version || null; } catch { return null; }
})();

function readRef(gitDir, ref) {
  try {
    const v = fs.readFileSync(path.join(gitDir, ref), 'utf8').trim();
    if (SHA_RE.test(v)) return v;
  } catch { /* not a loose ref */ }
  try {
    for (const line of fs.readFileSync(path.join(gitDir, 'packed-refs'), 'utf8').split('\n')) {
      const [sha, name] = line.trim().split(' ');
      if (name === ref && SHA_RE.test(sha)) return sha;
    }
  } catch { /* no packed refs */ }
  return null;
}

// "https://github.com/a/b.git" or "git@github.com:a/b" -> { owner, repo }; null for other hosts.
export function parseGithubUrl(url) {
  const m = /github\.com[/:]([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/i.exec(String(url || '').trim());
  return m ? { owner: m[1], repo: m[2] } : null;
}

// What is checked out in the app directory: { sha, branch, repo, remoteUrl }, or null
// when pi-warmer isn't running from a git checkout.
export function gitInfo() {
  const gitDir = path.join(config.root, '.git');
  let head;
  try { head = fs.readFileSync(path.join(gitDir, 'HEAD'), 'utf8').trim(); } catch { return null; }
  let branch = null;
  let sha = null;
  const m = /^ref: refs\/heads\/(.+)$/.exec(head);
  if (m) { branch = m[1]; sha = readRef(gitDir, `refs/heads/${branch}`); } else if (SHA_RE.test(head)) sha = head;
  if (!sha) return null;
  let remoteUrl = null;
  try {
    const cfg = fs.readFileSync(path.join(gitDir, 'config'), 'utf8');
    const sec = /\[remote "origin"\]([^[]*)/.exec(cfg);
    remoteUrl = sec && /^\s*url\s*=\s*(.+)$/m.exec(sec[1])?.[1].trim();
  } catch { /* no config */ }
  return { sha, branch, remoteUrl: remoteUrl || null, repo: remoteUrl ? parseGithubUrl(remoteUrl) : DEFAULT_REPO };
}

// How an update can be applied here:
//   systemd  installed by scripts/install.sh with the updater units; one click in the UI
//   service  installed as a service by an older install.sh; run the install script by hand
//   manual   running from a checkout; git pull and restart by hand
export function updaterMode() {
  if (process.env.PIWARMER_UPDATER === 'systemd') return 'systemd';
  if (process.env.INVOCATION_ID && process.platform === 'linux') return 'service';
  return 'manual';
}

async function github(p) {
  // GitHub serves unauthenticated API responses with "public, s-maxage=60", so its
  // CDN can answer a check made just after a push with the result from before it.
  // A unique query string makes every check reach the API.
  const res = await rawRequest(`https://api.github.com${p}${p.includes('?') ? '&' : '?'}_=${Date.now()}`, {
    headers: { 'User-Agent': 'pi-warmer', Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' },
    timeout: 15000,
  });
  let json = null;
  try { json = JSON.parse(res.body.toString('utf8')); } catch { /* not JSON */ }
  if ((res.status === 403 || res.status === 429) && /rate limit/i.test(json?.message || '')) {
    throw new Error('GitHub is rate-limiting requests from this address. Try again in an hour.');
  }
  return { status: res.status, json };
}

const commitSummary = (c) => ({
  sha: c.sha,
  message: String(c.commit?.message || '').split('\n')[0].slice(0, 200),
  author: c.commit?.author?.name || c.author?.login || null,
  date: c.commit?.author?.date ? Date.parse(c.commit.author.date) : null,
});

let checking = null;

// Ask GitHub how far the running commit is behind its branch. Stores and returns
// { checked_at, current, branch, latest, available, behind, diverged, commits, error }.
export function checkForUpdate() {
  checking ||= (async () => {
    const info = gitInfo();
    const result = { checked_at: Date.now(), current: info?.sha || null, branch: info?.branch || 'main', latest: null, available: false, behind: 0, diverged: false, commits: [], error: null };
    try {
      if (!info) throw new Error('pi-warmer is not running from a git checkout, so its version is unknown.');
      if (!info.repo) throw new Error(`Updates can only be checked for GitHub repositories (origin is ${info.remoteUrl}).`);
      const base = `/repos/${encodeURIComponent(info.repo.owner)}/${encodeURIComponent(info.repo.repo)}`;
      const cmp = await github(`${base}/compare/${info.sha}...${encodeURIComponent(result.branch)}`);
      if (cmp.status === 200) {
        // ahead_by counts commits on GitHub that we don't have.
        result.behind = cmp.json.ahead_by || 0;
        result.diverged = cmp.json.status === 'diverged';
        result.available = result.behind > 0;
        const commits = cmp.json.commits || [];
        result.latest = commits.length ? commits.at(-1).sha : info.sha;
        result.commits = commits.slice(-50).reverse().map(commitSummary);
      } else if (cmp.status === 404) {
        // Our commit isn't on GitHub (local changes) or the branch is gone: compare tips only.
        const tip = await github(`${base}/commits/${encodeURIComponent(result.branch)}`);
        if (tip.status !== 200) throw new Error(tip.status === 404 ? `Branch ${result.branch} was not found on ${info.repo.owner}/${info.repo.repo}.` : `GitHub answered HTTP ${tip.status}.`);
        result.latest = tip.json.sha;
        result.available = tip.json.sha !== info.sha;
        result.diverged = result.available;
        result.commits = result.available ? [commitSummary(tip.json)] : [];
      } else {
        throw new Error(`GitHub answered HTTP ${cmp.status}${cmp.json?.message ? `: ${cmp.json.message}` : ''}.`);
      }
    } catch (e) {
      result.error = e.message;
    }
    setSetting('update_check', result);
    bus.emit('update', { available: result.available });
    return result;
  })().finally(() => { checking = null; });
  return checking;
}

// The stored check, if it was made for the commit that is running now.
export function lastCheck() {
  const c = getSetting('update_check', null);
  const sha = gitInfo()?.sha || null;
  return c && c.current === sha ? c : null;
}

export const updateAvailable = () => !!lastCheck()?.available;

const readJsonFile = (file) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; } };

// The updater's last report: { state: running|ok|failed|rolled-back, from, to, started_at, finished_at, message }.
export const updaterStatus = () => (updaterMode() === 'systemd' ? readJsonFile(STATUS_FILE) : null);

// A request the updater hasn't picked up yet.
export const pendingRequest = () => readJsonFile(REQUEST_FILE);

const RUNNING_STALE_MS = 20 * 60 * 1000;
const isRunning = (st) => st?.state === 'running' && Date.now() - st.started_at < RUNNING_STALE_MS;

// A consistent copy of the live database (WAL included), for the updater to
// restore if it has to roll back. Keeps the newest few.
function backupDatabase(sha) {
  fs.mkdirSync(BACKUP_DIR, { recursive: true, mode: 0o700 });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const file = path.join(BACKUP_DIR, `pi-warmer_${stamp}_${(sha || 'unknown').slice(0, 7)}.db`);
  db.exec(`VACUUM INTO '${file.replace(/'/g, "''")}'`);
  const old = fs.readdirSync(BACKUP_DIR).filter((f) => /^pi-warmer_.*\.db$/.test(f)).sort().reverse().slice(BACKUPS_KEPT);
  for (const f of old) fs.rmSync(path.join(BACKUP_DIR, f), { force: true });
  return file;
}

// Why an update shouldn't start right now, or null. A restart in the middle of a
// sync could leave a replica half-imported.
export function updateBlocker() {
  const syncing = Clusters.list().filter((c) => syncRunning(c.id)).map((c) => c.name);
  return syncing.length ? `Wait for the sync of ${syncing.join(', ')} to finish` : null;
}

// Ask the root updater to update to the latest commit on our branch.
export function requestUpdate({ username, busy = updateBlocker() } = {}) {
  if (updaterMode() !== 'systemd') throw new HttpError(400, 'One-click updates need the systemd updater. Run the install script once to set it up.');
  if (isRunning(updaterStatus())) throw new HttpError(409, 'An update is already running');
  if (busy) throw new HttpError(409, busy);
  const info = gitInfo();
  const c = lastCheck();
  if (fs.existsSync(REQUEST_FILE)) throw new HttpError(409, 'An update has already been requested');
  const backup = backupDatabase(info?.sha);
  const req = { requested_at: Date.now(), by: username || null, from: info?.sha || null, to: c?.latest || null, backup: path.basename(backup) };
  try {
    fs.writeFileSync(REQUEST_FILE, `${JSON.stringify(req)}\n`, { flag: 'wx', mode: 0o600 });
  } catch (e) {
    if (e.code === 'EEXIST') throw new HttpError(409, 'An update has already been requested');
    throw e;
  }
  console.log(`update requested by ${req.by || 'unknown'} (${req.from?.slice(0, 7)} -> ${req.to?.slice(0, 7) || 'latest'})`);
  return req;
}

export function cancelRequest() {
  if (isRunning(updaterStatus())) throw new HttpError(409, 'The update has already started');
  fs.rmSync(REQUEST_FILE, { force: true });
}

export function updateState() {
  const info = gitInfo();
  return {
    version: pkgVersion,
    current: info ? { sha: info.sha, branch: info.branch } : null,
    repo: info?.repo ? `${info.repo.owner}/${info.repo.repo}` : null,
    mode: updaterMode(),
    appDir: config.root,
    autoCheck: getSetting('update_auto_check', true),
    autoInstall: getSetting('update_auto_install', false),
    check: lastCheck(),
    pending: pendingRequest(),
    status: updaterStatus(),
  };
}

// Request the update found by the last check, if automatic installs are on and
// nothing stands in the way. Quietly does nothing otherwise; the next tick retries.
function autoInstall() {
  if (!getSetting('update_auto_install', false) || updaterMode() !== 'systemd') return;
  const c = lastCheck();
  if (!c?.available || !c.latest || c.diverged) return;
  const st = updaterStatus();
  if (isRunning(st) || pendingRequest() || updateBlocker()) return;
  // Don't loop on a version that already failed to start, and after a failed
  // download wait a day before trying again.
  if ((st?.state === 'failed' || st?.state === 'rolled-back') && (st.to === c.latest || Date.now() - (st.finished_at || 0) < CHECK_EVERY_MS)) return;
  try {
    requestUpdate({ username: 'automatic' });
  } catch (e) {
    console.error(`automatic update not requested: ${e.message}`);
  }
}

let timer = null;
async function tick() {
  if (getSetting('update_auto_check', true) || getSetting('update_auto_install', false)) {
    const c = lastCheck();
    if (!c || Date.now() - c.checked_at >= CHECK_EVERY_MS) await checkForUpdate().catch(() => {});
  }
  autoInstall();
}

export function startUpdateChecker() {
  stopUpdateChecker();
  // First look shortly after start-up, then hourly ticks that check once a day.
  timer = setTimeout(function loop() { tick().catch(() => {}); timer = setTimeout(loop, 3600 * 1000); }, 30 * 1000);
}

export function stopUpdateChecker() {
  clearTimeout(timer);
  timer = null;
}
