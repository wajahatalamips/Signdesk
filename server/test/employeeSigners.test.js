// Employees picked as signers: in the document editor and when using a template. They sign only in the
// SignDesk Signer app (CNIC + a staff member's access code); their signing link doesn't work on its own.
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

async function call(path, { method = 'GET', body, headers = {}, cookie } = {}) {
  const h = { 'x-requested-with': 'fetch', ...headers };
  if (cookie) h.cookie = cookie;
  let payload = body;
  if (body && !(body instanceof FormData)) { h['content-type'] = 'application/json'; payload = JSON.stringify(body); }
  const res = await fetch(base + path, { method, headers: h, body: payload });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null, cookie: res.headers.get('set-cookie')?.split(';')[0] };
}

async function account(name, roleKey) {
  const email = `${name.toLowerCase()}+${Date.now()}${Math.random().toString(36).slice(2, 6)}@example.com`;
  const r = await call('/api/auth/register', { method: 'POST', body: { name, email, password: 'password123' } });
  await pool.query('UPDATE users SET role_id = (SELECT id FROM roles WHERE key = $2) WHERE id = $1', [r.body.user.id, roleKey]);
  return { id: r.body.user.id, cookie: r.cookie };
}

async function pdf(pages = 1) {
  const d = await PDFDocument.create();
  for (let i = 0; i < pages; i++) d.addPage([595, 842]);
  return Buffer.from(await d.save());
}

async function upload(cookie, { employeeId } = {}) {
  const fd = new FormData();
  fd.append('file', new Blob([await pdf()], { type: 'application/pdf' }), 'Policy.pdf');
  if (employeeId) fd.append('employeeId', employeeId);
  const r = await call('/api/documents', { method: 'POST', body: fd, cookie });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return r.body.document.id;
}

const field = (recipientKey, type, y = 0.1) => ({ recipientKey, type, page: 0, x: 0.1, y, width: 0.3, height: 0.05, required: true });
const tokenOf = async (recipientId) => (await pool.query('SELECT token FROM recipients WHERE id = $1', [recipientId])).rows[0].token;

test('employees as signers: picked in the editor and templates, sign only in the Signer app', async () => {
  const stamp = Date.now();
  const admin = await account('Esadmin', 'SUPER_ADMIN');
  const manager = await account('Esmanager', 'MANAGER');        // can unlock the Signer app
  const sender = await account('Essender', 'SENDER');           // prepares documents, no Employees page
  const viewer = await account('Esviewer', 'VIEWER');

  // Two employees (no email needed) and one inactive.
  const cnicA = String(stamp).slice(-13).padStart(13, '5');
  const cnicB = String(stamp + 7).slice(-13).padStart(13, '6');
  const cnicC = String(stamp + 13).slice(-13).padStart(13, '7');
  const mk = async (code, fullName, cnic) => {
    const r = await call('/api/employees', { method: 'POST', cookie: admin.cookie, body: { employeeCode: code, fullName, cnic } });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    return r.body.employee;
  };
  const empA = await mk(`ES-A-${stamp}`, 'Sana Iqbal', cnicA);
  const empB = await mk(`ES-B-${stamp}`, 'Usman Tariq', cnicB);
  const empC = await mk(`ES-C-${stamp}`, 'Former Worker', cnicC);
  await pool.query(`UPDATE employees SET status = 'inactive' WHERE id = $1`, [empC.id]);

  // Lookup: senders can search by name, code or CNIC; only name, code and CNIC's last 4 digits come back.
  let r = await call(`/api/employee-lookup?q=${encodeURIComponent(`ES-A-${stamp}`)}`, { cookie: sender.cookie });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(r.body.employees, [{ id: empA.id, fullName: 'Sana Iqbal', employeeCode: `ES-A-${stamp}`, cnicLast4: cnicA.slice(-4) }]);
  r = await call(`/api/employee-lookup?q=${cnicB.slice(0, 5)}-${cnicB.slice(5, 9)}`, { cookie: sender.cookie });
  assert.ok(r.body.employees.some((e) => e.id === empB.id), 'CNIC prefix finds the employee');
  r = await call(`/api/employee-lookup?q=${encodeURIComponent(`ES-C-${stamp}`)}`, { cookie: sender.cookie });
  assert.equal(r.body.employees.length, 0, 'inactive employees are not offered');
  assert.equal((await call('/api/employee-lookup?q=Sana', { cookie: viewer.cookie })).status, 403);
  assert.equal((await call('/api/employee-lookup?q=Sana')).status, 401);

  // Editor: pick employee A. Name comes from the employee record; email and access code are dropped.
  const docId = await upload(sender.cookie);
  const setup = (recipients, fields) => call(`/api/documents/${docId}/setup`, { method: 'PUT', cookie: sender.cookie, body: { title: 'Code of conduct', signingOrder: false, recipients, fields } });
  r = await setup([{ key: 'a', name: 'typed name', email: 'someone@example.com', accessCode: '9999', employeeId: empA.id }],
    [field('a', 'NAME'), field('a', 'EMPLOYEE_CODE', 0.3)]);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  let rec = r.body.recipients[0];
  assert.equal(rec.name, 'Sana Iqbal');
  assert.equal(rec.email, null);
  assert.equal(rec.hasAccessCode, false);
  assert.equal(rec.contactId, null);
  assert.deepEqual(rec.employee, { id: empA.id, code: `ES-A-${stamp}`, name: 'Sana Iqbal' });
  assert.equal(rec.signerAppOnly, true);

  // An inactive employee can't be picked; an unknown one neither.
  assert.equal((await setup([{ key: 'c', name: 'x', employeeId: empC.id }], [field('c', 'NAME')])).status, 400);
  assert.equal((await setup([{ key: 'c', name: 'x', employeeId: '00000000-0000-4000-8000-000000000000' }], [field('c', 'NAME')])).status, 400);

  // Saving again without employeeId (an older page) keeps the link; the field values are still there.
  r = await setup([{ key: rec.id, name: 'Sana Iqbal' }], [field(rec.id, 'NAME'), field(rec.id, 'EMPLOYEE_CODE', 0.3)]);
  assert.equal(r.body.recipients[0].employee?.id, empA.id);
  assert.equal(r.body.recipients[0].signerAppOnly, true);
  // An explicit null unlinks: an ordinary signer again.
  r = await setup([{ key: rec.id, name: 'Walk-in', email: 'walkin@example.com', employeeId: null }], [field(rec.id, 'NAME')]);
  assert.equal(r.body.recipients[0].employee, null);
  assert.equal(r.body.recipients[0].signerAppOnly, false);
  assert.equal(r.body.recipients[0].email, 'walkin@example.com');
  r = await setup([{ key: rec.id, name: 'x', employeeId: empA.id }], [field(rec.id, 'NAME'), field(rec.id, 'EMPLOYEE_CODE', 0.3)]);
  rec = r.body.recipients[0];
  assert.equal(rec.signerAppOnly, true);

  // Send: no link to share for this signer.
  r = await call(`/api/documents/${docId}/send`, { method: 'POST', cookie: sender.cookie, body: {} });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  r = await call(`/api/documents/${docId}`, { cookie: sender.cookie });
  assert.equal(r.body.recipients[0].link, null);
  assert.equal(r.body.recipients[0].signerAppOnly, true);

  // The link on its own (or with a different employee's app session) doesn't open the document.
  const token = await tokenOf(rec.id);
  r = await call(`/api/sign/${token}`);
  assert.equal(r.status, 403);
  assert.equal(r.body.details?.signerAppOnly, true, JSON.stringify(r.body));
  assert.equal((await call(`/api/sign/${token}/file`)).status, 403);
  assert.equal((await call(`/api/sign/${token}/decline`, { method: 'POST', body: { reason: 'no' } })).status, 403);

  const mcode = `E${String(stamp).slice(-7)}`;
  assert.equal((await call(`/api/admin/users/${manager.id}/access-code`, { method: 'PUT', cookie: admin.cookie, body: { accessCode: mcode } })).status, 200);
  const login = async (cnic) => {
    const x = await call('/api/signer-app/login', { method: 'POST', body: { cnic, accessCode: mcode } });
    assert.equal(x.status, 200, JSON.stringify(x.body));
    return x.body.token;
  };
  const tokenB = await login(cnicB);
  assert.equal((await call(`/api/sign/${token}`, { headers: { 'x-signer-app': tokenB } })).status, 403, "another employee's session");

  // In the Signer app, unlocked for employee A: listed, opens, employee fields filled, signs.
  const tokenA = await login(cnicA);
  r = await call('/api/signer-app/documents', { headers: { authorization: `Bearer ${tokenA}` } });
  const listed = r.body.pending.find((d) => d.title === 'Code of conduct');
  assert.ok(listed, JSON.stringify(r.body));
  assert.equal(listed.signPath, `/s/${token}`);
  const appHeaders = { 'x-signer-app': tokenA };
  r = await call(`/api/sign/${token}`, { headers: appHeaders });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.employeeValues.EMPLOYEE_CODE, `ES-A-${stamp}`);
  const nameField = r.body.fields.find((f) => f.type === 'NAME');
  const codeField = r.body.fields.find((f) => f.type === 'EMPLOYEE_CODE');
  r = await call(`/api/sign/${token}/submit`, { method: 'POST', headers: appHeaders, body: {
    consent: true, saveDetails: 'none',
    values: { [nameField.id]: { text: 'Sana Iqbal' }, [codeField.id]: { text: `ES-A-${stamp}` } },
  } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  r = await call(`/api/documents/${docId}`, { cookie: sender.cookie });
  assert.equal(r.body.document.status, 'COMPLETED');
  const audit = await call(`/api/documents/${docId}/audit`, { cookie: sender.cookie });
  const signed = audit.body.events.find((e) => e.action === 'Document signed');
  assert.equal(signed?.details?.signerApp?.employee?.code, `ES-A-${stamp}`, JSON.stringify(signed));

  // The Employees page lists it for employee A.
  r = await call('/api/employees', { cookie: admin.cookie });
  const listedA = r.body.employees.find((e) => e.id === empA.id);
  assert.ok(listedA.documents.some((d) => d.id === docId), JSON.stringify(listedA.documents));

  // Agreements uploaded from the Employees page keep their link (unchanged behaviour), even after editing.
  const agreementId = await upload(admin.cookie, { employeeId: empB.id });
  r = await call(`/api/documents/${agreementId}`, { cookie: admin.cookie });
  const ar = r.body.recipients[0];
  assert.equal(ar.signerAppOnly, false);
  r = await call(`/api/documents/${agreementId}/setup`, { method: 'PUT', cookie: admin.cookie, body: {
    title: 'Agreement', signingOrder: false, recipients: [{ key: ar.id, name: ar.name, employeeId: empB.id }], fields: [field(ar.id, 'NAME')],
  } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.recipients[0].signerAppOnly, false);
  assert.equal(r.body.recipients[0].employee.id, empB.id);
  await call(`/api/documents/${agreementId}/send`, { method: 'POST', cookie: admin.cookie, body: {} });
  r = await call(`/api/documents/${agreementId}`, { cookie: admin.cookie });
  assert.ok(r.body.recipients[0].link, 'agreement keeps its signing link');
  assert.equal((await call(`/api/sign/${await tokenOf(ar.id)}`)).status, 200);

  // Templates: a role filled with an employee signs only in the app; another role keeps a link.
  const fd = new FormData();
  fd.append('file', new Blob([await pdf()], { type: 'application/pdf' }), 'Handover.pdf');
  r = await call('/api/templates', { method: 'POST', body: fd, cookie: sender.cookie });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const tid = r.body.template.id;
  const role1 = r.body.roles[0].id;
  r = await call(`/api/templates/${tid}/setup`, { method: 'PUT', cookie: sender.cookie, body: {
    title: 'Handover', signingOrder: false, shared: false,
    roles: [{ key: role1, name: 'Employee', color: '#2563eb' }, { key: 'w', name: 'Witness', color: '#16a34a' }],
    fields: [{ roleKey: role1, type: 'NAME', page: 0, x: 0.1, y: 0.1, width: 0.3, height: 0.05 }, { roleKey: 'w', type: 'NAME', page: 0, x: 0.1, y: 0.3, width: 0.3, height: 0.05 }],
  } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const [roleEmp, roleWit] = r.body.roles;
  assert.equal((await call(`/api/templates/${tid}/use`, { method: 'POST', cookie: sender.cookie, body: { signers: [
    { roleId: roleEmp.id, name: 'x', employeeId: empC.id }, { roleId: roleWit.id, name: 'Wahid' },
  ] } })).status, 400, 'inactive employee refused');
  r = await call(`/api/templates/${tid}/use`, { method: 'POST', cookie: sender.cookie, body: { signers: [
    { roleId: roleEmp.id, name: 'typed', email: 'x@example.com', accessCode: '1234', employeeId: empB.id },
    { roleId: roleWit.id, name: 'Wahid Witness' },
  ] } });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const [sEmp, sWit] = r.body.document.signers;
  assert.equal(sEmp.name, 'Usman Tariq');
  assert.equal(sEmp.email, null);
  assert.equal(sEmp.signerAppOnly, true);
  assert.equal(sEmp.link, null);
  assert.ok(sWit.link);
  const recs = (await pool.query('SELECT name, employee_id, signer_app_only, access_code_hash, token FROM recipients WHERE document_id = $1 ORDER BY sort_order', [r.body.document.id])).rows;
  assert.equal(recs[0].employee_id, empB.id);
  assert.equal(recs[0].access_code_hash, null);
  assert.equal((await call(`/api/sign/${recs[0].token}`)).status, 403);
  assert.equal((await call(`/api/sign/${recs[0].token}`, { headers: { 'x-signer-app': tokenB } })).status, 200);
  assert.equal((await call(`/api/sign/${recs[1].token}`)).status, 200, 'witness link works as before');
});
