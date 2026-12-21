import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export const config = {
  root,
  port: Number(process.env.PORT || 8420),
  host: process.env.HOST || '0.0.0.0',
  dataDir: path.resolve(process.env.PIWARMER_DATA || path.join(root, 'data')),
  publicDir: path.join(root, 'public'),
  // Set to 1 when pi-warmer is served over HTTPS (directly or behind a reverse proxy).
  secureCookies: process.env.PIWARMER_SECURE_COOKIES === '1',
  sessionTtlHours: Number(process.env.PIWARMER_SESSION_HOURS || 24 * 7),
};

fs.mkdirSync(config.dataDir, { recursive: true });
