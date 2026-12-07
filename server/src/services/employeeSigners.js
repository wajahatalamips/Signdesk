import { badRequest } from '../http.js';

/*
 * Employees as signers. A signer picked from the employee list is linked to that employee
 * (recipients.employee_id), takes their name from the employee record, has no email or access code,
 * and signs only in the SignDesk Signer app (recipients.signer_app_only).
 */

/**
 * The employee with this id, inside transaction `c`, or a 400 the sender can act on. Newly picked
 * employees must be active; one already on the draft stays even if marked inactive since.
 */
export async function employeeSigner(c, employeeId, { allowInactive = false } = {}) {
  const { rows } = await c.query('SELECT id, full_name, employee_code, status FROM employees WHERE id = $1', [employeeId]);
  const e = rows[0];
  if (!e) throw badRequest('A selected employee no longer exists');
  if (e.status === 'inactive' && !allowInactive) throw badRequest(`${e.full_name} is marked inactive. Choose another signer.`);
  return e;
}

/** What people who prepare documents see about an employee: no CNIC beyond its last 4 digits. */
export const publicEmployeeSigner = (e) => ({
  id: e.id,
  fullName: e.full_name,
  employeeCode: e.employee_code,
  cnicLast4: e.cnic ? e.cnic.replace(/\D/g, '').slice(-4) : null,
});
