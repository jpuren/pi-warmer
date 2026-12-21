// Self-update, step 1: find out whether a newer pi-warmer is on GitHub.
//
// The running version is the commit checked out in the app directory, read
// straight from .git (no git binary needed). Once a day, or on request, we ask
// the GitHub API how far that commit is behind the same branch on the origin
// repository. The result is stored in the settings table so it survives restarts.
import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.js';
import { getSetting, setSetting } from './db.js';
import { rawRequest } from './pihole.js';
import { bus } from './events.js';

const DEFAULT_REPO = { owner: 'jpuren', repo: 'pi-warmer' };
const CHECK_EVERY_MS = 24 * 3600 * 1000;
const SHA_RE = /^[0-9a-f]{40}$/;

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
  const res = await rawRequest(`https://api.github.com${p}`, {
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

export function updateState() {
  const info = gitInfo();
  return {
    version: pkgVersion,
    current: info ? { sha: info.sha, branch: info.branch } : null,
    repo: info?.repo ? `${info.repo.owner}/${info.repo.repo}` : null,
    mode: updaterMode(),
    appDir: config.root,
    autoCheck: getSetting('update_auto_check', true),
    check: lastCheck(),
  };
}

let timer = null;
function tick() {
  if (!getSetting('update_auto_check', true)) return;
  const c = lastCheck();
  if (!c || Date.now() - c.checked_at >= CHECK_EVERY_MS) checkForUpdate().catch(() => {});
}

export function startUpdateChecker() {
  stopUpdateChecker();
  // First look shortly after start-up, then hourly ticks that check once a day.
  timer = setTimeout(function loop() { tick(); timer = setTimeout(loop, 3600 * 1000); }, 30 * 1000);
}

export function stopUpdateChecker() {
  clearTimeout(timer);
  timer = null;
}
