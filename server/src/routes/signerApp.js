import crypto from 'node:crypto';
import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { z } from 'zod';
import { config } from '../config.js';
import { query } from '../db.js';
import { parse, unauthorized } from '../http.js';
import { logActivity } from '../services/activity.js';
import { codeHmac } from '../services/accessCodes.js';
import { loadUser } from '../auth.js';
import { can } from '../services/permissions.js';

/*
 * The signer app (Android). The employee enters their CNIC; a staff member with the
 * signer_app.unlock permission enters THEIR OWN access code (set by an admin in Admin → Users).
 * The employee then sees the documents waiting for their signature and signs them on the normal
 * signing page. Every signature made this way records who unlocked the app.
 *
 * Sign-in returns a random bearer token; only its sha256 is stored. Sessions last SESSION_HOURS and
 * end early if the staff member is disabled, deleted, loses the permission or gets a new code.
 * After MAX_FAILURES wrong codes for a CNIC it is locked for LOCK_MINUTES (and the IP is rate limited).
 */
export const signerAppRouter = Router();

const SESSION_HOURS = 2;
const MAX_FAILURES = 5;
const LOCK_MINUTES = 15;
const WRONG = 'This access code is not correct';

const limiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: config.authRateLimit, standardHeaders: true, legacyHeaders: false });
const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');

export const normalizeCnic = (v) => {
  const d = String(v || '').replace(/\D/g, '');
  return d.length === 13 ? `${d.slice(0, 5)}-${d.slice(5, 12)}-${d.slice(12)}` : null;
};

const publicEmployee = (e) => ({ id: e.id, fullName: e.full_name, employeeCode: e.employee_code, cnic: e.cnic });

/** Step 1: does this CNIC have app access? Lets the app move on to the access-code screen. */
signerAppRouter.post('/check', limiter, async (req, res) => {
  const { cnic } = parse(z.object({ cnic: z.string().max(30) }), req.body);
  const n = normalizeCnic(cnic);
  if (!n) return res.status(400).json({ error: 'Enter the 13-digit CNIC, e.g. 12345-1234567-1' });
  // Same answer whether or not the CNIC exists, so the app can't be used to look up employees.
  res.json({ ok: true, cnic: n });
});

signerAppRouter.post('/login', limiter, async (req, res) => {
  const body = parse(z.object({ cnic: z.string().max(30), accessCode: z.string().trim().min(1).max(64) }), req.body);
  const cnic = normalizeCnic(body.cnic);
  if (!cnic) throw unauthorized('Enter the 13-digit CNIC, e.g. 12345-1234567-1');
  const emp = (await query('SELECT * FROM employees WHERE cnic = $1', [cnic])).rows[0];
  if (emp?.locked_until && new Date(emp.locked_until) > new Date()) {
    const mins = Math.ceil((new Date(emp.locked_until) - Date.now()) / 60000);
    return res.status(429).json({ error: `Too many wrong codes. Try again in ${mins} minute${mins === 1 ? '' : 's'}.` });
  }

  const staff = await loadUser('u.access_code_hmac = $1 AND u.disabled_at IS NULL', [codeHmac(body.accessCode)]);
  if (!staff || !can(staff, 'signer_app.unlock')) {
    if (emp) {
      const failures = emp.failed_logins + 1;
      const lock = failures >= MAX_FAILURES;
      await query(
        `UPDATE employees SET failed_logins = $2::int,
                locked_until = CASE WHEN $3::boolean THEN now() + make_interval(mins => $4::int) ELSE locked_until END
          WHERE id = $1`, [emp.id, lock ? 0 : failures, lock, LOCK_MINUTES]);
      if (lock) {
        await logActivity({ actor: `Signer app (${emp.full_name}, ${emp.employee_code})`, action: 'Signer app locked after wrong access codes', req, target: { type: 'employee', id: emp.id, label: emp.employee_code } });
      }
    }
    throw unauthorized(WRONG);
  }
  // The code is a staff member's, so it's fine to say the CNIC isn't registered.
  if (!emp) throw unauthorized(`No employee has the CNIC ${cnic}. Check the number, or add the employee first.`);

  const token = crypto.randomBytes(32).toString('base64url');
  await query(
    `INSERT INTO signer_sessions (employee_id, unlocked_by, token_hash, expires_at, ip, user_agent)
     VALUES ($1,$2,$3, now() + make_interval(hours => $4), $5, $6)`,
    [emp.id, staff.id, sha256(token), SESSION_HOURS, req.ip, String(req.get('user-agent') || '').slice(0, 300)]);
  await query('UPDATE employees SET failed_logins = 0, locked_until = NULL WHERE id = $1', [emp.id]);
  await query('DELETE FROM signer_sessions WHERE expires_at < now()');
  await logActivity({ user: staff, action: `Unlocked the signer app for ${emp.full_name} (${emp.employee_code})`, req, target: { type: 'employee', id: emp.id, label: emp.employee_code } });
  res.json({ token, expiresInHours: SESSION_HOURS, employee: publicEmployee(emp), unlockedBy: { name: staff.name } });
});

/** The app session behind a bearer token, or null. Ends if the staff member can no longer unlock. */
export async function findSignerSession(token) {
  if (!token) return null;
  const { rows } = await query(
    `UPDATE signer_sessions s SET last_used_at = now()
       FROM employees e, users u JOIN roles r ON r.id = u.role_id
      WHERE s.token_hash = $1 AND s.expires_at > now() AND e.id = s.employee_id AND u.id = s.unlocked_by
        AND u.disabled_at IS NULL AND u.access_code_hmac IS NOT NULL AND 'signer_app.unlock' = ANY(r.permissions)
      RETURNING s.id AS session_id, e.*, u.id AS unlocked_by_id, u.name AS unlocked_by_name, u.email AS unlocked_by_email`,
    [sha256(token)]);
  return rows[0] || null;
}

async function requireSigner(req, res, next) {
  const m = /^Bearer (.+)$/.exec(req.get('authorization') || '');
  if (!m) return next(unauthorized('Sign in again'));
  const session = await findSignerSession(m[1]);
  if (!session) return next(unauthorized('Your session has ended. Sign in again.'));
  req.signer = session;
  next();
}

signerAppRouter.get('/me', requireSigner, (req, res) => res.json({ employee: publicEmployee(req.signer), unlockedBy: { name: req.signer.unlocked_by_name } }));

signerAppRouter.post('/logout', requireSigner, async (req, res) => {
  await query('DELETE FROM signer_sessions WHERE id = $1', [req.signer.session_id]);
  res.json({ ok: true });
});

/**
 * Documents for this employee: the signer is linked to them, or has their email.
 * "pending" = sent and not yet signed by them; "signed" = their 30 most recent signatures.
 */
signerAppRouter.get('/documents', requireSigner, async (req, res) => {
  const e = req.signer;
  const { rows } = await query(
    `SELECT r.id, r.token, r.status, r.signed_at, r.sort_order, r.viewed_at,
            d.id AS document_id, d.title, d.status AS document_status, d.signing_order, d.sent_at, d.completed_at,
            o.name AS sender_name, t.name AS type_name,
            (SELECT string_agg(x.name, ', ' ORDER BY x.sort_order) FROM recipients x
              WHERE x.document_id = d.id AND x.sort_order < r.sort_order AND x.status <> 'SIGNED') AS waiting_for
       FROM recipients r
       JOIN documents d ON d.id = r.document_id
       JOIN users o ON o.id = d.owner_id
       LEFT JOIN document_types t ON t.id = d.type_id
      WHERE (r.employee_id = $1 OR ($2::text IS NOT NULL AND lower(r.email) = lower($2)))
        AND d.status IN ('SENT', 'COMPLETED')
      ORDER BY COALESCE(r.signed_at, d.sent_at, d.created_at) DESC`, [e.id, e.email]);

  const pending = rows
    .filter((r) => r.document_status === 'SENT' && ['PENDING', 'VIEWED'].includes(r.status) && r.token)
    .map((r) => {
      const waiting = r.signing_order && r.waiting_for ? r.waiting_for : null;
      return {
        id: r.id,
        title: r.title,
        type: r.type_name,
        sender: r.sender_name,
        sentAt: r.sent_at,
        opened: !!r.viewed_at,
        waitingFor: waiting,                          // someone has to sign before them
        signPath: waiting ? null : `/s/${r.token}`,   // opened inside the app
      };
    });
  const signed = rows
    .filter((r) => r.status === 'SIGNED')
    .slice(0, 30)
    .map((r) => ({ id: r.id, title: r.title, type: r.type_name, sender: r.sender_name, signedAt: r.signed_at, completed: r.document_status === 'COMPLETED' }));
  res.json({ pending, signed });
});
