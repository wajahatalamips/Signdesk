// Composed templates: the agreement is written in the studio, not uploaded.
//   - Creating one needs no PDF; SignDesk renders the page from the text.
//   - The template's own PDF keeps the braces, because nobody is named on it yet.
//   - Creating a document from it renders the text again with that signer's values, so the page
//     in front of them reads as a finished sentence.
//   - A mistyped variable in the text is refused at save, and changing the text is a new version.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';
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

async function call(path, { method = 'GET', body, cookie, raw = false } = {}) {
  const h = { 'x-requested-with': 'fetch' };
  if (cookie) h.cookie = cookie;
  if (body) h['content-type'] = 'application/json';
  const res = await fetch(base + path, { method, headers: h, body: body ? JSON.stringify(body) : undefined });
  if (raw) return { status: res.status, buf: Buffer.from(await res.arrayBuffer()) };
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null, cookie: res.headers.get('set-cookie')?.split(';')[0] };
}

async function admin(name) {
  const email = `${name}+${Date.now()}${Math.random().toString(36).slice(2, 6)}@example.com`;
  const r = await call('/api/auth/register', { method: 'POST', body: { name, email, password: 'password123' } });
  await pool.query(`UPDATE users SET role_id = (SELECT id FROM roles WHERE key = 'SUPER_ADMIN') WHERE id = $1`, [r.body.user.id]);
  return r.cookie;
}

/** The lines drawn on a PDF, pulled back out of its content streams, one drawn run per line. */
function pdfText(buf) {
  const s = buf.toString('latin1');
  const out = [];
  for (const m of s.matchAll(/stream\r?\n/g)) {
    const end = s.indexOf('endstream', m.index);
    const bytes = Buffer.from(s.slice(m.index + m[0].length, end), 'latin1');
    let decoded;
    try { decoded = zlib.inflateSync(bytes).toString('latin1'); } catch { decoded = bytes.toString('latin1'); }
    for (const t of decoded.matchAll(/<([0-9A-Fa-f]+)>\s*Tj/g)) out.push(Buffer.from(t[1], 'hex').toString('latin1'));
  }
  return out.join('\n');
}

const box = (y) => ({ page: 0, x: 0.1, y, width: 0.4, height: 0.04 });

test('a composed template is written here, and reaches its signer with their own name on the page', async () => {
  const stamp = Date.now();
  const cookie = await admin('Composed');
  const emp = await call('/api/employees', { method: 'POST', cookie, body: {
    employeeCode: `CMP-${stamp}`, fullName: 'Hira Baig', cnic: String(stamp).slice(-13).padStart(13, '5'),
    email: `hira+${stamp}@example.com`, departmentName: 'Finance', designationName: 'Treasury Analyst',
  } });
  assert.equal(emp.status, 201, JSON.stringify(emp.body));

  // No file goes up: the text is the template.
  let r = await call('/api/templates', { method: 'POST', cookie, body: {
    kind: 'composed', title: 'Data Privacy Addendum', department: 'Finance', category: 'Agreement',
    body: 'This addendum applies to {{employee_name}} ({{employee_code}}), {{designation}} in {{department}}.',
    requireLiveness: false, requireThumb: true, requireSig: true,
  } });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const t = r.body.template;
  assert.equal(t.kind, 'composed');
  assert.equal(t.version, 1);
  assert.equal(t.department, 'Finance');
  assert.equal(t.category, 'Agreement');
  assert.equal(t.requireThumb, true);
  assert.ok(t.pageCount >= 1, 'it was rendered to a real page');
  assert.equal(r.body.roles.length, 1, 'and opens with a role, so fields can be placed at once');
  const roleKey = r.body.roles[0].id;

  // Nobody is named on the template itself, so it still shows the braces.
  const tpl = await call(`/api/templates/${t.id}/file`, { cookie, raw: true });
  assert.equal(tpl.status, 200);
  const tplText = pdfText(tpl.buf);
  assert.match(tplText, /Data Privacy Addendum/);
  assert.match(tplText, /\{\{employee_name\}\}/, 'the template keeps the variable visible');
  assert.match(tplText, /FINANCE/, 'and carries its department');

  const setup = (extra = {}) => call(`/api/templates/${t.id}/setup`, { method: 'PUT', cookie, body: {
    title: 'Data Privacy Addendum', signingOrder: false, shared: false, department: 'Finance', category: 'Agreement',
    body: 'This addendum applies to {{employee_name}} ({{employee_code}}), {{designation}} in {{department}}.',
    roles: [{ key: roleKey, name: 'Employee' }],
    fields: [{ ...box(0.7), roleKey, type: 'SIGNATURE' }],
    ...extra,
  } });

  // A name the server can't fill is refused here, where the author can still fix it.
  r = await setup({ body: 'Welcome {{manager_name}}.' });
  assert.equal(r.status, 400);
  assert.match(r.body.error, /\{\{manager_name\}\}/);

  r = await setup();
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.template.version, 2, 'placing the signature field is a new revision');

  // Editing the words is a revision too: it is what the signer agrees to.
  r = await setup({ body: 'This addendum applies to {{employee_name}} of {{department}}, with immediate effect.' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.template.version, 3);
  assert.ok(r.body.template.pageCount >= t.pageCount, 'and never loses a page the fields were placed on');

  // Only the title moves: the revision stays where it is.
  r = await setup({ title: 'Data Privacy Addendum (2026)', body: 'This addendum applies to {{employee_name}} of {{department}}, with immediate effect.' });
  assert.equal(r.body.template.version, 3, 'renaming is not a new revision');

  // Using it renders the page again, this time naming the employee in front of it.
  r = await call(`/api/templates/${t.id}/use`, { method: 'POST', cookie, body: {
    send: false, signers: [{ roleId: roleKey, name: 'Hira Baig', employeeId: emp.body.employee.id }],
  } });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.equal(r.body.document.templateVersion, 3, 'the request records the revision it was made from');

  const doc = await call(`/api/documents/${r.body.document.id}/file`, { cookie, raw: true });
  assert.equal(doc.status, 200);
  const docText = pdfText(doc.buf);
  assert.match(docText, /Hira Baig/, 'the signer reads their own name');
  assert.match(docText, /Finance/);
  assert.doesNotMatch(docText, /\{\{/, 'and never sees a brace');
});

test('the words are laid out as they were typed: paragraphs, headings and all', async () => {
  const cookie = await admin('Lines');
  const body = [
    'This policy applies to {{employee_name}} from {{date}}.',
    '',
    '1. Scope',
    'It covers remote work arrangements only.',
    '',
    '2. Review',
    'It is reviewed each quarter.',
  ].join('\n');
  const r = await call('/api/templates', { method: 'POST', cookie, body: { kind: 'composed', title: 'Remote Work Policy', body } });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const pdf = await call(`/api/templates/${r.body.template.id}/file`, { cookie, raw: true });
  const text = pdfText(pdf.buf);
  // A newline is not a character the standard fonts can draw; it must survive as a line break
  // rather than be replaced by the fallback character.
  assert.doesNotMatch(text, /\?/, 'nothing was replaced by a question mark');
  assert.match(text, /1\. Scope/);
  assert.match(text, /2\. Review/);
  assert.match(text, /It is reviewed each quarter\./);
  // The heading is its own drawn line, not run into the clause beneath it.
  assert.match(text, /^1\. Scope$/m);
  assert.match(text, /^It covers remote work arrangements only\.$/m);
});

test('a composed template keeps its words when it is duplicated, and starts again at v1', async () => {
  const cookie = await admin('Dup');
  let r = await call('/api/templates', { method: 'POST', cookie, body: {
    kind: 'composed', title: 'Equipment Handover', department: 'Operations', body: 'Issued to {{employee_name}}.',
  } });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const id = r.body.template.id;

  r = await call(`/api/templates/${id}/duplicate`, { method: 'POST', cookie });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.equal(r.body.template.kind, 'composed');
  assert.equal(r.body.template.body, 'Issued to {{employee_name}}.');
  assert.equal(r.body.template.department, 'Operations');
  assert.equal(r.body.template.version, 1);
  assert.match(r.body.template.title, /^Copy of /);
});

test('an uploaded template is untouched by any of this', async () => {
  const cookie = await admin('Upl');
  const { PDFDocument } = await import('pdf-lib');
  const d = await PDFDocument.create();
  d.addPage([595, 842]);
  const fd = new FormData();
  fd.append('file', new Blob([Buffer.from(await d.save())], { type: 'application/pdf' }), 'Policy.pdf');
  const res = await fetch(`${base}/api/templates`, { method: 'POST', headers: { 'x-requested-with': 'fetch', cookie }, body: fd });
  const body = await res.json();
  assert.equal(res.status, 201, JSON.stringify(body));
  assert.equal(body.template.kind, 'upload');
  assert.equal(body.template.body, null);
});
