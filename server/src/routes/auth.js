import crypto from 'node:crypto';
import { Router } from 'express';
import bcrypt from 'bcryptjs';
import rateLimit from 'express-rate-limit';
import { z } from 'zod';
import { config } from '../config.js';
import { query } from '../db.js';
import { parse, badRequest, conflict, unauthorized, forbidden } from '../http.js';
import { issueSession, clearSession, requireAuth, publicUser, loadUser, defaultRoleId, COOKIE } from '../auth.js';
import { sendMail } from '../services/mailer.js';
import { logActivity } from '../services/activity.js';

export const authRouter = Router();

const limiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: config.authRateLimit, standardHeaders: true, legacyHeaders: false });

const DUMMY_HASH = bcrypt.hashSync('not-a-real-password', 12);

const email = z.string().trim().toLowerCase().email().max(254);
const password = z.string().min(8, 'Password must be at least 8 characters').max(200);

authRouter.post('/register', limiter, async (req, res) => {
  if (!config.allowSignup) throw forbidden('Sign-up is closed. Ask an administrator for an account.');
  const body = parse(z.object({ name: z.string().trim().min(1).max(120), email, password }), req.body);
  const hash = await bcrypt.hash(body.password, 12);
  try {
    const { rows } = await query(
      'INSERT INTO users (email, name, password_hash, role_id) VALUES ($1,$2,$3,$4) RETURNING id',
      [body.email, body.name, hash, await defaultRoleId()],
    );
    const user = await loadUser('u.id = $1', [rows[0].id]);
    issueSession(res, user);
    await logActivity({ user, action: 'Account created (sign-up)', req, target: { type: 'user', id: user.id, label: user.email } });
    res.status(201).json({ user: publicUser(user) });
  } catch (e) {
    if (e.code === '23505') throw conflict('An account with this email already exists');
    throw e;
  }
});

authRouter.post('/login', limiter, async (req, res) => {
  const body = parse(z.object({ email, password: z.string().min(1).max(200) }), req.body);
  const user = await loadUser('lower(u.email) = $1', [body.email]);
  // Compare against a dummy hash when the user is missing to keep timing similar.
  const ok = await bcrypt.compare(body.password, user?.password_hash ?? DUMMY_HASH);
  if (!user || !ok) {
    await logActivity({ user: user ?? null, actor: body.email, action: 'Failed sign-in', req, details: { reason: user ? 'wrong password' : 'unknown email' } });
    throw unauthorized('Incorrect email or password');
  }
  if (user.disabled_at) {
    await logActivity({ user, action: 'Sign-in blocked (account disabled)', req });
    throw forbidden('This account has been disabled. Contact your administrator.');
  }
  await query('UPDATE users SET last_login_at = now() WHERE id = $1', [user.id]);
  issueSession(res, user);
  await logActivity({ user, action: 'Signed in', req });
  res.json({ user: publicUser(user) });
});

authRouter.post('/logout', (req, res) => {
  clearSession(res);
  res.status(204).end();
});

// Returns { user: null } rather than 401 when signed out, so the app can check quietly.
authRouter.get('/me', async (req, res) => {
  if (!req.cookies?.[COOKIE]) return res.json({ user: null });
  try {
    await requireAuth(req, res, () => {});
  } catch {
    return res.json({ user: null });
  }
  res.json({ user: publicUser(req.user) });
});

authRouter.post('/forgot', limiter, async (req, res) => {
  const body = parse(z.object({ email }), req.body);
  const { rows } = await query('SELECT * FROM users WHERE lower(email) = $1 AND disabled_at IS NULL', [body.email]);
  if (rows[0]) {
    const token = crypto.randomBytes(32).toString('base64url');
    const hash = crypto.createHash('sha256').update(token).digest('hex');
    await query(
      `UPDATE users SET reset_token_hash = $1, reset_token_expires = now() + interval '1 hour' WHERE id = $2`,
      [hash, rows[0].id],
    );
    await logActivity({ user: rows[0], action: 'Password reset requested', req });
    await sendMail({
      to: rows[0].email,
      subject: `${config.appName} password reset`,
      text: `Use this link within one hour to reset your password:\n${config.appUrl}/reset-password?token=${token}\n\nIf you did not ask for this, ignore this email.`,
    });
  }
  // Same response whether or not the account exists.
  res.json({ ok: true });
});

authRouter.post('/reset', limiter, async (req, res) => {
  const body = parse(z.object({ token: z.string().min(10).max(200), password }), req.body);
  const hash = crypto.createHash('sha256').update(body.token).digest('hex');
  const { rows } = await query(
    'SELECT * FROM users WHERE reset_token_hash = $1 AND reset_token_expires > now() AND disabled_at IS NULL',
    [hash],
  );
  if (!rows[0]) throw badRequest('This reset link is invalid or has expired');
  const pw = await bcrypt.hash(body.password, 12);
  const updated = await query(
    `UPDATE users SET password_hash = $1, reset_token_hash = NULL, reset_token_expires = NULL,
            session_version = session_version + 1 WHERE id = $2 RETURNING *`,
    [pw, rows[0].id],
  );
  const user = await loadUser('u.id = $1', [updated.rows[0].id]);
  issueSession(res, user);
  await logActivity({ user, action: 'Password reset via email link', req });
  res.json({ user: publicUser(user) });
});

// Signed-in user changes their own password. Signs out their other sessions.
authRouter.post('/change-password', limiter, requireAuth, async (req, res) => {
  const body = parse(z.object({ currentPassword: z.string().min(1).max(200), newPassword: password }), req.body);
  if (!(await bcrypt.compare(body.currentPassword, req.user.password_hash))) throw badRequest('Your current password is incorrect');
  const { rows } = await query(
    'UPDATE users SET password_hash = $1, session_version = session_version + 1 WHERE id = $2 RETURNING *',
    [await bcrypt.hash(body.newPassword, 12), req.user.id],
  );
  const user = await loadUser('u.id = $1', [rows[0].id]);
  issueSession(res, user);
  await logActivity({ user, action: 'Changed own password', req });
  res.json({ user: publicUser(user) });
});
