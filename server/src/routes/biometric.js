import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { z } from 'zod';
import { config } from '../config.js';
import { query, tx } from '../db.js';
import { parse, badRequest, conflict, unauthorized } from '../http.js';
import { logEvent } from '../services/audit.js';
import { MAX_IMAGE_BYTES } from '../services/images.js';
import {
  decrypt, encrypt, hmac, pngInfo, safeEqualHex, sha256, signingString,
} from '../services/biometric.js';

/*
 * Endpoints for the SignDesk Connector (the Windows app next to the scanner). Every request is
 * signed with the connector's key: headers X-Connector-Id, X-Connector-Timestamp (unix seconds) and
 * X-Connector-Signature = hex HMAC-SHA256(key, signingString(ts, method, path, body)).
 * Capture delivery also carries the session's single-use capture token (Authorization: Capture <token>).
 */
export const biometricRouter = Router();
biometricRouter.use(rateLimit({ windowMs: 60 * 1000, limit: 60, standardHeaders: true, legacyHeaders: false }));

const uuid = z.string().uuid();

async function connectorAuth(req, res, next) {
  const id = String(req.get('x-connector-id') || '');
  const ts = Number(req.get('x-connector-timestamp'));
  const sig = String(req.get('x-connector-signature') || '');
  if (!uuid.safeParse(id).success || !Number.isFinite(ts) || !/^[0-9a-f]{64}$/.test(sig)) {
    return next(unauthorized('Connector signature missing'));
  }
  if (Math.abs(Date.now() / 1000 - ts) > config.biometric.clockSkewSeconds) {
    return next(unauthorized("Connector clock is out of sync with the server. Check this PC's date and time."));
  }
  const c = (await query('SELECT * FROM biometric_connectors WHERE id = $1', [id])).rows[0];
  if (!c || c.revoked_at) return next(unauthorized('This connector is not registered (or was revoked). Pair it again.'));
  const expected = hmac(decrypt(c.secret_enc), signingString(ts, req.method, req.originalUrl, req.rawBody));
  if (!safeEqualHex(expected, sig)) return next(unauthorized('Connector signature is not valid'));
  await query('UPDATE biometric_connectors SET last_seen_at = now(), last_ip = $2 WHERE id = $1', [c.id, req.ip]);
  req.connector = c;
  next();
}

/** Pairing check and heartbeat. */
biometricRouter.get('/connector', connectorAuth, (req, res) => {
  res.json({ ok: true, connector: { id: req.connector.id, name: req.connector.name }, server: config.appName });
});

/** The session this capture token opens, checked against the connector. */
async function sessionForToken(req, sessionId) {
  const m = /^Capture ([A-Za-z0-9_-]{20,100})$/.exec(req.get('authorization') || '');
  if (!m) throw unauthorized('Capture token missing');
  const s = (await query('SELECT * FROM biometric_sessions WHERE id = $1', [sessionId])).rows[0];
  if (!s || !safeEqualHex(s.token_hash, sha256(m[1])) || s.connector_id !== req.connector.id) {
    throw unauthorized('This capture token is not valid for this connector');
  }
  return s;
}

const captureSchema = z.object({
  sessionId: uuid,
  image: z.string().max(Math.ceil((MAX_IMAGE_BYTES * 4) / 3) + 4),   // base64 PNG
  width: z.number().int().min(16).max(2000),
  height: z.number().int().min(16).max(2000),
  device: z.object({ model: z.string().trim().min(1).max(80), serial: z.string().trim().max(80).optional().nullable() }),
  capturedAt: z.string().max(40).optional(),
});

/** The connector delivers a capture. Accepted once, for a pending session, before its capture deadline. */
biometricRouter.post('/captures', connectorAuth, async (req, res) => {
  const body = parse(captureSchema, req.body);
  const s = await sessionForToken(req, body.sessionId);
  if (s.status !== 'PENDING') throw conflict('This capture token was already used');
  if (new Date(s.capture_expires_at) <= new Date()) throw conflict('This capture token has expired');

  // Provenance checks: an 8-bit greyscale PNG of the size the connector reports (what the ZK9500 produces).
  const png = Buffer.from(body.image, 'base64');
  const info = pngInfo(png);
  if (!info || png.length > MAX_IMAGE_BYTES) throw badRequest('The capture must be a PNG image');
  if (info.colorType !== 0 || info.bitDepth !== 8) throw badRequest('The capture must be an 8-bit greyscale image from the scanner');
  if (info.width !== body.width || info.height !== body.height) throw badRequest('The image size does not match the reported capture');

  const imageSha = sha256(png);
  const done = await tx(async (c) => {
    const u = await c.query(
      `UPDATE biometric_sessions
          SET status = 'CAPTURED', captured_at = now(), image_enc = $2, image_sha256 = $3,
              image_width = $4, image_height = $5, device_model = $6, device_serial = $7
        WHERE id = $1 AND status = 'PENDING' AND capture_expires_at > now()
        RETURNING id`,
      [s.id, encrypt(png), imageSha, info.width, info.height, body.device.model, body.device.serial || null]);
    if (!u.rowCount) return false;
    await c.query('UPDATE biometric_connectors SET last_device_model = $2, last_device_serial = $3 WHERE id = $1',
      [req.connector.id, body.device.model, body.device.serial || null]);
    // Audit: who/what/when and the image hash; never the image itself.
    await logEvent({
      documentId: s.document_id, recipientId: s.recipient_id, actor: `Connector "${req.connector.name}"`,
      action: 'Fingerprint captured with scanner', req,
      details: { fieldId: s.field_id, device: body.device.model, serial: body.device.serial || null, imageSha256: imageSha, width: info.width, height: info.height },
    }, c);
    return true;
  });
  if (!done) throw conflict('This capture token was already used or has expired');
  res.status(201).json({ ok: true, imageSha256: imageSha });
});

/** The connector reports a capture that didn't happen (timeout, cancelled, no scanner, device error). */
biometricRouter.post('/captures/failure', connectorAuth, async (req, res) => {
  const body = parse(z.object({
    sessionId: uuid,
    reason: z.enum(['timeout', 'cancelled', 'no_device', 'device_error']),
    message: z.string().max(300).optional(),
  }), req.body);
  const s = await sessionForToken(req, body.sessionId);
  const u = await query(
    `UPDATE biometric_sessions SET status = 'FAILED', error = $2 WHERE id = $1 AND status = 'PENDING' RETURNING id`,
    [s.id, `${body.reason}${body.message ? `: ${body.message}` : ''}`]);
  if (!u.rowCount) throw conflict('This session is no longer waiting for a capture');
  res.json({ ok: true });
});

