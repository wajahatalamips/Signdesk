import { api } from '../api.js';

/*
 * Employees as signers: search the employee list (name, employee code or CNIC) when adding a signer.
 * A signer picked here is linked to the employee and signs only in the SignDesk Signer app.
 */

export const EMPLOYEE_LOOKUP_PERMISSIONS = ['documents.edit', 'documents.create_from_template', 'employees.view', 'employees.manage'];

/**
 * { employees: [{ id, fullName, employeeCode, cnicLast4 }], total }.
 * An empty q lists active employees by name; total counts every active employee that matches.
 */
export async function searchEmployees(q, limit = 6) {
  const d = await api(`/employee-lookup?q=${encodeURIComponent(q.trim())}&limit=${limit}`);
  return { employees: d.employees, total: d.total ?? d.employees.length };
}

export const employeeLabel = (e) => [e.employeeCode, e.cnicLast4 ? `CNIC …${e.cnicLast4}` : null].filter(Boolean).join(' · ');

/**
 * The line under the suggestions that says what the employee search found, or null.
 * shown: how many employees are listed; total: how many match.
 */
export function employeeNote({ term, total, shown }) {
  if (total == null) return null;
  if (total === 0 && !term) return 'No employees yet. Add them on the Employees page, or sync them from FlowHCM.';
  if (total === 0) return `No employee matches “${term}”. Search by name, employee code or CNIC.`;
  if (total > shown) return `Showing ${shown} of ${total} employees. Type a name, employee code or CNIC to narrow the list.`;
  return null;
}
