import { Router } from 'express';
import bcrypt from 'bcryptjs';
import rateLimit from 'express-rate-limit';
import { z } from 'zod';
import { query, tx } from '../db.js';
import { parse, badRequest, notFound, conflict, forbidden, HttpError } from '../http.js';
import { logEvent } from '../services/audit.js';
import { saveFile, readFile } from '../services/storage.js';
import { decodePng, toDataUrl } from '../services/images.js';
import { config } from '../config.js';
import { CONSENT_TEXT, decrypt, newToken, sha256 } from '../services/biometric.js';
import { loadRecipients, loadFields, publicField, finalizeIfComplete } from '../services/documents.js';
import { contactForSigner, loadSavedValues, saveSignerValues, deleteFiles } from '../services/savedValues.js';
import { findSignerSession, normalizeCnic } from './signerApp.js';
import { EMPLOYEE_FIELD_TYPES, PRINT_FIELD_TYPES, employeeValue, printFieldLabel } from '../services/fieldTypes.js';
import { resolveVariables } from '../services/variables.js';

const SIGN_IMAGE_TYPES = ['SIGNATURE', 'INITIALS', 'THUMBPRINT', 'FINGERPRINT', 'LEFT_THUMBPRINT', 'RIGHT_THUMBPRINT', 'PROFILE_PHOTO'];
import { loadsForSigning, upsertFromSigning, deleteStoredFiles } from '../services/employeeBiometrics.js';

// Public routes, authorised only by the random token in the signing link
// (plus the optional access code set by the sender).
export const signRouter = Router();

signRouter.use(rateLimit({ windowMs: 60 * 1000, limit: 120, standardHeaders: true, legacyHeaders: false }));
const codeLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 20, standardHeaders: true, legacyHeaders: false });

const tokenSchema = z.string().regex(/^[A-Za-z0-9_-]{20,100}$/);

/** Resolve the signer from the link token and check the access code. Sets req.signer and req.doc. */
async function loadSigner(req, res, next) {
  const token = parse(tokenSchema, req.params.token);
  const { rows } = await query(
    `SELECT r.*, d.title AS doc_title, d.status AS doc_status, d.page_count, d.signing_order, d.owner_id AS doc_owner_id,
            d.original_file, d.final_file, d.original_sha256
       FROM recipients r JOIN documents d ON d.id = r.document_id
      WHERE r.token = $1`,
    [token],
  );
  const signer = rows[0];
  if (!signer) throw notFound('This signing link is invalid or no longer active');
  if (signer.access_code_hash) {
    const code = String(req.get('x-access-code') || '');
    if (!code) throw new HttpError(401, 'Access code required', { needsAccessCode: true });
    if (!(await bcrypt.compare(code, signer.access_code_hash))) {
      throw new HttpError(401, 'Incorrect access code', { needsAccessCode: true });
    }
  }
  req.signer = signer;
  next();
}

/**
 * When the signer uses the signer app, the audit trail records the employee and the staff member
 * who unlocked the app. The app sends its session token; it must belong to this signer.
 */
async function signerAppDetails(req, s) {
  const session = await findSignerSession(String(req.get('x-signer-app') || ''));
  if (!session) return undefined;
  const same = s.employee_id ? s.employee_id === session.id : !!(s.email && session.email && s.email.toLowerCase() === session.email.toLowerCase());
  if (!same) return undefined;
  return {
    employee: { code: session.employee_code, name: session.full_name, cnic: session.cnic },
    unlockedBy: { name: session.unlocked_by_name, email: session.unlocked_by_email },
  };
}

/** The signer's employee record: the employee the agreement is for, else the employee with their email. */
async function employeeForSigner(s) {
  if (s.employee_id) return (await query('SELECT * FROM employees WHERE id = $1', [s.employee_id])).rows[0] || null;
  if (s.email) return (await query('SELECT * FROM employees WHERE lower(email) = lower($1)', [s.email])).rows[0] || null;
  return null;
}

/** Values for this signer's employee fields that come from their employee record ({ type: value }). */
function employeeValuesFrom(employee, fields) {
  if (!employee) return {};
  const types = [...new Set(fields.map((f) => f.type).filter((t) => EMPLOYEE_FIELD_TYPES.includes(t)))];
  return Object.fromEntries(types.map((t) => [t, employeeValue(t, employee)]).filter(([, v]) => v));
}

/** What {{variables}} in a field's text are filled in from, for this signer. */
const variableContext = (s, employee, signDate) =>
  ({ employee, signDate, signerName: s.name, documentTitle: s.doc_title });

const actor = (s) => `${s.name}${s.email ? ` <${s.email}>` : ''}`;

async function signingState(signer) {
  const recipients = await loadRecipients(signer.document_id);
  const waitingFor = signer.signing_order
    ? recipients.filter((r) => r.sort_order < signer.sort_order && r.status !== 'SIGNED').map((r) => r.name)
    : [];
  return { recipients, waitingFor };
}

signRouter.get('/:token', codeLimiter, loadSigner, async (req, res) => {
  const s = req.signer;
  if (s.status === 'PENDING' && s.doc_status === 'SENT') {
    await tx(async (c) => {
      const u = await c.query(
        `UPDATE recipients SET status = 'VIEWED', viewed_at = now() WHERE id = $1 AND status = 'PENDING' RETURNING id`, [s.id]);
      // Only the request that actually changed the status logs the event (no duplicates on parallel loads).
      if (u.rowCount) await logEvent({ documentId: s.document_id, recipientId: s.id, actor: actor(s), action: 'Document opened by signer', req }, c);
    });
    s.status = 'VIEWED';
  }
  const { recipients, waitingFor } = await signingState(s);
  const fields = (await loadFields(s.document_id)).filter((f) => f.recipient_id === s.id);
  const emp = await employeeForSigner(s);
  const previewContext = variableContext(s, emp, new Date().toISOString().slice(0, 10));
  const employeePrints = emp ? await loadsForSigning(emp.id, fields.map((f) => f.type)) : {};
  const canSign = s.doc_status === 'SENT' && ['PENDING', 'VIEWED'].includes(s.status) && waitingFor.length === 0;
  // Details this signer saved on an earlier document from the same sender fill in automatically.
  const contactId = canSign ? await contactForSigner({ query }, s, s.doc_owner_id) : null;
  res.set('Cache-Control', 'private, no-store');
  res.json({
    document: { title: s.doc_title, status: s.doc_status, pageCount: s.page_count, hasFinal: !!s.final_file },
    recipient: { id: s.id, name: s.name, email: s.email, status: s.status },
    // Shown in the ceremony header, to the signer about themselves. Nothing sensitive: no CNIC,
    // no salary — just enough for them to see they are signing as the right person.
    employee: emp ? { employeeCode: emp.employee_code, departmentName: emp.department_name } : null,
    signers: recipients.map((r) => ({ name: r.name, status: r.status, isYou: r.id === s.id })),
    // Variables in a prefilled value are shown resolved, so the signer reads the finished sentence.
    // The date is a preview here; the stamped value uses the date the signature is actually made.
    fields: fields.map((f) => {
      const p = publicField(f);
      return p.defaultValue ? { ...p, defaultValue: resolveVariables(p.defaultValue, previewContext) } : p;
    }),
    // Employee fields filled in from the signer's employee record; the signer can't change these.
    employeeValues: employeeValuesFrom(emp, fields),
    employeePrints,
    canSign,
    waitingFor,
    // Details can be saved for signers with an email or a contact; thumbprints never are.
    canSaveDetails: canSign && !!(s.email || s.contact_id),
    saved: contactId ? await loadSavedValues(contactId) : null,
    // Shown before a live scanner capture; the same text is recorded with each capture session.
    biometric: { consentText: CONSENT_TEXT },
  });
});

signRouter.get('/:token/file', loadSigner, async (req, res) => {
  const s = req.signer;
  const wantFinal = req.query.version === 'final';
  if (wantFinal && !s.final_file) throw notFound('The signed PDF is not ready yet');
  if (wantFinal && req.query.download) {
    await logEvent({ documentId: s.document_id, recipientId: s.id, actor: actor(s), action: 'Signed PDF downloaded by signer', req });
  }
  res.set('Content-Type', 'application/pdf');
  res.set('Cache-Control', 'private, no-store');
  const name = `${s.doc_title.replace(/[^\w.-]+/g, '_')}${wantFinal ? '-signed' : ''}.pdf`;
  res.set('Content-Disposition', `${req.query.download ? 'attachment' : 'inline'}; filename="${name}"`);
  res.send(await readFile(wantFinal ? s.final_file : s.original_file));
});

const valueSchema = z.object({
  text: z.string().max(500).optional(),
  biometricSessionId: z.string().uuid().optional(),   // a live scanner capture (see biometric sessions)
  image: z.string().max(3_000_000).optional(), // data:image/png;base64,...
  meta: z.object({
    device: z.string().max(80).optional(),
    quality: z.number().min(0).max(100).optional(),
    nfiq: z.number().int().min(0).max(5).optional(),
    capturedAt: z.string().max(40).optional(),
    method: z.enum(['device', 'upload', 'draw', 'type', 'saved']).optional(),
  }).optional(),
});
const submitSchema = z.object({
  consent: z.literal(true, { message: 'You must agree to sign electronically' }),
  values: z.record(z.string().uuid(), valueSchema),
  // What to do with the signer's saved details: 'all' replaces them with this document's values,
  // 'new' only fills slots with nothing saved yet (changes stay on this document), 'none' saves nothing.
  saveDetails: z.enum(['all', 'new', 'none']).default('new'),
});

/* ----------------------------------------------------------- live fingerprint capture */

const bioLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 40, standardHeaders: true, legacyHeaders: false });

/** The signer must be able to sign now. */
async function assertCanSign(s) {
  if (s.doc_status !== 'SENT') throw conflict('This document is no longer open for signing');
  if (!['PENDING', 'VIEWED'].includes(s.status)) throw conflict('You have already responded to this document');
  const { waitingFor } = await signingState(s);
  if (waitingFor.length) throw conflict(`Waiting for ${waitingFor.join(', ')} to sign first`);
}

/** A thumbprint/fingerprint field assigned to this signer. */
async function printFieldFor(s, fieldId) {
  const f = (await query('SELECT * FROM fields WHERE id = $1 AND document_id = $2', [fieldId, s.document_id])).rows[0];
  if (!f) throw notFound('Field not found');
  if (f.recipient_id !== s.id) throw forbidden('This field is assigned to another signer');
  if (!PRINT_FIELD_TYPES.includes(f.type)) throw badRequest('Only thumbprint and fingerprint fields use the scanner');
  return f;
}

async function ownSession(s, id) {
  const bs = (await query('SELECT * FROM biometric_sessions WHERE id = $1', [parse(z.string().uuid(), id)])).rows[0];
  if (!bs || bs.recipient_id !== s.id) throw notFound('Capture session not found');
  return bs;
}

/** A captured, unexpired session for this signer and document version. */
function assertCaptureReady(s, bs) {
  if (bs.document_sha256 !== s.original_sha256) {
    throw conflict('The document changed after the fingerprint was captured. Capture it again.');
  }
  if (bs.status !== 'CAPTURED' || !bs.image_enc || new Date(bs.expires_at) <= new Date()) {
    throw conflict('A fingerprint capture was already used or has expired. Capture it again.');
  }
}

/** Load scanner capture once; reuse the same image for every field of that type on this document. */
async function resolveScannerCapture(s, f, sessionId, cache, captures) {
  const hit = cache.get(sessionId);
  if (hit) {
    if (hit.type !== f.type) {
      throw badRequest(`That capture is for ${printFieldLabel(hit.type).toLowerCase()}, not ${printFieldLabel(f.type).toLowerCase()}`);
    }
    return hit;
  }
  const bs = await ownSession(s, sessionId);
  const { rows: [sf] } = await query('SELECT type FROM fields WHERE id = $1', [bs.field_id]);
  if (!sf || sf.type !== f.type) throw badRequest('That capture belongs to a different field type');
  assertCaptureReady(s, bs);
  const image = decrypt(bs.image_enc);
  const meta = {
    method: 'scanner', device: bs.device_model, serial: bs.device_serial, connectorId: bs.connector_id,
    imageSha256: bs.image_sha256, width: bs.image_width, height: bs.image_height,
    capturedAt: bs.captured_at, consentAt: bs.consent_at, biometricSessionId: bs.id,
  };
  const entry = { image, meta, type: f.type };
  cache.set(sessionId, entry);
  captures.push({ fieldId: bs.field_id, sessionId: bs.id });
  return entry;
}

const publicSession = (bs) => ({
  id: bs.id,
  fieldId: bs.field_id,
  status: bs.status,
  error: bs.error,
  device: bs.device_model ? { model: bs.device_model, serial: bs.device_serial } : null,
  imageSha256: bs.image_sha256,
  capturedAt: bs.captured_at,
  captureExpiresAt: bs.capture_expires_at,
  expiresAt: bs.expires_at,
});

/**
 * Open a capture session for one field. Needs explicit consent and a registered connector.
 * Returns a single-use capture token for the connector. Any earlier open session for the field ends.
 */
signRouter.post('/:token/biometric-sessions', bioLimiter, loadSigner, async (req, res) => {
  const s = req.signer;
  const body = parse(z.object({
    fieldId: z.string().uuid(),
    connectorId: z.string().uuid(),
    consent: z.literal(true, { message: 'Consent to fingerprint capture is required' }),
  }), req.body);
  await assertCanSign(s);
  const f = await printFieldFor(s, body.fieldId);
  const conn = (await query('SELECT id, name, revoked_at FROM biometric_connectors WHERE id = $1', [body.connectorId])).rows[0];
  if (!conn || conn.revoked_at) throw badRequest('This fingerprint connector is not registered with the server. Ask an administrator to pair it.');

  const token = newToken();
  const bs = await tx(async (c) => {
    await c.query(
      `UPDATE biometric_sessions SET status = 'CANCELLED', image_enc = NULL
        WHERE field_id = $1 AND recipient_id = $2 AND status IN ('PENDING','CAPTURED')`, [f.id, s.id]);
    const { rows } = await c.query(
      `INSERT INTO biometric_sessions (document_id, recipient_id, field_id, connector_id, document_sha256, token_hash,
          consent_text, consent_at, capture_expires_at, expires_at, ip, user_agent)
       VALUES ($1,$2,$3,$4,$5,$6,$7, now(), now() + make_interval(secs => $8::int), now() + make_interval(mins => $9::int), $10, $11)
       RETURNING *`,
      [s.document_id, s.id, f.id, conn.id, s.original_sha256, sha256(token), CONSENT_TEXT,
        config.biometric.captureSeconds, config.biometric.sessionMinutes, req.ip, String(req.get('user-agent') || '').slice(0, 300)]);
    return rows[0];
  });
  res.set('Cache-Control', 'no-store');
  res.status(201).json({ session: publicSession(bs), captureToken: token, consentText: CONSENT_TEXT });
});

/** Session status; once captured, a preview of the image (to this signer only). */
signRouter.get('/:token/biometric-sessions/:sid', loadSigner, async (req, res) => {
  const bs = await ownSession(req.signer, req.params.sid);
  res.set('Cache-Control', 'no-store');
  res.json({
    session: publicSession(bs),
    preview: bs.status === 'CAPTURED' && bs.image_enc ? toDataUrl(decrypt(bs.image_enc)) : null,
  });
});

/** Cancel (or discard before recapturing): the image is removed. */
signRouter.delete('/:token/biometric-sessions/:sid', loadSigner, async (req, res) => {
  const bs = await ownSession(req.signer, req.params.sid);
  await query(
    `UPDATE biometric_sessions SET status = 'CANCELLED', image_enc = NULL WHERE id = $1 AND status IN ('PENDING','CAPTURED')`, [bs.id]);
  res.json({ ok: true });
});

signRouter.post('/:token/submit', loadSigner, async (req, res) => {
  const s = req.signer;
  if (s.doc_status !== 'SENT') throw conflict('This document is no longer open for signing');
  if (!['PENDING', 'VIEWED'].includes(s.status)) throw conflict('You have already responded to this document');
  const { waitingFor } = await signingState(s);
  if (waitingFor.length) throw conflict(`Waiting for ${waitingFor.join(', ')} to sign first`);
  const body = parse(submitSchema, req.body);

  const fields = (await loadFields(s.document_id)).filter((f) => f.recipient_id === s.id);
  const employee = await employeeForSigner(s);
  const fromEmployee = employeeValuesFrom(employee, fields);
  const captures = [];   // scanner captures used by this submission, consumed in the transaction
  const scannerCache = new Map(); // session id → one decrypted capture reused across duplicate print fields
  const signDate = new Date().toISOString().slice(0, 10);
  const vars = variableContext(s, employee, signDate);
  const updates = [];
  for (const f of fields) {
    const v = body.values[f.id] ?? {};
    let text = null;
    let image = null;
    let meta = null;
    switch (f.type) {
      case 'SIGNATURE':
      case 'INITIALS':
      case 'THUMBPRINT':
      case 'FINGERPRINT':
      case 'LEFT_THUMBPRINT':
      case 'RIGHT_THUMBPRINT':
        if (v.biometricSessionId) {
          ({ image, meta } = await resolveScannerCapture(s, f, v.biometricSessionId, scannerCache, captures));
        } else {
          if (f.capture_policy === 'scanner' && v.image) {
            throw badRequest(`This ${printFieldLabel(f.type).toLowerCase()} must be captured with the fingerprint scanner`);
          }
          if (v.image) image = decodePng(v.image);
          if (v.meta) meta = v.meta;
        }
        if (f.required && !image) {
          throw badRequest(f.capture_policy === 'scanner'
            ? `Capture the ${printFieldLabel(f.type).toLowerCase()} with the fingerprint scanner`
            : `Please complete the ${printFieldLabel(f.type).toLowerCase()} field`);
        }
        break;
      case 'PROFILE_PHOTO':
        if (v.image) image = decodePng(v.image);
        if (v.meta) meta = v.meta;
        if (f.required && !image) throw badRequest('Please add your profile photo');
        break;
      case 'DATE':
        text = signDate; // date of signing is set by the server, not the browser
        break;
      case 'CHECKBOX':
        text = v.text === 'true' ? 'true' : 'false';
        break;
      case 'EMPLOYEE_ID':
      case 'EMPLOYEE_CODE':
      case 'EMPLOYEE_NAME':
      case 'FATHER_NAME':
      case 'CNIC':
      case 'EMAIL':
      case 'DEPARTMENT':
      case 'DESIGNATION':
      case 'JOINING_DATE': {
        // From the employee record when there is one; otherwise manual prefill or typed by the signer.
        text = fromEmployee[f.type] ?? (f.default_value || ((v.text ?? '').trim() || null));
        if (!fromEmployee[f.type] && text && f.type === 'CNIC') {
          text = normalizeCnic(text);
          if (!text) throw badRequest('Enter the CNIC as 13 digits, e.g. 12345-1234567-1');
        }
        if (!fromEmployee[f.type] && text && f.type === 'EMAIL' && !z.string().email().safeParse(text).success) {
          throw badRequest('Enter a valid email address');
        }
        if (f.required && !text) throw badRequest(`Please fill in ${f.label || f.type.toLowerCase().replace('_', ' ')}`);
        break;
      }
      default: // NAME, TEXT
        // A value the sender filled in and locked is stamped as given, whatever the browser sends.
        text = f.locked && f.default_value ? f.default_value : (v.text ?? '').trim() || null;
        // {{variables}} are filled in from the employee record as it stands right now. Only the
        // sender can write them: a value the signer typed is stamped literally.
        if (text && f.default_value && text === f.default_value) text = resolveVariables(text, vars);
        if (f.required && !text) throw badRequest(`Please fill in ${f.label || f.type.toLowerCase()}`);
    }
    updates.push({ f, text, image, meta });
  }

  const saved = [];
  for (const u of updates) saved.push({ ...u, file: u.image ? await saveFile('images', 'png', u.image) : null });

  const signerApp = await signerAppDetails(req, s);
  const thumbprints = saved.filter((u) => PRINT_FIELD_TYPES.includes(u.f.type) && u.file).map((u) => ({ type: u.f.type, ...(u.meta ?? {}) }));
  const emp = await employeeForSigner(s);
  let savedDetails;
  let employeeBioOldFiles = [];
  try {
    savedDetails = await tx(async (c) => {
    // Re-check status inside the transaction to avoid double submission.
    const lock = await c.query(
      `UPDATE recipients SET status = 'SIGNED', signed_at = now(), signer_ip = $2, signer_user_agent = $3
        WHERE id = $1 AND status IN ('PENDING','VIEWED') RETURNING id`,
      [s.id, req.ip, String(req.get('user-agent') || '').slice(0, 500)],
    );
    if (!lock.rows[0]) throw conflict('You have already responded to this document');
    // Consume each scanner capture exactly once (a second submission or a stale session fails here).
    for (const cap of captures) {
      const used = await c.query(
        `UPDATE biometric_sessions SET status = 'CONSUMED', consumed_at = now(), image_enc = NULL
          WHERE id = $1 AND recipient_id = $2 AND field_id = $3 AND status = 'CAPTURED' AND expires_at > now()
          RETURNING id`, [cap.sessionId, s.id, cap.fieldId]);
      if (!used.rowCount) throw conflict('A fingerprint capture was already used or has expired. Capture it again.');
    }
    const sessionFor = new Map(captures.map((cap) => [cap.fieldId, cap.sessionId]));
    for (const u of saved) {
      await c.query(
        'UPDATE fields SET value_text = $2, value_file = $3, value_meta = $4, filled_at = now(), biometric_session_id = $5 WHERE id = $1',
        [u.f.id, u.text, u.file, u.meta, u.meta?.biometricSessionId ?? sessionFor.get(u.f.id) ?? null],
      );
    }
    await logEvent({
      documentId: s.document_id, recipientId: s.id, actor: actor(s), action: 'Document signed', req,
      details: {
        fields: saved.length,
        thumbprints,
        // How each signature/initials was produced: draw, type or saved (reused from the signer's saved copy)
        signatureMethods: saved.filter((u) => u.file && !PRINT_FIELD_TYPES.includes(u.f.type)).map((u) => ({ type: u.f.type, method: u.meta?.method ?? 'draw' })),
        consent: true,
        savedDetails: body.saveDetails,
        signerApp,
      },
    }, c);
    if (emp?.id) {
      employeeBioOldFiles = await upsertFromSigning(c, emp.id, { documentId: s.document_id, updates: saved });
    }
    if (body.saveDetails === 'none') return null;
    const contactId = await contactForSigner(c, s, s.doc_owner_id, { create: true });
    if (!contactId) return null;
    return saveSignerValues(c, { contactId, documentId: s.document_id, updates: saved, mode: body.saveDetails });
    });
  } catch (e) {
    // Nothing was recorded: remove the images stored for this attempt.
    await deleteFiles(saved.map((u) => u.file).filter(Boolean)).catch(() => {});
    throw e;
  }
  if (savedDetails?.oldFiles.length) await deleteFiles(savedDetails.oldFiles);
  if (employeeBioOldFiles.length) await deleteStoredFiles(employeeBioOldFiles);

  let completed = false;
  try {
    completed = await finalizeIfComplete(s.document_id);
  } catch {
    // The signature is recorded; sealing can be retried by the owner.
  }
  res.json({ ok: true, completed, savedDetails: savedDetails?.count ?? 0 });
});

signRouter.post('/:token/decline', loadSigner, async (req, res) => {
  const s = req.signer;
  if (s.doc_status !== 'SENT' || !['PENDING', 'VIEWED'].includes(s.status)) throw conflict('This document can no longer be declined');
  const { reason } = parse(z.object({ reason: z.string().trim().max(500).optional() }), req.body ?? {});
  const signerApp = await signerAppDetails(req, s);
  await tx(async (c) => {
    await c.query(`UPDATE recipients SET status = 'DECLINED', decline_reason = $2, signer_ip = $3 WHERE id = $1`, [s.id, reason || null, req.ip]);
    await c.query(`UPDATE documents SET status = 'DECLINED', updated_at = now() WHERE id = $1`, [s.document_id]);
    await logEvent({ documentId: s.document_id, recipientId: s.id, actor: actor(s), action: 'Signer declined', req, details: { reason, signerApp } }, c);
  });
  res.json({ ok: true });
});
