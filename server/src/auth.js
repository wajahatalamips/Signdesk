import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { config } from './config.js';
import { query } from './db.js';
import { unauthorized, forbidden } from './http.js';
import { canAny, cleanPermissions, isSuperAdmin, DEFAULT_ROLE_KEY } from './services/permissions.js';

export { isSuperAdmin };
export const COOKIE = 'sd_session';

/**
 * Users with their role and teams. Append a WHERE clause. Rows get role_key, role_name,
 * role_permissions and team_ids; pass them through withAccess() to get a usable user.
 */
export const USER_SELECT = `
  SELECT u.*, r.key AS role_key, r.name AS role_name, r.permissions AS role_permissions,
         ARRAY(SELECT tm.team_id FROM team_members tm WHERE tm.user_id = u.id) AS team_ids
    FROM users u JOIN roles r ON r.id = u.role_id`;

/** Attach the permission set used by the access checks. */
export function withAccess(row) {
  if (!row) return row;
  row.permissions = new Set(cleanPermissions(row.role_permissions || []));
  row.team_ids = row.team_ids || [];
  return row;
}

export async function loadUser(where, params) {
  const { rows } = await query(`${USER_SELECT} WHERE ${where}`, params);
  return withAccess(rows[0]);
}

export async function defaultRoleId() {
  return (await query('SELECT id FROM roles WHERE key = $1', [DEFAULT_ROLE_KEY])).rows[0].id;
}

export function issueSession(res, user) {
  // `v` ties the session to the user's session_version, so bumping it signs them out everywhere.
  const token = jwt.sign({ sub: user.id, v: user.session_version }, config.jwtSecret, { expiresIn: config.jwtTtl });
  res.cookie(COOKIE, token, {
    httpOnly: true,
    sameSite: 'lax',
    // Secure on https. Over plain http a Secure cookie is never stored, so sign-in would silently fail.
    secure: res.req ? res.req.secure : config.isProd,
    maxAge: 7 * 24 * 3600 * 1000,
    path: '/',
  });
}

export function clearSession(res) {
  res.clearCookie(COOKIE, { path: '/' });
}

export const publicUser = (u) => ({
  id: u.id,
  email: u.email,
  name: u.name,
  role: { id: u.role_id, key: u.role_key ?? null, name: u.role_name },
  permissions: [...(u.permissions ?? [])],
  teamIds: u.team_ids ?? [],
  accessCodeSetAt: u.access_code_set_at ?? null,
  createdAt: u.created_at,
});

/** Requires a valid session cookie for an active account; sets req.user. */
export async function requireAuth(req, res, next) {
  const token = req.cookies?.[COOKIE];
  if (!token) throw unauthorized();
  let payload;
  try {
    payload = jwt.verify(token, config.jwtSecret);
  } catch {
    clearSession(res);
    throw unauthorized('Session expired');
  }
  const user = await loadUser('u.id = $1', [payload.sub]);
  if (!user || user.disabled_at || payload.v !== user.session_version) {
    clearSession(res);
    throw unauthorized(user?.disabled_at ? 'This account has been disabled' : 'Session expired');
  }
  req.user = user;
  next();
}

/** Use after requireAuth: the user's role must include at least one of the permissions. */
export const requirePermission = (...perms) => (req, res, next) => {
  if (!canAny(req.user, perms)) throw forbidden("Your role doesn't allow this");
  next();
};

/**
 * Create or promote the Super admin named in SUPER_ADMIN_EMAIL on startup.
 * The password is only used when the account is first created; changing it in .env later
 * does not overwrite a password changed in the app.
 */
export async function ensureSuperAdmin() {
  const email = config.superAdmin.email;
  if (!email) return;
  const superRole = (await query(`SELECT id FROM roles WHERE key = 'SUPER_ADMIN'`)).rows[0].id;
  const { rows } = await query('SELECT id, role_id FROM users WHERE lower(email) = lower($1)', [email]);
  if (rows[0]) {
    if (rows[0].role_id !== superRole) {
      await query('UPDATE users SET role_id = $2, disabled_at = NULL WHERE id = $1', [rows[0].id, superRole]);
      console.log(`[admin] ${email} promoted to Super admin`);
    }
    return;
  }
  if (!config.superAdmin.password || config.superAdmin.password.length < 8) {
    console.warn('[admin] SUPER_ADMIN_EMAIL is set but SUPER_ADMIN_PASSWORD is missing or shorter than 8 characters; not creating it');
    return;
  }
  await query(
    'INSERT INTO users (email, name, password_hash, role_id) VALUES ($1, $2, $3, $4)',
    [email.toLowerCase(), config.superAdmin.name, await bcrypt.hash(config.superAdmin.password, 12), superRole],
  );
  console.log(`[admin] Super admin account created for ${email}`);
}
