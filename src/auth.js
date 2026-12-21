import { db } from './db.js';
import { config } from './config.js';
import { HttpError, parseCookies } from './http.js';
import { hashPassword, verifyPassword, randomToken, sha256 } from './crypto.js';

export const COOKIE = 'pw_session';

export const userCount = () => db.prepare('SELECT COUNT(*) AS n FROM users').get().n;

function validateCredentials(username, password) {
  username = String(username || '').trim();
  password = String(password || '');
  if (!/^[\w.@-]{3,64}$/.test(username)) throw new HttpError(400, 'Username must be 3-64 characters (letters, digits, . _ @ -)');
  if (password.length < 8) throw new HttpError(400, 'Password must be at least 8 characters');
  return { username, password };
}

export function createFirstUser(username, password) {
  const v = validateCredentials(username, password);
  if (userCount() > 0) throw new HttpError(409, 'Setup already completed');
  db.prepare('INSERT INTO users(username, pw_hash, created_at) VALUES(?, ?, ?)').run(v.username, hashPassword(v.password), Date.now());
  return createSession(db.prepare('SELECT id FROM users WHERE username = ?').get(v.username).id);
}

// Simple in-memory brute-force protection: 10 failures per IP per 15 minutes.
const failures = new Map();
const WINDOW = 15 * 60 * 1000;

function checkRate(ip) {
  const f = failures.get(ip);
  if (f && f.count >= 10 && Date.now() - f.first < WINDOW) {
    throw new HttpError(429, 'Too many failed logins, try again later');
  }
}

function recordFailure(ip) {
  const f = failures.get(ip);
  if (!f || Date.now() - f.first > WINDOW) failures.set(ip, { count: 1, first: Date.now() });
  else f.count++;
}

export function login(username, password, ip) {
  checkRate(ip);
  const user = db.prepare('SELECT * FROM users WHERE username = ?').get(String(username || '').trim());
  if (!user || !verifyPassword(password, user.pw_hash)) {
    recordFailure(ip);
    throw new HttpError(401, 'Invalid username or password');
  }
  failures.delete(ip);
  return createSession(user.id);
}

function createSession(userId) {
  const token = randomToken();
  const now = Date.now();
  db.prepare('DELETE FROM sessions WHERE expires_at < ?').run(now);
  db.prepare('INSERT INTO sessions(token_hash, user_id, created_at, expires_at) VALUES(?, ?, ?, ?)')
    .run(sha256(token), userId, now, now + config.sessionTtlHours * 3600 * 1000);
  return token;
}

export function getSession(req) {
  const token = parseCookies(req.headers.cookie)[COOKIE];
  if (!token) return null;
  const row = db.prepare(`
    SELECT s.user_id, s.expires_at, u.username FROM sessions s
    JOIN users u ON u.id = s.user_id WHERE s.token_hash = ?`).get(sha256(token));
  if (!row || row.expires_at < Date.now()) return null;
  return { userId: row.user_id, username: row.username, tokenHash: sha256(token) };
}

export function destroySession(session) {
  if (session) db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(session.tokenHash);
}

export function changePassword(session, current, next) {
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(session.userId);
  if (!user || !verifyPassword(current, user.pw_hash)) throw new HttpError(400, 'Current password is incorrect');
  const v = validateCredentials(user.username, next);
  db.prepare('UPDATE users SET pw_hash = ? WHERE id = ?').run(hashPassword(v.password), user.id);
  // Sign out every other session for this user
  db.prepare('DELETE FROM sessions WHERE user_id = ? AND token_hash != ?').run(user.id, session.tokenHash);
}

export function sessionCookie(token) {
  const parts = [`${COOKIE}=${token}`, 'Path=/', 'HttpOnly', 'SameSite=Strict', `Max-Age=${config.sessionTtlHours * 3600}`];
  if (config.secureCookies) parts.push('Secure');
  return parts.join('; ');
}

export const clearCookie = () => `${COOKIE}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0`;
