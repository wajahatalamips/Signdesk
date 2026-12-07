import { Router } from 'express';
import { z } from 'zod';
import { query } from '../db.js';
import { requireAuth, requirePermission } from '../auth.js';
import { parse, badRequest, notFound, conflict } from '../http.js';
import { logActivity } from '../services/activity.js';

// Types label templates and documents (Employee Agreement, NDA, ...).
export const documentTypesRouter = Router();
documentTypesRouter.use(requireAuth);

const uuid = z.string().uuid();
const nameSchema = z.object({ name: z.string().trim().min(1, 'Enter a name').max(80) });
const publicType = (t) => ({
  id: t.id, key: t.key, name: t.name,
  templateCount: t.template_count ?? undefined, documentCount: t.document_count ?? undefined,
});

/** Validate an optional type id from a request: undefined = not given, null = no type. */
export async function resolveTypeId(value) {
  if (value === undefined) return undefined;
  if (value === null || value === '') return null;
  const id = parse(uuid, value);
  const { rows } = await query('SELECT id FROM document_types WHERE id = $1', [id]);
  if (!rows[0]) throw badRequest('That document type no longer exists');
  return id;
}

export async function typeIdByKey(key) {
  return (await query('SELECT id FROM document_types WHERE key = $1', [key])).rows[0]?.id ?? null;
}

documentTypesRouter.get('/', async (req, res) => {
  const { rows } = await query(
    `SELECT t.*, (SELECT count(*)::int FROM templates x WHERE x.type_id = t.id) AS template_count,
            (SELECT count(*)::int FROM documents x WHERE x.type_id = t.id) AS document_count
       FROM document_types t ORDER BY lower(t.name)`);
  res.json({ types: rows.map(publicType) });
});

// Anyone who creates documents or templates may add a missing type. Adding an existing name returns it.
documentTypesRouter.post('/',
  requirePermission('documents.create', 'documents.create_from_template', 'templates.create', 'employees.manage', 'document_types.manage'),
  async (req, res) => {
    const { name } = parse(nameSchema, req.body);
    const existing = (await query('SELECT * FROM document_types WHERE lower(name) = lower($1)', [name])).rows[0];
    if (existing) return res.json({ type: publicType(existing), existed: true });
    const { rows } = await query('INSERT INTO document_types (name, created_by) VALUES ($1,$2) ON CONFLICT DO NOTHING RETURNING *', [name, req.user.id]);
    const type = rows[0] ?? (await query('SELECT * FROM document_types WHERE lower(name) = lower($1)', [name])).rows[0];
    if (rows[0]) await logActivity({ user: req.user, action: 'Document type added', req, target: { type: 'document_type', id: type.id, label: type.name } });
    res.status(rows[0] ? 201 : 200).json({ type: publicType(type), existed: !rows[0] });
  });

documentTypesRouter.patch('/:id', requirePermission('document_types.manage'), async (req, res) => {
  const { name } = parse(nameSchema, req.body);
  let row;
  try {
    ({ rows: [row] } = await query('UPDATE document_types SET name = $2 WHERE id = $1 RETURNING *', [parse(uuid, req.params.id), name]));
  } catch (e) {
    if (e.code === '23505') throw conflict('There is already a type with this name');
    throw e;
  }
  if (!row) throw notFound('Document type not found');
  await logActivity({ user: req.user, action: 'Document type renamed', req, target: { type: 'document_type', id: row.id, label: row.name } });
  res.json({ type: publicType(row) });
});

// Templates and documents of this type keep existing, without a type.
documentTypesRouter.delete('/:id', requirePermission('document_types.manage'), async (req, res) => {
  const { rows: [row] } = await query('DELETE FROM document_types WHERE id = $1 RETURNING *', [parse(uuid, req.params.id)]);
  if (!row) throw notFound('Document type not found');
  await logActivity({ user: req.user, action: 'Document type deleted', req, target: { type: 'document_type', id: row.id, label: row.name } });
  res.json({ ok: true });
});
