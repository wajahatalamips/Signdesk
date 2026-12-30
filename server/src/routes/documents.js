import crypto from 'node:crypto';
import { Router } from 'express';
import multer from 'multer';
import bcrypt from 'bcryptjs';
import { z } from 'zod';
import { employeeSigner } from '../services/employeeSigners.js';
import { config } from '../config.js';
import { query, tx } from '../db.js';
import { requireAuth, requirePermission } from '../auth.js';
import { FIELD_TYPES, TEXT_FIELD_TYPES, PRINT_FIELD_TYPES } from '../services/fieldTypes.js';
import { unknownVariables, VARIABLE_NAMES } from '../services/variables.js';
import {
  can, documentAccess, documentCapabilities, DOC_LEVEL_NAME, DOCUMENT_LEVEL_SQL, documentLevelParams,
} from '../services/permissions.js';
import { logActivity } from '../services/activity.js';
import { resolveTypeId, typeIdByKey } from './documentTypes.js';
import { parse, badRequest, notFound, conflict, forbidden } from '../http.js';
import { logEvent, getEvents, verifyChain } from '../services/audit.js';
import { inspectPdf } from '../services/pdf.js';
import { saveFile, readFile, deleteFile, sha256 } from '../services/storage.js';
import { verifySealedPdf } from '../services/pdf.js';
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

/**
 * Load a document and check the current user's access to it.
 *   level: the access level needed (1 view, 2 edit, 3 manage)
 *   perm:  the permission the user's role needs for this action
 * A document the user can't see at all doesn't exist for them (404). One they can see but not
 * change this way gives 403. Opening a document only through an organisation-wide permission
 * (e.g. an Admin or Auditor) is recorded in the activity log when `logAs` is given.
 */
async function accessDocument(req, { level = 1, perm, logAs } = {}) {
  const doc = await loadDocument(parse(uuid, req.params.id));
  if (!doc) throw notFound('Document not found');
  const access = await documentAccess(req.user, doc);
  if (access.level < 1) throw notFound('Document not found');
  if (access.level < level || (perm && !can(req.user, perm))) {
    throw forbidden("You don't have permission to do this with this document");
  }
  if (logAs && access.via === 'org') {
    await logActivity({ user: req.user, action: logAs, req, target: { type: 'document', id: doc.id, label: doc.title } });
  }
  doc.access = access;
  return doc;
}

/** The team new documents belong to: the one asked for (if the user is in it), else their only team. */
function teamFor(user, requested) {
  if (requested && user.team_ids.includes(requested)) return requested;
  return user.team_ids.length === 1 ? user.team_ids[0] : null;
}
export { teamFor };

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
  // A signer picked from the employee list (or the employee an agreement is for).
  employee: r.employee_id ? { id: r.employee_id, code: r.employee_code ?? null, name: r.employee_name ?? null } : null,
  // Signs only in the SignDesk Signer app: there is no link to share.
  signerAppOnly: !!r.signer_app_only,
  // Signing links let the holder sign as that person, so only the owner gets them (including employee signers).
  link: includeLink ? signingLink(r.token) : null,
  viewedAt: r.viewed_at,
  signedAt: r.signed_at,
  declineReason: r.decline_reason,
});

async function fullDocument(doc, viewer) {
  const access = doc.access ?? await documentAccess(viewer, doc);
  const capabilities = documentCapabilities(viewer, doc, access.level);
  const [recipients, fields, owner, team, employee] = await Promise.all([
    loadRecipients(doc.id),
    loadFields(doc.id),
    query('SELECT id, name, email FROM users WHERE id = $1', [doc.owner_id]).then((r) => r.rows[0]),
    doc.team_id ? query('SELECT id, name FROM teams WHERE id = $1', [doc.team_id]).then((r) => r.rows[0]) : null,
    doc.employee_id ? query('SELECT id, employee_code, full_name FROM employees WHERE id = $1', [doc.employee_id]).then((r) => r.rows[0]) : null,
  ]);
  return {
    document: publicDocument(doc),
    owner: owner ? { id: owner.id, name: owner.name, email: owner.email } : null,
    team: team ?? null,
    employee: employee ? { id: employee.id, employeeCode: employee.employee_code, fullName: employee.full_name } : null,
    access: { level: DOC_LEVEL_NAME[access.level], via: access.via, isOwner: access.via === 'owner', can: capabilities },
    // Signing links let the holder sign as that person: only for people who may send.
    recipients: recipients.map((r) => publicRecipient(r, { includeLink: capabilities.send })),
    fields: fields.map(publicField),
  };
}

/**
 * Every document the user can see, flagged so the app can show "My documents", "Shared with me",
 * "Team" and (with organisation-wide access) "All".
 */
documentsRouter.get('/', async (req, res) => {
  const { rows } = await query(
    `SELECT * FROM (
       SELECT d.*, o.name AS owner_name, o.email AS owner_email, tm.name AS team_name,
              ${DOCUMENT_LEVEL_SQL} AS access_level,
              EXISTS (SELECT 1 FROM document_access a WHERE a.document_id = d.id
                        AND (a.user_id = $1 OR a.team_id = ANY($2::uuid[]))) AS shared_with_me,
              (SELECT count(*)::int FROM recipients r WHERE r.document_id = d.id) AS recipient_count,
              (SELECT count(*)::int FROM recipients r WHERE r.document_id = d.id AND r.status = 'SIGNED') AS signed_count
         FROM documents d JOIN users o ON o.id = d.owner_id LEFT JOIN teams tm ON tm.id = d.team_id
     ) x
     WHERE x.access_level > 0
     ORDER BY x.updated_at DESC
     LIMIT 2000`,
    documentLevelParams(req.user),
  );
  res.json({
    documents: rows.map((d) => ({
      ...publicDocument(d),
      recipientCount: d.recipient_count,
      signedCount: d.signed_count,
      owner: { id: d.owner_id, name: d.owner_name, email: d.owner_email },
      team: d.team_id ? { id: d.team_id, name: d.team_name } : null,
      access: DOC_LEVEL_NAME[d.access_level],
      isOwner: d.owner_id === req.user.id,
      sharedWithMe: d.shared_with_me && d.owner_id !== req.user.id,
      inMyTeam: !!d.team_id && req.user.team_ids.includes(d.team_id) && d.owner_id !== req.user.id,
    })),
  });
});

documentsRouter.post('/', requirePermission('documents.create'), upload.single('file'), async (req, res) => {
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
  // An agreement for an employee: linked to them, with the employee already added as the signer.
  let employee = null;
  if (req.body.employeeId) {
    if (!can(req.user, 'employees.manage')) throw forbidden("You can't upload agreements for employees");
    const id = parse(z.string().uuid(), req.body.employeeId);
    employee = (await query('SELECT * FROM employees WHERE id = $1', [id])).rows[0];
    if (!employee) throw notFound('Employee not found');
  }
  let typeId = await resolveTypeId(req.body.typeId);
  if (typeId === undefined && employee) typeId = await typeIdByKey('EMPLOYEE_AGREEMENT');
  const title = String(req.body.title || req.file.originalname || 'Untitled').replace(/\.pdf$/i, '').slice(0, 200) || 'Untitled';
  const rel = await saveFile('documents', 'pdf', buf);
  const hash = sha256(buf);
  const doc = await tx(async (c) => {
    const { rows } = await c.query(
      `INSERT INTO documents (owner_id, title, page_count, original_file, original_sha256, team_id, employee_id, type_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
      [req.user.id, title, pageCount, rel, hash, teamFor(req.user, req.body.teamId), employee?.id ?? null, typeId ?? null],
    );
    if (employee) {
      await c.query('INSERT INTO recipients (document_id, name, email, sort_order, employee_id) VALUES ($1,$2,$3,1,$4)', [rows[0].id, employee.full_name, employee.email, employee.id]);
    }
    await logEvent({
      documentId: rows[0].id, actor: ownerActor(req.user), action: 'Document uploaded', req,
      details: { pages: pageCount, sha256: hash, ...(employee ? { employee: employee.employee_code } : {}) },
    }, c);
    return rows[0];
  });
  res.status(201).json(await fullDocument(doc, req.user));
});

documentsRouter.get('/:id', async (req, res) => {
  res.json(await fullDocument(await accessDocument(req, { logAs: 'Viewed document (organisation access)' }), req.user));
});

export { FIELD_TYPES };
const frac = z.number().min(0).max(1);
const setupSchema = z.object({
  title: z.string().trim().min(1).max(200),
  signingOrder: z.boolean(),
  typeId: z.string().uuid().optional().nullable(),
  recipients: z.array(z.object({
    key: z.string().min(1).max(64),       // existing recipient id, or a client-side temporary key
    name: z.string().trim().min(1).max(120),
    email: z.string().trim().toLowerCase().email().max(254).optional().or(z.literal('')).nullable(),
    color: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(),
    // undefined: keep existing; '': remove; otherwise set
    accessCode: z.string().max(64).optional(),
    contactId: z.string().uuid().optional().nullable(),   // picked from the contact book
    saveToContacts: z.boolean().optional(),               // add this signer to the contact book
    employeeId: z.string().uuid().optional().nullable(),  // picked from the employee list
  })).max(20),
  fields: z.array(z.object({
    recipientKey: z.string().min(1).max(64),
    type: z.enum(FIELD_TYPES),
    page: z.number().int().min(0),
    x: frac, y: frac, width: z.number().gt(0).max(1), height: z.number().gt(0).max(1),
    required: z.boolean().default(true),
    label: z.string().max(120).optional().nullable(),
    fontSize: z.number().min(4).max(72).optional().nullable(),   // points; null = automatic
    fontMin: z.number().min(4).max(72).optional().nullable(),    // smallest size shrink-to-fit may use
    align: z.enum(['left', 'center', 'right']).optional(),       // horizontal alignment in the field box
    defaultValue: z.string().max(500).optional().nullable(),     // pre-filled by the sender (NAME, TEXT)
    locked: z.boolean().optional(),                              // signer cannot change defaultValue
    capturePolicy: z.enum(['scanner']).optional().nullable(),    // thumbprint/fingerprint: live scanner only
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

/** Change a document's type. Only a label, so allowed in any status for people who can edit or manage it. */
documentsRouter.put('/:id/type', async (req, res) => {
  const doc = await accessDocument(req, { level: 2 });
  if (!can(req.user, 'documents.edit') && !can(req.user, 'documents.send')) throw forbidden("You can't change this document");
  const typeId = await resolveTypeId(req.body?.typeId ?? null);
  if (typeId === (doc.type_id ?? null)) return res.json(await fullDocument(doc, req.user));
  const name = typeId ? (await query('SELECT name FROM document_types WHERE id = $1', [typeId])).rows[0].name : null;
  await tx(async (c) => {
    await c.query('UPDATE documents SET type_id = $2, updated_at = now() WHERE id = $1', [doc.id, typeId]);
    await logEvent({ documentId: doc.id, actor: ownerActor(req.user), action: 'Document type changed', req, details: { type: name } }, c);
  });
  res.json(await fullDocument(await loadDocument(doc.id), req.user));
});

/** Replace recipients and fields of a draft in one go. */
documentsRouter.put('/:id/setup', async (req, res) => {
  const doc = await accessDocument(req, { level: 2, perm: 'documents.edit' });
  if (doc.status !== 'DRAFT') throw conflict('Only drafts can be edited');
  const body = parse(setupSchema, req.body);
  const typeId = await resolveTypeId(body.typeId);
  const keys = new Set(body.recipients.map((r) => r.key));
  if (keys.size !== body.recipients.length) throw badRequest('Duplicate recipient keys');
  for (const f of body.fields) {
    if (!keys.has(f.recipientKey)) throw badRequest('A field is assigned to an unknown recipient');
    if (f.page >= doc.page_count) throw badRequest('A field is on a page that does not exist');
    if (f.x + f.width > 1.0001 || f.y + f.height > 1.0001) throw badRequest('A field extends past the page edge');
    // Catch a mistyped variable here, where the sender can fix it, rather than in front of a signer.
    const bad = unknownVariables(f.defaultValue);
    if (bad.length) {
      throw badRequest(`${bad.map((n) => `{{${n}}}`).join(', ')} ${bad.length > 1 ? 'are not variables' : 'is not a variable'}. Available: ${VARIABLE_NAMES.map((n) => `{{${n}}}`).join(', ')}`);
    }
  }

  await tx(async (c) => {
    const current = new Map((await c.query('SELECT id, employee_id, signer_app_only FROM recipients WHERE document_id = $1', [doc.id])).rows.map((r) => [r.id, r]));
    const existing = [...current.keys()];
    const keep = body.recipients.map((r) => r.key).filter((k) => existing.includes(k));
    await c.query('DELETE FROM fields WHERE document_id = $1', [doc.id]);
    await c.query('DELETE FROM recipients WHERE document_id = $1 AND NOT (id = ANY($2::uuid[]))', [doc.id, keep]);
    const idByKey = new Map();
    for (const [i, r] of body.recipients.entries()) {
      const before = current.get(r.key);
      // An employee signer: name from the employee record, no email or access code. Picked in the editor, they
      // sign only in the Signer app; an agreement from the Employees page keeps its link as before.
      // employeeId left out (older pages): keep the signer's current employee link; null removes it.
      const employeeId = r.employeeId === undefined ? before?.employee_id ?? null : r.employeeId;
      const emp = employeeId ? await employeeSigner(c, employeeId, { allowInactive: before?.employee_id === employeeId }) : null;
      const appOnly = emp ? (before?.employee_id === emp.id ? before.signer_app_only : true) : false;
      const name = emp ? emp.full_name : r.name;
      const email = appOnly ? null : r.email || null;
      let codeHash = r.accessCode === undefined ? undefined : r.accessCode === '' ? null : await bcrypt.hash(r.accessCode, 10);
      if (appOnly) codeHash = null;
      // Signers' contacts live in the document owner's contact book, whoever edits the draft.
      const contactId = emp ? null : await resolveContact(c, doc.owner_id, r);
      if (before) {
        await c.query(
          `UPDATE recipients SET name = $2, email = $3, sort_order = $4, color = COALESCE($5, color),
                  access_code_hash = CASE WHEN $6::boolean THEN $7 ELSE access_code_hash END, contact_id = $8,
                  employee_id = $9, signer_app_only = $10
            WHERE id = $1`,
          [r.key, name, email, i + 1, r.color ?? null, codeHash !== undefined, codeHash ?? null, contactId, emp?.id ?? null, appOnly],
        );
        idByKey.set(r.key, r.key);
      } else {
        const { rows } = await c.query(
          `INSERT INTO recipients (document_id, name, email, sort_order, color, access_code_hash, contact_id, employee_id, signer_app_only)
           VALUES ($1,$2,$3,$4,COALESCE($5,'#2563eb'),$6,$7,$8,$9) RETURNING id`,
          [doc.id, name, email, i + 1, r.color ?? null, codeHash ?? null, contactId, emp?.id ?? null, appOnly],
        );
        idByKey.set(r.key, rows[0].id);
      }
    }
    for (const f of body.fields) {
      await c.query(
        `INSERT INTO fields (document_id, recipient_id, type, page, x, y, width, height, required, label, font_size, font_min, align, default_value, locked, capture_policy)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)`,
        [doc.id, idByKey.get(f.recipientKey), f.type, f.page, f.x, f.y, f.width, f.height,
          f.type === 'CHECKBOX' ? false : f.required, f.label ?? null, TEXT_FIELD_TYPES.includes(f.type) ? f.fontSize ?? null : null,
          TEXT_FIELD_TYPES.includes(f.type) ? f.fontMin ?? null : null, f.align ?? 'left', ...prefill(f),
          PRINT_FIELD_TYPES.includes(f.type) ? f.capturePolicy ?? null : null],
      );
    }
    await c.query(`UPDATE documents SET title = $2, signing_order = $3,
                     type_id = CASE WHEN $4 THEN $5::uuid ELSE type_id END, updated_at = now() WHERE id = $1`,
      [doc.id, body.title, body.signingOrder, typeId !== undefined, typeId ?? null]);
  });
  res.json(await fullDocument(await loadDocument(doc.id), req.user));
});

/** Activate the document and create a signing link per recipient. */
documentsRouter.post('/:id/send', async (req, res) => {
  const doc = await accessDocument(req, { level: 2, perm: 'documents.send' });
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
  res.json(await fullDocument(await loadDocument(doc.id), req.user));
});

/** Replace a signer's link (e.g. if it was shared with the wrong person). The old link stops working. */
documentsRouter.post('/:id/recipients/:rid/regenerate-link', async (req, res) => {
  const doc = await accessDocument(req, { level: 2, perm: 'documents.send' });
  if (doc.status !== 'SENT') throw conflict('Links can only be changed while the document is out for signing');
  const rid = parse(uuid, req.params.rid);
  const { rows } = await query(
    `UPDATE recipients SET token = $3 WHERE id = $1 AND document_id = $2 AND status IN ('PENDING','VIEWED') RETURNING *`,
    [rid, doc.id, crypto.randomBytes(32).toString('base64url')],
  );
  if (!rows[0]) throw notFound('Signer not found or has already signed');
  await logEvent({ documentId: doc.id, recipientId: rid, actor: ownerActor(req.user), action: `Signing link replaced for ${rows[0].name}`, req });
  res.json(await fullDocument(doc, req.user));
});

documentsRouter.post('/:id/void', async (req, res) => {
  const doc = await accessDocument(req, { level: 3, perm: 'documents.void' });
  if (doc.status !== 'SENT') throw conflict('Only documents out for signing can be voided');
  const reason = parse(z.object({ reason: z.string().max(500).optional() }), req.body ?? {}).reason;
  await tx(async (c) => {
    await c.query(`UPDATE documents SET status = 'VOIDED', updated_at = now() WHERE id = $1`, [doc.id]);
    await c.query('UPDATE recipients SET token = NULL WHERE document_id = $1', [doc.id]);
    await logEvent({ documentId: doc.id, actor: ownerActor(req.user), action: 'Document voided', req, details: { reason } }, c);
  });
  res.json(await fullDocument(await loadDocument(doc.id), req.user));
});

/** Retry sealing if it failed earlier (all signed but not yet completed). */
documentsRouter.post('/:id/finalize', async (req, res) => {
  const doc = await accessDocument(req, { level: 2, perm: 'documents.send' });
  if (doc.status !== 'SENT') throw conflict('Nothing to finalize');
  const done = await finalizeIfComplete(doc.id);
  if (!done) throw conflict('Not every signer has signed yet');
  res.json(await fullDocument(await loadDocument(doc.id), req.user));
});

documentsRouter.delete('/:id', async (req, res) => {
  const doc = await accessDocument(req, { level: 3, perm: 'documents.delete' });
  const images = (await query('SELECT value_file FROM fields WHERE document_id = $1 AND value_file IS NOT NULL', [doc.id])).rows;
  await query('DELETE FROM documents WHERE id = $1', [doc.id]);
  for (const f of [doc.original_file, doc.final_file, ...images.map((i) => i.value_file)].filter(Boolean)) {
    await deleteFile(f).catch(() => {});
  }
  res.status(204).end();
});

documentsRouter.get('/:id/file', async (req, res) => {
  const download = !!req.query.download;
  const doc = await accessDocument(req, {
    perm: download ? 'documents.download' : undefined,
    logAs: download ? 'Downloaded document (organisation access)' : null,
  });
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
  const doc = await accessDocument(req);
  const fid = parse(uuid, req.params.fid);
  const { rows } = await query('SELECT value_file FROM fields WHERE id = $1 AND document_id = $2', [fid, doc.id]);
  if (!rows[0]?.value_file) throw notFound();
  res.set('Content-Type', 'image/png');
  res.set('Cache-Control', 'private, no-store');
  res.send(await readFile(rows[0].value_file));
});

documentsRouter.get('/:id/audit', async (req, res) => {
  const doc = await accessDocument(req);
  const events = await getEvents(doc.id);
  let seal = null;
  if (doc.final_file) {
    const buf = await readFile(doc.final_file);
    seal = { ...verifySealedPdf(buf), sha256Matches: sha256(buf) === doc.final_sha256 };
  }
  res.json({
    integrity: verifyChain(doc.id, events),
    seal,
    events: events.map((e) => ({
      id: e.id, recipientId: e.recipient_id, actor: e.actor, action: e.action, ip: e.ip,
      userAgent: e.user_agent, details: e.details, createdAt: e.created_at, hash: e.hash,
    })),
  });
});

/* ---------------------------------------------------------------- sharing */

const LEVELS = ['view', 'edit', 'manage'];

/** Who has access to a document besides its owner, and which team it belongs to. */
documentsRouter.get('/:id/access', async (req, res) => {
  const doc = await accessDocument(req);
  res.json(await accessList('document_access', 'document_id', doc.id, doc.team_id));
});

/** Replace the document's team and shares. Needs Manage access and the documents.share permission. */
documentsRouter.put('/:id/access', async (req, res) => {
  const doc = await accessDocument(req, { level: 3, perm: 'documents.share' });
  const body = parse(z.object({
    teamId: z.string().uuid().nullable(),
    shares: z.array(shareSchema(LEVELS)).max(200),
  }), req.body);
  const shares = await validateShares(body.shares, doc.owner_id, body.teamId);
  await tx(async (c) => {
    await c.query('UPDATE documents SET team_id = $2, updated_at = now() WHERE id = $1', [doc.id, body.teamId]);
    await c.query('DELETE FROM document_access WHERE document_id = $1', [doc.id]);
    for (const sh of shares) {
      await c.query(
        'INSERT INTO document_access (document_id, user_id, team_id, level, granted_by) VALUES ($1,$2,$3,$4,$5)',
        [doc.id, sh.userId ?? null, sh.teamId ?? null, sh.level, req.user.id]);
    }
    await logEvent({
      documentId: doc.id, actor: ownerActor(req.user), action: 'Access changed', req,
      details: { team: shares.teamName ?? null, shares: shares.map((sh) => `${sh.label}: ${sh.level}`) },
    }, c);
  });
  res.json(await accessList('document_access', 'document_id', doc.id, body.teamId));
});

export const shareSchema = (levels) => z.object({
  userId: z.string().uuid().optional(),
  teamId: z.string().uuid().optional(),
  level: z.enum(levels),
}).refine((s) => !!s.userId !== !!s.teamId, 'Each share is for one person or one team');

/**
 * Check that shared-with users and teams exist (users active, not the owner) and that no one is
 * listed twice. Returns the shares with a display label; .teamName is the document team's name.
 */
export async function validateShares(shares, ownerId, teamId) {
  const userIds = shares.filter((s) => s.userId).map((s) => s.userId);
  const teamIds = [...shares.filter((s) => s.teamId).map((s) => s.teamId), ...(teamId ? [teamId] : [])];
  if (new Set(userIds).size !== userIds.length) throw badRequest('A person is listed twice');
  if (userIds.includes(ownerId)) throw badRequest('The owner already has full access');
  const users = new Map((await query('SELECT id, name, email FROM users WHERE id = ANY($1::uuid[]) AND disabled_at IS NULL', [userIds])).rows.map((u) => [u.id, u]));
  const teams = new Map((await query('SELECT id, name FROM teams WHERE id = ANY($1::uuid[])', [teamIds])).rows.map((t) => [t.id, t]));
  const out = shares.map((sh) => {
    if (sh.userId && !users.has(sh.userId)) throw badRequest('A person you shared with no longer has an active account');
    if (sh.teamId && !teams.has(sh.teamId)) throw badRequest('A team you shared with no longer exists');
    return { ...sh, label: sh.userId ? users.get(sh.userId).email : `team ${teams.get(sh.teamId).name}` };
  });
  const teamShares = shares.filter((s) => s.teamId).map((s) => s.teamId);
  if (new Set(teamShares).size !== teamShares.length) throw badRequest('A team is listed twice');
  if (teamId && !teams.has(teamId)) throw badRequest('That team no longer exists');
  out.teamName = teamId ? teams.get(teamId).name : null;
  return out;
}

export async function accessList(table, idCol, id, teamId) {
  const { rows } = await query(
    `SELECT a.id, a.level, a.user_id, a.team_id, u.name AS user_name, u.email AS user_email, t.name AS team_name
       FROM ${table} a LEFT JOIN users u ON u.id = a.user_id LEFT JOIN teams t ON t.id = a.team_id
      WHERE a.${idCol} = $1 ORDER BY t.name NULLS LAST, u.name`, [id]);
  const team = teamId ? (await query('SELECT id, name FROM teams WHERE id = $1', [teamId])).rows[0] ?? null : null;
  return {
    team,
    shares: rows.map((r) => ({
      id: r.id,
      level: r.level,
      user: r.user_id ? { id: r.user_id, name: r.user_name, email: r.user_email } : null,
      team: r.team_id ? { id: r.team_id, name: r.team_name } : null,
    })),
  };
}
