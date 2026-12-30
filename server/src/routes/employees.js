import { Router } from 'express';
import { z } from 'zod';
import { query } from '../db.js';
import { requireAuth, requirePermission } from '../auth.js';
import { parse, notFound, conflict, badRequest } from '../http.js';
import { readFile } from '../services/storage.js';
import { logActivity } from '../services/activity.js';
import { flowhcmConfigured, syncEmployeesFromFlowhcm } from '../services/flowhcm.js';
import { deleteStoredFiles, parseBiometricSlot, publicBiometricsSummary, summariesForEmployees } from '../services/employeeBiometrics.js';
import { calendarDay } from '../services/fieldTypes.js';

// The organisation's employee register, and the agreements sent to each employee.
export const employeesRouter = Router();
employeesRouter.use(requireAuth, requirePermission('employees.view', 'employees.manage'));

const uuid = z.string().uuid();

/** Accepts 13 digits with or without dashes; stores 12345-1234567-1. */
const cnic = z.string().trim()
  .transform((v) => v.replace(/[\s-]/g, ''))
  .refine((v) => /^\d{13}$/.test(v), 'CNIC must be 13 digits, e.g. 12345-1234567-1')
  .transform((v) => `${v.slice(0, 5)}-${v.slice(5, 12)}-${v.slice(12)}`);

const statusSchema = z.enum(['active', 'inactive']).default('active');

const employeeSchema = z.object({
  employeeCode: z.string().trim().min(1, 'Employee code is required').max(40),
  fullName: z.string().trim().min(1, 'Full name is required').max(120),
  fatherName: z.string().trim().max(120).optional().nullable().transform((v) => v || null),
  cnic,
  email: z.union([z.literal(''), z.string().trim().toLowerCase().email('Enter a valid email').max(254)]).optional().nullable().transform((v) => v || null),
  status: statusSchema.optional(),
  departmentName: z.string().trim().max(200).optional().nullable().transform((v) => v || null),
  designationName: z.string().trim().max(200).optional().nullable().transform((v) => v || null),
  joiningDate: z.union([z.literal(''), z.string().trim().regex(/^\d{4}-\d{2}-\d{2}$/, 'Joining date must be YYYY-MM-DD')]).optional().nullable().transform((v) => v || null),
  // Accepts what people actually type into a salary box: "185,000", "185000", " 185000 ".
  monthlySalary: z.union([z.literal(''), z.number(), z.string()]).optional().nullable()
    .transform((v) => (v === '' || v == null ? null : String(v).replace(/[\s,]/g, '')))
    .refine((v) => v == null || /^\d{1,12}(\.\d{1,2})?$/.test(v), 'Monthly salary must be a number')
    .transform((v) => (v == null ? null : Number(v))),
  workMode: z.string().trim().max(60).optional().nullable().transform((v) => v || null),
});

export const publicEmployee = (e, documents = [], biometrics = null) => ({
  id: e.id,
  number: e.number,
  employeeCode: e.employee_code,
  fullName: e.full_name,
  fatherName: e.father_name,
  cnic: e.cnic,
  email: e.email,
  departmentName: e.department_name,
  designationName: e.designation_name,
  joiningDate: calendarDay(e.joining_date),
  monthlySalary: e.monthly_salary == null ? null : Number(e.monthly_salary),
  workMode: e.work_mode,
  status: e.status === 'inactive' ? 'inactive' : 'active',
  // Locked for a while after repeated wrong access codes in the signer app.
  appLockedUntil: e.locked_until && new Date(e.locked_until) > new Date() ? e.locked_until : null,
  createdAt: e.created_at,
  updatedAt: e.updated_at,
  documents,
  biometrics: publicBiometricsSummary(biometrics),
});

/**
 * Documents for the given employees, newest first, grouped by employee: agreements uploaded for them,
 * and documents where they were picked as a signer.
 */
async function documentsFor(ids) {
  if (!ids.length) return new Map();
  const { rows } = await query(
    `SELECT DISTINCT ON (x.employee_id, d.id) d.id, x.employee_id, d.title, d.status, d.created_at, d.completed_at,
            -- Which proofs this agreement actually carries: a field of that kind that somebody
            -- filled in. Asking for one on the template proves nothing; only a filled field does.
            EXISTS (SELECT 1 FROM fields f WHERE f.document_id = d.id AND f.type IN ('SIGNATURE','INITIALS')
                      AND (f.value_file IS NOT NULL OR f.value_text IS NOT NULL)) AS has_signature,
            EXISTS (SELECT 1 FROM fields f WHERE f.document_id = d.id
                      AND f.type IN ('THUMBPRINT','LEFT_THUMBPRINT','RIGHT_THUMBPRINT','FINGERPRINT')
                      AND f.value_file IS NOT NULL) AS has_print,
            EXISTS (SELECT 1 FROM fields f WHERE f.document_id = d.id AND f.type = 'PROFILE_PHOTO'
                      AND f.value_file IS NOT NULL) AS has_photo
       FROM documents d
       JOIN (SELECT id AS document_id, employee_id FROM documents WHERE employee_id = ANY($1::uuid[])
             UNION SELECT document_id, employee_id FROM recipients WHERE employee_id = ANY($1::uuid[])) x
         ON x.document_id = d.id
      WHERE d.status <> 'DRAFT' OR d.employee_id = x.employee_id
      ORDER BY x.employee_id, d.id`, [ids]);
  rows.sort((p, q) => new Date(q.completed_at || q.created_at) - new Date(p.completed_at || p.created_at));
  const by = new Map();
  for (const d of rows) {
    if (!by.has(d.employee_id)) by.set(d.employee_id, []);
    by.get(d.employee_id).push({
      id: d.id, title: d.title, status: d.status, createdAt: d.created_at, completedAt: d.completed_at,
      proofs: { signature: d.has_signature, print: d.has_print, photo: d.has_photo },
    });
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
  // Default to active; pass status=inactive or status=all to change the filter.
  const statusFilter = String(req.query.status || 'active').toLowerCase();
  const status = ['active', 'inactive', 'all'].includes(statusFilter) ? statusFilter : 'active';
  const { rows } = await query(
    `SELECT * FROM employees
      WHERE ($2 = 'all' OR status = $2)
        AND ($1 = '' OR employee_code ILIKE '%' || $1 || '%' OR full_name ILIKE '%' || $1 || '%'
         OR father_name ILIKE '%' || $1 || '%' OR email ILIKE '%' || $1 || '%'
         OR department_name ILIKE '%' || $1 || '%' OR designation_name ILIKE '%' || $1 || '%'
         OR replace(cnic, '-', '') LIKE '%' || replace($1, '-', '') || '%')
      ORDER BY number`, [q, status]);
  const ids = rows.map((r) => r.id);
  const docs = await documentsFor(ids);
  const bios = await summariesForEmployees(ids);
  res.json({ employees: rows.map((e) => publicEmployee(e, docs.get(e.id) || [], bios.get(e.id))), status });
});

/** Pull employees from FlowHCM and upsert into the local employees table. */
employeesRouter.post('/sync-flowhcm', requirePermission('employees.manage'), async (req, res) => {
  const summary = await syncEmployeesFromFlowhcm({ createdBy: req.user.id });
  await logActivity({
    user: req.user,
    action: 'Employees synced from FlowHCM',
    req,
    target: { type: 'employees', id: null, label: `${summary.created} created, ${summary.updated} updated` },
  });
  res.json({ ok: true, flowhcmConfigured: flowhcmConfigured(), ...summary });
});

/** Saved thumb/fingerprint PNG for an employee (slot: LT, RT, FP, or full kind name). */
employeesRouter.get('/:id/biometrics/:slot/image', async (req, res) => {
  const kind = parseBiometricSlot(req.params.slot);
  if (!kind) throw badRequest('Unknown biometric slot. Use LT, RT, FP or PP.');
  const employeeId = parse(uuid, req.params.id);
  const { rows: [emp] } = await query('SELECT id FROM employees WHERE id = $1', [employeeId]);
  if (!emp) throw notFound('Employee not found');
  const { rows: [row] } = await query(
    'SELECT value_file FROM employee_biometric_impressions WHERE employee_id = $1 AND kind = $2',
    [employeeId, kind],
  );
  if (!row?.value_file) throw notFound('No saved impression for this slot');
  res.set('Content-Type', 'image/png');
  res.set('Cache-Control', 'private, no-store');
  res.send(await readFile(row.value_file));
});

employeesRouter.get('/:id', async (req, res) => {
  const { rows } = await query('SELECT * FROM employees WHERE id = $1', [parse(uuid, req.params.id)]);
  if (!rows[0]) throw notFound('Employee not found');
  const docs = await documentsFor([rows[0].id]);
  const bios = await summariesForEmployees([rows[0].id]);
  res.json({ employee: publicEmployee(rows[0], docs.get(rows[0].id) || [], bios.get(rows[0].id)) });
});

employeesRouter.post('/', requirePermission('employees.manage'), async (req, res) => {
  const b = parse(employeeSchema, req.body);
  const status = b.status || 'active';
  let row;
  try {
    ({ rows: [row] } = await query(
      `INSERT INTO employees (employee_code, full_name, father_name, cnic, email, status, department_name, designation_name, joining_date,
                              monthly_salary, work_mode, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING *`,
      [b.employeeCode, b.fullName, b.fatherName, b.cnic, b.email, status, b.departmentName, b.designationName, b.joiningDate,
        b.monthlySalary ?? null, b.workMode ?? null, req.user.id]));
  } catch (e) { throw uniqueError(e); }
  await logActivity({ user: req.user, action: 'Employee added', req, target: { type: 'employee', id: row.id, label: `${row.employee_code} ${row.full_name}` } });
  res.status(201).json({ employee: publicEmployee(row) });
});

employeesRouter.patch('/:id', requirePermission('employees.manage'), async (req, res) => {
  const b = parse(employeeSchema, req.body);
  const status = b.status || 'active';
  let row;
  try {
    ({ rows: [row] } = await query(
      `UPDATE employees SET employee_code = $2, full_name = $3, father_name = $4, cnic = $5, email = $6, status = $7,
              department_name = $8, designation_name = $9, joining_date = $10,
              monthly_salary = $11, work_mode = $12, updated_at = now()
        WHERE id = $1 RETURNING *`, [parse(uuid, req.params.id), b.employeeCode, b.fullName, b.fatherName, b.cnic, b.email, status,
        b.departmentName, b.designationName, b.joiningDate, b.monthlySalary ?? null, b.workMode ?? null]));
  } catch (e) { throw uniqueError(e); }
  if (!row) throw notFound('Employee not found');
  await logActivity({ user: req.user, action: 'Employee updated', req, target: { type: 'employee', id: row.id, label: `${row.employee_code} ${row.full_name}` } });
  const docs = await documentsFor([row.id]);
  const bios = await summariesForEmployees([row.id]);
  res.json({ employee: publicEmployee(row, docs.get(row.id) || [], bios.get(row.id)) });
});

/** Lift the signer-app lock that wrong access codes put on this employee's CNIC. */
employeesRouter.delete('/:id/app-lock', requirePermission('employees.manage'), async (req, res) => {
  const { rows: [row] } = await query(
    'UPDATE employees SET failed_logins = 0, locked_until = NULL WHERE id = $1 RETURNING *', [parse(uuid, req.params.id)]);
  if (!row) throw notFound('Employee not found');
  await logActivity({ user: req.user, action: 'Signer app unlocked after wrong codes', req, target: { type: 'employee', id: row.id, label: `${row.employee_code} ${row.full_name}` } });
  const docs = await documentsFor([row.id]);
  const bios = await summariesForEmployees([row.id]);
  res.json({ employee: publicEmployee(row, docs.get(row.id) || [], bios.get(row.id)) });
});

// Removes the employee record only; their agreements stay as ordinary documents.
employeesRouter.delete('/:id', requirePermission('employees.manage'), async (req, res) => {
  const id = parse(uuid, req.params.id);
  const { rows: bioRows } = await query('SELECT value_file FROM employee_biometric_impressions WHERE employee_id = $1', [id]);
  const files = bioRows.map((r) => r.value_file).filter(Boolean);
  const { rows: [row] } = await query('DELETE FROM employees WHERE id = $1 RETURNING *', [id]);
  if (!row) throw notFound('Employee not found');
  await deleteStoredFiles(files);
  await logActivity({ user: req.user, action: 'Employee deleted', req, target: { type: 'employee', id: row.id, label: `${row.employee_code} ${row.full_name}` } });
  res.json({ ok: true });
});
