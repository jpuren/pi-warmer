import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import { config } from './config.js';

export const db = new DatabaseSync(path.join(config.dataDir, 'pi-warmer.db'));

db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA foreign_keys = ON;
  PRAGMA busy_timeout = 5000;

  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY,
    username TEXT UNIQUE NOT NULL COLLATE NOCASE,
    pw_hash TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS sessions (
    token_hash TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS clusters (
    id INTEGER PRIMARY KEY,
    name TEXT UNIQUE NOT NULL COLLATE NOCASE,
    color TEXT NOT NULL DEFAULT '#00f0ff',
    sync_mode TEXT NOT NULL DEFAULT 'manual',
    sync_interval INTEGER NOT NULL DEFAULT 15,
    scope TEXT NOT NULL DEFAULT '{}',
    last_sync_at INTEGER,
    last_sync_status TEXT,
    created_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS instances (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    url TEXT NOT NULL,
    password_enc TEXT,
    verify_tls INTEGER NOT NULL DEFAULT 0,
    enabled INTEGER NOT NULL DEFAULT 1,
    cluster_id INTEGER REFERENCES clusters(id) ON DELETE SET NULL,
    role TEXT NOT NULL DEFAULT 'slave',
    created_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS sync_log (
    id INTEGER PRIMARY KEY,
    cluster_id INTEGER,
    cluster_name TEXT,
    trigger TEXT NOT NULL,
    status TEXT NOT NULL,
    started_at INTEGER NOT NULL,
    finished_at INTEGER,
    detail TEXT NOT NULL DEFAULT '{}'
  );
  CREATE INDEX IF NOT EXISTS sync_log_started ON sync_log(started_at DESC);

  CREATE TABLE IF NOT EXISTS sites (
    id INTEGER PRIMARY KEY,
    name TEXT UNIQUE NOT NULL COLLATE NOCASE,
    kind TEXT NOT NULL DEFAULT 'lan',
    color TEXT NOT NULL DEFAULT '#00f0ff',
    subnets TEXT NOT NULL DEFAULT '[]',
    cluster_id INTEGER REFERENCES clusters(id) ON DELETE SET NULL,
    created_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
`);

// Lightweight migrations for databases created by earlier versions.
const hasColumn = (table, col) => db.prepare(`PRAGMA table_info(${table})`).all().some((c) => c.name === col);
if (!hasColumn('sites', 'cluster_id')) {
  db.exec('ALTER TABLE sites ADD COLUMN cluster_id INTEGER REFERENCES clusters(id) ON DELETE SET NULL');
}
// Scheduled backups of each cluster's master
for (const [col, def] of [
  ['backup_schedule', "TEXT NOT NULL DEFAULT 'off'"],
  ['backup_hour', 'INTEGER NOT NULL DEFAULT 3'],
  ['backup_keep', 'INTEGER NOT NULL DEFAULT 8'],
  ['last_backup_at', 'INTEGER'],
  // One-way pairing: this cluster's master is copied from `pair_source_id`'s master, with `pair_scope`.
  ['pair_source_id', 'INTEGER REFERENCES clusters(id) ON DELETE SET NULL'],
  ['pair_scope', "TEXT NOT NULL DEFAULT '{}'"],
]) {
  if (!hasColumn('clusters', col)) db.exec(`ALTER TABLE clusters ADD COLUMN ${col} ${def}`);
}

// Backup catalogue (the Teleporter ZIPs themselves live under data/backups/).
db.exec(`
  CREATE TABLE IF NOT EXISTS backups (
    id INTEGER PRIMARY KEY,
    instance_id INTEGER NOT NULL,
    instance_name TEXT NOT NULL,
    cluster_id INTEGER,
    kind TEXT NOT NULL,
    file TEXT NOT NULL,
    size INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    note TEXT,
    pinned INTEGER NOT NULL DEFAULT 0,
    summary TEXT
  );
  CREATE INDEX IF NOT EXISTS backups_instance ON backups(instance_id, created_at DESC);
`);

// DNS probes (pi-warmer asks each Pi-hole to resolve a name over plain DNS) and alerting.
for (const [col, def] of [
  ['dns_host', 'TEXT'],
  ['dns_port', 'INTEGER NOT NULL DEFAULT 53'],
]) {
  if (!hasColumn('instances', col)) db.exec(`ALTER TABLE instances ADD COLUMN ${col} ${def}`);
}

db.exec(`
  CREATE TABLE IF NOT EXISTS alert_channels (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    type TEXT NOT NULL,
    config_enc TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1,
    created_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS alerts (
    id INTEGER PRIMARY KEY,
    key TEXT NOT NULL,
    kind TEXT NOT NULL,
    severity TEXT NOT NULL,
    title TEXT NOT NULL,
    detail TEXT,
    instance_id INTEGER,
    cluster_id INTEGER,
    opened_at INTEGER NOT NULL,
    resolved_at INTEGER
  );
  CREATE INDEX IF NOT EXISTS alerts_key ON alerts(key, resolved_at);
  CREATE INDEX IF NOT EXISTS alerts_opened ON alerts(opened_at DESC);
`);

export function getSetting(key, fallback) {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
  if (!row) return fallback;
  try { return JSON.parse(row.value); } catch { return fallback; }
}

export function setSetting(key, value) {
  db.prepare('INSERT INTO settings(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .run(key, JSON.stringify(value));
}

export function transaction(fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}
