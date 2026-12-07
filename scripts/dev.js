// Runs the local database, API server and React dev server together. Ctrl+C stops all three.
// Set USE_EXTERNAL_DB=1 to skip the bundled PostgreSQL (when DATABASE_URL points at your own).
import { spawn } from 'node:child_process';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const children = [];

function run(name, cwd, args, color) {
  const child = spawn(process.platform === 'win32' ? 'npm.cmd' : 'npm', args, { cwd, shell: process.platform === 'win32' });
  const tag = `\x1b[${color}m[${name}]\x1b[0m `;
  const pipe = (stream, out) => stream.on('data', (d) => out.write(d.toString().replace(/^(?=.)/gm, tag)));
  pipe(child.stdout, process.stdout);
  pipe(child.stderr, process.stderr);
  child.on('exit', (code) => {
    console.log(`${tag}exited with code ${code}`);
    shutdown();
  });
  children.push(child);
}

const waitForPort = (port) => new Promise((resolve) => {
  const tryOnce = () => {
    const s = net.connect(port, '127.0.0.1', () => { s.end(); resolve(); });
    s.on('error', () => setTimeout(tryOnce, 500));
  };
  tryOnce();
});

let stopping = false;
function shutdown() {
  if (stopping) return;
  stopping = true;
  for (const c of children) c.kill('SIGINT');
  setTimeout(() => process.exit(0), 2000);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

if (!process.env.USE_EXTERNAL_DB) {
  run('db', path.join(root, 'server'), ['run', 'db:dev'], '35');
  await waitForPort(Number(process.env.DEV_DB_PORT || 5433));
}
run('api', path.join(root, 'server'), ['run', 'dev'], '36');
run('web', path.join(root, 'client'), ['run', 'dev'], '32');
