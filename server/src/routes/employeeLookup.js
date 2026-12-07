import { Router } from 'express';
import { query } from '../db.js';
import { requireAuth, requirePermission } from '../auth.js';
import { publicEmployeeSigner } from '../services/employeeSigners.js';

/*
 * Find employees to add as signers (document editor, using a template, bulk send). For people who
 * prepare documents, who may not have access to the Employees page: returns only name, code and the
 * last 4 digits of the CNIC, for active employees.
 *
 * GET /?q=&limit=  →  { employees, total }
 * With no q, lists active employees by name. `total` is how many active employees match, so the
 * page can say "showing 6 of 832" or "no employees yet".
 */
export const employeeLookupRouter = Router();
employeeLookupRouter.use(requireAuth, requirePermission('documents.edit', 'documents.create_from_template', 'employees.view', 'employees.manage'));

employeeLookupRouter.get('/', async (req, res) => {
  const q = String(req.query.q || '').trim().slice(0, 80);
  const limit = Math.min(Math.max(Number(req.query.limit) || 8, 1), 50);
  // A CNIC search is digits and dashes only (so digits inside an employee code don't match CNICs).
  const digits = /^[\d\s-]+$/.test(q) ? q.replace(/\D/g, '') : '';
  const like = `%${q.replace(/[\\%_]/g, (m) => `\\${m}`)}%`;
  const { rows } = await query(
    `SELECT id, full_name, employee_code, cnic, count(*) OVER ()::int AS total FROM employees
      WHERE status <> 'inactive'
        AND ($3 = '' OR full_name ILIKE $1 OR employee_code ILIKE $1
             OR ($2 <> '' AND length($2) >= 5 AND replace(cnic, '-', '') LIKE $2 || '%'))
      ORDER BY (lower(employee_code) = lower($3)) DESC, lower(full_name)
      LIMIT $4`, [like, digits, q, limit]);
  res.json({ employees: rows.map(publicEmployeeSigner), total: rows[0]?.total ?? 0 });
});
