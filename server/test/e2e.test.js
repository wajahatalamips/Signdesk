// End-to-end API test. Requires the database from DATABASE_URL (e.g. `npm run db:dev`).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import { PDFDocument, degrees } from 'pdf-lib';
import { createApp } from '../src/index.js';
import { migrate, pool } from '../src/db.js';
import { ensureStorage } from '../src/services/storage.js';

let server;
let base;
let cookie = '';

async function api(path, { method = 'GET', body, headers = {}, raw = false, auth = true } = {}) {
  const h = { 'x-requested-with': 'fetch', ...headers };
  if (auth && cookie) h.cookie = cookie;
  let payload = body;
  if (body && !(body instanceof FormData)) {
    h['content-type'] = 'application/json';
    payload = JSON.stringify(body);
  }
  const res = await fetch(base + path, { method, headers: h, body: payload });
  const setCookie = res.headers.get('set-cookie');
  if (setCookie && auth) cookie = setCookie.split(';')[0];
  if (raw) return res;
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

// Minimal valid 1x1-ish PNG (a solid square) to stand in for drawn signatures / thumbprints.
function pngDataUrl(size = 8) {
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc = (buf) => {
    let c = 0xffffffff;
    for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type), data]);
    const c = Buffer.alloc(4); c.writeUInt32BE(crc(td));
    return Buffer.concat([len, td, c]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0); ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; ihdr[9] = 0; // 8-bit grayscale
  const rows = Buffer.concat(Array.from({ length: size }, () => Buffer.concat([Buffer.from([0]), Buffer.alloc(size, 40)])));
  const png = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(rows)), chunk('IEND', Buffer.alloc(0)),
  ]);
  return `data:image/png;base64,${png.toString('base64')}`;
}

before(async () => {
  await ensureStorage();
  await migrate();
  server = createApp().listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  server?.close();
  await pool.end();
});

test('full signing flow with thumbprint, signing order and sealed PDF', async () => {
  const email = `owner+${Date.now()}@example.com`;
  let r = await api('/api/auth/register', { method: 'POST', body: { name: 'Owner', email, password: 'correct horse' } });
  assert.equal(r.status, 201, JSON.stringify(r.body));

  r = await api('/api/auth/me');
  assert.equal(r.body.user.email, email);

  // CSRF header is enforced
  const noHeader = await fetch(`${base}/api/documents/x/send`, { method: 'POST', headers: { cookie } });
  assert.equal(noHeader.status, 403);

  // Two pages, the second rotated 90 degrees
  const src = await PDFDocument.create();
  src.addPage([612, 792]).drawText('Page one', { x: 50, y: 700 });
  src.addPage([612, 792]).setRotation(degrees(90));
  const pdfBytes = await src.save();

  const fd = new FormData();
  fd.append('file', new Blob([pdfBytes], { type: 'application/pdf' }), 'Lease Agreement.pdf');
  r = await api('/api/documents', { method: 'POST', body: fd });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const docId = r.body.document.id;
  assert.equal(r.body.document.pageCount, 2);
  assert.equal(r.body.document.title, 'Lease Agreement');

  // Non-PDF rejected
  const bad = new FormData();
  bad.append('file', new Blob(['hello'], { type: 'application/pdf' }), 'x.pdf');
  assert.equal((await api('/api/documents', { method: 'POST', body: bad })).status, 400);

  r = await api(`/api/documents/${docId}/setup`, {
    method: 'PUT',
    body: {
      title: 'Lease Agreement',
      signingOrder: true,
      recipients: [
        { key: 'a', name: 'Alice Tenant', email: 'alice@example.com', accessCode: '4321' },
        { key: 'b', name: 'Bob Landlord' },
      ],
      fields: [
        { recipientKey: 'a', type: 'SIGNATURE', page: 0, x: 0.1, y: 0.7, width: 0.3, height: 0.08 },
        { recipientKey: 'a', type: 'THUMBPRINT', page: 0, x: 0.45, y: 0.7, width: 0.1, height: 0.1 },
        { recipientKey: 'a', type: 'DATE', page: 0, x: 0.6, y: 0.7, width: 0.2, height: 0.04 },
        { recipientKey: 'a', type: 'NAME', page: 1, x: 0.1, y: 0.1, width: 0.3, height: 0.05 },
        { recipientKey: 'b', type: 'SIGNATURE', page: 1, x: 0.5, y: 0.8, width: 0.3, height: 0.08 },
        { recipientKey: 'b', type: 'CHECKBOX', page: 1, x: 0.5, y: 0.6, width: 0.04, height: 0.04 },
      ],
    },
  });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.fields.length, 6);
  assert.equal(r.body.recipients[0].hasAccessCode, true);

  // Re-saving with the existing id keeps the access code
  const aliceId = r.body.recipients[0].id;
  const bobId = r.body.recipients[1].id;
  r = await api(`/api/documents/${docId}/setup`, {
    method: 'PUT',
    body: {
      title: 'Lease Agreement',
      signingOrder: true,
      recipients: [{ key: aliceId, name: 'Alice Tenant', email: 'alice@example.com' }, { key: bobId, name: 'Bob Landlord' }],
      fields: r.body.fields.map((f) => ({ ...f, recipientKey: f.recipientId })),
    },
  });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.recipients[0].hasAccessCode, true);

  r = await api(`/api/documents/${docId}/send`, { method: 'POST' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.document.status, 'SENT');
  const [aliceLink, bobLink] = r.body.recipients.map((x) => x.link);
  const aliceToken = aliceLink.split('/s/')[1];
  const bobToken = bobLink.split('/s/')[1];

  // Setup is locked once sent
  assert.equal((await api(`/api/documents/${docId}/setup`, { method: 'PUT', body: {} })).status, 409);

  // Access code is required for Alice
  r = await api(`/api/sign/${aliceToken}`, { auth: false });
  assert.equal(r.status, 401);
  assert.equal(r.body.details.needsAccessCode, true);
  r = await api(`/api/sign/${aliceToken}`, { auth: false, headers: { 'x-access-code': 'nope' } });
  assert.equal(r.status, 401);

  // Bob must wait for Alice (signing order)
  r = await api(`/api/sign/${bobToken}`, { auth: false });
  assert.equal(r.body.canSign, false);
  assert.deepEqual(r.body.waitingFor, ['Alice Tenant']);

  const code = { 'x-access-code': '4321' };
  r = await api(`/api/sign/${aliceToken}`, { auth: false, headers: code });
  assert.equal(r.status, 200);
  assert.equal(r.body.canSign, true);
  assert.equal(r.body.fields.length, 4);
  const af = Object.fromEntries(r.body.fields.map((f) => [f.type, f.id]));

  const pdfRes = await api(`/api/sign/${aliceToken}/file`, { auth: false, headers: code, raw: true });
  assert.equal(pdfRes.headers.get('content-type'), 'application/pdf');

  // Missing required thumbprint is rejected
  r = await api(`/api/sign/${aliceToken}/submit`, {
    method: 'POST', auth: false, headers: code,
    body: { consent: true, values: { [af.SIGNATURE]: { image: pngDataUrl() }, [af.NAME]: { text: 'Alice Tenant' } } },
  });
  assert.equal(r.status, 400);

  // Non-PNG image is rejected
  r = await api(`/api/sign/${aliceToken}/submit`, {
    method: 'POST', auth: false, headers: code,
    body: { consent: true, values: { [af.SIGNATURE]: { image: 'data:image/png;base64,AAAA' }, [af.THUMBPRINT]: { image: pngDataUrl() }, [af.NAME]: { text: 'A' } } },
  });
  assert.equal(r.status, 400);

  r = await api(`/api/sign/${aliceToken}/submit`, {
    method: 'POST', auth: false, headers: code,
    body: {
      consent: true,
      values: {
        [af.SIGNATURE]: { image: pngDataUrl(32), meta: { method: 'draw' } },
        [af.THUMBPRINT]: { image: pngDataUrl(16), meta: { device: 'Test scanner', quality: 82, method: 'device' } },
        [af.DATE]: { text: '1999-01-01' }, // ignored; server uses the signing date
        [af.NAME]: { text: 'Alice Tenant' },
      },
    },
  });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.completed, false);

  // Double submit rejected
  r = await api(`/api/sign/${aliceToken}/submit`, { method: 'POST', auth: false, headers: code, body: { consent: true, values: {} } });
  assert.equal(r.status, 409);

  r = await api(`/api/sign/${bobToken}`, { auth: false });
  assert.equal(r.body.canSign, true);
  const bf = Object.fromEntries(r.body.fields.map((f) => [f.type, f.id]));
  r = await api(`/api/sign/${bobToken}/submit`, {
    method: 'POST', auth: false,
    body: { consent: true, values: { [bf.SIGNATURE]: { image: pngDataUrl(24) }, [bf.CHECKBOX]: { text: 'true' } } },
  });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.completed, true);

  r = await api(`/api/documents/${docId}`);
  assert.equal(r.body.document.status, 'COMPLETED');
  assert.match(r.body.document.finalSha256, /^[0-9a-f]{64}$/);
  const date = r.body.fields.find((f) => f.type === 'DATE');
  assert.equal(date.value, new Date().toISOString().slice(0, 10));
  const thumb = r.body.fields.find((f) => f.type === 'THUMBPRINT');
  assert.equal(thumb.meta.device, 'Test scanner');

  const finalRes = await api(`/api/documents/${docId}/file?version=final&download=1`, { raw: true });
  assert.equal(finalRes.status, 200);
  const finalBuf = Buffer.from(await finalRes.arrayBuffer());
  const finalText = finalBuf.toString('latin1');
  assert.ok(finalText.includes('/ByteRange'), 'final PDF has a signature ByteRange');
  assert.ok(finalText.includes('adbe.pkcs7.detached'), 'final PDF has a PKCS#7 signature');
  const finalDoc = await PDFDocument.load(finalBuf);
  assert.ok(finalDoc.getPageCount() >= 3, 'certificate page appended');

  // Signer can download the sealed copy too
  const signerFinal = await api(`/api/sign/${bobToken}/file?version=final`, { auth: false, raw: true });
  assert.equal(signerFinal.status, 200);

  r = await api(`/api/documents/${docId}/audit`);
  assert.equal(r.body.integrity.valid, true, JSON.stringify(r.body.integrity));
  const actions = r.body.events.map((e) => e.action);
  for (const a of ['Document uploaded', 'Signing links created', 'Document opened by signer', 'Document signed',
    'All parties signed; document completed', 'Final PDF sealed', 'Signed PDF downloaded']) {
    assert.ok(actions.includes(a), `audit contains "${a}"`);
  }

  // Tampering with an audit row is detected
  await pool.query(`UPDATE audit_events SET actor = 'Mallory' WHERE document_id = $1 AND action = 'Document uploaded'`, [docId]);
  r = await api(`/api/documents/${docId}/audit`);
  assert.equal(r.body.integrity.valid, false);

  // Another user cannot see the document
  cookie = '';
  await api('/api/auth/register', { method: 'POST', body: { name: 'Eve', email: `eve+${Date.now()}@example.com`, password: 'password123' } });
  assert.equal((await api(`/api/documents/${docId}`)).status, 404);
});

test('decline and void', async () => {
  cookie = '';
  await api('/api/auth/register', { method: 'POST', body: { name: 'O2', email: `o2+${Date.now()}@example.com`, password: 'password123' } });
  const src = await PDFDocument.create();
  src.addPage();
  const mk = async () => {
    const fd = new FormData();
    fd.append('file', new Blob([await src.save()], { type: 'application/pdf' }), 'd.pdf');
    const id = (await api('/api/documents', { method: 'POST', body: fd })).body.document.id;
    await api(`/api/documents/${id}/setup`, {
      method: 'PUT',
      body: { title: 'D', signingOrder: false, recipients: [{ key: 'x', name: 'X' }],
        fields: [{ recipientKey: 'x', type: 'SIGNATURE', page: 0, x: 0.1, y: 0.1, width: 0.2, height: 0.1 }] },
    });
    const sent = await api(`/api/documents/${id}/send`, { method: 'POST' });
    return { id, token: sent.body.recipients[0].link.split('/s/')[1] };
  };

  const d1 = await mk();
  let r = await api(`/api/sign/${d1.token}/decline`, { method: 'POST', auth: false, body: { reason: 'Wrong amount' } });
  assert.equal(r.status, 200);
  assert.equal((await api(`/api/documents/${d1.id}`)).body.document.status, 'DECLINED');

  const d2 = await mk();
  r = await api(`/api/documents/${d2.id}/void`, { method: 'POST', body: {} });
  assert.equal(r.body.document.status, 'VOIDED');
  assert.equal((await api(`/api/sign/${d2.token}`, { auth: false })).status, 404);
});

test('saved signatures: per-account, replace, delete, isolated between users', async () => {
  cookie = '';
  assert.equal((await api('/api/me/signatures')).status, 401);
  await api('/api/auth/register', { method: 'POST', body: { name: 'Sam', email: `sam+${Date.now()}@example.com`, password: 'password123' } });
  let r = await api('/api/me/signatures');
  assert.deepEqual(r.body.signatures, {});

  r = await api('/api/me/signatures/SIGNATURE', { method: 'PUT', body: { image: pngDataUrl(20), method: 'draw' } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  r = await api('/api/me/signatures/INITIALS', { method: 'PUT', body: { image: pngDataUrl(10), method: 'type' } });
  assert.equal(r.status, 200);
  r = await api('/api/me/signatures');
  assert.ok(r.body.signatures.SIGNATURE.image.startsWith('data:image/png;base64,'));
  assert.equal(r.body.signatures.INITIALS.method, 'type');

  // Replace keeps one row per kind and removes the old file
  const [{ file: oldFile }] = (await pool.query(`SELECT file FROM user_signatures us JOIN users u ON u.id = us.user_id WHERE u.name = 'Sam' AND kind = 'SIGNATURE' ORDER BY u.created_at DESC LIMIT 1`)).rows;
  r = await api('/api/me/signatures/SIGNATURE', { method: 'PUT', body: { image: pngDataUrl(30), method: 'type' } });
  assert.equal(r.status, 200);
  const { readFile } = await import('../src/services/storage.js');
  await assert.rejects(readFile(oldFile));
  r = await api('/api/me/signatures');
  assert.equal(r.body.signatures.SIGNATURE.method, 'type');

  // Validation
  assert.equal((await api('/api/me/signatures/THUMBPRINT', { method: 'PUT', body: { image: pngDataUrl() } })).status, 400);
  assert.equal((await api('/api/me/signatures/SIGNATURE', { method: 'PUT', body: { image: 'data:image/png;base64,AAAA' } })).status, 400);

  // Another user sees nothing
  const samCookie = cookie;
  cookie = '';
  await api('/api/auth/register', { method: 'POST', body: { name: 'Other', email: `other+${Date.now()}@example.com`, password: 'password123' } });
  assert.deepEqual((await api('/api/me/signatures')).body.signatures, {});
  assert.equal((await api('/api/me/signatures/SIGNATURE', { method: 'DELETE' })).status, 404);

  cookie = samCookie;
  assert.equal((await api('/api/me/signatures/SIGNATURE', { method: 'DELETE' })).status, 204);
  r = await api('/api/me/signatures');
  assert.equal(r.body.signatures.SIGNATURE, undefined);
  assert.ok(r.body.signatures.INITIALS);
});

// Built-in role ids and a direct way to give a test account a role.
const roleId = async (key) => (await pool.query('SELECT id FROM roles WHERE key = $1', [key])).rows[0].id;
const setRole = async (userId, key) => pool.query('UPDATE users SET role_id = $2 WHERE id = $1', [userId, await roleId(key)]);

test('admin: roles, permissions, disable, reset, delete, change password, sign-up switch', async () => {
  const stamp = Date.now();
  const register = async (name) => {
    cookie = '';
    const r = await api('/api/auth/register', { method: 'POST', body: { name, email: `${name.toLowerCase()}+${stamp}@example.com`, password: 'password123' } });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    return { id: r.body.user.id, email: r.body.user.email, cookie };
  };
  const as = (u) => { cookie = u.cookie; };
  const relogin = async (u, password = 'password123') => {
    cookie = '';
    const r = await api('/api/auth/login', { method: 'POST', body: { email: u.email, password } });
    u.cookie = cookie;
    return r;
  };

  const sup = await register('Sup');
  const adm = await register('Adm');
  const usr = await register('Usr');
  await setRole(sup.id, 'SUPER_ADMIN');
  const [ADMIN, SENDER, SUPER] = [await roleId('ADMIN'), await roleId('SENDER'), await roleId('SUPER_ADMIN')];

  // New accounts are Senders; a Sender is locked out of admin APIs
  as(usr);
  let r = await api('/api/auth/me');
  assert.equal(r.body.user.role.key, 'SENDER');
  assert.ok(r.body.user.permissions.includes('documents.create'));
  assert.equal((await api('/api/admin/users')).status, 403);
  assert.equal((await api('/api/admin/stats')).status, 403);

  // Super admin promotes Adm to Admin; role shows in /me
  as(sup);
  r = await api(`/api/admin/users/${adm.id}`, { method: 'PATCH', body: { roleId: ADMIN } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.user.role.key, 'ADMIN');
  as(adm);
  assert.equal((await api('/api/auth/me')).body.user.role.key, 'ADMIN');
  r = await api('/api/admin/users?q=' + stamp);
  assert.equal(r.status, 200);
  assert.ok(r.body.users.length >= 3);
  r = await api('/api/admin/roles');
  assert.equal(r.body.roles.find((x) => x.key === 'SUPER_ADMIN').assignable, false);
  assert.equal(r.body.roles.find((x) => x.key === 'SENDER').assignable, true);

  // Admin limits: can't create or promote to Super admin, manage the Super admin, delete accounts, or change self
  assert.equal((await api('/api/admin/users', { method: 'POST', body: { name: 'X', email: `x+${stamp}@example.com`, password: 'password123', roleId: SUPER } })).status, 403);
  assert.equal((await api(`/api/admin/users/${sup.id}`, { method: 'PATCH', body: { disabled: true } })).status, 403);
  assert.equal((await api(`/api/admin/users/${usr.id}`, { method: 'PATCH', body: { roleId: SUPER } })).status, 403);
  assert.equal((await api(`/api/admin/users/${usr.id}`, { method: 'DELETE' })).status, 403);
  assert.equal((await api(`/api/admin/users/${adm.id}`, { method: 'PATCH', body: { disabled: true } })).status, 403); // self

  // Admin creates a user who can log in, and may give the Admin role (it's within their own)
  r = await api('/api/admin/users', { method: 'POST', body: { name: 'New', email: `new+${stamp}@example.com`, password: 'temporary1', roleId: SENDER } });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const created = { id: r.body.user.id, email: r.body.user.email };
  assert.equal((await relogin(created, 'temporary1')).status, 200);

  // Disable: existing session dies, login refused
  as(adm);
  r = await api(`/api/admin/users/${usr.id}`, { method: 'PATCH', body: { disabled: true } });
  assert.equal(r.body.user.disabled, true);
  as(usr);
  assert.equal((await api('/api/documents')).status, 401);
  assert.equal((await relogin(usr)).status, 403);
  as(adm);
  await api(`/api/admin/users/${usr.id}`, { method: 'PATCH', body: { disabled: false } });
  assert.equal((await relogin(usr)).status, 200);

  // Admin resets the password: old session invalid, new password works
  const oldUsrCookie = usr.cookie;
  as(adm);
  assert.equal((await api(`/api/admin/users/${usr.id}/reset-password`, { method: 'POST', body: { password: 'brandnew123' } })).status, 200);
  cookie = oldUsrCookie;
  assert.equal((await api('/api/documents')).status, 401);
  assert.equal((await relogin(usr)).status, 401);
  assert.equal((await relogin(usr, 'brandnew123')).status, 200);

  // Change own password: wrong current rejected; other sessions signed out, this one kept
  const otherSession = (await relogin(usr, 'brandnew123'), usr.cookie);
  await relogin(usr, 'brandnew123');
  as(usr);
  assert.equal((await api('/api/auth/change-password', { method: 'POST', body: { currentPassword: 'nope', newPassword: 'another123' } })).status, 400);
  r = await api('/api/auth/change-password', { method: 'POST', body: { currentPassword: 'brandnew123', newPassword: 'another123' } });
  assert.equal(r.status, 200);
  assert.equal((await api('/api/documents')).status, 200); // re-issued cookie still valid
  cookie = otherSession;
  assert.equal((await api('/api/documents')).status, 401);

  // Super admin: cannot change self; can delete a user and their documents
  as(sup);
  assert.equal((await api(`/api/admin/users/${sup.id}`, { method: 'PATCH', body: { roleId: SENDER } })).status, 403);
  assert.equal((await api(`/api/admin/users/${sup.id}`, { method: 'DELETE' })).status, 403);
  await relogin(usr, 'another123');
  as(usr);
  const fd = new FormData();
  const onePage = await PDFDocument.create();
  onePage.addPage();
  fd.append('file', new Blob([await onePage.save()], { type: 'application/pdf' }), 'u.pdf');
  const docId = (await api('/api/documents', { method: 'POST', body: fd })).body.document.id;
  as(sup);
  r = await api(`/api/admin/documents?q=${encodeURIComponent(usr.email)}`);
  assert.ok(r.body.documents.some((d) => d.id === docId));
  assert.equal((await api(`/api/admin/users/${usr.id}`, { method: 'DELETE' })).status, 204);
  assert.equal((await pool.query('SELECT 1 FROM documents WHERE id = $1', [docId])).rowCount, 0);

  // Sign-up switch
  const { config } = await import('../src/config.js');
  config.allowSignup = false;
  cookie = '';
  assert.equal((await api('/api/auth/register', { method: 'POST', body: { name: 'Late', email: `late+${stamp}@example.com`, password: 'password123' } })).status, 403);
  assert.equal((await api('/api/config')).body.allowSignup, false);
  config.allowSignup = true;

  // Never leave privileged test accounts behind in the database.
  await pool.query('DELETE FROM users WHERE id = ANY($1::uuid[])', [[sup.id, adm.id, created.id]]);
});

test('organisation-wide access: admins and auditors open any document, activity feed', async () => {
  const stamp = Date.now();
  const reg = async (name) => {
    cookie = '';
    const r = await api('/api/auth/register', { method: 'POST', body: { name, email: `${name.toLowerCase()}+${stamp}@example.com`, password: 'password123' } });
    return { id: r.body.user.id, email: r.body.user.email, cookie };
  };
  const owner = await reg('DocOwner');
  const adm = await reg('PlainAdmin');
  const aud = await reg('Auditor');
  const sup = await reg('Root');
  await setRole(sup.id, 'SUPER_ADMIN');
  await setRole(adm.id, 'ADMIN');
  await setRole(aud.id, 'AUDITOR');

  // Owner creates and sends a document
  cookie = owner.cookie;
  const src = await PDFDocument.create();
  src.addPage();
  const fd = new FormData();
  fd.append('file', new Blob([await src.save()], { type: 'application/pdf' }), 'Private contract.pdf');
  const docId = (await api('/api/documents', { method: 'POST', body: fd })).body.document.id;
  await api(`/api/documents/${docId}/setup`, {
    method: 'PUT',
    body: { title: 'Private contract', signingOrder: false, recipients: [{ key: 'a', name: 'A' }],
      fields: [{ recipientKey: 'a', type: 'SIGNATURE', page: 0, x: 0.1, y: 0.1, width: 0.2, height: 0.1 }] },
  });
  const sent = await api(`/api/documents/${docId}/send`, { method: 'POST' });
  assert.ok(sent.body.recipients[0].link, 'owner sees links');
  assert.equal(sent.body.access.isOwner, true);

  // Admin can open and download it (view only): no signing links, can't void, delete or replace links
  cookie = adm.cookie;
  let r = await api(`/api/documents/${docId}`);
  assert.equal(r.status, 200);
  assert.equal(r.body.access.level, 'view');
  assert.equal(r.body.access.via, 'org');
  assert.equal(r.body.owner.email, owner.email);
  assert.equal(r.body.recipients[0].link, null);
  assert.equal(r.body.access.can.void, false);
  assert.equal((await api(`/api/documents/${docId}/file?download=1`, { raw: true })).status, 200);
  assert.equal((await api(`/api/documents/${docId}/audit`)).status, 200);
  assert.equal((await api(`/api/documents/${docId}/void`, { method: 'POST', body: {} })).status, 403);
  assert.equal((await api(`/api/documents/${docId}`, { method: 'DELETE' })).status, 403);
  assert.equal((await api(`/api/documents/${docId}/recipients/${r.body.recipients[0].id}/regenerate-link`, { method: 'POST' })).status, 403);
  assert.equal((await api('/api/admin/activity')).status, 403); // Admins don't get the activity feed
  // It shows in their list, but not as theirs
  const listed = (await api('/api/documents')).body.documents.find((d) => d.id === docId);
  assert.equal(listed.isOwner, false);
  assert.equal(listed.access, 'view');

  // Auditor: read and download everything, see activity, create nothing
  cookie = aud.cookie;
  assert.equal((await api(`/api/documents/${docId}`)).status, 200);
  assert.equal((await api('/api/admin/activity?limit=1')).status, 200);
  assert.equal((await api('/api/admin/users')).status, 403);
  const fd2 = new FormData();
  fd2.append('file', new Blob([await src.save()], { type: 'application/pdf' }), 'x.pdf');
  assert.equal((await api('/api/documents', { method: 'POST', body: fd2 })).status, 403);
  assert.equal((await api('/api/contacts')).status, 403);

  // Super admin manages every document
  cookie = sup.cookie;
  r = await api(`/api/documents/${docId}`);
  assert.equal(r.body.access.level, 'manage');
  assert.ok(r.body.recipients[0].link);

  // Activity feed has document events, account events and organisation-wide access
  r = await api(`/api/admin/activity?q=${encodeURIComponent('Private contract')}`);
  const actions = r.body.events.map((e) => e.action);
  assert.ok(actions.includes('Document uploaded'));
  assert.ok(actions.includes('Signing links created'));
  assert.ok(actions.includes('Viewed document (organisation access)'));
  assert.ok(actions.includes('Downloaded document (organisation access)'));
  r = await api(`/api/admin/activity?source=account&q=${stamp}`);
  assert.ok(r.body.events.every((e) => e.source === 'account'));
  assert.ok(r.body.events.some((e) => e.action === 'Account created (sign-up)'));
  // Failed sign-in is recorded
  cookie = '';
  await api('/api/auth/login', { method: 'POST', body: { email: owner.email, password: 'wrong-password' } });
  cookie = sup.cookie;
  r = await api(`/api/admin/activity?source=account&q=${encodeURIComponent(owner.email)}`);
  assert.ok(r.body.events.some((e) => e.action === 'Failed sign-in'));
  // Paging
  r = await api('/api/admin/activity?limit=2');
  assert.equal(r.body.events.length, 2);
  assert.equal(r.body.nextOffset, 2);

  await pool.query('DELETE FROM users WHERE id = ANY($1::uuid[])', [[sup.id, adm.id, aud.id]]);
});

test('roles and sharing: viewers, template senders, teams, managers, custom roles, no escalation', async () => {
  const stamp = Date.now();
  const reg = async (name, key) => {
    cookie = '';
    const r = await api('/api/auth/register', { method: 'POST', body: { name, email: `${name.toLowerCase()}+${stamp}@example.com`, password: 'password123' } });
    assert.equal(r.status, 201);
    if (key) await setRole(r.body.user.id, key);
    return { id: r.body.user.id, email: r.body.user.email, cookie };
  };
  const owner = await reg('Shareowner');          // Sender
  const editor = await reg('Shareeditor');        // Sender, gets Edit
  const viewer = await reg('Shareviewer', 'VIEWER');
  const tsender = await reg('Tplsender', 'TEMPLATE_SENDER');
  const manager = await reg('Teammanager', 'MANAGER');
  const admin = await reg('Rbacadmin', 'ADMIN');
  const as = (u) => { cookie = u.cookie; };
  const src = await PDFDocument.create();
  src.addPage();
  const pdf = await src.save();
  const upload = async () => {
    const fd = new FormData();
    fd.append('file', new Blob([pdf], { type: 'application/pdf' }), 'Shared.pdf');
    return api('/api/documents', { method: 'POST', body: fd });
  };
  const setup = (id) => api(`/api/documents/${id}/setup`, { method: 'PUT', body: {
    title: 'Shared', signingOrder: false, recipients: [{ key: 'a', name: 'A', email: `a+${stamp}@example.com` }],
    fields: [{ recipientKey: 'a', type: 'SIGNATURE', page: 0, x: 0.1, y: 0.1, width: 0.2, height: 0.1 }] } });

  // A team with the manager and the viewer; an admin creates it
  as(admin);
  let r = await api('/api/admin/teams', { method: 'POST', body: { name: `Sales ${stamp}` } });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const team = r.body.team.id;
  r = await api(`/api/admin/teams/${team}/members`, { method: 'PUT', body: { userIds: [manager.id, viewer.id] } });
  assert.equal(r.body.team.members.length, 2);

  // Viewer can't create anything
  as(viewer);
  assert.equal((await upload()).status, 403);
  // The viewer is in exactly one team, but has no documents yet
  assert.equal((await api('/api/documents')).body.documents.length, 0);

  // Owner: a draft others can't see yet
  as(owner);
  const docId = (await upload()).body.document.id;
  assert.equal((await setup(docId)).status, 200);
  for (const u of [editor, viewer, manager]) {
    as(u);
    assert.equal((await api(`/api/documents/${docId}`)).status, 404, 'not visible before sharing');
  }

  // Share: editor Edit, viewer Manage (capped by the Viewer role), team on the document
  as(owner);
  assert.equal((await api('/api/directory')).status, 200);
  r = await api(`/api/documents/${docId}/access`, { method: 'PUT', body: {
    teamId: team, shares: [{ userId: editor.id, level: 'edit' }, { userId: viewer.id, level: 'manage' }] } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.team.id, team);
  assert.equal(r.body.shares.length, 2);
  assert.equal((await api(`/api/documents/${docId}/access`, { method: 'PUT', body: { teamId: null, shares: [{ userId: owner.id, level: 'view' }] } })).status, 400);
  assert.ok((await api(`/api/documents/${docId}/audit`)).body.events.some((e) => e.action === 'Access changed'));

  // Editor (Edit share) can change the draft and send, but not void, delete or re-share
  as(editor);
  r = await api(`/api/documents/${docId}`);
  assert.equal(r.body.access.level, 'edit');
  assert.deepEqual([r.body.access.can.edit, r.body.access.can.share, r.body.access.can.delete], [true, false, false]);
  assert.equal((await setup(docId)).status, 200);
  assert.equal((await api(`/api/documents/${docId}/access`, { method: 'PUT', body: { teamId: null, shares: [] } })).status, 403);
  r = await api(`/api/documents/${docId}/send`, { method: 'POST' });
  assert.equal(r.status, 200);
  assert.ok(r.body.recipients[0].link, 'people who can send see the links');
  assert.equal((await api(`/api/documents/${docId}/void`, { method: 'POST', body: {} })).status, 403);
  assert.ok((await api('/api/documents')).body.documents.find((d) => d.id === docId).sharedWithMe);
  // The signer's contact went into the owner's book, not the editor's
  assert.equal((await api('/api/contacts')).body.contacts.length, 0);

  // Viewer: Manage share, but the role only allows viewing and downloading
  as(viewer);
  r = await api(`/api/documents/${docId}`);
  assert.equal(r.body.access.level, 'manage');
  assert.deepEqual(Object.entries(r.body.access.can).filter(([, v]) => v).map(([k]) => k).sort(), ['download', 'view']);
  assert.equal(r.body.recipients[0].link, null);
  assert.equal((await api(`/api/documents/${docId}/void`, { method: 'POST', body: {} })).status, 403);
  assert.equal((await api(`/api/documents/${docId}/file?download=1`, { raw: true })).status, 200);

  // Manager: sees the team's document and can manage it (void) without a share
  as(manager);
  r = await api(`/api/documents/${docId}`);
  assert.equal(r.body.access.via, 'team');
  assert.equal(r.body.access.level, 'manage');
  assert.ok((await api('/api/documents')).body.documents.find((d) => d.id === docId).inMyTeam);
  // A manager's own new document goes to their (only) team automatically
  const mDoc = (await upload()).body;
  assert.equal(mDoc.team.id, team);
  assert.equal((await api(`/api/documents/${docId}/void`, { method: 'POST', body: {} })).status, 200);

  // Templates: owner shares one with the template sender (Use) and the editor (Edit)
  as(owner);
  let fdT = new FormData();
  fdT.append('file', new Blob([pdf], { type: 'application/pdf' }), 'Tpl.pdf');
  r = await api('/api/templates', { method: 'POST', body: fdT });
  const tid = r.body.template.id;
  const roleKey = r.body.roles[0].id;
  const tsetup = (over = {}) => ({ title: 'Tpl', signingOrder: false, shared: false,
    roles: [{ key: roleKey, name: 'Client' }], fields: [{ roleKey, type: 'SIGNATURE', page: 0, x: 0.1, y: 0.1, width: 0.2, height: 0.1 }], ...over });
  assert.equal((await api(`/api/templates/${tid}/setup`, { method: 'PUT', body: tsetup() })).status, 200);
  as(tsender);
  assert.equal((await api(`/api/templates/${tid}`)).status, 404);
  as(owner);
  r = await api(`/api/templates/${tid}/access`, { method: 'PUT', body: { everyone: false, shares: [{ userId: tsender.id, level: 'use' }, { userId: editor.id, level: 'edit' }] } });
  assert.equal(r.status, 200, JSON.stringify(r.body));

  // Template sender: uses it and sends, but can't upload, edit the template, duplicate it or edit the draft
  as(tsender);
  fdT = new FormData();
  fdT.append('file', new Blob([pdf], { type: 'application/pdf' }), 'x.pdf');
  assert.equal((await api('/api/documents', { method: 'POST', body: fdT })).status, 403);
  r = await api('/api/templates');
  assert.equal(r.body.templates.find((t) => t.id === tid).access.can.use, true);
  assert.equal((await api(`/api/templates/${tid}/setup`, { method: 'PUT', body: tsetup() })).status, 403);
  assert.equal((await api(`/api/templates/${tid}/duplicate`, { method: 'POST' })).status, 403);
  r = await api(`/api/templates/${tid}/use`, { method: 'POST', body: { send: false, signers: [{ roleId: roleKey, name: 'Cara Client' }] } });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const draft = r.body.document.id;
  assert.equal((await api(`/api/documents/${draft}/setup`, { method: 'PUT', body: { title: 'x', signingOrder: false, recipients: [], fields: [] } })).status, 403);
  assert.equal((await api(`/api/documents/${draft}/send`, { method: 'POST' })).status, 200);

  // Editor (Edit on the template) changes it but can't change its sharing
  as(editor);
  assert.equal((await api(`/api/templates/${tid}/setup`, { method: 'PUT', body: tsetup({ title: 'Tpl v2' }) })).status, 200);
  assert.equal((await api(`/api/templates/${tid}/setup`, { method: 'PUT', body: tsetup({ shared: true }) })).status, 403);
  assert.equal((await api(`/api/templates/${tid}`, { method: 'DELETE' })).status, 403);

  // Custom roles: an admin makes one within their own permissions, not beyond
  as(admin);
  r = await api('/api/admin/roles', { method: 'POST', body: { name: `Reviewer ${stamp}`, permissions: ['documents.download', 'team_documents.view', 'activity.view_all'] } });
  assert.equal(r.status, 403, 'activity.view_all is not an Admin permission');
  r = await api('/api/admin/roles', { method: 'POST', body: { name: `Reviewer ${stamp}`, description: 'Read-only', permissions: ['documents.download', 'team_documents.view'] } });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const custom = r.body.role.id;
  assert.equal((await api('/api/admin/roles', { method: 'POST', body: { name: `reviewer ${stamp}`, permissions: [] } })).status, 409);
  assert.equal((await api(`/api/admin/roles/${await roleId('VIEWER')}`, { method: 'PATCH', body: { name: 'V', permissions: [] } })).status, 403);
  r = await api(`/api/admin/users/${editor.id}`, { method: 'PATCH', body: { roleId: custom } });
  assert.equal(r.status, 200);
  as(editor);
  assert.deepEqual((await api('/api/auth/me')).body.user.permissions.sort(), ['documents.download', 'team_documents.view']);
  assert.equal((await setup(mDoc.document.id)).status, 404);
  // Changing the role changes their access straight away
  as(admin);
  r = await api(`/api/admin/roles/${custom}`, { method: 'PATCH', body: { name: `Reviewer ${stamp}`, permissions: ['documents.download', 'team_documents.view', 'documents.create'] } });
  assert.equal(r.status, 200);
  assert.equal(r.body.role.userCount, 1);
  as(editor);
  assert.equal((await upload()).status, 201);
  // A role in use can only be deleted by moving its users
  as(admin);
  assert.equal((await api(`/api/admin/roles/${custom}`, { method: 'DELETE' })).status, 409);
  assert.equal((await api(`/api/admin/roles/${custom}?moveTo=${await roleId('SENDER')}`, { method: 'DELETE' })).status, 204);
  as(editor);
  assert.equal((await api('/api/auth/me')).body.user.role.key, 'SENDER');

  // Deleting a user can hand their documents and templates to someone else
  const sup = await reg('Rbacroot', 'SUPER_ADMIN');
  as(sup);
  r = await api(`/api/admin/users/${owner.id}?transferTo=${editor.id}`, { method: 'DELETE' });
  assert.equal(r.status, 204);
  as(editor);
  r = await api(`/api/documents/${docId}`);
  assert.equal(r.body.access.isOwner, true);
  assert.equal((await api(`/api/templates/${tid}`)).body.template.isOwner, true);

  await pool.query('DELETE FROM users WHERE id = ANY($1::uuid[])', [[sup.id, admin.id]]);
  await pool.query('DELETE FROM teams WHERE id = $1', [team]);
});

test('contacts: CRUD, dedup, import, export, linking signers', async () => {
  const stamp = Date.now();
  cookie = '';
  await api('/api/auth/register', { method: 'POST', body: { name: 'Book', email: `book+${stamp}@example.com`, password: 'password123' } });
  const mine = cookie;

  let r = await api('/api/contacts', { method: 'POST', body: { name: 'Ali Raza', email: ' Ali@Example.com ', phone: '+92 300 1234567', company: 'IPS', jobTitle: 'Manager' } });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const ali = r.body.contact;
  assert.equal(ali.email, 'ali@example.com');
  assert.equal(ali.jobTitle, 'Manager');
  // Duplicate email (any case) rejected
  assert.equal((await api('/api/contacts', { method: 'POST', body: { name: 'Other', email: 'ALI@example.com' } })).status, 409);
  assert.equal((await api('/api/contacts', { method: 'POST', body: { name: '', email: 'x@example.com' } })).status, 400);
  assert.equal((await api('/api/contacts', { method: 'POST', body: { name: 'Bad', email: 'not-an-email' } })).status, 400);

  r = await api('/api/contacts', { method: 'POST', body: { name: 'Sana Khan', email: 'sana@example.com' } });
  const sana = r.body.contact;
  r = await api(`/api/contacts/${sana.id}`, { method: 'PATCH', body: { name: 'Sana K.', email: 'sana@example.com', company: 'Acme' } });
  assert.equal(r.body.contact.company, 'Acme');
  assert.equal((await api(`/api/contacts/${sana.id}`, { method: 'PATCH', body: { name: 'S', email: 'ali@example.com' } })).status, 409);

  r = await api('/api/contacts?q=acme');
  assert.deepEqual(r.body.contacts.map((c) => c.name), ['Sana K.']);

  // Import: invalid rows and duplicates (in book and within file) are skipped
  r = await api('/api/contacts/import', { method: 'POST', body: { rows: [
    { name: 'Bilal', email: 'bilal@example.com', company: 'X' },
    { name: 'Dup in book', email: 'ali@example.com' },
    { name: 'No email', email: '' },
    { name: 'Bilal again', email: 'BILAL@example.com' },
    { name: '', email: 'noname@example.com' },
  ] } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.created, 1);
  assert.deepEqual(r.body.skipped.map((s) => s.row), [3, 4, 5, 6]);

  // Export is CSV, formula-safe
  await api('/api/contacts', { method: 'POST', body: { name: '=HYPERLINK("x")', email: 'formula@example.com' } });
  const csv = await (await api('/api/contacts/export.csv', { raw: true })).text();
  assert.match(csv, /Name,Email,Phone,Company,JobTitle/);
  assert.ok(csv.includes(`"'=HYPERLINK(""x"")"`));

  // Another user can't see or change these contacts
  cookie = '';
  await api('/api/auth/register', { method: 'POST', body: { name: 'Nosy', email: `nosy+${stamp}@example.com`, password: 'password123' } });
  const nosy = cookie;
  assert.equal((await api('/api/contacts')).body.contacts.length, 0);
  assert.equal((await api(`/api/contacts/${ali.id}`, { method: 'PATCH', body: { name: 'x', email: 'x@example.com' } })).status, 404);
  assert.equal((await api(`/api/contacts/${ali.id}`, { method: 'DELETE' })).status, 404);

  // Linking signers: picked contact, auto-match by email, save-to-contacts, and foreign contact rejected
  cookie = mine;
  const src = await PDFDocument.create();
  src.addPage();
  const fd = new FormData();
  fd.append('file', new Blob([await src.save()], { type: 'application/pdf' }), 'c.pdf');
  const docId = (await api('/api/documents', { method: 'POST', body: fd })).body.document.id;
  const sig = (k) => ({ recipientKey: k, type: 'SIGNATURE', page: 0, x: 0.1, y: 0.1, width: 0.2, height: 0.1 });
  r = await api(`/api/documents/${docId}/setup`, { method: 'PUT', body: {
    title: 'C', signingOrder: false,
    recipients: [
      { key: 'a', name: 'Ali Raza', email: 'ali@example.com', contactId: ali.id },
      { key: 's', name: 'Sana', email: 'SANA@example.com' },                       // matched by email
      { key: 'n', name: 'New Person', email: 'new@example.com', saveToContacts: true },
      { key: 'x', name: 'No save', email: 'nosave@example.com' },
    ],
    fields: ['a', 's', 'n', 'x'].map(sig),
  } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const byName = Object.fromEntries(r.body.recipients.map((x) => [x.name, x.contactId]));
  assert.equal(byName['Ali Raza'], ali.id);
  assert.equal(byName.Sana, sana.id);
  assert.ok(byName['New Person']);
  assert.equal(byName['No save'], null);
  r = await api('/api/contacts?q=new@example.com');
  assert.equal(r.body.contacts.length, 1);

  cookie = nosy;
  const fd2 = new FormData();
  fd2.append('file', new Blob([await src.save()], { type: 'application/pdf' }), 'n.pdf');
  const nosyDoc = (await api('/api/documents', { method: 'POST', body: fd2 })).body.document.id;
  r = await api(`/api/documents/${nosyDoc}/setup`, { method: 'PUT', body: {
    title: 'N', signingOrder: false, recipients: [{ key: 'a', name: 'A', contactId: ali.id }], fields: [sig('a')],
  } });
  assert.equal(r.status, 400);

  // Soft delete hides the contact but keeps the document's signer
  cookie = mine;
  assert.equal((await api(`/api/contacts/${ali.id}`, { method: 'DELETE' })).status, 204);
  assert.ok(!(await api('/api/contacts')).body.contacts.some((c) => c.id === ali.id));
  assert.equal((await api(`/api/documents/${docId}`)).body.recipients.find((x) => x.name === 'Ali Raza').contactId, ali.id);
  // Email can be reused after delete
  assert.equal((await api('/api/contacts', { method: 'POST', body: { name: 'Ali 2', email: 'ali@example.com' } })).status, 201);
  // Document count
  r = await api('/api/contacts?q=sana');
  assert.equal(r.body.contacts[0].documentCount, 1);
});

test('templates: roles, sharing, use creates independent copies, bulk send, save document as template', async () => {
  const reg = async (name) => {
    cookie = '';
    const r = await api('/api/auth/register', { method: 'POST', body: { name, email: `${name.toLowerCase()}+${Date.now()}@example.com`, password: 'password123' } });
    assert.equal(r.status, 201);
    return cookie;
  };
  const owner = await reg('Tplowner');
  const other = await reg('Tplother');
  cookie = owner;

  const src = await PDFDocument.create();
  src.addPage(); src.addPage();
  const fd = new FormData();
  fd.append('file', new Blob([await src.save()], { type: 'application/pdf' }), 'Lease.pdf');
  let r = await api('/api/templates', { method: 'POST', body: fd });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const tid = r.body.template.id;
  assert.equal(r.body.template.title, 'Lease');
  assert.equal(r.body.roles.length, 1);
  const firstRole = r.body.roles[0].id;

  const f = (roleKey, type, page = 0, y = 0.1) => ({ roleKey, type, page, x: 0.1, y, width: 0.2, height: 0.08 });
  const setup = (over = {}) => ({
    title: 'Lease agreement', description: 'Standard lease', signingOrder: true, shared: false,
    roles: [{ key: firstRole, name: 'Tenant', color: '#2563eb' }, { key: 'new1', name: 'Landlord', color: '#16a34a' }],
    fields: [f(firstRole, 'SIGNATURE'), f(firstRole, 'NAME', 0, 0.3), f('new1', 'SIGNATURE', 1)],
    ...over,
  });
  r = await api(`/api/templates/${tid}/setup`, { method: 'PUT', body: setup() });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(r.body.roles.map((x) => x.name), ['Tenant', 'Landlord']);
  assert.equal(r.body.roles[0].id, firstRole); // existing role kept
  assert.equal(r.body.fields.length, 3);
  const [tenant, landlord] = r.body.roles;

  // Validation: duplicate role names, field on missing page, field for unknown role
  assert.equal((await api(`/api/templates/${tid}/setup`, { method: 'PUT', body: setup({ roles: [{ key: 'a', name: 'X' }, { key: 'b', name: 'x' }], fields: [] }) })).status, 400);
  assert.equal((await api(`/api/templates/${tid}/setup`, { method: 'PUT', body: setup({ fields: [f(firstRole, 'SIGNATURE', 5)] }) })).status, 400);
  assert.equal((await api(`/api/templates/${tid}/setup`, { method: 'PUT', body: setup({ fields: [f('ghost', 'SIGNATURE')] }) })).status, 400);

  // Not shared: other user can't see or use it
  cookie = other;
  assert.equal((await api(`/api/templates/${tid}`)).status, 404);
  assert.ok(!(await api('/api/templates')).body.templates.some((t) => t.id === tid));

  // Use: every role needs exactly one signer
  cookie = owner;
  r = await api(`/api/templates/${tid}/use`, { method: 'POST', body: { signers: [{ roleId: tenant.id, name: 'Ali' }] } });
  assert.equal(r.status, 400);
  assert.match(r.body.error, /Landlord/);
  r = await api(`/api/templates/${tid}/use`, { method: 'POST', body: { signers: [
    { roleId: tenant.id, name: 'Ali Tenant', email: 'ali.t@example.com', accessCode: '1111' },
    { roleId: landlord.id, name: 'Lina Landlord' },
  ] } });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const used = r.body.document;
  assert.equal(used.status, 'SENT');
  assert.equal(used.title, 'Lease agreement');
  assert.ok(used.signers.every((s) => s.link.includes('/s/')));

  r = await api(`/api/documents/${used.id}`);
  assert.equal(r.body.document.templateTitle, 'Lease agreement');
  assert.equal(r.body.document.signingOrder, true);
  assert.deepEqual(r.body.recipients.map((x) => [x.name, x.roleName, x.hasAccessCode]), [['Ali Tenant', 'Tenant', true], ['Lina Landlord', 'Landlord', false]]);
  assert.equal(r.body.fields.length, 3);
  const audit = await api(`/api/documents/${used.id}/audit`);
  assert.equal(audit.body.events[0].action, 'Document created from template');
  assert.equal(audit.body.events[0].details.template, 'Lease agreement');
  assert.equal(audit.body.integrity.valid, true);

  // Editing the template afterwards does not change the document
  r = await api(`/api/templates/${tid}/setup`, { method: 'PUT', body: setup({ title: 'Lease v2', fields: [f(firstRole, 'SIGNATURE'), f('new1', 'SIGNATURE', 1)] }) });
  assert.equal(r.status, 200);
  const landlord2 = r.body.roles[1].id;
  r = await api(`/api/documents/${used.id}`);
  assert.equal(r.body.fields.length, 3);
  assert.equal(r.body.document.title, 'Lease agreement');

  // Sign the created document end to end
  const tok = (s) => s.link.split('/s/')[1];
  const tview = await api(`/api/sign/${tok(used.signers[0])}`, { auth: false, headers: { 'x-access-code': '1111' } });
  assert.equal(tview.body.fields.length, 2);
  const tv = Object.fromEntries(tview.body.fields.map((x) => [x.type, x.id]));
  r = await api(`/api/sign/${tok(used.signers[0])}/submit`, { method: 'POST', auth: false, headers: { 'x-access-code': '1111' },
    body: { consent: true, values: { [tv.SIGNATURE]: { image: pngDataUrl() }, [tv.NAME]: { text: 'Ali Tenant' } } } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const lview = await api(`/api/sign/${tok(used.signers[1])}`, { auth: false });
  r = await api(`/api/sign/${tok(used.signers[1])}/submit`, { method: 'POST', auth: false,
    body: { consent: true, values: { [lview.body.fields[0].id]: { image: pngDataUrl() } } } });
  assert.equal(r.body.completed, true);

  // Draft use (send: false) gives no links
  r = await api(`/api/templates/${tid}/use`, { method: 'POST', body: { send: false, title: 'Draft lease', signers: [
    { roleId: tenant.id, name: 'A' }, { roleId: landlord2, name: 'B' }] } });
  assert.equal(r.body.document.status, 'DRAFT');
  assert.equal(r.body.document.signers[0].link, null);

  // Bulk send: one document per row; a bad row is rejected before anything is created
  r = await api(`/api/templates/${tid}/bulk`, { method: 'POST', body: { rows: [
    { signers: [{ roleId: tenant.id, name: 'T1' }, { roleId: landlord2, name: 'L' }] },
    { signers: [{ roleId: tenant.id, name: 'T2' }] },
  ] } });
  assert.equal(r.status, 400);
  assert.match(r.body.error, /Row 2/);
  r = await api(`/api/templates/${tid}/bulk`, { method: 'POST', body: { rows: ['T1', 'T2', 'T3'].map((n) => ({
    signers: [{ roleId: tenant.id, name: n, email: `${n.toLowerCase()}@example.com`, saveToContacts: true }, { roleId: landlord2, name: 'Lina Landlord' }],
  })) } });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.equal(r.body.created, 3);
  const bulkIds = r.body.results.map((x) => x.document.id);
  assert.equal(new Set(bulkIds).size, 3);
  assert.equal(r.body.results[0].document.title, 'Lease v2 – T1, Lina Landlord');
  const links = r.body.results.flatMap((x) => x.document.signers.map((s) => s.link));
  assert.equal(new Set(links).size, 6);
  assert.equal((await api('/api/contacts?q=t2@example.com')).body.contacts.length, 1);
  assert.equal((await api(`/api/templates/${tid}`)).body.template.useCount, 5);

  // Share: other user can use and duplicate but not edit or delete
  r = await api(`/api/templates/${tid}/setup`, { method: 'PUT', body: setup({ title: 'Lease v2', shared: true, fields: [f(firstRole, 'SIGNATURE'), f('new1', 'SIGNATURE', 1)] }) });
  const roles3 = r.body.roles;
  cookie = other;
  r = await api('/api/templates');
  const listed = r.body.templates.find((t) => t.id === tid);
  assert.equal(listed.isOwner, false);
  assert.equal(listed.ownerName, 'Tplowner');
  assert.equal((await api(`/api/templates/${tid}/file`, { raw: true })).status, 200);
  assert.equal((await api(`/api/templates/${tid}/setup`, { method: 'PUT', body: setup() })).status, 403);
  assert.equal((await api(`/api/templates/${tid}`, { method: 'DELETE' })).status, 403);
  r = await api(`/api/templates/${tid}/use`, { method: 'POST', body: { signers: roles3.map((x) => ({ roleId: x.id, name: x.name })) } });
  assert.equal(r.status, 201);
  const otherDoc = r.body.document.id;
  assert.equal((await api(`/api/documents/${otherDoc}`)).status, 200);  // owned by the user who used it
  r = await api(`/api/templates/${tid}/duplicate`, { method: 'POST' });
  assert.equal(r.status, 201);
  assert.equal(r.body.template.isOwner, true);
  assert.equal(r.body.template.shared, false);
  assert.equal(r.body.template.title, 'Copy of Lease v2');
  assert.equal(r.body.fields.length, 2);
  cookie = owner;
  assert.equal((await api(`/api/documents/${otherDoc}`)).status, 404);

  // Save a document as a template: signer names are replaced by neutral role names... unless they came from a template role
  r = await api(`/api/templates/from-document/${used.id}`, { method: 'POST' });
  assert.equal(r.status, 201);
  assert.deepEqual(r.body.roles.map((x) => x.name), ['Tenant', 'Landlord']);
  assert.equal(r.body.fields.length, 3);
  const fromDocTpl = r.body.template.id;
  cookie = other;
  assert.equal((await api(`/api/templates/from-document/${used.id}`, { method: 'POST' })).status, 404);

  // Deleting the template keeps the documents made from it
  cookie = owner;
  assert.equal((await api(`/api/templates/${tid}`, { method: 'DELETE' })).status, 204);
  assert.equal((await api(`/api/templates/${tid}`)).status, 404);
  r = await api(`/api/documents/${used.id}`);
  assert.equal(r.body.document.status, 'COMPLETED');
  assert.equal(r.body.document.templateTitle, 'Lease agreement');
  assert.equal((await api(`/api/documents/${bulkIds[0]}/file`, { raw: true })).status, 200);
  assert.equal((await api(`/api/templates/${fromDocTpl}`, { method: 'DELETE' })).status, 204);
});

test('field options: font size, pre-filled and locked values survive templates and signing', async () => {
  cookie = '';
  await api('/api/auth/register', { method: 'POST', body: { name: 'Opts', email: `opts+${Date.now()}@example.com`, password: 'password123' } });
  const src = await PDFDocument.create();
  src.addPage();
  const fd = new FormData();
  fd.append('file', new Blob([await src.save()], { type: 'application/pdf' }), 'opts.pdf');
  const id = (await api('/api/documents', { method: 'POST', body: fd })).body.document.id;
  const box = (y) => ({ recipientKey: 's', page: 0, x: 0.1, y, width: 0.3, height: 0.05 });
  let r = await api(`/api/documents/${id}/setup`, {
    method: 'PUT',
    body: { title: 'Opts', signingOrder: false, recipients: [{ key: 's', name: 'Sam Signer' }],
      fields: [
        { ...box(0.1), type: 'TEXT', label: 'Rent', fontSize: 9, defaultValue: 'Rent: 1000', locked: true },
        { ...box(0.2), type: 'NAME', fontSize: 16, defaultValue: 'Sam S.' },
        { ...box(0.3), type: 'TEXT', defaultValue: '   ', locked: true },          // blank value: not locked
        { ...box(0.4), type: 'SIGNATURE', fontSize: 30, defaultValue: 'x', locked: true }, // ignored for images
        { ...box(0.5), type: 'SIGNATURE' },
      ] },
  });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const byY = (fs) => fs.slice().sort((a, b) => a.y - b.y);
  let fs = byY(r.body.fields);
  assert.deepEqual(fs.map((f) => [f.fontSize, f.defaultValue, f.locked]), [
    [9, 'Rent: 1000', true], [16, 'Sam S.', false], [null, null, false], [null, null, false], [null, null, false],
  ]);
  assert.equal((await api(`/api/documents/${id}/setup`, { method: 'PUT', body: {
    title: 'Opts', signingOrder: false, recipients: [{ key: 's', name: 'S' }], fields: [{ ...box(0.1), type: 'TEXT', fontSize: 200 }],
  } })).status, 400);

  // Saving as a template keeps the options
  r = await api(`/api/templates/from-document/${id}`, { method: 'POST' });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  r = await api(`/api/templates/${r.body.template.id}`);
  assert.deepEqual(byY(r.body.fields).slice(0, 2).map((f) => [f.fontSize, f.defaultValue, f.locked]), [[9, 'Rent: 1000', true], [16, 'Sam S.', false]]);

  const token = (await api(`/api/documents/${id}/send`, { method: 'POST' })).body.recipients[0].link.split('/s/')[1];
  r = await api(`/api/sign/${token}`, { auth: false });
  fs = byY(r.body.fields);
  assert.equal(fs[0].defaultValue, 'Rent: 1000');
  assert.equal(fs[0].locked, true);
  // The signer tries to change the locked value; it is stamped as the sender set it.
  r = await api(`/api/sign/${token}/submit`, { method: 'POST', auth: false, body: { consent: true, values: {
    [fs[0].id]: { text: 'Rent: 1' },
    [fs[1].id]: { text: 'Samuel Signer' },
    [fs[2].id]: { text: 'free text' },
    [fs[3].id]: { image: pngDataUrl() },
    [fs[4].id]: { image: pngDataUrl() },
  } } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.completed, true);
  fs = byY((await api(`/api/documents/${id}`)).body.fields);
  assert.deepEqual(fs.slice(0, 3).map((f) => f.value), ['Rent: 1000', 'Samuel Signer', 'free text']);
});

test('saved signer details: filled in on the next document, updated only when the signer agrees', async () => {
  const reg = async (name) => {
    cookie = '';
    await api('/api/auth/register', { method: 'POST', body: { name, email: `${name.toLowerCase()}+${Date.now()}@example.com`, password: 'password123' } });
    return cookie;
  };
  const other = await reg('Othersender');
  const owner = await reg('Detailsowner');
  const signerEmail = `signer+${Date.now()}@example.com`;
  const sigA = pngDataUrl(8);
  const sigB = pngDataUrl(12);
  const initials = pngDataUrl(6);
  const thumb = pngDataUrl(10);

  const src = await PDFDocument.create();
  src.addPage();
  const pdf = await src.save();
  const newDoc = async (extra = []) => {
    const fd = new FormData();
    fd.append('file', new Blob([pdf], { type: 'application/pdf' }), 'd.pdf');
    const id = (await api('/api/documents', { method: 'POST', body: fd })).body.document.id;
    const box = (type, y, more = {}) => ({ recipientKey: 's', type, page: 0, x: 0.1, y, width: 0.3, height: 0.05, ...more });
    const r = await api(`/api/documents/${id}/setup`, { method: 'PUT', body: {
      title: 'Details', signingOrder: false, recipients: [{ key: 's', name: 'Sara Signer', email: signerEmail }],
      fields: [box('SIGNATURE', 0.05), box('INITIALS', 0.12), box('NAME', 0.19), box('TEXT', 0.26, { label: 'Address' }),
        box('THUMBPRINT', 0.33), box('DATE', 0.4), box('TEXT', 0.47, { label: 'Ref', defaultValue: 'REF-1', locked: true }), ...extra],
    } });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const token = (await api(`/api/documents/${id}/send`, { method: 'POST' })).body.recipients[0].link.split('/s/')[1];
    const info = (await api(`/api/sign/${token}`, { auth: false })).body;
    const ids = {};
    for (const f of info.fields.slice().sort((a, b) => a.y - b.y)) ids[f.type === 'TEXT' ? f.label : f.type] = f.id;
    return { id, token, info, ids };
  };
  const sign = (d, { sig = sigA, name = 'Sara Signer', address = '1 Main St', saveDetails } = {}) =>
    api(`/api/sign/${d.token}/submit`, { method: 'POST', auth: false, body: { consent: true, saveDetails, values: {
      [d.ids.SIGNATURE]: { image: sig }, [d.ids.INITIALS]: { image: initials }, [d.ids.NAME]: { text: name },
      [d.ids.Address]: { text: address }, [d.ids.THUMBPRINT]: { image: thumb }, [d.ids.Ref]: { text: 'changed' },
    } } });

  // First document: nothing saved yet; signing saves signature, initials, name and address (not thumbprint, date or locked values).
  cookie = owner;
  const d1 = await newDoc();
  assert.equal(d1.info.saved, null);
  assert.equal(d1.info.canSaveDetails, true);
  let r = await sign(d1);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.savedDetails, 4);
  let contacts = (await api('/api/contacts')).body.contacts;
  const contact = contacts.find((c) => c.email === signerEmail);
  assert.equal(contact.savedDetailCount, 4);

  // Second document: the saved details come back, matched by label regardless of case and spacing.
  const d2 = await newDoc();
  let saved = d2.info.saved;
  assert.equal(saved.SIGNATURE.image, sigA);
  assert.equal(saved.INITIALS.image, initials);
  assert.equal(saved.NAME.text, 'Sara Signer');
  assert.deepEqual(Object.keys(saved.TEXT), ['address']);
  assert.equal(saved.TEXT.address.text, '1 Main St');
  assert.equal(saved.THUMBPRINT, undefined);

  // Changed, "only for this document": the document gets the new value, the saved one stays.
  r = await sign(d2, { address: '22 New Rd', saveDetails: 'new' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.savedDetails, 0);
  const d2fields = (await api(`/api/documents/${d2.id}`)).body.fields;
  assert.equal(d2fields.find((f) => f.label === 'Address').value, '22 New Rd');

  // Changed and "update saved details": the saved values are replaced.
  const d3 = await newDoc();
  assert.equal(d3.info.saved.TEXT.address.text, '1 Main St');
  r = await sign(d3, { sig: sigB, address: '22 New Rd', saveDetails: 'all' });
  assert.equal(r.body.savedDetails, 2);
  const d4 = await newDoc();
  assert.equal(d4.info.saved.SIGNATURE.image, sigB);
  assert.equal(d4.info.saved.TEXT.address.text, '22 New Rd');

  // Another sender writing to the same email never sees these details.
  cookie = other;
  const o1 = await newDoc();
  assert.equal(o1.info.saved, null);

  // The sender can forget them.
  cookie = owner;
  r = await api(`/api/contacts/${contact.id}/saved-details`, { method: 'DELETE' });
  assert.equal(r.status, 204);
  assert.equal((await api('/api/sign/' + d4.token, { auth: false })).body.saved.SIGNATURE, undefined);
  contacts = (await api('/api/contacts')).body.contacts;
  assert.equal(contacts.find((c) => c.id === contact.id).savedDetailCount, 0);
});

test('employees: register, CNIC rules, permissions, agreements linked to the employee', async () => {
  const stamp = Date.now();
  const reg = async (name, key) => {
    cookie = '';
    const r = await api('/api/auth/register', { method: 'POST', body: { name, email: `${name.toLowerCase()}+${stamp}@example.com`, password: 'password123' } });
    assert.equal(r.status, 201);
    if (key) await setRole(r.body.user.id, key);
    return { id: r.body.user.id, cookie };
  };
  const sender = await reg('Empsender');
  const manager = await reg('Empmanager', 'MANAGER');
  const auditor = await reg('Empauditor', 'AUDITOR');
  const as = (u) => { cookie = u.cookie; };

  as(sender);
  assert.equal((await api('/api/employees')).status, 403);

  as(manager);
  const digits = String(stamp).slice(-13).padStart(13, '7');
  const code = `E-${stamp}`;
  let r = await api('/api/employees', { method: 'POST', body: { employeeCode: code, fullName: 'Ayesha Khan', fatherName: 'Imran Khan', cnic: digits, email: `Ayesha+${stamp}@Example.com` } });
  assert.equal(r.status, 201);
  const emp = r.body.employee;
  assert.equal(emp.cnic, `${digits.slice(0, 5)}-${digits.slice(5, 12)}-${digits.slice(12)}`);
  assert.ok(Number.isInteger(emp.number));
  assert.equal(emp.email, `ayesha+${stamp}@example.com`);
  r = await api('/api/employees', { method: 'POST', body: { employeeCode: `${code}e`, fullName: 'X', cnic: '3333333333333', email: `AYESHA+${stamp}@example.com` } });
  assert.equal(r.status, 409);
  assert.match(r.body.error, /email/);
  assert.equal((await api('/api/employees', { method: 'POST', body: { employeeCode: `${code}d`, fullName: 'X', cnic: '2222222222222', email: 'not-an-email' } })).status, 400);
  assert.equal((await api('/api/employees', { method: 'POST', body: { employeeCode: code.toLowerCase(), fullName: 'X', cnic: '1111111111111' } })).status, 409);
  assert.equal((await api('/api/employees', { method: 'POST', body: { employeeCode: `${code}b`, fullName: 'X', cnic: emp.cnic } })).status, 409);
  assert.equal((await api('/api/employees', { method: 'POST', body: { employeeCode: `${code}c`, fullName: 'X', cnic: '12345' } })).status, 400);

  // Upload an agreement for the employee: linked, with the employee as the signer.
  const src = await PDFDocument.create();
  src.addPage();
  const pdf = await src.save();
  const fd = () => {
    const f = new FormData();
    f.append('file', new Blob([pdf], { type: 'application/pdf' }), 'Agreement.pdf');
    f.append('employeeId', emp.id);
    return f;
  };
  r = await api('/api/documents', { method: 'POST', body: fd() });
  assert.equal(r.status, 201);
  assert.equal(r.body.employee.id, emp.id);
  assert.equal(r.body.document.typeId, (await api('/api/document-types')).body.types.find((t) => t.key === 'EMPLOYEE_AGREEMENT').id);
  assert.deepEqual(r.body.recipients.map((x) => [x.name, x.email]), [['Ayesha Khan', `ayesha+${stamp}@example.com`]]);
  const docId = r.body.document.id;

  r = await api(`/api/employees?q=${encodeURIComponent(emp.cnic)}`);
  assert.equal(r.body.employees.length, 1);
  assert.deepEqual(r.body.employees[0].documents.map((d) => [d.id, d.status]), [[docId, 'DRAFT']]);

  // Read-only roles see the list but can't change it or upload agreements.
  as(auditor);
  assert.equal((await api('/api/employees')).status, 200);
  assert.equal((await api(`/api/employees/${emp.id}`, { method: 'PATCH', body: { employeeCode: code, fullName: 'Y', cnic: emp.cnic } })).status, 403);
  as(sender);
  assert.equal((await api('/api/documents', { method: 'POST', body: fd() })).status, 403);

  // Deleting the employee keeps their documents.
  as(manager);
  r = await api(`/api/employees/${emp.id}`, { method: 'PATCH', body: { employeeCode: code, fullName: 'Ayesha K.', fatherName: '', cnic: emp.cnic, email: '' } });
  assert.equal(r.status, 200);
  assert.equal(r.body.employee.fatherName, null);
  assert.equal(r.body.employee.email, null);
  assert.equal((await api(`/api/employees/${emp.id}`, { method: 'DELETE' })).status, 200);
  r = await api(`/api/documents/${docId}`);
  assert.equal(r.status, 200);
  assert.equal(r.body.employee, null);
});

test('document types: built-ins, add missing ones, templates pass them on, change later', async () => {
  const stamp = Date.now();
  const reg = async (name, key) => {
    cookie = '';
    const r = await api('/api/auth/register', { method: 'POST', body: { name, email: `${name.toLowerCase()}+${stamp}@example.com`, password: 'password123' } });
    assert.equal(r.status, 201);
    if (key) await setRole(r.body.user.id, key);
    return { id: r.body.user.id, cookie };
  };
  const sender = await reg('Typesender');
  const viewer = await reg('Typeviewer', 'VIEWER');
  const admin = await reg('Typeadmin', 'ADMIN');
  const as = (u) => { cookie = u.cookie; };

  as(sender);
  let r = await api('/api/document-types');
  assert.equal(r.status, 200);
  const agreement = r.body.types.find((t) => t.key === 'EMPLOYEE_AGREEMENT');
  assert.equal(agreement.name, 'Employee Agreement');

  // Add a missing type; adding the same name again (any case) returns the existing one.
  const typeName = `Lease ${stamp}`;
  r = await api('/api/document-types', { method: 'POST', body: { name: typeName } });
  assert.equal(r.status, 201);
  const lease = r.body.type;
  r = await api('/api/document-types', { method: 'POST', body: { name: typeName.toUpperCase() } });
  assert.equal(r.status, 200);
  assert.equal(r.body.type.id, lease.id);
  assert.equal(r.body.existed, true);
  assert.equal((await api(`/api/document-types/${lease.id}`, { method: 'PATCH', body: { name: 'X' } })).status, 403);
  as(viewer);
  assert.equal((await api('/api/document-types', { method: 'POST', body: { name: `Other ${stamp}` } })).status, 403);

  // A template ("document") with a type; signing requests made from it get the same type.
  as(sender);
  const src = await PDFDocument.create();
  src.addPage();
  const pdf = await src.save();
  const fd = new FormData();
  fd.append('file', new Blob([pdf], { type: 'application/pdf' }), 'Lease.pdf');
  fd.append('typeId', lease.id);
  r = await api('/api/templates', { method: 'POST', body: fd });
  assert.equal(r.status, 201);
  assert.equal(r.body.template.typeId, lease.id);
  const tid = r.body.template.id;
  const roleId = r.body.roles[0].id;
  r = await api(`/api/templates/${tid}/setup`, { method: 'PUT', body: {
    title: 'Lease', signingOrder: false, shared: false, typeId: agreement.id,
    roles: [{ key: roleId, name: 'Tenant' }],
    fields: [{ roleKey: roleId, type: 'SIGNATURE', page: 0, x: 0.1, y: 0.1, width: 0.2, height: 0.05 }],
  } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.template.typeId, agreement.id);
  r = await api(`/api/templates/${tid}/use`, { method: 'POST', body: { send: false, signers: [{ roleId, name: 'Tom Tenant' }] } });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const docId = r.body.document.id;
  assert.equal((await api(`/api/documents/${docId}`)).body.document.typeId, agreement.id);

  // Change it later, or clear it; unknown types are refused.
  r = await api(`/api/documents/${docId}/type`, { method: 'PUT', body: { typeId: lease.id } });
  assert.equal(r.status, 200);
  assert.equal(r.body.document.typeId, lease.id);
  assert.equal((await api(`/api/documents/${docId}/type`, { method: 'PUT', body: { typeId: '00000000-0000-4000-8000-000000000000' } })).status, 400);
  as(viewer);
  assert.equal((await api(`/api/documents/${docId}/type`, { method: 'PUT', body: { typeId: null } })).status, 404);

  // Admins rename and delete types; items keep existing without one.
  as(admin);
  r = await api(`/api/document-types/${lease.id}`, { method: 'PATCH', body: { name: `${typeName} renamed` } });
  assert.equal(r.status, 200);
  assert.equal((await api(`/api/document-types/${lease.id}`, { method: 'PATCH', body: { name: 'employee agreement' } })).status, 409);
  assert.equal((await api(`/api/document-types/${lease.id}`, { method: 'DELETE' })).status, 200);
  as(sender);
  r = await api(`/api/documents/${docId}`);
  assert.equal(r.body.document.typeId, null);
});

test('signer app: employee CNIC + staff access code, lists, audit, lockout, sessions end with the staff code', async () => {
  const stamp = Date.now();
  const reg = async (name, key) => {
    cookie = '';
    const r = await api('/api/auth/register', { method: 'POST', body: { name, email: `${name.toLowerCase()}+${stamp}@example.com`, password: 'password123' } });
    if (key) await setRole(r.body.user.id, key);
    return { id: r.body.user.id, cookie };
  };
  const admin = await reg('Appadmin', 'ADMIN');
  const manager = await reg('Appmanager', 'MANAGER');
  const sender = await reg('Appsender', 'SENDER');

  cookie = manager.cookie;
  const digits = String(stamp).slice(-13).padStart(13, '4');
  const email = `worker+${stamp}@example.com`;
  let r = await api('/api/employees', { method: 'POST', body: { employeeCode: `APP-${stamp}`, fullName: 'Bilal Ahmed', cnic: digits, email } });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const emp = r.body.employee;
  assert.equal(emp.appLockedUntil, null);

  // Admins set staff codes in Admin → Users. Codes are unique and at least 6 characters.
  const mcode = `M${String(stamp).slice(-7)}`;
  cookie = admin.cookie;
  const setCode = (userId, accessCode) => api(`/api/admin/users/${userId}/access-code`, { method: 'PUT', body: { accessCode } });
  assert.equal((await setCode(manager.id, '12345')).status, 400);
  r = await setCode(manager.id, mcode);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.user.accessCode.set, true);
  r = await setCode(sender.id, mcode);
  assert.equal(r.status, 409);
  assert.doesNotMatch(r.body.error, /Appmanager/);
  const scode = `S${String(stamp).slice(-7)}`;
  assert.equal((await setCode(sender.id, scode)).status, 200);
  cookie = manager.cookie;
  assert.notEqual((await api('/api/auth/me')).body.user.accessCodeSetAt, null);
  assert.equal((await setCode(sender.id, 'ABCDEFG')).status, 403);  // only users.manage

  const app = (path, opts = {}, token) => api(`/api/signer-app${path}`, { ...opts, auth: false, headers: token ? { authorization: `Bearer ${token}` } : {} });
  assert.equal((await app('/check', { method: 'POST', body: { cnic: '123' } })).status, 400);
  assert.equal((await app('/check', { method: 'POST', body: { cnic: emp.cnic } })).status, 200);
  assert.equal((await app('/login', { method: 'POST', body: { cnic: digits, accessCode: 'wrong-code' } })).status, 401);
  // A Sender's code doesn't unlock: their role lacks signer_app.unlock.
  assert.equal((await app('/login', { method: 'POST', body: { cnic: digits, accessCode: scode } })).status, 401);
  r = await app('/login', { method: 'POST', body: { cnic: '9999999999999', accessCode: mcode } });
  assert.equal(r.status, 401);
  assert.match(r.body.error, /No employee/);
  assert.equal((await app('/documents')).status, 401);
  r = await app('/login', { method: 'POST', body: { cnic: digits, accessCode: mcode } });   // CNIC without dashes works too
  assert.equal(r.status, 200, JSON.stringify(r.body));
  let token = r.body.token;
  assert.equal(r.body.employee.fullName, 'Bilal Ahmed');
  assert.equal(r.body.unlockedBy.name, 'Appmanager');
  r = await app('/documents', {}, token);
  assert.deepEqual([r.body.pending.length, r.body.signed.length], [0, 0]);

  // An agreement uploaded for the employee (linked directly) and another document sent to their email.
  cookie = manager.cookie;
  const src = await PDFDocument.create();
  src.addPage();
  const pdf = await src.save();
  const upload = async (employeeId) => {
    const fd = new FormData();
    fd.append('file', new Blob([pdf], { type: 'application/pdf' }), 'Doc.pdf');
    if (employeeId) fd.append('employeeId', employeeId);
    return (await api('/api/documents', { method: 'POST', body: fd })).body;
  };
  const field = (key) => ({ recipientKey: key, type: 'SIGNATURE', page: 0, x: 0.1, y: 0.1, width: 0.2, height: 0.05 });
  const agreement = await upload(emp.id);
  const rid = agreement.recipients[0].id;
  r = await api(`/api/documents/${agreement.document.id}/setup`, { method: 'PUT', body: {
    title: 'Agreement', signingOrder: false, recipients: [{ key: rid, name: 'Bilal Ahmed' }],
    fields: [field(rid), ...['EMPLOYEE_CODE', 'CNIC', 'FATHER_NAME', 'EMAIL', 'FINGERPRINT'].map((type) => ({ ...field(rid), type, fontSize: 9 }))],
  } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal((await api(`/api/documents/${agreement.document.id}/send`, { method: 'POST', body: {} })).status, 200);

  const other = await upload(null);
  r = await api(`/api/documents/${other.document.id}/setup`, { method: 'PUT', body: {
    title: 'Policy', signingOrder: true,
    recipients: [{ key: 'a', name: 'HR Officer' }, { key: 'b', name: 'Bilal', email: email.toUpperCase() }],
    fields: [field('a'), field('b')],
  } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal((await api(`/api/documents/${other.document.id}/send`, { method: 'POST', body: {} })).status, 200);
  const draft = await upload(emp.id);          // drafts never show up

  r = await app('/documents', {}, token);
  assert.equal(r.status, 200);
  const byTitle = Object.fromEntries(r.body.pending.map((d) => [d.title, d]));
  assert.deepEqual(Object.keys(byTitle).sort(), ['Agreement', 'Policy']);
  assert.match(byTitle.Agreement.signPath, /^\/s\/.+/);
  assert.equal(byTitle.Policy.signPath, null);                 // signing order: HR Officer first
  assert.equal(byTitle.Policy.waitingFor, 'HR Officer');
  assert.ok(!r.body.pending.some((d) => d.title === draft.document.title));

  // Signing through the app records who unlocked it in the audit trail.
  const signToken = byTitle.Agreement.signPath.slice(3);
  // Employee fields come from the employee record (no father name on file: the signer types it).
  r = await api(`/api/sign/${signToken}`, { auth: false });
  assert.deepEqual(r.body.employeeValues, { EMPLOYEE_CODE: `APP-${stamp}`, CNIC: emp.cnic, EMAIL: email });
  const ft = Object.fromEntries(r.body.fields.map((x) => [x.type, x.id]));
  const values = {
    [ft.SIGNATURE]: { image: pngDataUrl(16) },
    [ft.FINGERPRINT]: { image: pngDataUrl(12), meta: { method: 'upload' } },
    [ft.CNIC]: { text: '11111-1111111-1' },          // ignored: the employee's CNIC is used
    [ft.EMPLOYEE_CODE]: { text: 'HACKED' },
  };
  r = await api(`/api/sign/${signToken}/submit`, { method: 'POST', auth: false, body: { consent: true, values, saveDetails: 'none' } });
  assert.equal(r.status, 400);                       // father name is required and not on file
  values[ft.FATHER_NAME] = { text: 'Ahmed Khan' };
  r = await api(`/api/sign/${signToken}/submit`, {
    method: 'POST', auth: false, headers: { 'x-signer-app': token },
    body: { consent: true, values, saveDetails: 'none' },
  });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  cookie = manager.cookie;
  const stamped = Object.fromEntries((await api(`/api/documents/${agreement.document.id}`)).body.fields.map((x) => [x.type, x]));
  assert.equal(stamped.CNIC.value, emp.cnic);
  assert.equal(stamped.EMPLOYEE_CODE.value, `APP-${stamp}`);
  assert.equal(stamped.FATHER_NAME.value, 'Ahmed Khan');
  assert.equal(stamped.EMAIL.value, email);
  assert.equal(stamped.FINGERPRINT.hasImage, true);
  assert.equal(stamped.CNIC.fontSize, 9);
  cookie = manager.cookie;
  r = await api(`/api/documents/${agreement.document.id}/audit`);
  const signedEvent = r.body.events.find((e) => e.action === 'Document signed');
  assert.equal(signedEvent.details.signerApp.unlockedBy.name, 'Appmanager');
  assert.equal(signedEvent.details.signerApp.employee.cnic, emp.cnic);

  r = await app('/documents', {}, token);
  assert.deepEqual(r.body.pending.map((d) => d.title), ['Policy']);
  assert.deepEqual(r.body.signed.map((d) => d.title), ['Agreement']);

  // Five wrong codes lock this CNIC, even with a right code; an employee manager can lift it.
  for (let i = 0; i < 5; i++) assert.equal((await app('/login', { method: 'POST', body: { cnic: digits, accessCode: 'nope-nope' } })).status, 401);
  assert.equal((await app('/login', { method: 'POST', body: { cnic: digits, accessCode: mcode } })).status, 429);
  cookie = manager.cookie;
  assert.notEqual((await api(`/api/employees/${emp.id}`)).body.employee.appLockedUntil, null);
  r = await api(`/api/employees/${emp.id}/app-lock`, { method: 'DELETE' });
  assert.equal(r.status, 200);
  assert.equal(r.body.employee.appLockedUntil, null);

  // A new code for the staff member ends the sessions they unlocked; so does disabling them.
  cookie = admin.cookie;
  const mcode2 = `N${String(stamp).slice(-7)}`;
  assert.equal((await setCode(manager.id, mcode2)).status, 200);
  assert.equal((await app('/documents', {}, token)).status, 401);
  assert.equal((await app('/login', { method: 'POST', body: { cnic: digits, accessCode: mcode } })).status, 401);
  r = await app('/login', { method: 'POST', body: { cnic: digits, accessCode: mcode2 } });
  assert.equal(r.status, 200);
  token = r.body.token;
  assert.equal((await app('/me', {}, token)).body.unlockedBy.name, 'Appmanager');
  assert.equal((await api(`/api/admin/users/${manager.id}`, { method: 'PATCH', body: { disabled: true } })).status, 200);
  assert.equal((await app('/documents', {}, token)).status, 401);
  assert.equal((await app('/login', { method: 'POST', body: { cnic: digits, accessCode: mcode2 } })).status, 401);

  // Logout ends a session (unlocked by the admin, who holds the permission too).
  const acode = `A${String(stamp).slice(-7)}`;
  assert.equal((await setCode(admin.id, acode)).status, 200);              // admins may set their own
  r = await app('/login', { method: 'POST', body: { cnic: digits, accessCode: acode } });
  assert.equal(r.status, 200);
  token = r.body.token;
  assert.equal((await app('/logout', { method: 'POST' }, token)).status, 200);
  assert.equal((await app('/documents', {}, token)).status, 401);
});
