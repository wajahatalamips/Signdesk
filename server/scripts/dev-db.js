// Starts a local PostgreSQL for development (no install needed).
// Data lives in server/.pgdata. Stop with Ctrl+C.
// In production, point DATABASE_URL at a real PostgreSQL server instead.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import EmbeddedPostgres from 'embedded-postgres';

const dir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '.pgdata');
const port = Number(process.env.DEV_DB_PORT || 5433);
const pg = new EmbeddedPostgres({
  databaseDir: dir,
  user: 'signdesk',
  password: 'signdesk',
  port,
  persistent: true,
  // UTF8 so names in any language can be stored (Windows would otherwise default to WIN1252).
  initdbFlags: ['--encoding=UTF8', '--locale=C'],
});

const fresh = !fs.existsSync(path.join(dir, 'PG_VERSION'));
if (fresh) await pg.initialise();
await pg.start();
if (fresh) await pg.createDatabase('signdesk');
console.log(`[dev-db] PostgreSQL ready: postgres://signdesk:signdesk@localhost:${port}/signdesk`);

const stop = async () => {
  await pg.stop();
  process.exit(0);
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
setInterval(() => {}, 1 << 30);
