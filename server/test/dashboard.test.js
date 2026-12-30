// The HR dashboard's figures.
//   - Counted through the same visibility rules as the lists they summarise: another user's
//     documents are not in your totals and not in your activity feed.
//   - Department completion follows the employee each agreement was assigned to.
//   - A role that can't see the employee register gets no employee figures at all, not zero.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { PDFDocument } from 'pdf-lib';
import { createApp } from '../src/index.js';
import { migrate, pool } from '../src/db.js';
import { ensureStorage } from '../src/services/storage.js';

let server;
let base;

before(async () => {
  await ensureStorage();
  await migrate();
  server = createApp().listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => { server?.close(); await pool.end(); });

async function call(path, { method = 'GET', body, cookie } = {}) {
  const h = { 'x-requested-with': 'fetch' };
  if (cookie) h.cookie = cookie;
  let payload = body;
  if (body && !(body instanceof FormData)) { h['content-type'] = 'application/json'; payload = JSON.stringify(body); }
  const res = await fetch(base + path, { method, headers: h, body: payload });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null, cookie: res.headers.get('set-cookie')?.split(';')[0] };
}

async function user(name, { admin = false } = {}) {
  const email = `${name}+${Date.now()}${Math.random().toString(36).slice(2, 6)}@example.com`;
  const r = await call('/api/auth/register', { method: 'POST', body: { name, email, password: 'password123' } });
  if (admin) await pool.query(`UPDATE users SET role_id = (SELECT id FROM roles WHERE key = 'SUPER_ADMIN') WHERE id = $1`, [r.body.user.id]);
  return r.cookie;
}

async function upload(cookie) {
  const d = await PDFDocument.create();
  d.addPage([595, 842]);
  const fd = new FormData();
  fd.append('file', new Blob([Buffer.from(await d.save())], { type: 'application/pdf' }), 'Policy.pdf');
  const r = await call('/api/documents', { method: 'POST', body: fd, cookie });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return r.body.document.id;
}

test('the dashboard counts what you can see, and says nothing about what you cannot', async () => {
  const stamp = Date.now();
  const cookie = await user('Dash', { admin: true });
  const emp = await call('/api/employees', { method: 'POST', cookie, body: {
    employeeCode: `DSH-${stamp}`, fullName: 'Noor Fatima', cnic: String(stamp).slice(-13).padStart(13, '7'),
    email: `noor+${stamp}@example.com`, departmentName: `Logistics ${stamp}`, designationName: 'Coordinator',
  } });
  assert.equal(emp.status, 201, JSON.stringify(emp.body));

  const before = (await call('/api/dashboard', { cookie })).body;
  assert.ok(before.employees && before.employees.total >= 1, 'an admin sees the employee register');

  const id = await upload(cookie);
  let r = await call(`/api/documents/${id}/setup`, { method: 'PUT', cookie, body: {
    title: 'Logistics Handbook', signingOrder: false,
    recipients: [{ key: 's', name: 'Noor Fatima', employeeId: emp.body.employee.id }],
    fields: [{ page: 0, x: 0.1, y: 0.1, width: 0.4, height: 0.05, recipientKey: 's', type: 'SIGNATURE' }],
  } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const sent = await call(`/api/documents/${id}/send`, { method: 'POST', cookie });
  assert.equal(sent.status, 200, JSON.stringify(sent.body));

  let dash = (await call('/api/dashboard', { cookie })).body;
  assert.equal(dash.documents.pending, before.documents.pending + 1, 'it is now waiting to be signed');
  const dept = dash.departments.find((x) => x.name === `Logistics ${stamp}`);
  assert.ok(dept, "the assigned employee's department appears");
  assert.deepEqual([dept.signed, dept.total], [0, 1], 'nothing signed in it yet');

  const row = dash.recent.find((x) => x.id === id);
  assert.ok(row, 'and the assignment is at the top of the activity feed');
  assert.equal(row.signer, 'Noor Fatima');
  assert.equal(row.signed, false);
  assert.equal(row.via, 'app', 'an employee signer signs in the Signer app, not through a link');

  // The signing ceremony itself has four suites of its own; what is under test here is the
  // arithmetic, so the finished state is arranged directly.
  await pool.query(`UPDATE recipients SET status = 'SIGNED', signed_at = now() WHERE document_id = $1`, [id]);
  await pool.query(`UPDATE documents SET status = 'COMPLETED', completed_at = now() WHERE id = $1`, [id]);

  dash = (await call('/api/dashboard', { cookie })).body;
  const after2 = dash.departments.find((x) => x.name === `Logistics ${stamp}`);
  assert.deepEqual([after2.signed, after2.total], [1, 1], 'the department is complete');
  assert.equal(dash.documents.pending, before.documents.pending, 'and it is no longer pending');
  assert.ok(dash.documents.percentSigned >= 0 && dash.documents.percentSigned <= 100);

  // Someone else's dashboard knows nothing about it.
  const other = await user('Other');
  const theirs = (await call('/api/dashboard', { cookie: other })).body;
  assert.equal(theirs.recent.find((x) => x.id === id), undefined, "another user's document is not in the feed");
  assert.equal(theirs.departments.find((x) => x.name === `Logistics ${stamp}`), undefined);
  assert.equal(theirs.employees, null, 'a role without the employee register gets nothing, not zero');
});
