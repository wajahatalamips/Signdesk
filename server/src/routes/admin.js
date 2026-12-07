import { Router } from 'express';
import bcrypt from 'bcryptjs';
import { z } from 'zod';
import { query, tx } from '../db.js';
import { requireAuth, requireAdmin, isSuperAdmin, publicUser, ROLES } from '../auth.js';
import { parse, badRequest, forbidden, notFound, conflict } from '../http.js';
import { deleteFile } from '../services/storage.js';
import { logActivity } from '../services/activity.js';

// Administration. ADMIN manages regular users; SUPER_ADMIN manages everyone and assigns roles.
// Nobody can disable, demote or delete their own account, so a Super admin always remains.
export const adminRouter = Router();
adminRouter.use(requireAuth, requireAdmin);

const uuid = z.string().uuid();
const password = z.string().min(8, 'Password must be at least 8 characters').max(200);

const adminUser = (u) => ({
  ...publicUser(u),
  disabled: !!u.disabled_at,
  disabledAt: u.disabled_at,
  lastLoginAt: u.last_login_at,
  documentCount: u.document_count ?? undefined,
});

async function loadTarget(req) {
  const id = parse(uuid, req.params.id);
  const { rows } = await query('SELECT * FROM users WHERE id = $1', [id]);
  if (!rows[0]) throw notFound('User not found');
  return rows[0];
}

/** Can the acting admin manage this account at all? */
function assertCanManage(actor, target) {
  if (actor.id === target.id) throw forbidden('You cannot change your own account here. Use My account instead.');
  if (!isSuperAdmin(actor) && target.role !== 'USER') throw forbidden('Only a Super admin can manage admin accounts');
}

adminRouter.get('/stats', async (req, res) => {
  const users = (await query(`SELECT count(*)::int AS total,
      count(*) FILTER (WHERE disabled_at IS NOT NULL)::int AS disabled,
      count(*) FILTER (WHERE role <> 'USER')::int AS admins FROM users`)).rows[0];
  const docs = (await query('SELECT status, count(*)::int AS n FROM documents GROUP BY status')).rows;
  res.json({ users, documents: Object.fromEntries(docs.map((d) => [d.status, d.n])) });
});

adminRouter.get('/users', async (req, res) => {
  const q = String(req.query.q || '').trim().slice(0, 100);
  const { rows } = await query(
    `SELECT u.*, (SELECT count(*)::int FROM documents d WHERE d.owner_id = u.id) AS document_count
       FROM users u
      WHERE $1 = '' OR u.email ILIKE '%' || $1 || '%' OR u.name ILIKE '%' || $1 || '%'
      ORDER BY (u.role = 'SUPER_ADMIN') DESC, (u.role = 'ADMIN') DESC, u.created_at DESC
      LIMIT 500`,
    [q],
  );
  res.json({ users: rows.map(adminUser) });
});

adminRouter.post('/users', async (req, res) => {
  const body = parse(z.object({
    name: z.string().trim().min(1).max(120),
    email: z.string().trim().toLowerCase().email().max(254),
    password,
    role: z.enum(ROLES).default('USER'),
  }), req.body);
  if (body.role !== 'USER' && !isSuperAdmin(req.user)) throw forbidden('Only a Super admin can create admin accounts');
  try {
    const { rows } = await query(
      'INSERT INTO users (email, name, password_hash, role) VALUES ($1,$2,$3,$4) RETURNING *',
      [body.email, body.name, await bcrypt.hash(body.password, 12), body.role],
    );
    await logActivity({ user: req.user, action: `Created ${body.role === 'USER' ? 'user' : body.role === 'ADMIN' ? 'admin' : 'super admin'} account`, req, target: { type: 'user', id: rows[0].id, label: rows[0].email } });
    res.status(201).json({ user: adminUser(rows[0]) });
  } catch (e) {
    if (e.code === '23505') throw conflict('An account with this email already exists');
    throw e;
  }
});

adminRouter.patch('/users/:id', async (req, res) => {
  const target = await loadTarget(req);
  assertCanManage(req.user, target);
  const body = parse(z.object({
    name: z.string().trim().min(1).max(120).optional(),
    role: z.enum(ROLES).optional(),
    disabled: z.boolean().optional(),
  }), req.body);
  if (body.role && body.role !== target.role && !isSuperAdmin(req.user)) throw forbidden('Only a Super admin can change roles');

  const sets = [];
  const params = [target.id];
  if (body.name !== undefined) { params.push(body.name); sets.push(`name = $${params.length}`); }
  if (body.role !== undefined) { params.push(body.role); sets.push(`role = $${params.length}`); }
  if (body.disabled !== undefined) {
    sets.push(body.disabled ? 'disabled_at = COALESCE(disabled_at, now())' : 'disabled_at = NULL');
    // Disabling signs the user out immediately.
    if (body.disabled) sets.push('session_version = session_version + 1');
  }
  if (!sets.length) throw badRequest('Nothing to change');
  const { rows } = await query(`UPDATE users SET ${sets.join(', ')} WHERE id = $1 RETURNING *`, params);
  const what = [
    body.role !== undefined && body.role !== target.role ? `role ${target.role} → ${body.role}` : null,
    body.disabled === true && !target.disabled_at ? 'disabled' : null,
    body.disabled === false && target.disabled_at ? 're-enabled' : null,
    body.name !== undefined && body.name !== target.name ? 'renamed' : null,
  ].filter(Boolean);
  await logActivity({ user: req.user, action: `Updated account${what.length ? `: ${what.join(', ')}` : ''}`, req, target: { type: 'user', id: target.id, label: target.email }, details: body });
  res.json({ user: adminUser(rows[0]) });
});

adminRouter.post('/users/:id/reset-password', async (req, res) => {
  const target = await loadTarget(req);
  assertCanManage(req.user, target);
  const body = parse(z.object({ password }), req.body);
  await query(
    `UPDATE users SET password_hash = $1, session_version = session_version + 1,
            reset_token_hash = NULL, reset_token_expires = NULL WHERE id = $2`,
    [await bcrypt.hash(body.password, 12), target.id],
  );
  await logActivity({ user: req.user, action: 'Reset user password', req, target: { type: 'user', id: target.id, label: target.email } });
  res.json({ ok: true });
});

adminRouter.delete('/users/:id', async (req, res) => {
  if (!isSuperAdmin(req.user)) throw forbidden('Only a Super admin can delete accounts');
  const target = await loadTarget(req);
  assertCanManage(req.user, target);
  const files = await tx(async (c) => {
    const { rows } = await c.query(
      `SELECT original_file AS f FROM documents WHERE owner_id = $1
       UNION ALL SELECT final_file FROM documents WHERE owner_id = $1 AND final_file IS NOT NULL
       UNION ALL SELECT fl.value_file FROM fields fl JOIN documents d ON d.id = fl.document_id
                  WHERE d.owner_id = $1 AND fl.value_file IS NOT NULL
       UNION ALL SELECT file FROM user_signatures WHERE user_id = $1
       UNION ALL SELECT file FROM templates WHERE owner_id = $1
       UNION ALL SELECT v.value_file FROM contact_saved_values v JOIN contacts ct ON ct.id = v.contact_id
                  WHERE ct.owner_id = $1 AND v.value_file IS NOT NULL`,
      [target.id],
    );
    await c.query('DELETE FROM users WHERE id = $1', [target.id]); // cascades documents, fields, audit, saved signatures, templates
    return rows.map((r) => r.f);
  });
  for (const f of files) await deleteFile(f).catch(() => {});
  await logActivity({ user: req.user, action: 'Deleted account and its documents', req, target: { type: 'user', id: target.id, label: target.email }, details: { files: files.length } });
  res.status(204).end();
});

// Overview of all documents (titles and status only; contents stay private to their owners).
adminRouter.get('/documents', async (req, res) => {
  const q = String(req.query.q || '').trim().slice(0, 100);
  const status = String(req.query.status || '');
  const { rows } = await query(
    `SELECT d.id, d.title, d.status, d.page_count, d.created_at, d.updated_at, d.completed_at,
            u.email AS owner_email, u.name AS owner_name,
            count(r.id)::int AS recipient_count,
            count(r.id) FILTER (WHERE r.status = 'SIGNED')::int AS signed_count
       FROM documents d JOIN users u ON u.id = d.owner_id LEFT JOIN recipients r ON r.document_id = d.id
      WHERE ($1 = '' OR d.title ILIKE '%' || $1 || '%' OR u.email ILIKE '%' || $1 || '%')
        AND ($2 = '' OR d.status = $2)
      GROUP BY d.id, u.id ORDER BY d.created_at DESC LIMIT 500`,
    [q, status],
  );
  res.json({
    documents: rows.map((d) => ({
      id: d.id, title: d.title, status: d.status, pageCount: d.page_count,
      createdAt: d.created_at, updatedAt: d.updated_at, completedAt: d.completed_at,
      owner: { email: d.owner_email, name: d.owner_name },
      recipientCount: d.recipient_count, signedCount: d.signed_count,
    })),
  });
});

// Everything that happened, newest first: document audit events plus account/admin events.
// Super admin only.
adminRouter.get('/activity', async (req, res) => {
  if (!isSuperAdmin(req.user)) throw forbidden('Only a Super admin can see all activity');
  const params = parse(z.object({
    source: z.enum(['all', 'document', 'account']).default('all'),
    q: z.string().trim().max(100).default(''),
    documentId: z.string().uuid().optional(),
    offset: z.coerce.number().int().min(0).max(100000).default(0),
    limit: z.coerce.number().int().min(1).max(200).default(50),
  }), req.query);

  const { rows } = await query(
    `SELECT * FROM (
       SELECT 'document' AS source, a.id, a.created_at, a.actor, a.action, a.ip, a.user_agent, a.details,
              'document' AS target_type, d.id::text AS target_id, d.title AS target_label,
              o.email AS owner_email
         FROM audit_events a
         JOIN documents d ON d.id = a.document_id
         JOIN users o ON o.id = d.owner_id
        WHERE $1 IN ('all', 'document') AND ($5::uuid IS NULL OR d.id = $5::uuid)
       UNION ALL
       SELECT 'account', l.id, l.created_at, l.actor, l.action, l.ip, l.user_agent, l.details,
              l.target_type, l.target_id, l.target_label, NULL
         FROM activity_log l
        WHERE $1 IN ('all', 'account') AND ($5::uuid IS NULL OR (l.target_type = 'document' AND l.target_id = $5::text))
     ) e
     WHERE $2 = '' OR e.actor ILIKE '%' || $2 || '%' OR e.action ILIKE '%' || $2 || '%'
           OR e.target_label ILIKE '%' || $2 || '%' OR e.owner_email ILIKE '%' || $2 || '%' OR e.ip ILIKE '%' || $2 || '%'
     ORDER BY e.created_at DESC, e.source, e.id DESC
     OFFSET $3 LIMIT $4`,
    [params.source, params.q, params.offset, params.limit + 1, params.documentId ?? null],
  );
  const more = rows.length > params.limit;
  res.json({
    events: rows.slice(0, params.limit).map((e) => ({
      key: `${e.source}-${e.id}`,
      source: e.source,
      createdAt: e.created_at,
      actor: e.actor,
      action: e.action,
      ip: e.ip,
      userAgent: e.user_agent,
      details: e.details,
      target: e.target_type ? { type: e.target_type, id: e.target_id, label: e.target_label } : null,
      ownerEmail: e.owner_email,
    })),
    nextOffset: more ? params.offset + params.limit : null,
  });
});
