// Roll back one migration that has a matching .down.sql file:
//   npm run db:rollback -- 018_biometric_capture
// Runs the down script and removes the migration from schema_migrations, in one transaction.
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { tx, pool } from '../src/db.js';

const name = (process.argv[2] || '').replace(/\.sql$/, '').replace(/\.down$/, '');
if (!name) { console.error('Usage: npm run db:rollback -- <migration name, e.g. 018_biometric_capture>'); process.exit(1); }
const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'migrations');
let sql;
try { sql = await fs.readFile(path.join(dir, `${name}.down.sql`), 'utf8'); } catch { console.error(`No ${name}.down.sql`); process.exit(1); }
await tx(async (c) => {
  await c.query(sql);
  const r = await c.query('DELETE FROM schema_migrations WHERE name = $1', [`${name}.sql`]);
  console.log(r.rowCount ? `Rolled back ${name}` : `${name} was not applied; ran the down script anyway`);
});
await pool.end();
