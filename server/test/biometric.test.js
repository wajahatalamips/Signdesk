// Live fingerprint capture (SignDesk Connector) end to end, with synthetic fingerprint images.
// No scanner is involved: the test plays the connector, signing its requests like the real one.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { PDFDocument, PDFName, degrees } from 'pdf-lib';
import { createApp } from '../src/index.js';
import { migrate, pool } from '../src/db.js';
import { ensureStorage, readFile } from '../src/services/storage.js';
import { placeRect, verifySealedPdf } from '../src/services/pdf.js';
import { purgeBiometric } from '../src/services/biometric.js';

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

/* ------------------------------------------------------------------ helpers */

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

/** A synthetic "fingerprint": 8-bit greyscale PNG of concentric ridges (never a real person's print). */
function syntheticPrint(w = 120, h = 150, { colorType = 0 } = {}) {
  const crcT = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
  const crc = (b) => { let c = 0xffffffff; for (const x of b) c = crcT[(c ^ x) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const chunk = (t, d) => { const l = Buffer.alloc(4); l.writeUInt32BE(d.length); const td = Buffer.concat([Buffer.from(t), d]); const c = Buffer.alloc(4); c.writeUInt32BE(crc(td)); return Buffer.concat([l, td, c]); };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = colorType;
  const px = colorType === 2 ? 3 : 1;
  const rows = [];
  for (let y = 0; y < h; y++) {
    const row = Buffer.alloc(1 + w * px);
    for (let x = 0; x < w; x++) {
      const v = Math.round(Math.hypot(x - w / 2, (y - h / 2) * 0.8) / 4) % 2 ? 235 : 40;
      row.fill(v, 1 + x * px, 1 + (x + 1) * px);
    }
    rows.push(row);
  }
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(Buffer.concat(rows))), chunk('IEND', Buffer.alloc(0))]);
}
const pngUrl = (buf) => `data:image/png;base64,${buf.toString('base64')}`;
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');

/** Plays the SignDesk Connector: signs each request with the connector key (same scheme as the C# app). */
function connector(id, secret) {
  return async (method, path, body, { token, ts = Math.floor(Date.now() / 1000), key = secret } = {}) => {
    const raw = body === undefined ? '' : JSON.stringify(body);
    const text = `${ts}\n${method}\n${path}\n${sha(Buffer.from(raw))}`;
    const headers = {
      'x-requested-with': 'fetch', 'x-connector-id': id, 'x-connector-timestamp': String(ts),
      'x-connector-signature': crypto.createHmac('sha256', key).update(text).digest('hex'),
      ...(raw ? { 'content-type': 'application/json' } : {}),
      ...(token ? { authorization: `Capture ${token}` } : {}),
    };
    const res = await fetch(base + path, { method, headers, body: raw || undefined });
    const t = await res.text();
    return { status: res.status, body: t ? JSON.parse(t) : null };
  };
}

async function registerConnector(adminCookie, name) {
  const r = await call('/api/admin/connectors', { method: 'POST', cookie: adminCookie, body: { name } });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const pairing = JSON.parse(Buffer.from(r.body.pairingCode, 'base64url').toString());
  assert.equal(pairing.id, r.body.connector.id);
  return { id: pairing.id, secret: pairing.secret, send: connector(pairing.id, pairing.secret) };
}

/** Two signers. A: a scanner-only required fingerprint (page 1), an optional fingerprint on the rotated
 *  page 2, and a signature. B: a classic thumbprint (photo/upload allowed) and a signature. */
async function preparedDocument(owner) {
  const src = await PDFDocument.create();
  src.addPage([595, 842]);
  src.addPage([612, 792]).setRotation(degrees(90));
  const fd = new FormData();
  fd.append('file', new Blob([await src.save()], { type: 'application/pdf' }), 'Biometric.pdf');
  const up = (await call('/api/documents', { method: 'POST', cookie: owner.cookie, body: fd })).body;
  const f = (key, type, page, x, extra = {}) => ({ recipientKey: key, type, page, x, y: 0.2, width: 0.12, height: 0.12, ...extra });
  const r = await call(`/api/documents/${up.document.id}/setup`, { method: 'PUT', cookie: owner.cookie, body: {
    title: 'Biometric agreement', signingOrder: false,
    recipients: [{ key: 'a', name: 'Signer A', email: 'a@example.com' }, { key: 'b', name: 'Signer B', email: 'b@example.com' }],
    fields: [
      f('a', 'FINGERPRINT', 0, 0.1, { capturePolicy: 'scanner' }),
      f('a', 'FINGERPRINT', 1, 0.4, { required: false, capturePolicy: 'scanner' }),
      f('a', 'SIGNATURE', 0, 0.6),
      f('b', 'THUMBPRINT', 0, 0.3),
      f('b', 'SIGNATURE', 1, 0.1),
    ],
  } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal((await call(`/api/documents/${up.document.id}/send`, { method: 'POST', cookie: owner.cookie, body: {} })).status, 200);
  const { rows } = await pool.query('SELECT name, token FROM recipients WHERE document_id = $1', [up.document.id]);
  const tok = Object.fromEntries(rows.map((x) => [x.name, x.token]));
  const info = (await call(`/api/sign/${tok['Signer A']}`)).body;
  const fp = info.fields.filter((x) => x.type === 'FINGERPRINT').sort((x, y) => x.page - y.page);
  return { id: up.document.id, tokA: tok['Signer A'], tokB: tok['Signer B'], fp1: fp[0], fp2: fp[1], sigA: info.fields.find((x) => x.type === 'SIGNATURE') };
}

const openSession = (tok, fieldId, connectorId, consent = true) =>
  call(`/api/sign/${tok}/biometric-sessions`, { method: 'POST', body: { fieldId, connectorId, ...(consent ? { consent: true } : {}) } });
const deliver = (send, s, img = syntheticPrint(), extra = {}) => send('POST', '/api/biometric/captures', {
  sessionId: s.session.id, image: img.toString('base64'), width: 120, height: 150,
  device: { model: 'ZKTeco ZK9500', serial: 'TEST-0001' }, capturedAt: new Date().toISOString(), ...extra,
}, { token: s.captureToken });

/* ------------------------------------------------------------------ tests */

test('connector registration and request signatures', async () => {
  const admin = await account('Bioadmin', 'ADMIN');
  const sender = await account('Biosender', 'SENDER');
  assert.equal((await call('/api/admin/connectors', { method: 'POST', cookie: sender.cookie, body: { name: 'x' } })).status, 403);
  const c = await registerConnector(admin.cookie, 'Front desk PC');
  assert.equal((await c.send('GET', '/api/biometric/connector')).status, 200);
  assert.equal((await c.send('GET', '/api/biometric/connector', undefined, { key: 'wrong-key' })).status, 401);
  assert.equal((await c.send('GET', '/api/biometric/connector', undefined, { ts: Math.floor(Date.now() / 1000) - 3600 })).status, 401);
  const list = (await call('/api/admin/connectors', { cookie: admin.cookie })).body.connectors;
  assert.ok(list.some((x) => x.id === c.id && x.lastSeenAt));
  assert.ok(!JSON.stringify(list).includes(c.secret));               // the key is never shown again
  assert.equal((await call(`/api/admin/connectors/${c.id}/revoke`, { method: 'POST', cookie: admin.cookie })).status, 200);
  assert.equal((await c.send('GET', '/api/biometric/connector')).status, 401);
});

test('capture session rules: consent, signer, field, connector', async () => {
  const admin = await account('Bioadmin2', 'ADMIN');
  const owner = await account('Bioowner', 'SENDER');
  const c = await registerConnector(admin.cookie, 'PC 1');
  const d = await preparedDocument(owner);
  assert.equal((await openSession(d.tokA, d.fp1.id, c.id, false)).status, 400);            // no consent
  assert.equal((await openSession(d.tokB, d.fp1.id, c.id)).status, 403);                    // A's field, B's link
  assert.equal((await openSession(d.tokA, d.sigA.id, c.id)).status, 400);                   // not a print field
  assert.equal((await openSession(d.tokA, d.fp1.id, crypto.randomUUID())).status, 400);     // unknown connector
  assert.equal((await openSession('x'.repeat(43), d.fp1.id, c.id)).status, 404);           // not a signing link
  const ok = await openSession(d.tokA, d.fp1.id, c.id);
  assert.equal(ok.status, 201);
  assert.match(ok.body.captureToken, /^[A-Za-z0-9_-]{40,}$/);
  assert.match(ok.body.consentText, /consent/i);
  const row = (await pool.query('SELECT * FROM biometric_sessions WHERE id = $1', [ok.body.session.id])).rows[0];
  assert.notEqual(row.token_hash, ok.body.captureToken);                                     // only the hash is stored
  assert.equal(row.document_sha256.length, 64);
});

test('capture delivery: provenance, single use, expiry, failures, cancellation', async () => {
  const admin = await account('Bioadmin3', 'ADMIN');
  const owner = await account('Bioowner3', 'SENDER');
  const c = await registerConnector(admin.cookie, 'PC 2');
  const other = await registerConnector(admin.cookie, 'PC 3');
  const d = await preparedDocument(owner);

  let s = (await openSession(d.tokA, d.fp1.id, c.id)).body;
  assert.equal((await deliver(other.send, s)).status, 401);                                   // a different connector
  assert.equal((await deliver(c.send, { ...s, captureToken: 'A'.repeat(43) })).status, 401);  // wrong token
  assert.equal((await deliver(c.send, s, syntheticPrint(120, 150, { colorType: 2 }))).status, 400); // colour, not a scanner image
  assert.equal((await deliver(c.send, s, syntheticPrint(), { width: 200 })).status, 400);      // size doesn't match
  const img = syntheticPrint();
  let r = await deliver(c.send, s, img);
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.equal(r.body.imageSha256, sha(img));
  assert.equal((await deliver(c.send, s, img)).status, 409);                                   // duplicate submission
  r = await call(`/api/sign/${d.tokA}/biometric-sessions/${s.session.id}`);
  assert.equal(r.body.session.status, 'CAPTURED');
  assert.equal(r.body.preview, pngUrl(img));
  assert.equal(r.body.session.device.serial, 'TEST-0001');
  assert.equal((await call(`/api/sign/${d.tokB}/biometric-sessions/${s.session.id}`)).status, 404); // other signer can't see it
  const stored = (await pool.query('SELECT image_enc FROM biometric_sessions WHERE id = $1', [s.session.id])).rows[0].image_enc;
  assert.ok(!stored.includes(img.subarray(8, 64)));                                            // encrypted at rest
  // The audit trail has the capture with its hash, never the image.
  const ev = (await pool.query(`SELECT details FROM audit_events WHERE document_id = $1 AND action = 'Fingerprint captured with scanner'`, [d.id])).rows;
  assert.equal(ev.length, 1);
  assert.equal(ev[0].details.imageSha256, sha(img));
  assert.ok(!JSON.stringify(ev[0].details).includes(img.toString('base64').slice(0, 40)));

  // Expired capture token.
  s = (await openSession(d.tokA, d.fp1.id, c.id)).body;
  await pool.query(`UPDATE biometric_sessions SET capture_expires_at = now() - interval '1 second' WHERE id = $1`, [s.session.id]);
  assert.equal((await deliver(c.send, s)).status, 409);

  // Scanner disconnected / timeout / cancelled at the scanner: reported once, then the session is closed.
  for (const reason of ['no_device', 'timeout', 'cancelled']) {
    s = (await openSession(d.tokA, d.fp1.id, c.id)).body;
    r = await c.send('POST', '/api/biometric/captures/failure', { sessionId: s.session.id, reason }, { token: s.captureToken });
    assert.equal(r.status, 200);
    const st = (await call(`/api/sign/${d.tokA}/biometric-sessions/${s.session.id}`)).body.session;
    assert.equal(st.status, 'FAILED');
    assert.match(st.error, new RegExp(reason));
    assert.equal((await deliver(c.send, s)).status, 409);
  }

  // Cancelled by the signer (or recapture): the image is removed and the token is dead.
  s = (await openSession(d.tokA, d.fp1.id, c.id)).body;
  assert.equal((await deliver(c.send, s)).status, 201);
  assert.equal((await call(`/api/sign/${d.tokA}/biometric-sessions/${s.session.id}`, { method: 'DELETE' })).status, 200);
  const row = (await pool.query('SELECT status, image_enc FROM biometric_sessions WHERE id = $1', [s.session.id])).rows[0];
  assert.deepEqual([row.status, row.image_enc], ['CANCELLED', null]);

  // Opening a new session for the field ends the previous one.
  const first = (await openSession(d.tokA, d.fp1.id, c.id)).body;
  await openSession(d.tokA, d.fp1.id, c.id);
  assert.equal((await deliver(c.send, first)).status, 409);
});

test('signing with captures: multiple fields and signers, version check, sealed PDF', async () => {
  const admin = await account('Bioadmin4', 'ADMIN');
  const owner = await account('Bioowner4', 'SENDER');
  const c = await registerConnector(admin.cookie, 'PC 4');
  const d = await preparedDocument(owner);
  const sig = pngUrl(syntheticPrint(60, 30));
  const capture = async (field) => {
    const s = (await openSession(d.tokA, field.id, c.id)).body;
    assert.equal((await deliver(c.send, s)).status, 201);
    return s.session.id;
  };
  const submit = (tok, values) => call(`/api/sign/${tok}/submit`, { method: 'POST', body: { consent: true, saveDetails: 'none', values } });

  // A scanner-only field refuses an uploaded image, and an empty required one is refused.
  let r = await submit(d.tokA, { [d.fp1.id]: { image: pngUrl(syntheticPrint()) }, [d.sigA.id]: { image: sig } });
  assert.equal(r.status, 400);
  assert.match(r.body.error, /scanner/);
  r = await submit(d.tokA, { [d.sigA.id]: { image: sig } });
  assert.equal(r.status, 400);

  // A capture for one field can't fill another.
  const s1 = await capture(d.fp1);
  const s2 = await capture(d.fp2);
  r = await submit(d.tokA, { [d.fp1.id]: { biometricSessionId: s2 }, [d.sigA.id]: { image: sig } });
  assert.equal(r.status, 400);

  // Document version mismatch: the capture was taken for a different version of the document.
  await pool.query(`UPDATE biometric_sessions SET document_sha256 = repeat('0', 64) WHERE id = $1`, [s1]);
  r = await submit(d.tokA, { [d.fp1.id]: { biometricSessionId: s1 }, [d.sigA.id]: { image: sig } });
  assert.equal(r.status, 409);
  assert.match(r.body.error, /changed/);

  // A capture that was already used (e.g. a duplicate submission) is refused.
  const used = await capture(d.fp1);
  await pool.query(`UPDATE biometric_sessions SET status = 'CONSUMED', consumed_at = now(), image_enc = NULL WHERE id = $1`, [used]);
  r = await submit(d.tokA, { [d.fp1.id]: { biometricSessionId: used }, [d.fp2.id]: { biometricSessionId: s2 }, [d.sigA.id]: { image: sig } });
  assert.equal(r.status, 409);
  assert.match(r.body.error, /already used or has expired/);
  assert.equal((await pool.query('SELECT status FROM biometric_sessions WHERE id = $1', [s2])).rows[0].status, 'CAPTURED'); // nothing consumed

  // Success with two fingerprint fields. The image sent by the browser is ignored for captures.
  const s1b = await capture(d.fp1);
  r = await submit(d.tokA, {
    [d.fp1.id]: { biometricSessionId: s1b, image: pngUrl(syntheticPrint(50, 50)) },
    [d.fp2.id]: { biometricSessionId: s2 },
    [d.sigA.id]: { image: sig },
  });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const sessions = (await pool.query('SELECT id, status, image_enc FROM biometric_sessions WHERE id = ANY($1)', [[s1b, s2]])).rows;
  assert.ok(sessions.every((x) => x.status === 'CONSUMED' && x.image_enc === null));
  const fields = (await pool.query('SELECT id, value_meta, biometric_session_id FROM fields WHERE id = ANY($1)', [[d.fp1.id, d.fp2.id]])).rows;
  for (const f of fields) {
    assert.equal(f.value_meta.method, 'scanner');
    assert.equal(f.value_meta.device, 'ZKTeco ZK9500');
    assert.equal(f.value_meta.imageSha256.length, 64);
    assert.ok(f.biometric_session_id);
  }
  // Existing workflow: B signs with an uploaded thumbprint; the document completes and is sealed.
  const infoB = (await call(`/api/sign/${d.tokB}`)).body;
  const vb = Object.fromEntries(infoB.fields.map((x) => [x.type, x.id]));
  r = await submit(d.tokB, { [vb.THUMBPRINT]: { image: pngUrl(syntheticPrint(80, 100)), meta: { method: 'upload' } }, [vb.SIGNATURE]: { image: sig } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.completed, true);

  const doc = (await pool.query('SELECT final_file, final_sha256 FROM documents WHERE id = $1', [d.id])).rows[0];
  const pdf = await readFile(doc.final_file);
  assert.deepEqual({ valid: verifySealedPdf(pdf).valid }, { valid: true });
  const audit = (await call(`/api/documents/${d.id}/audit`, { cookie: owner.cookie })).body;
  assert.equal(audit.seal.valid, true);
  assert.equal(audit.seal.sha256Matches, true);
  // Fingerprints are drawn on both pages (page 2 keeps its rotation).
  const out = await PDFDocument.load(pdf);
  assert.equal(out.getPage(1).getRotation().angle, 90);
  for (const i of [0, 1]) {
    const xo = out.getPage(i).node.Resources().lookup(PDFName.of('XObject'));
    assert.ok(xo && xo.keys().length >= 1, `page ${i + 1} has the stamped images`);
  }
  // A completed document accepts nothing more.
  assert.equal((await openSession(d.tokA, d.fp1.id, c.id)).status, 409);
});

test('placement on rotated pages: fields land where they were placed on screen', async () => {
  const doc = await PDFDocument.create();
  for (const angle of [0, 90, 180, 270]) {
    const page = doc.addPage([600, 800]);
    page.setRotation(degrees(angle));
    const W = 600; const H = 800;
    const dispW = angle % 180 ? H : W;
    const dispH = angle % 180 ? W : H;
    // PDF user space -> displayed page (origin top-left), as a viewer shows it.
    const toDisplay = ({ x, y }) => (angle === 0 ? [x, H - y] : angle === 90 ? [y, x] : angle === 180 ? [W - x, y] : [H - y, W - x]);
    const f = { x: 0.2, y: 0.3, width: 0.25, height: 0.1 };
    const r = placeRect(page, f);
    const a = (r.rotate * Math.PI) / 180;
    const corner = (dx, dy) => ({ x: r.x + dx * Math.cos(a) - dy * Math.sin(a), y: r.y + dx * Math.sin(a) + dy * Math.cos(a) });
    const close = (p, q) => Math.abs(p[0] - q[0]) < 1e-6 && Math.abs(p[1] - q[1]) < 1e-6;
    assert.ok(close(toDisplay(corner(0, 0)), [f.x * dispW, (f.y + f.height) * dispH]), `bottom-left at ${angle}°`);
    assert.ok(close(toDisplay(corner(r.w, r.h)), [(f.x + f.width) * dispW, f.y * dispH]), `top-right at ${angle}°`);
  }
});

test('retention: expired images are removed', async () => {
  const admin = await account('Bioadmin5', 'ADMIN');
  const owner = await account('Bioowner5', 'SENDER');
  const c = await registerConnector(admin.cookie, 'PC 5');
  const d = await preparedDocument(owner);
  const s = (await openSession(d.tokA, d.fp1.id, c.id)).body;
  assert.equal((await deliver(c.send, s)).status, 201);
  await pool.query(`UPDATE biometric_sessions SET expires_at = now() - interval '1 second' WHERE id = $1`, [s.session.id]);
  await purgeBiometric();
  const row = (await pool.query('SELECT status, image_enc FROM biometric_sessions WHERE id = $1', [s.session.id])).rows[0];
  assert.deepEqual([row.status, row.image_enc], ['EXPIRED', null]);
});
