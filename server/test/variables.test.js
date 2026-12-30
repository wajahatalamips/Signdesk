// {{variables}} inside a prefilled value, and template versioning.
//   - A variable name the server doesn't know is rejected when the sender saves, not when a signer signs.
//   - Known variables are filled in from the signer's employee record at the moment of signing.
//   - Only the sender can write them: braces typed by a signer are stamped literally.
//   - A template's version moves when its roles or fields change, and each request records the
//     version it was made from.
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

async function admin(name) {
  const email = `${name}+${Date.now()}${Math.random().toString(36).slice(2, 6)}@example.com`;
  const r = await call('/api/auth/register', { method: 'POST', body: { name, email, password: 'password123' } });
  await pool.query(`UPDATE users SET role_id = (SELECT id FROM roles WHERE key = 'SUPER_ADMIN') WHERE id = $1`, [r.body.user.id]);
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

const box = (y) => ({ page: 0, x: 0.1, y, width: 0.4, height: 0.04 });

test('variables in a prefilled value are filled in from the employee record when the document is signed', async () => {
  const stamp = Date.now();
  const cookie = await admin('Vars');
  const empEmail = `zahra+${stamp}@example.com`;
  const emp = await call('/api/employees', { method: 'POST', cookie, body: {
    employeeCode: `VAR-${stamp}`, fullName: 'Zahra Noor', cnic: String(stamp).slice(-13).padStart(13, '4'),
    email: empEmail, departmentName: 'Engineering', designationName: 'Systems Architect', joiningDate: '2021-03-01',
  } });
  assert.equal(emp.status, 201, JSON.stringify(emp.body));

  const id = await upload(cookie);
  const save = (fields) => call(`/api/documents/${id}/setup`, { method: 'PUT', cookie, body: {
    title: 'Confirmation', signingOrder: false,
    recipients: [{ key: 's', name: 'Zahra Noor', email: empEmail }], fields,
  } });

  // A name the server can't fill is refused here, where the sender can still fix it.
  let r = await save([{ ...box(0.1), recipientKey: 's', type: 'TEXT', defaultValue: 'Hello {{manager_name}}' }]);
  assert.equal(r.status, 400);
  assert.match(r.body.error, /\{\{manager_name\}\}/, 'the message names the bad variable');
  assert.match(r.body.error, /\{\{employee_name\}\}/, 'and lists the ones that do work');

  // Braces around a bare number are ordinary prose, not a variable.
  assert.equal((await save([{ ...box(0.1), recipientKey: 's', type: 'TEXT', defaultValue: 'See clause {{3}}' }])).status, 200);

  r = await save([
    { ...box(0.1), recipientKey: 's', type: 'TEXT', label: 'Statement', required: false,
      defaultValue: 'I, {{employee_name}} ({{employee_code}}), {{designation}} in {{department}}, confirm this on {{date}}.',
      locked: true },
    { ...box(0.2), recipientKey: 's', type: 'TEXT', label: 'Gap', required: false,
      defaultValue: '{{employee_name}}, {{father_name}}, {{department}}' },   // father_name is empty: the hole closes
    { ...box(0.3), recipientKey: 's', type: 'TEXT', label: 'Typed', required: false },
    { ...box(0.4), recipientKey: 's', type: 'SIGNATURE' },
  ]);
  assert.equal(r.status, 200, JSON.stringify(r.body));

  const token = (await call(`/api/documents/${id}/send`, { method: 'POST', cookie })).body.recipients[0].link.split('/s/')[1];
  r = await call(`/api/sign/${token}`);
  const byY = (fs) => fs.slice().sort((a, b) => a.y - b.y);
  let fs = byY(r.body.fields);
  // The signer is shown the finished sentence, never the braces.
  assert.match(fs[0].defaultValue, /^I, Zahra Noor \(VAR-\d+\), Systems Architect in Engineering, confirm this on \d{4}-\d{2}-\d{2}\.$/);
  assert.equal(fs[1].defaultValue, 'Zahra Noor, Engineering', 'the empty father name takes its comma with it');

  const today = new Date().toISOString().slice(0, 10);
  r = await call(`/api/sign/${token}/submit`, { method: 'POST', body: { consent: true, values: {
    [fs[0].id]: { text: 'I confirm nothing' },                 // locked: ignored
    [fs[1].id]: { text: fs[1].defaultValue },                  // left as shown
    [fs[2].id]: { text: 'Paid {{employee_name}} in full' },    // a signer's own braces stay literal
    [fs[3].id]: { image: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==' },
  } } });
  assert.equal(r.status, 200, JSON.stringify(r.body));

  fs = byY((await call(`/api/documents/${id}`, { cookie })).body.fields);
  assert.equal(fs[0].value, `I, Zahra Noor (VAR-${stamp}), Systems Architect in Engineering, confirm this on ${today}.`);
  assert.equal(fs[1].value, 'Zahra Noor, Engineering');
  assert.equal(fs[2].value, 'Paid {{employee_name}} in full', "a signer's braces are not a variable");
});

test('salary and work mode reach the page, and a second name for a variable resolves the same way', async () => {
  const stamp = Date.now();
  const cookie = await admin('Salary');
  const empEmail = `imran+${stamp}@example.com`;
  const emp = await call('/api/employees', { method: 'POST', cookie, body: {
    employeeCode: `SAL-${stamp}`, fullName: 'Imran Qadir', cnic: String(stamp).slice(-13).padStart(13, '6'),
    email: empEmail, departmentName: 'Finance', designationName: 'Treasury Analyst',
    monthlySalary: '185,000', workMode: 'Hybrid',
  } });
  assert.equal(emp.status, 201, JSON.stringify(emp.body));
  assert.equal(emp.body.employee.monthlySalary, 185000, 'the commas people type are accepted');
  assert.equal(emp.body.employee.workMode, 'Hybrid');

  const id = await upload(cookie);
  let r = await call(`/api/documents/${id}/setup`, { method: 'PUT', cookie, body: {
    title: 'Offer', signingOrder: false,
    recipients: [{ key: 's', name: 'Imran Qadir', email: empEmail }],
    fields: [
      { ...box(0.1), recipientKey: 's', type: 'TEXT', required: false, locked: true,
        defaultValue: 'Monthly salary: PKR {{salary_pkr}}, working {{work_mode}}.' },
      // job_title and cnic_number are second names for designation and cnic.
      { ...box(0.2), recipientKey: 's', type: 'TEXT', required: false, locked: true,
        defaultValue: '{{job_title}} | {{designation}} | {{cnic_number}} | {{cnic}}' },
      { ...box(0.3), recipientKey: 's', type: 'SIGNATURE' },
    ],
  } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const fs = r.body.fields.slice().sort((a, b) => a.y - b.y);
  const token = (await call(`/api/documents/${id}/send`, { method: 'POST', cookie })).body.recipients[0].link.split('/s/')[1];
  r = await call(`/api/sign/${token}/submit`, { method: 'POST', body: { consent: true, values: {
    [fs[2].id]: { image: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==' },
  } } });
  assert.equal(r.status, 200, JSON.stringify(r.body));

  const after = (await call(`/api/documents/${id}`, { cookie })).body.fields.slice().sort((a, b) => a.y - b.y);
  // Grouped for reading, not for arithmetic.
  assert.equal(after[0].value, 'Monthly salary: PKR 185,000, working Hybrid.');
  const [jt, des, cn, cnic2] = after[1].value.split(' | ');
  assert.equal(jt, 'Treasury Analyst');
  assert.equal(jt, des, 'job_title and designation are the same value');
  assert.equal(cn, cnic2, 'cnic_number and cnic are the same value');
});

test('variables with no employee behind the signer resolve to nothing rather than blocking the signing', async () => {
  const cookie = await admin('Vnoemp');
  const id = await upload(cookie);
  const r = await call(`/api/documents/${id}/setup`, { method: 'PUT', cookie, body: {
    title: 'Walk-in', signingOrder: false,
    recipients: [{ key: 's', name: 'Walk In', email: `walkin+${Date.now()}@example.com` }],
    fields: [
      { ...box(0.1), recipientKey: 's', type: 'TEXT', required: false, defaultValue: 'Dept: {{department}}', locked: true },
      { ...box(0.2), recipientKey: 's', type: 'TEXT', required: false, defaultValue: '{{department}}', locked: true },
      { ...box(0.3), recipientKey: 's', type: 'SIGNATURE' },
    ],
  } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const fs = r.body.fields.slice().sort((a, b) => a.y - b.y);
  const token = (await call(`/api/documents/${id}/send`, { method: 'POST', cookie })).body.recipients[0].link.split('/s/')[1];
  const s = await call(`/api/sign/${token}/submit`, { method: 'POST', body: { consent: true, values: {
    [fs[2].id]: { image: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==' },
  } } });
  assert.equal(s.status, 200, JSON.stringify(s.body));
  const saved = (await call(`/api/documents/${id}`, { cookie })).body.fields.slice().sort((a, b) => a.y - b.y);
  assert.equal(saved[0].value, 'Dept', 'the label is left without its dangling colon, not "Dept:"');
  assert.equal(saved[1].value, null, 'a value that was nothing but an empty variable stays blank');
});

test('template version moves only when the roles or fields change, and each request records it', async () => {
  const cookie = await admin('Vver');
  const d = await PDFDocument.create();
  d.addPage([595, 842]);
  const fd = new FormData();
  fd.append('file', new Blob([Buffer.from(await d.save())], { type: 'application/pdf' }), 'T.pdf');
  fd.append('title', 'Joining kit');
  let r = await call('/api/templates', { method: 'POST', body: fd, cookie });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const tid = r.body.template.id;
  assert.equal(r.body.template.version, 1, 'a new template starts at v1');
  assert.equal(r.body.template.department, null);

  const roleKey = r.body.roles[0].id;
  const setup = (extra = {}, fields) => call(`/api/templates/${tid}/setup`, { method: 'PUT', cookie, body: {
    title: 'Joining kit', description: null, signingOrder: false, shared: false,
    roles: [{ key: roleKey, name: 'Employee' }],
    fields: fields ?? [{ ...box(0.1), roleKey, type: 'SIGNATURE', required: true }],
    ...extra,
  } });

  // First real layout: one role renamed and a field added, so the version moves.
  r = await setup({ department: 'Human Resources' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.template.version, 2);
  assert.equal(r.body.template.department, 'Human Resources');

  // Saving the same layout with a different title and description leaves the version alone.
  r = await setup({ title: 'Joining kit 2026', description: 'Updated wording', department: 'Human Resources' });
  assert.equal(r.body.template.version, 2, 'a title or description edit is not a new revision');
  assert.equal(r.body.template.title, 'Joining kit 2026');

  // Moving a field is a layout change.
  r = await setup({ title: 'Joining kit 2026', department: 'Human Resources' },
    [{ ...box(0.5), roleKey, type: 'SIGNATURE', required: true }]);
  assert.equal(r.body.template.version, 3);

  // A request made from the template keeps the version it was made from, even after the template moves on.
  r = await call(`/api/templates/${tid}/use`, { method: 'POST', cookie, body: {
    title: 'Joining kit for Ali', send: false,
    signers: [{ roleId: roleKey, name: 'Ali Raza', email: `ali+${Date.now()}@example.com` }],
  } });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const docId = r.body.document.id;
  assert.equal(r.body.document.templateVersion, 3);

  await setup({ title: 'Joining kit 2026', department: 'Finance' },
    [{ ...box(0.6), roleKey, type: 'SIGNATURE', required: true }]);
  assert.equal((await call(`/api/templates/${tid}`, { cookie })).body.template.version, 4);
  assert.equal((await call(`/api/documents/${docId}`, { cookie })).body.document.templateVersion, 3,
    'the request still points at the revision that was used');

  // A duplicate is a new document of its own: it keeps the department but starts again at v1.
  r = await call(`/api/templates/${tid}/duplicate`, { method: 'POST', cookie });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.equal(r.body.template.version, 1);
  assert.equal(r.body.template.department, 'Finance');
});
