import { api } from '../api.js';

/*
 * Employees as signers: search the employee list (name, employee code or CNIC) when adding a signer.
 * A signer picked here is linked to the employee and signs only in the SignDesk Signer app.
 */

export const EMPLOYEE_LOOKUP_PERMISSIONS = ['documents.edit', 'documents.create_from_template', 'employees.view', 'employees.manage'];

/** [{ id, fullName, employeeCode, cnicLast4 }] */
export async function searchEmployees(q, limit = 6) {
  const term = q.trim();
  if (!term) return [];
  const d = await api(`/employee-lookup?q=${encodeURIComponent(term)}&limit=${limit}`);
  return d.employees;
}

export const employeeLabel = (e) => [e.employeeCode, e.cnicLast4 ? `CNIC …${e.cnicLast4}` : null].filter(Boolean).join(' · ');
