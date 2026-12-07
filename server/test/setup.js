// Loaded before the tests (node --import). Points the app at a separate database and
// storage folder so test runs never add accounts or files to your real data.
import 'dotenv/config';
import pg from 'pg';

const base = new URL(process.env.DATABASE_URL || 'postgres://signdesk:signdesk@localhost:5433/signdesk');
const testDb = process.env.TEST_DATABASE_NAME || `${base.pathname.slice(1)}_test`;

const admin = new pg.Client({ connectionString: base.toString() });
await admin.connect();
const quoted = `"${testDb.replace(/"/g, '')}"`;
const exists = await admin.query('SELECT pg_encoding_to_char(encoding) AS enc FROM pg_database WHERE datname = $1', [testDb]);
if (exists.rows[0] && exists.rows[0].enc !== 'UTF8') await admin.query(`DROP DATABASE ${quoted}`);
if (!exists.rows[0] || exists.rows[0].enc !== 'UTF8') {
  await admin.query(`CREATE DATABASE ${quoted} ENCODING 'UTF8' TEMPLATE template0 LC_COLLATE 'C' LC_CTYPE 'C'`);
}
await admin.end();

const testUrl = new URL(base);
testUrl.pathname = `/${testDb}`;
process.env.DATABASE_URL = testUrl.toString();
process.env.STORAGE_DIR = 'storage-test';
process.env.SUPER_ADMIN_EMAIL = '';
process.env.AUTH_RATE_LIMIT = '10000'; // the tests register many accounts from one IP
