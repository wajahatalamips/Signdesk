import { Router } from 'express';
import bcrypt from 'bcryptjs';
import { z } from 'zod';
import { query, tx } from '../db.js';
import { requireAuth, requirePermission, publicUser, USER_SELECT, withAccess, loadUser } from '../auth.js';
import { parse, badRequest, forbidden, notFound, conflict } from '../http.js';
import { deleteFile } from '../services/storage.js';
import { logActivity } from '../services/activity.js';
import { accessCodeSchema, codeHmac, CODE_TAKEN } from '../services/accessCodes.js';
import { encrypt, newSecret, pairingCode } from '../services/biometric.js';
import {
  PERMISSIONS, ADMIN_PAGE_PERMISSIONS, withinOwn, cleanPermissions,
} from '../services/permissions.js';

/*
 * Administration, by permission:
 *   users.manage   create users, change their name/role, disable, reset passwords
 *   users.delete   delete accounts (their documents are transferred or deleted)
 *   teams.manage   teams and members
 *   roles.manage   custom roles
 *   activity.view_all, documents.view_all   activity feed, document overview
 * Nobody can manage their own account here, manage someone whose role has permissions they
 * don't have, or hand out permissions they don't have. So a Super admin always remains, and an
 * admin can't make themselves more powerful through another account or a custom role.
 */
export const adminRouter = Router();
adminRouter.use(requireAuth, requirePermission(...ADMIN_PAGE_PERMISSIONS));

const uuid = z.string().uuid();
const password = z.string().min(8, 'Password must be at least 8 characters').max(200);

const adminUser = (u) => ({
  ...publicUser(u),
  disabled: !!u.disabled_at,
  disabledAt: u.disabled_at,
  lastLoginAt: u.last_login_at,
  accessCode: { set: !!u.access_code_hmac, setAt: u.access_code_set_at ?? null },
  documentCount: u.document_count ?? undefined,
  templateCount: u.template_count ?? undefined,
});

async function loadTarget(req) {
  const u = await loadUser('u.id = $1', [parse(uuid, req.params.id)]);
  if (!u) throw notFound('User not found');
  return u;
}

async function loadRole(id) {
  const { rows } = await query('SELECT * FROM roles WHERE id = $1', [id]);
  if (!rows[0]) throw badRequest('That role no longer exists');
  return rows[0];
}

/** Can the acting user manage this account at all? */
function assertCanManage(actor, target) {
  if (actor.id === target.id) throw forbidden('You cannot change your own account here. Use My account instead.');
  if (!withinOwn(actor, [...target.permissions])) {
    throw forbidden(`${target.name} has permissions you don't have, so only someone with more access can manage this account`);
  }
}

/** Can the acting user give this role to someone? */
function assertCanAssign(actor, role) {
  if (!withinOwn(actor, cleanPermissions(role.permissions))) {
    throw forbidden(`You can't give the ${role.name} role: it has permissions you don't have`);
  }
}

adminRouter.get('/stats', async (req, res) => {
  const users = (await query(`SELECT count(*)::int AS total,
      count(*) FILTER (WHERE u.disabled_at IS NOT NULL)::int AS disabled,
      count(*) FILTER (WHERE r.key IN ('SUPER_ADMIN','ADMIN'))::int AS admins
      FROM users u JOIN roles r ON r.id = u.role_id`)).rows[0];
  const docs = (await query('SELECT status, count(*)::int AS n FROM documents GROUP BY status')).rows;
  const teams = (await query('SELECT count(*)::int AS n FROM teams')).rows[0].n;
  res.json({ users, teams, documents: Object.fromEntries(docs.map((d) => [d.status, d.n])) });
});

/* ------------------------------------------------------------------ users */

adminRouter.get('/users', requirePermission('users.manage', 'teams.manage', 'roles.manage'), async (req, res) => {
  const q = String(req.query.q || '').trim().slice(0, 100);
  const { rows } = await query(
    `SELECT x.*,
            (SELECT count(*)::int FROM documents d WHERE d.owner_id = x.id) AS document_count,
            (SELECT count(*)::int FROM templates t WHERE t.owner_id = x.id) AS template_count
       FROM (${USER_SELECT}) x
      WHERE $1 = '' OR x.email ILIKE '%' || $1 || '%' OR x.name ILIKE '%' || $1 || '%'
      ORDER BY (x.role_key = 'SUPER_ADMIN') DESC, (x.role_key = 'ADMIN') DESC, x.created_at DESC
      LIMIT 500`,
    [q],
  );
  res.json({ users: rows.map((u) => adminUser(withAccess(u))) });
});

adminRouter.post('/users', requirePermission('users.manage'), async (req, res) => {
  const body = parse(z.object({
    name: z.string().trim().min(1).max(120),
    email: z.string().trim().toLowerCase().email().max(254),
    password,
    roleId: uuid,
    teamIds: z.array(uuid).max(50).default([]),
    accessCode: accessCodeSchema.default(''),
  }), req.body);
  const role = await loadRole(body.roleId);
  assertCanAssign(req.user, role);
  const hmac = body.accessCode ? codeHmac(body.accessCode) : null;
  try {
    const id = await tx(async (c) => {
      const { rows } = await c.query(
        `INSERT INTO users (email, name, password_hash, role_id, access_code_hmac, access_code_set_at)
         VALUES ($1,$2,$3,$4,$5, CASE WHEN $5::text IS NULL THEN NULL ELSE now() END) RETURNING id`,
        [body.email, body.name, await bcrypt.hash(body.password, 12), role.id, hmac],
      );
      for (const t of body.teamIds) {
        await c.query('INSERT INTO team_members (team_id, user_id) SELECT id, $2 FROM teams WHERE id = $1', [t, rows[0].id]);
      }
      return rows[0].id;
    });
    const user = await loadUser('u.id = $1', [id]);
    await logActivity({ user: req.user, action: `Created account (${role.name})`, req, target: { type: 'user', id, label: user.email } });
    res.status(201).json({ user: adminUser(user) });
  } catch (e) {
    if (e.code === '23505') throw conflict(e.constraint === 'users_access_code_idx' ? CODE_TAKEN : 'An account with this email already exists');
    throw e;
  }
});

adminRouter.patch('/users/:id', requirePermission('users.manage'), async (req, res) => {
  const target = await loadTarget(req);
  assertCanManage(req.user, target);
  const body = parse(z.object({
    name: z.string().trim().min(1).max(120).optional(),
    roleId: uuid.optional(),
    disabled: z.boolean().optional(),
  }), req.body);
  let role = null;
  if (body.roleId && body.roleId !== target.role_id) {
    role = await loadRole(body.roleId);
    assertCanAssign(req.user, role);
  }

  const sets = [];
  const params = [target.id];
  if (body.name !== undefined) { params.push(body.name); sets.push(`name = $${params.length}`); }
  if (role) { params.push(role.id); sets.push(`role_id = $${params.length}`); }
  if (body.disabled !== undefined) {
    sets.push(body.disabled ? 'disabled_at = COALESCE(disabled_at, now())' : 'disabled_at = NULL');
    // Disabling signs the user out immediately.
    if (body.disabled) sets.push('session_version = session_version + 1');
  }
  if (!sets.length) throw badRequest('Nothing to change');
  await query(`UPDATE users SET ${sets.join(', ')} WHERE id = $1`, params);
  const what = [
    role ? `role ${target.role_name} → ${role.name}` : null,
    body.disabled === true && !target.disabled_at ? 'disabled' : null,
    body.disabled === false && target.disabled_at ? 're-enabled' : null,
    body.name !== undefined && body.name !== target.name ? 'renamed' : null,
  ].filter(Boolean);
  await logActivity({ user: req.user, action: `Updated account${what.length ? `: ${what.join(', ')}` : ''}`, req, target: { type: 'user', id: target.id, label: target.email }, details: body });
  res.json({ user: adminUser(await loadUser('u.id = $1', [target.id])) });
});

/**
 * Set or remove a user's signer-app access code ('' removes it). Admins can set their own too;
 * everyone else asks an admin. Changing it ends the app sessions that user unlocked.
 */
adminRouter.put('/users/:id/access-code', requirePermission('users.manage'), async (req, res) => {
  const target = await loadTarget(req);
  if (target.id !== req.user.id) assertCanManage(req.user, target);
  const { accessCode } = parse(z.object({ accessCode: accessCodeSchema }), req.body);
  const hmac = accessCode ? codeHmac(accessCode) : null;
  try {
    await tx(async (c) => {
      await c.query(
        `UPDATE users SET access_code_hmac = $2::text,
                access_code_set_at = CASE WHEN $2::text IS NULL THEN NULL ELSE now() END WHERE id = $1`,
        [target.id, hmac]);
      await c.query('DELETE FROM signer_sessions WHERE unlocked_by = $1', [target.id]);
    });
  } catch (e) {
    if (e.code === '23505') throw conflict(CODE_TAKEN);
    throw e;
  }
  await logActivity({ user: req.user, action: hmac ? 'Set signer-app access code' : 'Removed signer-app access code', req, target: { type: 'user', id: target.id, label: target.email } });
  res.json({ user: adminUser(await loadUser('u.id = $1', [target.id])) });
});

/* ----------------------------------------------------------- fingerprint connectors */

const publicConnector = (c) => ({
  id: c.id, name: c.name, createdAt: c.created_at, createdBy: c.created_by_name ?? null, revokedAt: c.revoked_at,
  lastSeenAt: c.last_seen_at, lastIp: c.last_ip, device: c.last_device_model ? { model: c.last_device_model, serial: c.last_device_serial } : null,
  captures: Number(c.captures ?? 0),
});

adminRouter.get('/connectors', requirePermission('connectors.manage'), async (req, res) => {
  const { rows } = await query(
    `SELECT c.*, u.name AS created_by_name,
            (SELECT count(*) FROM biometric_sessions s WHERE s.connector_id = c.id AND s.captured_at IS NOT NULL) AS captures
       FROM biometric_connectors c LEFT JOIN users u ON u.id = c.created_by
      ORDER BY c.revoked_at NULLS FIRST, c.created_at DESC`);
  res.json({ connectors: rows.map(publicConnector) });
});

/** Register a connector. The key is shown once, inside the pairing code. */
adminRouter.post('/connectors', requirePermission('connectors.manage'), async (req, res) => {
  const { name } = parse(z.object({ name: z.string().trim().min(1).max(80) }), req.body);
  const secret = newSecret();
  const { rows } = await query(
    'INSERT INTO biometric_connectors (name, secret_enc, created_by) VALUES ($1,$2,$3) RETURNING *', [name, encrypt(Buffer.from(secret)), req.user.id]);
  await logActivity({ user: req.user, action: 'Registered fingerprint connector', req, target: { type: 'connector', id: rows[0].id, label: name } });
  res.status(201).json({ connector: publicConnector(rows[0]), pairingCode: pairingCode(rows[0].id, secret) });
});

/** Revoke: its requests are refused from now on and its open capture sessions end. */
adminRouter.post('/connectors/:id/revoke', requirePermission('connectors.manage'), async (req, res) => {
  const { rows } = await query(
    'UPDATE biometric_connectors SET revoked_at = COALESCE(revoked_at, now()) WHERE id = $1 RETURNING *', [parse(uuid, req.params.id)]);
  if (!rows[0]) throw notFound('Connector not found');
  await query(`UPDATE biometric_sessions SET status = 'CANCELLED', image_enc = NULL WHERE connector_id = $1 AND status IN ('PENDING','CAPTURED')`, [rows[0].id]);
  await logActivity({ user: req.user, action: 'Revoked fingerprint connector', req, target: { type: 'connector', id: rows[0].id, label: rows[0].name } });
  res.json({ connector: publicConnector(rows[0]) });
});

/** Set the teams a user belongs to. */
adminRouter.put('/users/:id/teams', requirePermission('teams.manage'), async (req, res) => {
  const target = await loadTarget(req);
  const { teamIds } = parse(z.object({ teamIds: z.array(uuid).max(50) }), req.body);
  await tx(async (c) => {
    await c.query('DELETE FROM team_members WHERE user_id = $1', [target.id]);
    for (const t of new Set(teamIds)) {
      await c.query('INSERT INTO team_members (team_id, user_id) SELECT id, $2 FROM teams WHERE id = $1', [t, target.id]);
    }
  });
  await logActivity({ user: req.user, action: 'Changed team membership', req, target: { type: 'user', id: target.id, label: target.email }, details: { teamIds } });
  res.json({ user: adminUser(await loadUser('u.id = $1', [target.id])) });
});

adminRouter.post('/users/:id/reset-password', requirePermission('users.manage'), async (req, res) => {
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

/**
 * Move a user's documents, templates and contacts to someone else. Contacts whose email the new
 * owner already has stay behind. Runs inside transaction `c`.
 */
async function transferOwnership(c, fromId, toId) {
  const docs = await c.query('UPDATE documents SET owner_id = $2, updated_at = now() WHERE owner_id = $1', [fromId, toId]);
  const tpls = await c.query('UPDATE templates SET owner_id = $2, updated_at = now() WHERE owner_id = $1', [fromId, toId]);
  const contacts = await c.query(
    `UPDATE contacts SET owner_id = $2, updated_at = now()
      WHERE owner_id = $1 AND deleted_at IS NULL
        AND lower(email) NOT IN (SELECT lower(email) FROM contacts WHERE owner_id = $2 AND deleted_at IS NULL)`,
    [fromId, toId]);
  // A share to the new owner is now pointless; the owner has full access.
  await c.query('DELETE FROM document_access a USING documents d WHERE a.document_id = d.id AND d.owner_id = $1 AND a.user_id = $1', [toId]);
  await c.query('DELETE FROM template_access a USING templates t WHERE a.template_id = t.id AND t.owner_id = $1 AND a.user_id = $1', [toId]);
  return { documents: docs.rowCount, templates: tpls.rowCount, contacts: contacts.rowCount };
}

async function transferTarget(id, from) {
  if (!id) return null;
  if (id === from.id) throw badRequest('Choose someone else to receive the documents');
  const to = await loadUser('u.id = $1', [id]);
  if (!to || to.disabled_at) throw badRequest('The person receiving the documents needs an active account');
  return to;
}

/** Give everything a user owns to another user (e.g. before disabling a leaver). */
adminRouter.post('/users/:id/transfer', requirePermission('users.manage'), async (req, res) => {
  const target = await loadTarget(req);
  assertCanManage(req.user, target);
  const to = await transferTarget(parse(z.object({ toUserId: uuid }), req.body).toUserId, target);
  const moved = await tx((c) => transferOwnership(c, target.id, to.id));
  await logActivity({ user: req.user, action: `Transferred documents and templates to ${to.email}`, req, target: { type: 'user', id: target.id, label: target.email }, details: moved });
  res.json({ moved });
});

/** Delete an account. With ?transferTo=<user id> their documents, templates and contacts move to that user first. */
adminRouter.delete('/users/:id', requirePermission('users.delete'), async (req, res) => {
  const target = await loadTarget(req);
  assertCanManage(req.user, target);
  const to = await transferTarget(req.query.transferTo ? parse(uuid, req.query.transferTo) : null, target);
  const { files, moved } = await tx(async (c) => {
    const movedNow = to ? await transferOwnership(c, target.id, to.id) : null;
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
    await c.query('DELETE FROM users WHERE id = $1', [target.id]); // cascades whatever wasn't transferred
    return { files: rows.map((r) => r.f), moved: movedNow };
  });
  for (const f of files) await deleteFile(f).catch(() => {});
  await logActivity({
    user: req.user, action: to ? `Deleted account; documents transferred to ${to.email}` : 'Deleted account and its documents',
    req, target: { type: 'user', id: target.id, label: target.email }, details: { files: files.length, moved },
  });
  res.status(204).end();
});

/* ------------------------------------------------------------------ roles */

const roleSchema = z.object({
  name: z.string().trim().min(1).max(60),
  description: z.string().trim().max(300).optional().nullable(),
  permissions: z.array(z.string()).max(100),
});

const publicRole = (r) => ({
  id: r.id,
  key: r.key,
  name: r.name,
  description: r.description,
  permissions: cleanPermissions(r.permissions),
  system: r.is_system,
  userCount: r.user_count ?? undefined,
});

adminRouter.get('/roles', requirePermission('users.manage', 'roles.manage'), async (req, res) => {
  const { rows } = await query(
    `SELECT r.*, (SELECT count(*)::int FROM users u WHERE u.role_id = r.id) AS user_count
       FROM roles r
      ORDER BY r.is_system DESC,
               array_position(ARRAY['SUPER_ADMIN','ADMIN','AUDITOR','MANAGER','SENDER','TEMPLATE_SENDER','VIEWER'], r.key),
               lower(r.name)`);
  res.json({
    permissions: PERMISSIONS,
    roles: rows.map((r) => ({ ...publicRole(r), assignable: withinOwn(req.user, cleanPermissions(r.permissions)) })),
  });
});

function checkRoleBody(req, body) {
  const unknown = body.permissions.filter((p) => !PERMISSIONS.some((x) => x.key === p));
  if (unknown.length) throw badRequest(`Unknown permission: ${unknown[0]}`);
  const perms = cleanPermissions(body.permissions);
  if (!withinOwn(req.user, perms)) throw forbidden("A role can't have permissions you don't have yourself");
  return perms;
}

adminRouter.post('/roles', requirePermission('roles.manage'), async (req, res) => {
  const body = parse(roleSchema, req.body);
  const perms = checkRoleBody(req, body);
  try {
    const { rows } = await query(
      'INSERT INTO roles (name, description, permissions, created_by) VALUES ($1,$2,$3,$4) RETURNING *',
      [body.name, body.description || null, perms, req.user.id]);
    await logActivity({ user: req.user, action: 'Role created', req, target: { type: 'role', id: rows[0].id, label: body.name }, details: { permissions: perms } });
    res.status(201).json({ role: publicRole({ ...rows[0], user_count: 0 }) });
  } catch (e) {
    if (e.code === '23505') throw conflict('There is already a role with this name');
    throw e;
  }
});

async function editableRole(req) {
  const { rows } = await query('SELECT * FROM roles WHERE id = $1', [parse(uuid, req.params.id)]);
  if (!rows[0]) throw notFound('Role not found');
  if (rows[0].is_system) throw forbidden('Built-in roles can’t be changed. Duplicate it to make your own version.');
  // Editing a role changes the access of everyone who has it: same limit as assigning it.
  if (!withinOwn(req.user, cleanPermissions(rows[0].permissions))) throw forbidden("This role has permissions you don't have");
  return rows[0];
}

adminRouter.patch('/roles/:id', requirePermission('roles.manage'), async (req, res) => {
  const role = await editableRole(req);
  const body = parse(roleSchema, req.body);
  const perms = checkRoleBody(req, body);
  try {
    const { rows } = await query(
      'UPDATE roles SET name = $2, description = $3, permissions = $4, updated_at = now() WHERE id = $1 RETURNING *',
      [role.id, body.name, body.description || null, perms]);
    const added = perms.filter((p) => !role.permissions.includes(p));
    const removed = role.permissions.filter((p) => !perms.includes(p));
    await logActivity({ user: req.user, action: 'Role changed', req, target: { type: 'role', id: role.id, label: body.name }, details: { added, removed } });
    const count = (await query('SELECT count(*)::int AS n FROM users WHERE role_id = $1', [role.id])).rows[0].n;
    res.json({ role: publicRole({ ...rows[0], user_count: count }) });
  } catch (e) {
    if (e.code === '23505') throw conflict('There is already a role with this name');
    throw e;
  }
});

/** Delete a custom role. Its users move to `moveTo` (required when anyone has it). */
adminRouter.delete('/roles/:id', requirePermission('roles.manage'), async (req, res) => {
  const role = await editableRole(req);
  const count = (await query('SELECT count(*)::int AS n FROM users WHERE role_id = $1', [role.id])).rows[0].n;
  let moveTo = null;
  if (count) {
    if (!req.query.moveTo) throw conflict(`${count} user${count === 1 ? ' has' : 's have'} this role. Choose a role to move them to.`);
    moveTo = await loadRole(parse(uuid, req.query.moveTo));
    if (moveTo.id === role.id) throw badRequest('Choose a different role');
    assertCanAssign(req.user, moveTo);
  }
  await tx(async (c) => {
    if (moveTo) await c.query('UPDATE users SET role_id = $2 WHERE role_id = $1', [role.id, moveTo.id]);
    await c.query('DELETE FROM roles WHERE id = $1', [role.id]);
  });
  await logActivity({ user: req.user, action: 'Role deleted', req, target: { type: 'role', id: role.id, label: role.name }, details: { users: count, movedTo: moveTo?.name ?? null } });
  res.status(204).end();
});

/* ------------------------------------------------------------------ teams */

const teamSchema = z.object({
  name: z.string().trim().min(1).max(80),
  description: z.string().trim().max(300).optional().nullable(),
});

async function teamWithMembers(id) {
  const { rows } = await query('SELECT * FROM teams WHERE id = $1', [id]);
  if (!rows[0]) throw notFound('Team not found');
  const members = (await query(
    `SELECT u.id, u.name, u.email, r.name AS role_name, u.disabled_at
       FROM team_members m JOIN users u ON u.id = m.user_id JOIN roles r ON r.id = u.role_id
      WHERE m.team_id = $1 ORDER BY lower(u.name)`, [id])).rows;
  return {
    id: rows[0].id, name: rows[0].name, description: rows[0].description, createdAt: rows[0].created_at,
    members: members.map((m) => ({ id: m.id, name: m.name, email: m.email, roleName: m.role_name, disabled: !!m.disabled_at })),
  };
}

adminRouter.get('/teams', requirePermission('teams.manage', 'users.manage'), async (req, res) => {
  const { rows } = await query(
    `SELECT t.*, (SELECT count(*)::int FROM team_members m WHERE m.team_id = t.id) AS member_count,
            (SELECT count(*)::int FROM documents d WHERE d.team_id = t.id) AS document_count
       FROM teams t ORDER BY lower(t.name)`);
  res.json({ teams: rows.map((t) => ({ id: t.id, name: t.name, description: t.description, memberCount: t.member_count, documentCount: t.document_count })) });
});

adminRouter.get('/teams/:id', requirePermission('teams.manage', 'users.manage'), async (req, res) => {
  res.json({ team: await teamWithMembers(parse(uuid, req.params.id)) });
});

adminRouter.post('/teams', requirePermission('teams.manage'), async (req, res) => {
  const body = parse(teamSchema, req.body);
  try {
    const { rows } = await query('INSERT INTO teams (name, description) VALUES ($1,$2) RETURNING id', [body.name, body.description || null]);
    await logActivity({ user: req.user, action: 'Team created', req, target: { type: 'team', id: rows[0].id, label: body.name } });
    res.status(201).json({ team: await teamWithMembers(rows[0].id) });
  } catch (e) {
    if (e.code === '23505') throw conflict('There is already a team with this name');
    throw e;
  }
});

adminRouter.patch('/teams/:id', requirePermission('teams.manage'), async (req, res) => {
  const id = parse(uuid, req.params.id);
  const body = parse(teamSchema, req.body);
  try {
    const { rowCount } = await query('UPDATE teams SET name = $2, description = $3 WHERE id = $1', [id, body.name, body.description || null]);
    if (!rowCount) throw notFound('Team not found');
  } catch (e) {
    if (e.code === '23505') throw conflict('There is already a team with this name');
    throw e;
  }
  res.json({ team: await teamWithMembers(id) });
});

/** Deleting a team removes its shares; its documents stay with their owners. */
adminRouter.delete('/teams/:id', requirePermission('teams.manage'), async (req, res) => {
  const team = await teamWithMembers(parse(uuid, req.params.id));
  await query('DELETE FROM teams WHERE id = $1', [team.id]);
  await logActivity({ user: req.user, action: 'Team deleted', req, target: { type: 'team', id: team.id, label: team.name } });
  res.status(204).end();
});

adminRouter.put('/teams/:id/members', requirePermission('teams.manage'), async (req, res) => {
  const team = await teamWithMembers(parse(uuid, req.params.id));
  const { userIds } = parse(z.object({ userIds: z.array(uuid).max(1000) }), req.body);
  await tx(async (c) => {
    await c.query('DELETE FROM team_members WHERE team_id = $1', [team.id]);
    await c.query(
      'INSERT INTO team_members (team_id, user_id) SELECT $1, id FROM users WHERE id = ANY($2::uuid[])', [team.id, [...new Set(userIds)]]);
  });
  await logActivity({ user: req.user, action: 'Team members changed', req, target: { type: 'team', id: team.id, label: team.name }, details: { members: userIds.length } });
  res.json({ team: await teamWithMembers(team.id) });
});

/* ------------------------------------------------------------------ documents and activity */

// Overview of every document. Opening one goes through the normal access check.
adminRouter.get('/documents', requirePermission('documents.view_all'), async (req, res) => {
  const q = String(req.query.q || '').trim().slice(0, 100);
  const status = String(req.query.status || '');
  const { rows } = await query(
    `SELECT d.id, d.title, d.status, d.page_count, d.created_at, d.updated_at, d.completed_at,
            u.email AS owner_email, u.name AS owner_name, t.name AS team_name,
            count(r.id)::int AS recipient_count,
            count(r.id) FILTER (WHERE r.status = 'SIGNED')::int AS signed_count
       FROM documents d JOIN users u ON u.id = d.owner_id LEFT JOIN teams t ON t.id = d.team_id
       LEFT JOIN recipients r ON r.document_id = d.id
      WHERE ($1 = '' OR d.title ILIKE '%' || $1 || '%' OR u.email ILIKE '%' || $1 || '%')
        AND ($2 = '' OR d.status = $2)
      GROUP BY d.id, u.id, t.id ORDER BY d.created_at DESC LIMIT 500`,
    [q, status],
  );
  res.json({
    documents: rows.map((d) => ({
      id: d.id, title: d.title, status: d.status, pageCount: d.page_count,
      createdAt: d.created_at, updatedAt: d.updated_at, completedAt: d.completed_at,
      owner: { email: d.owner_email, name: d.owner_name }, team: d.team_name,
      recipientCount: d.recipient_count, signedCount: d.signed_count,
    })),
  });
});

// Everything that happened, newest first: document audit events plus account/admin events.
adminRouter.get('/activity', requirePermission('activity.view_all'), async (req, res) => {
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

/* ------------------------------------------------------------------ directory (for sharing) */

// People and teams to share documents and templates with. Any signed-in user who may share.
export const directoryRouter = Router();
directoryRouter.use(requireAuth, requirePermission('documents.share', 'templates.share', 'teams.manage', 'users.manage'));
directoryRouter.get('/', async (req, res) => {
  const [users, teams] = await Promise.all([
    query('SELECT id, name, email FROM users WHERE disabled_at IS NULL ORDER BY lower(name) LIMIT 2000'),
    query('SELECT t.id, t.name, (SELECT count(*)::int FROM team_members m WHERE m.team_id = t.id) AS member_count FROM teams t ORDER BY lower(t.name)'),
  ]);
  res.json({
    users: users.rows,
    teams: teams.rows.map((t) => ({ id: t.id, name: t.name, memberCount: t.member_count })),
  });
});

