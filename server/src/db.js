import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { config } from './config.js';

// A `date` column is a calendar day, not an instant. node-postgres would hand us a Date at
// *local* midnight, and converting that to UTC moves it a day east of Greenwich — a joining
// date of 2024-03-01 reads back as 2024-02-29, and gets stamped that way onto signed PDFs.
// Keep the day as the database wrote it.
pg.types.setTypeParser(1082, (v) => v);

export const pool = new pg.Pool({ connectionString: config.databaseUrl, max: 10 });

export const query = (text, params) => pool.query(text, params);

/** Run fn inside a transaction; fn receives a client with .query */
export async function tx(fn) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

const migrationsDir = path.join(path.dirname(fileURLToPath(import.meta.url)), 'migrations');

/** Apply any .sql files in src/migrations that have not been applied yet, in name order. */
export async function migrate() {
  // Names, titles and audit details can be in any language (e.g. Urdu, Arabic). A database
  // created with a legacy encoding such as WIN1252 would reject them, so refuse to start.
  const enc = (await query('SHOW server_encoding')).rows[0].server_encoding;
  if (enc !== 'UTF8') {
    throw new Error(`The database uses ${enc} encoding; SignDesk needs UTF8. ` +
      "Create it with: CREATE DATABASE <name> ENCODING 'UTF8' TEMPLATE template0 LC_COLLATE 'C' LC_CTYPE 'C'");
  }
  await query(`CREATE TABLE IF NOT EXISTS schema_migrations (
    name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())`);
  const done = new Set((await query('SELECT name FROM schema_migrations')).rows.map((r) => r.name));
  const files = (await fs.readdir(migrationsDir)).filter((f) => f.endsWith('.sql') && !f.endsWith('.down.sql')).sort(); // *.down.sql = rollbacks
  for (const file of files) {
    if (done.has(file)) continue;
    const sql = await fs.readFile(path.join(migrationsDir, file), 'utf8');
    await tx(async (c) => {
      await c.query(sql);
      await c.query('INSERT INTO schema_migrations(name) VALUES ($1)', [file]);
    });
    console.log(`[db] applied migration ${file}`);
  }
  const { syncSystemRoles } = await import('./services/permissions.js');
  await syncSystemRoles();
}
