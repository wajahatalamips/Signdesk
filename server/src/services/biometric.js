import crypto from 'node:crypto';
import { config } from '../config.js';
import { query } from '../db.js';

/*
 * Live fingerprint capture (SignDesk Connector + ZKTeco ZK9500).
 *
 *  1. The signing page asks the local connector for its status (connector id, scanner).
 *  2. It opens a capture session here, bound to the signer (link token), document + SHA-256, field,
 *     connector and expiry; the response carries a single-use capture token.
 *  3. It hands the token to the connector, which captures and POSTs the PNG straight to the server,
 *     signing the request with its own key (HMAC). The token is consumed on delivery.
 *  4. The signer's final submit references the session; it is consumed in the signing transaction.
 *
 * Images are kept AES-256-GCM encrypted only between capture and submit (or expiry), then removed.
 * Nothing here compares fingerprints: a capture proves which registered connector and scanner
 * produced an impression during the signing session, not who the finger belongs to.
 */

const KEY = config.biometric.key
  ? Buffer.from(config.biometric.key, 'hex')
  : crypto.createHash('sha256').update(`signdesk/biometric/${config.jwtSecret}`).digest();
if (KEY.length !== 32) throw new Error('BIOMETRIC_KEY must be 64 hex characters (32 bytes)');

export const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

/** AES-256-GCM: returns iv(12) | tag(16) | ciphertext. */
export function encrypt(plain) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', KEY, iv);
  const ct = Buffer.concat([c.update(plain), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), ct]);
}

export function decrypt(blob) {
  const d = crypto.createDecipheriv('aes-256-gcm', KEY, blob.subarray(0, 12));
  d.setAuthTag(blob.subarray(12, 28));
  return Buffer.concat([d.update(blob.subarray(28)), d.final()]);
}

export const newSecret = () => crypto.randomBytes(32).toString('base64url');
export const newToken = () => crypto.randomBytes(32).toString('base64url');

/**
 * The string a connector signs: timestamp, method, path and the body's SHA-256, one per line.
 * HMAC-SHA256 with the connector key, hex. The connector (C#) builds the same string.
 */
export const signingString = (ts, method, path, body) => `${ts}\n${method.toUpperCase()}\n${path}\n${sha256(body ?? Buffer.alloc(0))}`;
export const hmac = (secret, text) => crypto.createHmac('sha256', secret).update(text).digest('hex');

export function safeEqualHex(a, b) {
  const x = Buffer.from(String(a), 'utf8');
  const y = Buffer.from(String(b), 'utf8');
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

/** What a PNG says about itself: { width, height, bitDepth, colorType }, or null if it isn't a PNG. */
export function pngInfo(buf) {
  if (buf.length < 33 || !buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return null;
  if (buf.toString('ascii', 12, 16) !== 'IHDR') return null;
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20), bitDepth: buf[24], colorType: buf[25] };
}

/** Pairing code an admin pastes into the connector: server address, connector id and key. */
export const pairingCode = (id, secret) => Buffer.from(JSON.stringify({ v: 1, server: config.appUrl, id, secret })).toString('base64url');

export const CONSENT_TEXT = 'I consent to my fingerprint impression being captured with a fingerprint scanner and placed on this document as part of my signature. It is not used to identify me or kept for any other purpose.';

/**
 * Remove expired images and end stale sessions; delete session records past the retention period.
 * Runs on start and every few minutes. Returns counts.
 */
export async function purgeBiometric() {
  const ended = await query(
    `UPDATE biometric_sessions
        SET image_enc = NULL,
            status = CASE WHEN status IN ('PENDING','CAPTURED') THEN 'EXPIRED' ELSE status END
      WHERE (status IN ('PENDING','CAPTURED') AND expires_at < now())
         OR (image_enc IS NOT NULL AND status NOT IN ('PENDING','CAPTURED'))`);
  let deleted = 0;
  if (config.biometric.retentionDays > 0) {
    const r = await query(
      // Signed fields keep their own copy of the capture details (value_meta).
      'DELETE FROM biometric_sessions WHERE created_at < now() - make_interval(days => $1::int)', [config.biometric.retentionDays]);
    deleted = r.rowCount;
  }
  return { ended: ended.rowCount, deleted };
}
