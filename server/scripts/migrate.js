// Apply database migrations and create/promote the Super admin, without starting the server:
//   npm run db:migrate
// Same steps the server runs on start (src/migrations/*.sql in order, then SUPER_ADMIN_EMAIL / SUPER_ADMIN_PASSWORD
// from the environment or .env). Safe to run more than once.
import { migrate, pool } from '../src/db.js';
import { ensureSuperAdmin } from '../src/auth.js';

try {
  await migrate();
  await ensureSuperAdmin();
  console.log('[db] database is up to date');
} catch (e) {
  console.error(`[db] failed: ${e.message}`);
  process.exitCode = 1;
} finally {
  await pool.end();
}
