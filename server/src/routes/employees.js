import { Router } from 'express';
import { z } from 'zod';
import bcrypt from 'bcryptjs';
import { query } from '../db.js';
import { requireAuth, requirePermission } from '../auth.js';
import { parse, notFound, conflict } from '../http.js';
import { logActivity } from '../services/activity.js';

// The organisation's employee register, and the agreements sent to each employee.
export const employeesRouter = Router();
employeesRouter.use(requireAuth, requirePermission('employees.view', 'employees.manage'));

const uuid = z.string().uuid();

/** Accepts 13 digits with or without dashes; stores 12345-1234567-1. */
const cnic = z.string().trim()
  .transform((v) => v.replace(/[\s-]/g, ''))
  .refine((v) => /^\d{13}$/.test(v), 'CNIC must be 13 digits, e.g. 12345-1234567-1')
  .transform((v) => `${v.slice(0, 5)}-${v.slice(5, 12)}-${v.slice(12)}`);

const employeeSchema = z.object({
  employeeCode: z.string().trim().min(1, 'Employee code is required').max(40),
  fullName: z.string().trim().min(1, 'Full name is required').max(120),
  fatherName: z.string().trim().max(120).optional().nullable().transform((v) => v || null),
  cnic,
  email: z.union([z.literal(''), z.string().trim().toLowerCase().email('Enter a valid email').max(254)]).optional().nullable().transform((v) => v || null),
});

/** The access code the employee uses with their CNIC in the signer app. Empty = remove app access. */
const accessCodeSchema = z.object({
  accessCode: z.string().trim().max(32).refine((v) => v === '' || v.length >= 4, 'Use at least 4 characters'),
});

export const publicEmployee = (e, documents = []) => ({
  id: e.id,
  number: e.number,
  employeeCode: e.employee_code,
  fullName: e.full_name,
  fatherName: e.father_name,
  cnic: e.cnic,
  email: e.email,
  appAccess: {
    hasCode: !!e.access_code_hash,
    setAt: e.access_code_set_at ?? null,
    locked: !!(e.locked_until && new Date(e.locked_until) > new Date()),
  },
  createdAt: e.created_at,
  updatedAt: e.updated_at,
  documents,
});

/** Agreements linked to the given employees, newest first, grouped by employee. */
async function documentsFor(ids) {
  if (!ids.length) return new Map();
  const { rows } = await query(
    `SELECT id, employee_id, title, status, created_at, completed_at
       FROM documents WHERE employee_id = ANY($1::uuid[])
      ORDER BY COALESCE(completed_at, created_at) DESC`, [ids]);
  const by = new Map();
  for (const d of rows) {
    if (!by.has(d.employee_id)) by.set(d.employee_id, []);
    by.get(d.employee_id).push({ id: d.id, title: d.title, status: d.status, createdAt: d.created_at, completedAt: d.completed_at });
  }
  return by;
}

const uniqueError = (e) => {
  if (e.code !== '23505') return e;
  if (/cnic/.test(e.constraint)) return conflict('An employee with this CNIC already exists');
  if (/email/.test(e.constraint)) return conflict('An employee with this email already exists');
  return conflict('An employee with this code already exists');
};

employeesRouter.get('/', async (req, res) => {
  const q = String(req.query.q || '').trim();
  const { rows } = await query(
    `SELECT * FROM employees
      WHERE $1 = '' OR employee_code ILIKE '%' || $1 || '%' OR full_name ILIKE '%' || $1 || '%'
         OR father_name ILIKE '%' || $1 || '%' OR email ILIKE '%' || $1 || '%' OR replace(cnic, '-', '') LIKE '%' || replace($1, '-', '') || '%'
      ORDER BY number`, [q]);
  const docs = await documentsFor(rows.map((r) => r.id));
  res.json({ employees: rows.map((e) => publicEmployee(e, docs.get(e.id) || [])) });
});

employeesRouter.get('/:id', async (req, res) => {
  const { rows } = await query('SELECT * FROM employees WHERE id = $1', [parse(uuid, req.params.id)]);
  if (!rows[0]) throw notFound('Employee not found');
  const docs = await documentsFor([rows[0].id]);
  res.json({ employee: publicEmployee(rows[0], docs.get(rows[0].id) || []) });
});

employeesRouter.post('/', requirePermission('employees.manage'), async (req, res) => {
  const b = parse(employeeSchema, req.body);
  const { accessCode } = parse(accessCodeSchema, { accessCode: req.body?.accessCode ?? '' });
  const hash = accessCode ? await bcrypt.hash(accessCode, 10) : null;
  let row;
  try {
    ({ rows: [row] } = await query(
      `INSERT INTO employees (employee_code, full_name, father_name, cnic, email, created_by, access_code_hash, access_code_set_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7, CASE WHEN $7::text IS NULL THEN NULL ELSE now() END) RETURNING *`,
      [b.employeeCode, b.fullName, b.fatherName, b.cnic, b.email, req.user.id, hash]));
  } catch (e) { throw uniqueError(e); }
  await logActivity({ user: req.user, action: 'Employee added', req, target: { type: 'employee', id: row.id, label: `${row.employee_code} ${row.full_name}` } });
  res.status(201).json({ employee: publicEmployee(row) });
});

employeesRouter.patch('/:id', requirePermission('employees.manage'), async (req, res) => {
  const b = parse(employeeSchema, req.body);
  let row;
  try {
    ({ rows: [row] } = await query(
      `UPDATE employees SET employee_code = $2, full_name = $3, father_name = $4, cnic = $5, email = $6, updated_at = now()
        WHERE id = $1 RETURNING *`, [parse(uuid, req.params.id), b.employeeCode, b.fullName, b.fatherName, b.cnic, b.email]));
  } catch (e) { throw uniqueError(e); }
  if (!row) throw notFound('Employee not found');
  await logActivity({ user: req.user, action: 'Employee updated', req, target: { type: 'employee', id: row.id, label: `${row.employee_code} ${row.full_name}` } });
  const docs = await documentsFor([row.id]);
  res.json({ employee: publicEmployee(row, docs.get(row.id) || []) });
});

employeesRouter.put('/:id/access-code', requirePermission('employees.manage'), async (req, res) => {
  const { accessCode } = parse(accessCodeSchema, req.body);
  const hash = accessCode ? await bcrypt.hash(accessCode, 10) : null;
  const { rows: [row] } = await query(
    `UPDATE employees SET access_code_hash = $2, access_code_set_at = CASE WHEN $2::text IS NULL THEN NULL ELSE now() END,
            failed_logins = 0, locked_until = NULL, updated_at = now()
      WHERE id = $1 RETURNING *`, [parse(uuid, req.params.id), hash]);
  if (!row) throw notFound('Employee not found');
  // A new or removed code signs the employee out of the app everywhere.
  await query('DELETE FROM signer_sessions WHERE employee_id = $1', [row.id]);
  await logActivity({ user: req.user, action: hash ? 'Signer app access code set' : 'Signer app access removed', req, target: { type: 'employee', id: row.id, label: `${row.employee_code} ${row.full_name}` } });
  const docs = await documentsFor([row.id]);
  res.json({ employee: publicEmployee(row, docs.get(row.id) || []) });
});

// Removes the employee record only; their agreements stay as ordinary documents.
employeesRouter.delete('/:id', requirePermission('employees.manage'), async (req, res) => {
  const { rows: [row] } = await query('DELETE FROM employees WHERE id = $1 RETURNING *', [parse(uuid, req.params.id)]);
  if (!row) throw notFound('Employee not found');
  await logActivity({ user: req.user, action: 'Employee deleted', req, target: { type: 'employee', id: row.id, label: `${row.employee_code} ${row.full_name}` } });
  res.json({ ok: true });
});
