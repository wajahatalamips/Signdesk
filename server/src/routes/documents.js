import crypto from 'node:crypto';
import { Router } from 'express';
import multer from 'multer';
import bcrypt from 'bcryptjs';
import { z } from 'zod';
import { config } from '../config.js';
import { query, tx } from '../db.js';
import { requireAuth, isSuperAdmin } from '../auth.js';
import { logActivity } from '../services/activity.js';
import { parse, badRequest, notFound, conflict } from '../http.js';
import { logEvent, getEvents, verifyChain } from '../services/audit.js';
import { inspectPdf } from '../services/pdf.js';
import { saveFile, readFile, deleteFile, sha256 } from '../services/storage.js';
import {
  loadDocument, loadRecipients, loadFields, publicDocument, publicField, signingLink, finalizeIfComplete,
} from '../services/documents.js';

export const documentsRouter = Router();
export { upload as pdfUpload };
documentsRouter.use(requireAuth);

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: config.maxUploadMb * 1024 * 1024, files: 1 },
});

const ownerActor = (u) => `${u.name} <${u.email}>`;
const uuid = z.string().uuid();

/** Load a document owned by the current user or 404. Used for every change. */
async function ownDocument(req) {
  const id = parse(uuid, req.params.id);
  const doc = await loadDocument(id);
  if (!doc || doc.owner_id !== req.user.id) throw notFound('Document not found');
  return doc;
}

/**
 * Load a document the current user may *read*: their own, or any document for a Super admin
 * (read-only). Super admin access to someone else's document is recorded in the activity log.
 */
async function readableDocument(req, { logAs } = {}) {
  const id = parse(uuid, req.params.id);
  const doc = await loadDocument(id);
  if (!doc) throw notFound('Document not found');
  if (doc.owner_id === req.user.id) return doc;
  if (!isSuperAdmin(req.user)) throw notFound('Document not found');
  if (logAs) {
    await logActivity({ user: req.user, action: logAs, req, target: { type: 'document', id: doc.id, label: doc.title } });
  }
  return doc;
}

const publicRecipient = (r, { includeLink = true } = {}) => ({
  id: r.id,
  name: r.name,
  email: r.email,
  order: r.sort_order,
  color: r.color,
  status: r.status,
  hasAccessCode: !!r.access_code_hash,
  contactId: r.contact_id,
  roleName: r.role_name,
  // Signing links let the holder sign as that person, so only the owner gets them.
  link: includeLink ? signingLink(r.token) : null,
  viewedAt: r.viewed_at,
  signedAt: r.signed_at,
  declineReason: r.decline_reason,
});

async function fullDocument(doc, viewer) {
  const isOwner = !viewer || viewer.id === doc.owner_id;
  const [recipients, fields, owner] = await Promise.all([
    loadRecipients(doc.id),
    loadFields(doc.id),
    query('SELECT id, name, email FROM users WHERE id = $1', [doc.owner_id]).then((r) => r.rows[0]),
  ]);
  return {
    document: publicDocument(doc),
    owner: owner ? { id: owner.id, name: owner.name, email: owner.email } : null,
    access: isOwner ? 'owner' : 'read-only',
    recipients: recipients.map((r) => publicRecipient(r, { includeLink: isOwner })),
    fields: fields.map(publicField),
  };
}

documentsRouter.get('/', async (req, res) => {
  const { rows } = await query(
    `SELECT d.*,
            count(r.id)::int AS recipient_count,
            count(r.id) FILTER (WHERE r.status = 'SIGNED')::int AS signed_count
       FROM documents d LEFT JOIN recipients r ON r.document_id = d.id
      WHERE d.owner_id = $1
      GROUP BY d.id ORDER BY d.created_at DESC`,
    [req.user.id],
  );
  res.json({
    documents: rows.map((d) => ({ ...publicDocument(d), recipientCount: d.recipient_count, signedCount: d.signed_count })),
  });
});

documentsRouter.post('/', upload.single('file'), async (req, res) => {
  if (!req.file) throw badRequest('Attach a PDF file in the "file" field');
  const buf = req.file.buffer;
  if (buf.subarray(0, 5).toString('latin1') !== '%PDF-') throw badRequest('Only PDF files are supported');
  let pageCount;
  try {
    ({ pageCount } = await inspectPdf(buf));
  } catch (e) {
    if (/encrypted/i.test(String(e?.message))) throw badRequest('Password-protected PDFs are not supported');
    throw badRequest('This file could not be read as a PDF');
  }
  const title = String(req.body.title || req.file.originalname || 'Untitled').replace(/\.pdf$/i, '').slice(0, 200) || 'Untitled';
  const rel = await saveFile('documents', 'pdf', buf);
  const hash = sha256(buf);
  const doc = await tx(async (c) => {
    const { rows } = await c.query(
      `INSERT INTO documents (owner_id, title, page_count, original_file, original_sha256)
       VALUES ($1,$2,$3,$4,$5) RETURNING *`,
      [req.user.id, title, pageCount, rel, hash],
    );
    await logEvent({
      documentId: rows[0].id, actor: ownerActor(req.user), action: 'Document uploaded', req,
      details: { pages: pageCount, sha256: hash },
    }, c);
    return rows[0];
  });
  res.status(201).json(await fullDocument(doc));
});

documentsRouter.get('/:id', async (req, res) => {
  res.json(await fullDocument(await readableDocument(req, { logAs: 'Super admin viewed document' }), req.user));
});

export const FIELD_TYPES = ['SIGNATURE', 'INITIALS', 'THUMBPRINT', 'DATE', 'NAME', 'TEXT', 'CHECKBOX'];
const frac = z.number().min(0).max(1);
const setupSchema = z.object({
  title: z.string().trim().min(1).max(200),
  signingOrder: z.boolean(),
  recipients: z.array(z.object({
    key: z.string().min(1).max(64),       // existing recipient id, or a client-side temporary key
    name: z.string().trim().min(1).max(120),
    email: z.string().trim().toLowerCase().email().max(254).optional().or(z.literal('')).nullable(),
    color: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(),
    // undefined: keep existing; '': remove; otherwise set
    accessCode: z.string().max(64).optional(),
    contactId: z.string().uuid().optional().nullable(),   // picked from the contact book
    saveToContacts: z.boolean().optional(),               // add this signer to the contact book
  })).max(20),
  fields: z.array(z.object({
    recipientKey: z.string().min(1).max(64),
    type: z.enum(FIELD_TYPES),
    page: z.number().int().min(0),
    x: frac, y: frac, width: z.number().gt(0).max(1), height: z.number().gt(0).max(1),
    required: z.boolean().default(true),
    label: z.string().max(120).optional().nullable(),
    fontSize: z.number().min(4).max(72).optional().nullable(),   // points; null = automatic
    defaultValue: z.string().max(500).optional().nullable(),     // pre-filled by the sender (NAME, TEXT)
    locked: z.boolean().optional(),                              // signer cannot change defaultValue
  })).max(500),
});

/**
 * Work out which contact a signer belongs to: the one they were picked from (must be the
 * owner's), or an existing/new contact with their email when "save to contacts" is ticked.
 */
export async function resolveContact(c, ownerId, r) {
  if (r.contactId) {
    const { rows } = await c.query(
      'SELECT id FROM contacts WHERE id = $1 AND owner_id = $2 AND deleted_at IS NULL', [r.contactId, ownerId]);
    if (!rows[0]) throw badRequest('A selected contact no longer exists');
    return rows[0].id;
  }
  if (!r.email) return null;
  const found = await c.query(
    'SELECT id FROM contacts WHERE owner_id = $1 AND lower(email) = lower($2) AND deleted_at IS NULL', [ownerId, r.email]);
  if (found.rows[0]) return found.rows[0].id;
  if (!r.saveToContacts) return null;
  const { rows } = await c.query(
    'INSERT INTO contacts (owner_id, name, email) VALUES ($1,$2,$3) RETURNING id', [ownerId, r.name, r.email]);
  return rows[0].id;
}

const prefill = (f) => {
  const v = ['NAME', 'TEXT'].includes(f.type) ? (f.defaultValue ?? '').trim() || null : null;
  return [v, !!(v && f.locked)];
};

/** Replace recipients and fields of a draft in one go. */
documentsRouter.put('/:id/setup', async (req, res) => {
  const doc = await ownDocument(req);
  if (doc.status !== 'DRAFT') throw conflict('Only drafts can be edited');
  const body = parse(setupSchema, req.body);
  const keys = new Set(body.recipients.map((r) => r.key));
  if (keys.size !== body.recipients.length) throw badRequest('Duplicate recipient keys');
  for (const f of body.fields) {
    if (!keys.has(f.recipientKey)) throw badRequest('A field is assigned to an unknown recipient');
    if (f.page >= doc.page_count) throw badRequest('A field is on a page that does not exist');
    if (f.x + f.width > 1.0001 || f.y + f.height > 1.0001) throw badRequest('A field extends past the page edge');
  }

  await tx(async (c) => {
    const existing = (await c.query('SELECT id FROM recipients WHERE document_id = $1', [doc.id])).rows.map((r) => r.id);
    const keep = body.recipients.map((r) => r.key).filter((k) => existing.includes(k));
    await c.query('DELETE FROM fields WHERE document_id = $1', [doc.id]);
    await c.query('DELETE FROM recipients WHERE document_id = $1 AND NOT (id = ANY($2::uuid[]))', [doc.id, keep]);
    const idByKey = new Map();
    for (const [i, r] of body.recipients.entries()) {
      const codeHash = r.accessCode === undefined ? undefined : r.accessCode === '' ? null : await bcrypt.hash(r.accessCode, 10);
      const contactId = await resolveContact(c, req.user.id, r);
      if (existing.includes(r.key)) {
        await c.query(
          `UPDATE recipients SET name = $2, email = $3, sort_order = $4, color = COALESCE($5, color),
                  access_code_hash = CASE WHEN $6::boolean THEN $7 ELSE access_code_hash END, contact_id = $8
            WHERE id = $1`,
          [r.key, r.name, r.email || null, i + 1, r.color ?? null, codeHash !== undefined, codeHash ?? null, contactId],
        );
        idByKey.set(r.key, r.key);
      } else {
        const { rows } = await c.query(
          `INSERT INTO recipients (document_id, name, email, sort_order, color, access_code_hash, contact_id)
           VALUES ($1,$2,$3,$4,COALESCE($5,'#2563eb'),$6,$7) RETURNING id`,
          [doc.id, r.name, r.email || null, i + 1, r.color ?? null, codeHash ?? null, contactId],
        );
        idByKey.set(r.key, rows[0].id);
      }
    }
    for (const f of body.fields) {
      await c.query(
        `INSERT INTO fields (document_id, recipient_id, type, page, x, y, width, height, required, label, font_size, default_value, locked)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
        [doc.id, idByKey.get(f.recipientKey), f.type, f.page, f.x, f.y, f.width, f.height,
          f.type === 'CHECKBOX' ? false : f.required, f.label ?? null, ['NAME', 'DATE', 'TEXT'].includes(f.type) ? f.fontSize ?? null : null, ...prefill(f)],
      );
    }
    await c.query('UPDATE documents SET title = $2, signing_order = $3, updated_at = now() WHERE id = $1',
      [doc.id, body.title, body.signingOrder]);
  });
  res.json(await fullDocument(await loadDocument(doc.id)));
});

/** Activate the document and create a signing link per recipient. */
documentsRouter.post('/:id/send', async (req, res) => {
  const doc = await ownDocument(req);
  if (doc.status !== 'DRAFT') throw conflict('This document has already been sent');
  const recipients = await loadRecipients(doc.id);
  const fields = await loadFields(doc.id);
  if (!recipients.length) throw badRequest('Add at least one signer');
  for (const r of recipients) {
    if (!fields.some((f) => f.recipient_id === r.id)) throw badRequest(`${r.name} has no fields to fill in`);
  }
  await tx(async (c) => {
    for (const r of recipients) {
      await c.query('UPDATE recipients SET token = $2 WHERE id = $1', [r.id, crypto.randomBytes(32).toString('base64url')]);
    }
    await c.query(`UPDATE documents SET status = 'SENT', sent_at = now(), updated_at = now() WHERE id = $1`, [doc.id]);
    await logEvent({
      documentId: doc.id, actor: ownerActor(req.user), action: 'Signing links created', req,
      details: { signers: recipients.map((r) => r.name), signingOrder: doc.signing_order },
    }, c);
  });
  res.json(await fullDocument(await loadDocument(doc.id)));
});

/** Replace a signer's link (e.g. if it was shared with the wrong person). The old link stops working. */
documentsRouter.post('/:id/recipients/:rid/regenerate-link', async (req, res) => {
  const doc = await ownDocument(req);
  if (doc.status !== 'SENT') throw conflict('Links can only be changed while the document is out for signing');
  const rid = parse(uuid, req.params.rid);
  const { rows } = await query(
    `UPDATE recipients SET token = $3 WHERE id = $1 AND document_id = $2 AND status IN ('PENDING','VIEWED') RETURNING *`,
    [rid, doc.id, crypto.randomBytes(32).toString('base64url')],
  );
  if (!rows[0]) throw notFound('Signer not found or has already signed');
  await logEvent({ documentId: doc.id, recipientId: rid, actor: ownerActor(req.user), action: `Signing link replaced for ${rows[0].name}`, req });
  res.json(await fullDocument(doc));
});

documentsRouter.post('/:id/void', async (req, res) => {
  const doc = await ownDocument(req);
  if (doc.status !== 'SENT') throw conflict('Only documents out for signing can be voided');
  const reason = parse(z.object({ reason: z.string().max(500).optional() }), req.body ?? {}).reason;
  await tx(async (c) => {
    await c.query(`UPDATE documents SET status = 'VOIDED', updated_at = now() WHERE id = $1`, [doc.id]);
    await c.query('UPDATE recipients SET token = NULL WHERE document_id = $1', [doc.id]);
    await logEvent({ documentId: doc.id, actor: ownerActor(req.user), action: 'Document voided', req, details: { reason } }, c);
  });
  res.json(await fullDocument(await loadDocument(doc.id)));
});

/** Retry sealing if it failed earlier (all signed but not yet completed). */
documentsRouter.post('/:id/finalize', async (req, res) => {
  const doc = await ownDocument(req);
  if (doc.status !== 'SENT') throw conflict('Nothing to finalize');
  const done = await finalizeIfComplete(doc.id);
  if (!done) throw conflict('Not every signer has signed yet');
  res.json(await fullDocument(await loadDocument(doc.id)));
});

documentsRouter.delete('/:id', async (req, res) => {
  const doc = await ownDocument(req);
  const images = (await query('SELECT value_file FROM fields WHERE document_id = $1 AND value_file IS NOT NULL', [doc.id])).rows;
  await query('DELETE FROM documents WHERE id = $1', [doc.id]);
  for (const f of [doc.original_file, doc.final_file, ...images.map((i) => i.value_file)].filter(Boolean)) {
    await deleteFile(f).catch(() => {});
  }
  res.status(204).end();
});

documentsRouter.get('/:id/file', async (req, res) => {
  const doc = await readableDocument(req, { logAs: req.query.download ? 'Super admin downloaded document' : null });
  const wantFinal = req.query.version === 'final';
  if (wantFinal && !doc.final_file) throw notFound('The signed PDF is not ready yet');
  const buf = await readFile(wantFinal ? doc.final_file : doc.original_file);
  if (wantFinal && req.query.download) {
    await logEvent({ documentId: doc.id, actor: ownerActor(req.user), action: 'Signed PDF downloaded', req });
  }
  const name = `${doc.title.replace(/[^\w.-]+/g, '_')}${wantFinal ? '-signed' : ''}.pdf`;
  res.set('Content-Type', 'application/pdf');
  res.set('Cache-Control', 'private, no-store');
  res.set('Content-Disposition', `${req.query.download ? 'attachment' : 'inline'}; filename="${name}"`);
  res.send(buf);
});

documentsRouter.get('/:id/fields/:fid/image', async (req, res) => {
  const doc = await readableDocument(req);
  const fid = parse(uuid, req.params.fid);
  const { rows } = await query('SELECT value_file FROM fields WHERE id = $1 AND document_id = $2', [fid, doc.id]);
  if (!rows[0]?.value_file) throw notFound();
  res.set('Content-Type', 'image/png');
  res.set('Cache-Control', 'private, no-store');
  res.send(await readFile(rows[0].value_file));
});

documentsRouter.get('/:id/audit', async (req, res) => {
  const doc = await readableDocument(req);
  const events = await getEvents(doc.id);
  res.json({
    integrity: verifyChain(doc.id, events),
    events: events.map((e) => ({
      id: e.id, recipientId: e.recipient_id, actor: e.actor, action: e.action, ip: e.ip,
      userAgent: e.user_agent, details: e.details, createdAt: e.created_at, hash: e.hash,
    })),
  });
});
