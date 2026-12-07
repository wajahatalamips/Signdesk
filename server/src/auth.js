import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { config } from './config.js';
import { query } from './db.js';
import { unauthorized, forbidden } from './http.js';

export const COOKIE = 'sd_session';

export const ROLES = ['USER', 'ADMIN', 'SUPER_ADMIN'];
export const isAdmin = (u) => u?.role === 'ADMIN' || u?.role === 'SUPER_ADMIN';
export const isSuperAdmin = (u) => u?.role === 'SUPER_ADMIN';

export function issueSession(res, user) {
  // `v` ties the session to the user's session_version, so bumping it signs them out everywhere.
  const token = jwt.sign({ sub: user.id, v: user.session_version }, config.jwtSecret, { expiresIn: config.jwtTtl });
  res.cookie(COOKIE, token, {
    httpOnly: true,
    sameSite: 'lax',
    secure: config.isProd,
    maxAge: 7 * 24 * 3600 * 1000,
    path: '/',
  });
}

export function clearSession(res) {
  res.clearCookie(COOKIE, { path: '/' });
}

export const publicUser = (u) => ({ id: u.id, email: u.email, name: u.name, role: u.role, createdAt: u.created_at });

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
  const { rows } = await query('SELECT * FROM users WHERE id = $1', [payload.sub]);
  const user = rows[0];
  if (!user || user.disabled_at || payload.v !== user.session_version) {
    clearSession(res);
    throw unauthorized(user?.disabled_at ? 'This account has been disabled' : 'Session expired');
  }
  req.user = user;
  next();
}

/** Use after requireAuth. */
export function requireAdmin(req, res, next) {
  if (!isAdmin(req.user)) throw forbidden('Admins only');
  next();
}

/**
 * Create or promote the Super admin named in SUPER_ADMIN_EMAIL on startup.
 * The password is only used when the account is first created; changing it in .env later
 * does not overwrite a password changed in the app.
 */
export async function ensureSuperAdmin() {
  const email = config.superAdmin.email;
  if (!email) return;
  const { rows } = await query('SELECT id, role FROM users WHERE lower(email) = lower($1)', [email]);
  if (rows[0]) {
    if (rows[0].role !== 'SUPER_ADMIN') {
      await query(`UPDATE users SET role = 'SUPER_ADMIN', disabled_at = NULL WHERE id = $1`, [rows[0].id]);
      console.log(`[admin] ${email} promoted to Super admin`);
    }
    return;
  }
  if (!config.superAdmin.password || config.superAdmin.password.length < 8) {
    console.warn('[admin] SUPER_ADMIN_EMAIL is set but SUPER_ADMIN_PASSWORD is missing or shorter than 8 characters; not creating it');
    return;
  }
  await query(
    `INSERT INTO users (email, name, password_hash, role) VALUES ($1, $2, $3, 'SUPER_ADMIN')`,
    [email.toLowerCase(), config.superAdmin.name, await bcrypt.hash(config.superAdmin.password, 12)],
  );
  console.log(`[admin] Super admin account created for ${email}`);
}
