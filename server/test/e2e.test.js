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
  await pool.query(`UPDATE users SET role = 'SUPER_ADMIN' WHERE id = $1`, [sup.id]);

  // Regular user is locked out of admin APIs
  as(usr);
  assert.equal((await api('/api/admin/users')).status, 403);
  assert.equal((await api('/api/admin/stats')).status, 403);

  // Super admin promotes Adm to ADMIN; role shows in /me
  as(sup);
  let r = await api(`/api/admin/users/${adm.id}`, { method: 'PATCH', body: { role: 'ADMIN' } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.user.role, 'ADMIN');
  as(adm);
  assert.equal((await api('/api/auth/me')).body.user.role, 'ADMIN');
  r = await api('/api/admin/users?q=' + stamp);
  assert.equal(r.status, 200);
  assert.ok(r.body.users.length >= 3);

  // Admin limits
  assert.equal((await api('/api/admin/users', { method: 'POST', body: { name: 'X', email: `x+${stamp}@example.com`, password: 'password123', role: 'ADMIN' } })).status, 403);
  assert.equal((await api(`/api/admin/users/${sup.id}`, { method: 'PATCH', body: { disabled: true } })).status, 403);
  assert.equal((await api(`/api/admin/users/${usr.id}`, { method: 'PATCH', body: { role: 'ADMIN' } })).status, 403);
  assert.equal((await api(`/api/admin/users/${usr.id}`, { method: 'DELETE' })).status, 403);
  assert.equal((await api(`/api/admin/users/${adm.id}`, { method: 'PATCH', body: { disabled: true } })).status, 403); // self

  // Admin creates a regular user who can log in
  r = await api('/api/admin/users', { method: 'POST', body: { name: 'New', email: `new+${stamp}@example.com`, password: 'temporary1' } });
  assert.equal(r.status, 201);
  const created = { id: r.body.user.id, email: r.body.user.email };
  assert.equal((await relogin(created, 'temporary1')).status, 200);

  // Disable: existing session dies, login refused, forgot-password ignored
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
  assert.equal((await api(`/api/admin/users/${sup.id}`, { method: 'PATCH', body: { role: 'USER' } })).status, 403);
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

test('super admin: read-only access to any document, activity feed', async () => {
  const stamp = Date.now();
  const reg = async (name) => {
    cookie = '';
    const r = await api('/api/auth/register', { method: 'POST', body: { name, email: `${name.toLowerCase()}+${stamp}@example.com`, password: 'password123' } });
    return { id: r.body.user.id, email: r.body.user.email, cookie };
  };
  const owner = await reg('DocOwner');
  const adm = await reg('PlainAdmin');
  const sup = await reg('Root');
  await pool.query(`UPDATE users SET role = 'SUPER_ADMIN' WHERE id = $1`, [sup.id]);
  await pool.query(`UPDATE users SET role = 'ADMIN' WHERE id = $1`, [adm.id]);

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

  // Plain admin cannot open it
  cookie = adm.cookie;
  assert.equal((await api(`/api/documents/${docId}`)).status, 404);
  assert.equal((await api('/api/admin/activity')).status, 403);

  // Super admin can read it (no signing links), file and audit, but cannot change it
  cookie = sup.cookie;
  let r = await api(`/api/documents/${docId}`);
  assert.equal(r.status, 200);
  assert.equal(r.body.access, 'read-only');
  assert.equal(r.body.owner.email, owner.email);
  assert.equal(r.body.recipients[0].link, null);
  assert.equal((await api(`/api/documents/${docId}/file?download=1`, { raw: true })).status, 200);
  assert.equal((await api(`/api/documents/${docId}/audit`)).status, 200);
  assert.equal((await api(`/api/documents/${docId}/void`, { method: 'POST', body: {} })).status, 404);
  assert.equal((await api(`/api/documents/${docId}`, { method: 'DELETE' })).status, 404);
  assert.equal((await api(`/api/documents/${docId}/recipients/${r.body.recipients[0].id}/regenerate-link`, { method: 'POST' })).status, 404);
  // Own document list is unaffected
  assert.ok(!(await api('/api/documents')).body.documents.some((d) => d.id === docId));

  // Activity feed has document events, account events and the super admin's access
  r = await api(`/api/admin/activity?q=${encodeURIComponent('Private contract')}`);
  const actions = r.body.events.map((e) => e.action);
  assert.ok(actions.includes('Document uploaded'));
  assert.ok(actions.includes('Signing links created'));
  assert.ok(actions.includes('Super admin viewed document'));
  assert.ok(actions.includes('Super admin downloaded document'));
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

  await pool.query('DELETE FROM users WHERE id = ANY($1::uuid[])', [[sup.id, adm.id]]);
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
