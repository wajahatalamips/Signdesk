import crypto from 'node:crypto';
import { Router } from 'express';
import bcrypt from 'bcryptjs';
import { z } from 'zod';
import { employeeSigner } from '../services/employeeSigners.js';
import { query, tx } from '../db.js';
import { requireAuth, requirePermission } from '../auth.js';
import {
  can, templateLevel, templateCapabilities, TPL_LEVEL_NAME, TEMPLATE_LEVEL_SQL, documentAccess,
} from '../services/permissions.js';
import { logActivity } from '../services/activity.js';
import { resolveTypeId } from './documentTypes.js';
import { parse, badRequest, notFound, forbidden } from '../http.js';
import { logEvent } from '../services/audit.js';
import { inspectPdf } from '../services/pdf.js';
import { saveFile, readFile, deleteFile, sha256 } from '../services/storage.js';
import { loadDocument, loadRecipients, loadFields, signingLink } from '../services/documents.js';
import { TEXT_FIELD_TYPES, PRINT_FIELD_TYPES } from '../services/fieldTypes.js';
import { unknownVariables, VARIABLE_NAMES } from '../services/variables.js';
import { composeTemplatePdf, STARTER_BODY } from '../services/compose.js';
import { pdfUpload, resolveContact, FIELD_TYPES, teamFor, shareSchema, validateShares, accessList } from './documents.js';

/*
 * Templates: a PDF plus fields assigned to roles ("Tenant", "Landlord", ...).
 * A template is never changed by using it: "use" copies the PDF and fields into a new,
 * independent document.
 * Access: the owner manages it; others get Use / Edit / Manage through shares (to them or their
 * teams), and "shared" makes it usable by everyone. Every action also needs the right permission.
 */

export const templatesRouter = Router();
templatesRouter.use(requireAuth);

const uuid = z.string().uuid();
const actor = (u) => `${u.name} <${u.email}>`;
const MAX_BULK = 200;

async function loadTemplate(id) {
  const { rows } = await query('SELECT * FROM templates WHERE id = $1', [id]);
  return rows[0] ?? null;
}

/**
 * Load a template and check access: `level` 1 use, 2 edit, 3 manage, and the permission `perm`.
 * Templates the user can't see don't exist for them (404).
 */
async function accessTemplate(req, { level = 1, perm } = {}) {
  const t = await loadTemplate(parse(uuid, req.params.id));
  if (!t) throw notFound('Template not found');
  t.level = await templateLevel(req.user, t);
  if (t.level < 1) throw notFound('Template not found');
  if (t.level < level) throw forbidden(level >= 3 ? 'Only people who manage this template can do this' : "You can use this template but not change it. Duplicate it to make your own copy.");
  if (perm && !can(req.user, perm)) throw forbidden("Your role doesn't allow this");
  return t;
}

const loadRoles = (id, c = { query }) =>
  c.query('SELECT * FROM template_roles WHERE template_id = $1 ORDER BY sort_order, name', [id]).then((r) => r.rows);
const loadTemplateFields = (id, c = { query }) =>
  c.query('SELECT * FROM template_fields WHERE template_id = $1 ORDER BY page, y, x', [id]).then((r) => r.rows);

const publicTemplate = (t, viewer, extra = {}) => ({
  access: { level: TPL_LEVEL_NAME[t.level ?? 0], can: templateCapabilities(viewer, t.level ?? 0) },
  id: t.id,
  title: t.title,
  description: t.description,
  pageCount: t.page_count,
  version: t.version,
  department: t.department ?? null,
  kind: t.kind ?? 'upload',
  body: t.body ?? null,
  category: t.category ?? null,
  requireLiveness: t.require_liveness ?? false,
  requireThumb: t.require_thumb ?? false,
  requireSig: t.require_sig ?? true,
  signingOrder: t.signing_order,
  shared: t.shared,
  typeId: t.type_id ?? null,
  useCount: t.use_count,
  isOwner: t.owner_id === viewer.id,
  createdAt: t.created_at,
  updatedAt: t.updated_at,
  ...extra,
});

async function fullTemplate(t, viewer) {
  const [roles, fields, owner] = await Promise.all([
    loadRoles(t.id),
    loadTemplateFields(t.id),
    query('SELECT name FROM users WHERE id = $1', [t.owner_id]).then((r) => r.rows[0]),
  ]);
  return {
    template: publicTemplate(t, viewer, { ownerName: owner?.name ?? null }),
    roles: roles.map((r) => ({ id: r.id, name: r.name, order: r.sort_order, color: r.color })),
    fields: fields.map((f) => ({
      id: f.id, roleId: f.role_id, type: f.type, page: f.page,
      x: f.x, y: f.y, width: f.width, height: f.height, required: f.required, label: f.label, fontSize: f.font_size,
      fontMin: f.font_min, align: f.align,
      defaultValue: f.default_value, locked: f.locked, capturePolicy: f.capture_policy,
    })),
  };
}

async function readPdfUpload(req) {
  if (!req.file) throw badRequest('Attach a PDF file in the "file" field');
  const buf = req.file.buffer;
  if (buf.subarray(0, 5).toString('latin1') !== '%PDF-') throw badRequest('Only PDF files are supported');
  try {
    const { pageCount } = await inspectPdf(buf);
    return { buf, pageCount };
  } catch (e) {
    if (/encrypted/i.test(String(e?.message))) throw badRequest('Password-protected PDFs are not supported');
    throw badRequest('This file could not be read as a PDF');
  }
}

/* ---------------------------------------------------------------- list / create */

templatesRouter.get('/', async (req, res) => {
  const { rows } = await query(
    `SELECT * FROM (
       SELECT t.*, u.name AS owner_name, u.disabled_at AS owner_disabled_at, ${TEMPLATE_LEVEL_SQL} AS level,
              (SELECT count(*)::int FROM template_roles r WHERE r.template_id = t.id) AS role_count,
              (SELECT count(*)::int FROM template_fields f WHERE f.template_id = t.id) AS field_count
         FROM templates t JOIN users u ON u.id = t.owner_id
     ) x
     -- A disabled owner's templates disappear for everyone else (as before), unless shared to them directly.
     WHERE x.level > 0 AND (x.owner_id = $1 OR x.owner_disabled_at IS NULL OR NOT x.shared OR x.level > 1)
     ORDER BY x.updated_at DESC`,
    [req.user.id, req.user.team_ids],
  );
  res.json({
    templates: rows.map((t) => publicTemplate(t, req.user, {
      ownerName: t.owner_name, roleCount: t.role_count, fieldCount: t.field_count,
    })),
  });
});

/*
 * Department names already in use, for the library's filters and the create dialog. Drawn from
 * both sides: the departments employees are actually in, and any a template was filed under that
 * has nobody in it yet. Anyone who can see templates can read this; it is a list of department
 * names, not of people.
 */
templatesRouter.get('/departments', async (req, res) => {
  const { rows } = await query(
    `SELECT DISTINCT d FROM (
       SELECT department AS d FROM templates WHERE department IS NOT NULL AND department <> ''
       UNION
       SELECT department_name FROM employees WHERE department_name IS NOT NULL AND department_name <> ''
     ) x ORDER BY d`);
  res.json({ departments: rows.map((r) => r.d) });
});

/**
 * Create a composed template: no upload, the agreement is written here. The PDF is rendered from
 * the body straight away so the studio has a real page to place fields on.
 */
async function createComposed(req, res) {
  const body = parse(z.object({
    title: z.string().trim().min(1).max(200),
    department: z.string().trim().max(120).optional().nullable(),
    category: z.string().trim().max(80).optional().nullable(),
    body: z.string().max(20000).optional().nullable(),
    requireLiveness: z.boolean().default(false),
    requireThumb: z.boolean().default(true),
    requireSig: z.boolean().default(true),
    typeId: z.string().uuid().optional().nullable(),
  }), req.body);
  const text = (body.body ?? '').trim() || STARTER_BODY(body.title);
  checkVariables(text, 'the document text');
  const typeId = await resolveTypeId(body.typeId);
  const { buf, pageCount } = await composeTemplatePdf(
    { title: body.title, department: body.department, category: body.category, body: text, version: 1 }, { minPages: 1 });
  const rel = await saveFile('templates', 'pdf', buf);
  const { rows } = await query(
    `INSERT INTO templates (owner_id, title, page_count, file, file_sha256, type_id, kind, body, department, category,
                            require_liveness, require_thumb, require_sig)
     VALUES ($1,$2,$3,$4,$5,$6,'composed',$7,$8,$9,$10,$11,$12) RETURNING *`,
    [req.user.id, body.title, pageCount, rel, sha256(buf), typeId ?? null, text,
      body.department || null, body.category || null, body.requireLiveness, body.requireThumb, body.requireSig],
  ).catch(async (e) => { await deleteFile(rel).catch(() => {}); throw e; });
  await query(`INSERT INTO template_roles (template_id, name, sort_order, color) VALUES ($1,'Employee',1,'#4f46e5')`, [rows[0].id]);
  await logActivity({ user: req.user, action: 'Template created', req, target: { type: 'template', id: rows[0].id, label: body.title } });
  rows[0].level = 3;
  res.status(201).json(await fullTemplate(rows[0], req.user));
}

templatesRouter.post('/', requirePermission('templates.create'), pdfUpload.single('file'), async (req, res) => {
  if (req.body?.kind === 'composed' && !req.file) return createComposed(req, res);
  const { buf, pageCount } = await readPdfUpload(req);
  const title = String(req.body.title || req.file.originalname || 'Untitled').replace(/\.pdf$/i, '').slice(0, 200) || 'Untitled';
  const typeId = await resolveTypeId(req.body.typeId);
  const rel = await saveFile('templates', 'pdf', buf);
  const { rows } = await query(
    `INSERT INTO templates (owner_id, title, page_count, file, file_sha256, type_id) VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`,
    [req.user.id, title, pageCount, rel, sha256(buf), typeId ?? null],
  );
  // Start with one role so fields can be placed straight away.
  await query(`INSERT INTO template_roles (template_id, name, sort_order, color) VALUES ($1,'Signer 1',1,'#2563eb')`, [rows[0].id]);
  await logActivity({ user: req.user, action: 'Template created', req, target: { type: 'template', id: rows[0].id, label: title } });
  rows[0].level = 3;
  res.status(201).json(await fullTemplate(rows[0], req.user));
});

/** Save one of your documents (any status) as a template: original PDF + field layout, signers become roles. */
templatesRouter.post('/from-document/:docId', requirePermission('templates.create'), async (req, res) => {
  const doc = await loadDocument(parse(uuid, req.params.docId));
  const access = doc ? await documentAccess(req.user, doc) : { level: 0 };
  if (access.level < 1) throw notFound('Document not found');
  if (access.level < 2) throw forbidden('You need edit access to this document to save it as a template');
  const [recipients, fields, buf] = await Promise.all([loadRecipients(doc.id), loadFields(doc.id), readFile(doc.original_file)]);
  const rel = await saveFile('templates', 'pdf', buf);
  const t = await tx(async (c) => {
    const { rows } = await c.query(
      `INSERT INTO templates (owner_id, title, page_count, file, file_sha256, signing_order, type_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
      [req.user.id, doc.title, doc.page_count, rel, doc.original_sha256, doc.signing_order, doc.type_id ?? null],
    );
    const roleByRecipient = new Map();
    for (const [i, r] of recipients.entries()) {
      // Signer names are personal; templates use neutral role names the owner can rename.
      const name = r.role_name || `Signer ${i + 1}`;
      const role = await c.query(
        'INSERT INTO template_roles (template_id, name, sort_order, color) VALUES ($1,$2,$3,$4) RETURNING id',
        [rows[0].id, name, i + 1, r.color],
      );
      roleByRecipient.set(r.id, role.rows[0].id);
    }
    if (!recipients.length) {
      await c.query(`INSERT INTO template_roles (template_id, name, sort_order) VALUES ($1,'Signer 1',1)`, [rows[0].id]);
    }
    for (const f of fields) {
      await c.query(
        `INSERT INTO template_fields (template_id, role_id, type, page, x, y, width, height, required, label, font_size, font_min, align, default_value, locked, capture_policy)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)`,
        [rows[0].id, roleByRecipient.get(f.recipient_id), f.type, f.page, f.x, f.y, f.width, f.height, f.required, f.label, f.font_size, f.font_min, f.align, f.default_value, f.locked, f.capture_policy],
      );
    }
    return rows[0];
  }).catch(async (e) => { await deleteFile(rel).catch(() => {}); throw e; });
  await logActivity({
    user: req.user, action: 'Template created from document', req,
    target: { type: 'template', id: t.id, label: t.title }, details: { documentId: doc.id },
  });
  t.level = 3;
  res.status(201).json(await fullTemplate(t, req.user));
});

/* ---------------------------------------------------------------- read */

templatesRouter.get('/:id', async (req, res) => {
  res.json(await fullTemplate(await accessTemplate(req), req.user));
});

templatesRouter.get('/:id/file', async (req, res) => {
  const t = await accessTemplate(req);
  res.set('Content-Type', 'application/pdf');
  res.set('Cache-Control', 'private, no-store');
  res.set('Content-Disposition', `inline; filename="${t.title.replace(/[^\w.-]+/g, '_')}.pdf"`);
  res.send(await readFile(t.file));
});

/* ---------------------------------------------------------------- edit (Edit access) */

const frac = z.number().min(0).max(1);
const setupSchema = z.object({
  title: z.string().trim().min(1).max(200),
  description: z.string().trim().max(1000).optional().nullable(),
  signingOrder: z.boolean(),
  shared: z.boolean(),
  typeId: z.string().uuid().optional().nullable(),
  department: z.string().trim().max(120).optional().nullable(),
  category: z.string().trim().max(80).optional().nullable(),
  body: z.string().max(20000).optional().nullable(),        // composed templates: the agreement text
  requireLiveness: z.boolean().optional(),
  requireThumb: z.boolean().optional(),
  requireSig: z.boolean().optional(),
  roles: z.array(z.object({
    key: z.string().min(1).max(64), // existing role id, or a client-side temporary key
    name: z.string().trim().min(1).max(80),
    color: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(),
  })).min(1, 'Add at least one role').max(20),
  fields: z.array(z.object({
    roleKey: z.string().min(1).max(64),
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

/*
 * A fingerprint of what the template actually asks of a signer: its roles, and each field's role,
 * kind, place on the page and prefill. The version is bumped only when this changes, so renaming a
 * template or fixing a typo in its description doesn't look like a new revision to anyone holding
 * a document made from the old one.
 */
const layoutSignature = (roleNames, fields, body = null) => JSON.stringify({
  body: body ?? null,
  roles: [...roleNames].map((n) => n.trim().toLowerCase()).sort(),
  fields: fields.map((f) => [
    (f.role || '').trim().toLowerCase(), f.type, f.page,
    ...[f.x, f.y, f.width, f.height].map((n) => Number(n).toFixed(4)),
    !!f.required, f.label || '', f.fontSize ?? '', f.fontMin ?? '', f.align || 'left',
    f.defaultValue || '', !!f.locked, f.capturePolicy || '',
  ].join('\u0000')).sort(),
});

/** Reject a mistyped {{variable}} here, where the sender can fix it, not in front of a signer. */
function checkVariables(text, where) {
  const bad = unknownVariables(text);
  if (!bad.length) return;
  throw badRequest(`${bad.map((n) => `{{${n}}}`).join(', ')} in ${where} ${bad.length > 1 ? 'are not variables' : 'is not a variable'}. Available: ${VARIABLE_NAMES.map((n) => `{{${n}}}`).join(', ')}`);
}

const prefill = (f) => {
  const v = ['NAME', 'TEXT'].includes(f.type) ? (f.defaultValue ?? '').trim() || null : null;
  return [v, !!(v && f.locked)];
};

templatesRouter.put('/:id/setup', async (req, res) => {
  const t = await accessTemplate(req, { level: 2, perm: 'templates.create' });
  const body = parse(setupSchema, req.body);
  const typeId = await resolveTypeId(body.typeId);
  // "Shared with everyone" is a sharing decision: Manage access and the share permission.
  if (body.shared !== t.shared && (t.level < 3 || !can(req.user, 'templates.share'))) {
    throw forbidden("You can't change who this template is shared with");
  }
  const keys = new Set(body.roles.map((r) => r.key));
  if (keys.size !== body.roles.length) throw badRequest('Duplicate role keys');
  const names = new Set(body.roles.map((r) => r.name.toLowerCase()));
  if (names.size !== body.roles.length) throw badRequest('Each role needs a different name');
  for (const f of body.fields) {
    if (!keys.has(f.roleKey)) throw badRequest('A field is assigned to an unknown role');
    if (f.page >= t.page_count) throw badRequest('A field is on a page that does not exist');
    if (f.x + f.width > 1.0001 || f.y + f.height > 1.0001) throw badRequest('A field extends past the page edge');
    checkVariables(f.defaultValue, `"${f.label || f.type}"`);
  }
  const composed = (t.kind ?? 'upload') === 'composed';
  const newBody = composed ? (body.body ?? t.body ?? '').trim() : null;
  if (composed) checkVariables(newBody, 'the document text');

  // Read the layout as it stands before this save replaces it, to decide whether the version moves.
  const oldRoles = await loadRoles(t.id);
  const oldRoleName = new Map(oldRoles.map((r) => [r.id, r.name]));
  const before = layoutSignature(oldRoles.map((r) => r.name), (await loadTemplateFields(t.id)).map((f) => ({
    role: oldRoleName.get(f.role_id) || '', type: f.type, page: f.page, x: f.x, y: f.y, width: f.width, height: f.height,
    required: f.required, label: f.label, fontSize: f.font_size, fontMin: f.font_min, align: f.align,
    defaultValue: f.default_value, locked: f.locked, capturePolicy: f.capture_policy,
  })), composed ? (t.body ?? '') : null);
  const nameByKey = new Map(body.roles.map((r) => [r.key, r.name]));
  const after = layoutSignature(body.roles.map((r) => r.name),
    body.fields.map((f) => ({ ...f, role: nameByKey.get(f.roleKey) || '' })), composed ? newBody : null);
  const layoutChanged = before !== after;

  /*
   * A composed template's PDF is rebuilt from its text on every save. It is never allowed to come
   * out with fewer pages than it had, because the fields on the page after the last one would
   * quietly stop existing; a shorter body leaves a blank page instead.
   */
  let rendered = null;
  if (composed) {
    const { buf, pageCount } = await composeTemplatePdf(
      { title: body.title, department: body.department, category: body.category, body: newBody, version: t.version + (layoutChanged ? 1 : 0) },
      { minPages: t.page_count });
    rendered = { rel: await saveFile('templates', 'pdf', buf), sha: sha256(buf), pageCount };
  }

  await tx(async (c) => {
    const existing = (await c.query('SELECT id FROM template_roles WHERE template_id = $1', [t.id])).rows.map((r) => r.id);
    const keep = body.roles.map((r) => r.key).filter((k) => existing.includes(k));
    await c.query('DELETE FROM template_fields WHERE template_id = $1', [t.id]);
    await c.query('DELETE FROM template_roles WHERE template_id = $1 AND NOT (id = ANY($2::uuid[]))', [t.id, keep]);
    const idByKey = new Map();
    for (const [i, r] of body.roles.entries()) {
      if (existing.includes(r.key)) {
        await c.query('UPDATE template_roles SET name = $2, sort_order = $3, color = COALESCE($4, color) WHERE id = $1',
          [r.key, r.name, i + 1, r.color ?? null]);
        idByKey.set(r.key, r.key);
      } else {
        const { rows } = await c.query(
          `INSERT INTO template_roles (template_id, name, sort_order, color) VALUES ($1,$2,$3,COALESCE($4,'#2563eb')) RETURNING id`,
          [t.id, r.name, i + 1, r.color ?? null]);
        idByKey.set(r.key, rows[0].id);
      }
    }
    for (const f of body.fields) {
      await c.query(
        `INSERT INTO template_fields (template_id, role_id, type, page, x, y, width, height, required, label, font_size, font_min, align, default_value, locked, capture_policy)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)`,
        [t.id, idByKey.get(f.roleKey), f.type, f.page, f.x, f.y, f.width, f.height,
          f.type === 'CHECKBOX' ? false : f.required, f.label ?? null, TEXT_FIELD_TYPES.includes(f.type) ? f.fontSize ?? null : null,
          TEXT_FIELD_TYPES.includes(f.type) ? f.fontMin ?? null : null, f.align ?? 'left', ...prefill(f),
          PRINT_FIELD_TYPES.includes(f.type) ? f.capturePolicy ?? null : null]);
    }
    await c.query(
      `UPDATE templates SET title = $2, description = $3, signing_order = $4, shared = $5,
              type_id = CASE WHEN $6 THEN $7::uuid ELSE type_id END,
              department = $8, version = version + CASE WHEN $9 THEN 1 ELSE 0 END,
              category = $10,
              require_liveness = COALESCE($11, require_liveness),
              require_thumb = COALESCE($12, require_thumb),
              require_sig = COALESCE($13, require_sig),
              body = CASE WHEN $14 THEN $15 ELSE body END,
              file = COALESCE($16, file), file_sha256 = COALESCE($17, file_sha256), page_count = COALESCE($18, page_count),
              updated_at = now()
       WHERE id = $1`,
      [t.id, body.title, body.description || null, body.signingOrder, body.shared, typeId !== undefined, typeId ?? null,
        body.department || null, layoutChanged, body.category || null,
        body.requireLiveness ?? null, body.requireThumb ?? null, body.requireSig ?? null,
        composed, newBody,
        rendered?.rel ?? null, rendered?.sha ?? null, rendered?.pageCount ?? null]);
  }).catch(async (e) => { if (rendered) await deleteFile(rendered.rel).catch(() => {}); throw e; });
  // The old render is only unreachable once the new one is committed.
  if (rendered) await deleteFile(t.file).catch(() => {});
  if (body.shared !== t.shared) {
    await logActivity({
      user: req.user, action: body.shared ? 'Template shared with all users' : 'Template sharing turned off', req,
      target: { type: 'template', id: t.id, label: body.title },
    });
  }
  const updated = await loadTemplate(t.id);
  updated.level = t.level;
  res.json(await fullTemplate(updated, req.user));
});

/*
 * A preview of a composed template's page, rendered with somebody's details filled in, for the
 * studio's Live Preview. It is never stored and never signed: the bytes are built, sent and
 * forgotten. The text comes from the editor rather than the database, so the preview follows what
 * is being typed instead of lagging a save behind.
 *
 * The values are display values the editor already holds — a real employee's, or one of the fit
 * profiles. They go through the same resolver as a real signing, so this cannot read differently
 * from what will be stamped.
 */
templatesRouter.post('/:id/preview', async (req, res) => {
  const t = await accessTemplate(req, { level: 2, perm: 'templates.create' });
  if ((t.kind ?? 'upload') !== 'composed') throw badRequest('Only a template whose text is written here can be previewed');
  const b = parse(z.object({
    title: z.string().trim().max(200).optional(),
    body: z.string().max(20000).optional(),
    department: z.string().trim().max(120).optional().nullable(),
    category: z.string().trim().max(80).optional().nullable(),
    values: z.record(z.string().max(40), z.string().max(300).nullable()).default({}),
  }), req.body);
  const text = b.body ?? t.body ?? '';
  checkVariables(text, 'the document text');
  const { buf } = await composeTemplatePdf(
    {
      title: b.title || t.title,
      department: b.department === undefined ? t.department : b.department,
      category: b.category === undefined ? t.category : b.category,
      body: text,
      version: t.version,
    },
    {
      minPages: t.page_count,
      context: {
        values: Object.fromEntries(Object.entries(b.values).filter(([, v]) => v != null)),
        signDate: new Date().toISOString().slice(0, 10),
        documentTitle: b.title || t.title,
      },
    });
  res.set('Content-Type', 'application/pdf');
  res.set('Cache-Control', 'private, no-store');
  res.send(buf);
});

/** Copy a template (yours or a shared one) into a new template that you own. */
templatesRouter.post('/:id/duplicate', async (req, res) => {
  const src = await accessTemplate(req, { perm: 'templates.create' });
  const rel = await saveFile('templates', 'pdf', await readFile(src.file));
  const t = await tx(async (c) => {
    const { rows } = await c.query(
      `INSERT INTO templates (owner_id, title, description, page_count, file, file_sha256, signing_order, type_id, department,
                              kind, body, category, require_liveness, require_thumb, require_sig)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) RETURNING *`,
      [req.user.id, `Copy of ${src.title}`.slice(0, 200), src.description, src.page_count, rel, src.file_sha256, src.signing_order,
        src.type_id ?? null, src.department ?? null, src.kind ?? 'upload', src.body ?? null, src.category ?? null,
        src.require_liveness ?? false, src.require_thumb ?? false, src.require_sig ?? true]);
    const roleMap = new Map();
    for (const r of await loadRoles(src.id, c)) {
      const n = await c.query('INSERT INTO template_roles (template_id, name, sort_order, color) VALUES ($1,$2,$3,$4) RETURNING id',
        [rows[0].id, r.name, r.sort_order, r.color]);
      roleMap.set(r.id, n.rows[0].id);
    }
    for (const f of await loadTemplateFields(src.id, c)) {
      await c.query(
        `INSERT INTO template_fields (template_id, role_id, type, page, x, y, width, height, required, label, font_size, font_min, align, default_value, locked, capture_policy)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)`,
        [rows[0].id, roleMap.get(f.role_id), f.type, f.page, f.x, f.y, f.width, f.height, f.required, f.label, f.font_size, f.font_min, f.align, f.default_value, f.locked, f.capture_policy]);
    }
    return rows[0];
  }).catch(async (e) => { await deleteFile(rel).catch(() => {}); throw e; });
  await logActivity({ user: req.user, action: 'Template duplicated', req, target: { type: 'template', id: t.id, label: t.title }, details: { from: src.id } });
  t.level = 3;
  res.status(201).json(await fullTemplate(t, req.user));
});

/** Deleting a template never touches documents created from it (they have their own copy of the PDF). */
templatesRouter.delete('/:id', async (req, res) => {
  const t = await accessTemplate(req, { level: 3, perm: 'templates.create' });
  await query('DELETE FROM templates WHERE id = $1', [t.id]);
  await deleteFile(t.file).catch(() => {});
  await logActivity({ user: req.user, action: 'Template deleted', req, target: { type: 'template', id: t.id, label: t.title } });
  res.status(204).end();
});

/* ---------------------------------------------------------------- use: create documents */

const signerSchema = z.object({
  roleId: z.string().uuid(),
  name: z.string().trim().min(1).max(120),
  email: z.string().trim().toLowerCase().email().max(254).optional().or(z.literal('')).nullable(),
  contactId: z.string().uuid().optional().nullable(),
  saveToContacts: z.boolean().optional(),
  accessCode: z.string().max(64).optional().or(z.literal('')),
  employeeId: z.string().uuid().optional().nullable(),   // an employee: signs only in the Signer app
});
const signersSchema = z.array(signerSchema).min(1).max(20);

/** Every role must get exactly one signer. Returns signers in role order. */
function matchSigners(roles, signers, where = '') {
  const byRole = new Map();
  for (const s of signers) {
    if (!roles.some((r) => r.id === s.roleId)) throw badRequest(`${where}A signer is assigned to a role this template doesn't have`);
    if (byRole.has(s.roleId)) throw badRequest(`${where}Each role can only have one signer`);
    byRole.set(s.roleId, s);
  }
  const missing = roles.filter((r) => !byRole.has(r.id));
  if (missing.length) throw badRequest(`${where}Choose a signer for ${missing.map((r) => r.name).join(', ')}`);
  return roles.map((r) => ({ role: r, signer: byRole.get(r.id) }));
}

/**
 * Create one independent document from a template inside transaction `c`.
 * The PDF bytes are written to a new file first (`rel`), so the template file is never shared.
 */
async function createFromTemplate(c, { t, roles, fields, user, req, pairs, title, send, rel, pageCount, sha, fieldValues = {} }) {
  const { rows } = await c.query(
    `INSERT INTO documents (owner_id, title, page_count, original_file, original_sha256, signing_order, template_id, template_title, team_id, type_id, template_version)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING *`,
    [user.id, title, pageCount ?? t.page_count, rel, sha ?? t.file_sha256, t.signing_order, t.id, t.title, teamFor(user, null), t.type_id ?? null, t.version ?? null]);
  const doc = rows[0];
  await logEvent({
    documentId: doc.id, actor: actor(user), action: 'Document created from template', req,
    details: { template: t.title, templateId: t.id, version: t.version ?? null, pages: doc.page_count, sha256: doc.original_sha256 },
  }, c);

  const recipientByRole = new Map();
  for (const [i, { role, signer }] of pairs.entries()) {
    // An employee signer: name from the employee record, no email or access code, signs only in the Signer app.
    const emp = signer.employeeId ? await employeeSigner(c, signer.employeeId) : null;
    if (emp) Object.assign(signer, { name: emp.full_name, email: null, accessCode: '' });
    const contactId = emp ? null : await resolveContact(c, user.id, signer);
    const codeHash = signer.accessCode ? await bcrypt.hash(signer.accessCode, 10) : null;
    const token = send ? crypto.randomBytes(32).toString('base64url') : null;
    const r = await c.query(
      `INSERT INTO recipients (document_id, name, email, sort_order, color, access_code_hash, contact_id, role_name, token, employee_id, signer_app_only)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING id, name, token, signer_app_only`,
      [doc.id, signer.name, signer.email || null, i + 1, role.color, codeHash, contactId, role.name, token, emp?.id ?? null, !!emp]);
    recipientByRole.set(role.id, r.rows[0]);
  }
  for (const f of fields) {
    const manual = fieldValues?.[f.id]?.trim() || null;
    const defaultValue = manual ?? f.default_value;
    const locked = manual ? true : f.locked;
    await c.query(
      `INSERT INTO fields (document_id, recipient_id, type, page, x, y, width, height, required, label, font_size, font_min, align, default_value, locked, capture_policy)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)`,
      [doc.id, recipientByRole.get(f.role_id).id, f.type, f.page, f.x, f.y, f.width, f.height, f.required, f.label, f.font_size, f.font_min, f.align, defaultValue, locked, f.capture_policy]);
  }
  if (send) {
    await c.query(`UPDATE documents SET status = 'SENT', sent_at = now(), updated_at = now() WHERE id = $1`, [doc.id]);
    await logEvent({
      documentId: doc.id, actor: actor(user), action: 'Signing links created', req,
      details: { signers: pairs.map((p) => p.signer.name), signingOrder: t.signing_order },
    }, c);
  }
  await c.query('UPDATE templates SET use_count = use_count + 1 WHERE id = $1', [t.id]);
  return {
    id: doc.id,
    title,
    status: send ? 'SENT' : 'DRAFT',
    templateVersion: doc.template_version ?? null,
    signers: pairs.map(({ role, signer }) => ({
      role: role.name, name: signer.name, email: signer.email || null,
      signerAppOnly: recipientByRole.get(role.id).signer_app_only,
      link: signingLink(recipientByRole.get(role.id).token),
    })),
  };
}

/**
 * The PDF a new document starts from, saved as its own file so the template's is never shared.
 *
 * An uploaded template hands over a copy of its bytes. A composed one is rendered again from its
 * text with this document's signer filled in, so the page says "Zahra Noor" where the template
 * says {{employee_name}}. The re-render is never shorter than the template, so every field stays
 * on a page that exists, and the layout the fields were placed against still lines up.
 */
async function startingPdf(t, pairs) {
  if ((t.kind ?? 'upload') !== 'composed') {
    return { rel: await saveFile('documents', 'pdf', await readFile(t.file)), pageCount: t.page_count, sha: t.file_sha256 };
  }
  const withEmployee = pairs.find((p) => p.signer.employeeId);
  const employee = withEmployee
    ? (await query('SELECT * FROM employees WHERE id = $1', [withEmployee.signer.employeeId])).rows[0] ?? null
    : null;
  const { buf, pageCount } = await composeTemplatePdf(
    { title: t.title, department: t.department, category: t.category, body: t.body, version: t.version },
    {
      minPages: t.page_count,
      context: {
        employee,
        signDate: new Date().toISOString().slice(0, 10),
        signerName: pairs[0]?.signer?.name ?? null,
        documentTitle: t.title,
      },
    });
  // The re-render is a different file from the template's, so it gets its own hash. The
  // certificate has to name the bytes this signer was actually shown.
  return { rel: await saveFile('documents', 'pdf', buf), pageCount, sha: sha256(buf) };
}

/** Before sending, every role needs at least one field (a signer with nothing to do can't finish). */
function checkSendable(roles, fields) {
  const empty = roles.filter((r) => !fields.some((f) => f.role_id === r.id));
  if (empty.length) throw badRequest(`${empty.map((r) => r.name).join(', ')} has no fields. Edit the template first.`);
}

templatesRouter.post('/:id/use', async (req, res) => {
  const t = await accessTemplate(req, { perm: 'documents.create_from_template' });
  const body = parse(z.object({
    title: z.string().trim().max(200).optional(),
    send: z.boolean().default(true),
    signers: signersSchema,
    fieldValues: z.record(z.string(), z.string().trim().max(500)).optional(),
  }), req.body);
  if (body.send && !can(req.user, 'documents.send')) throw forbidden("Your role can't send documents. Create a draft instead.");
  const [roles, fields] = await Promise.all([loadRoles(t.id), loadTemplateFields(t.id)]);
  const pairs = matchSigners(roles, body.signers);
  if (body.send) checkSendable(roles, fields);

  const { rel, pageCount, sha } = await startingPdf(t, pairs);
  const result = await tx((c) => createFromTemplate(c, {
    t, roles, fields, user: req.user, req, pairs, send: body.send, rel, pageCount, sha, title: body.title || t.title, fieldValues: body.fieldValues || {},
  })).catch(async (e) => { await deleteFile(rel).catch(() => {}); throw e; });
  await logActivity({
    user: req.user, action: 'Document created from template', req,
    target: { type: 'document', id: result.id, label: result.title }, details: { templateId: t.id, template: t.title },
  });
  res.status(201).json({ document: result });
});

/**
 * Bulk send: one separate document (with its own signing links) per row of signers.
 * All rows are validated first; then each row is created in its own transaction and
 * reported individually, so one bad row doesn't undo the others.
 */
templatesRouter.post('/:id/bulk', async (req, res) => {
  const t = await accessTemplate(req, { perm: 'documents.create_from_template' });
  if (!can(req.user, 'documents.send')) throw forbidden("Your role can't send documents");
  const body = parse(z.object({
    rows: z.array(z.object({ title: z.string().trim().max(200).optional(), signers: signersSchema }))
      .min(1, 'Add at least one row').max(MAX_BULK, `At most ${MAX_BULK} rows at a time`),
  }), req.body);
  const [roles, fields] = await Promise.all([loadRoles(t.id), loadTemplateFields(t.id)]);
  checkSendable(roles, fields);
  const plans = body.rows.map((row, i) => ({
    row: i + 1,
    pairs: matchSigners(roles, row.signers, `Row ${i + 1}: `),
    title: row.title || `${t.title} – ${row.signers.map((s) => s.name).join(', ')}`.slice(0, 200),
  }));

  const results = [];
  for (const p of plans) {
    const { rel, pageCount, sha } = await startingPdf(t, p.pairs);
    try {
      const doc = await tx((c) => createFromTemplate(c, {
        t, roles, fields, user: req.user, req, pairs: p.pairs, send: true, rel, pageCount, sha, title: p.title,
      }));
      results.push({ row: p.row, ok: true, document: doc });
    } catch (e) {
      await deleteFile(rel).catch(() => {});
      results.push({ row: p.row, ok: false, error: e.status ? e.message : 'Could not create this document' });
      if (!e.status) console.error('[templates] bulk row failed', e);
    }
  }
  const created = results.filter((r) => r.ok).length;
  await logActivity({
    user: req.user, action: 'Bulk send from template', req,
    target: { type: 'template', id: t.id, label: t.title }, details: { rows: plans.length, created },
  });
  res.status(201).json({ created, failed: results.length - created, results });
});

/* ---------------------------------------------------------------- sharing */

templatesRouter.get('/:id/access', async (req, res) => {
  const t = await accessTemplate(req);
  res.json({ ...(await accessList('template_access', 'template_id', t.id, null)), everyone: t.shared });
});

/** Replace who the template is shared with: people and teams (Use / Edit / Manage), and everyone (Use). */
templatesRouter.put('/:id/access', async (req, res) => {
  const t = await accessTemplate(req, { level: 3, perm: 'templates.share' });
  const body = parse(z.object({ everyone: z.boolean(), shares: z.array(shareSchema(['use', 'edit', 'manage'])).max(200) }), req.body);
  const shares = await validateShares(body.shares, t.owner_id, null);
  await tx(async (c) => {
    await c.query('UPDATE templates SET shared = $2, updated_at = now() WHERE id = $1', [t.id, body.everyone]);
    await c.query('DELETE FROM template_access WHERE template_id = $1', [t.id]);
    for (const sh of shares) {
      await c.query('INSERT INTO template_access (template_id, user_id, team_id, level, granted_by) VALUES ($1,$2,$3,$4,$5)',
        [t.id, sh.userId ?? null, sh.teamId ?? null, sh.level, req.user.id]);
    }
  });
  await logActivity({
    user: req.user, action: 'Template sharing changed', req, target: { type: 'template', id: t.id, label: t.title },
    details: { everyone: body.everyone, shares: shares.map((sh) => `${sh.label}: ${sh.level}`) },
  });
  res.json({ ...(await accessList('template_access', 'template_id', t.id, null)), everyone: body.everyone });
});
