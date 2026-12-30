/*
 * Field types.
 *   Image fields (stored as PNG): SIGNATURE, INITIALS, THUMBPRINT, FINGERPRINT, PROFILE_PHOTO.
 *   Text fields (stamped as text, have a font size): NAME, DATE, TEXT and the employee fields.
 *   Employee fields are filled in from the signer's employee record (the employee an agreement was
 *   uploaded for, or the employee with the signer's email) and can't be changed by the signer.
 *   For a signer who isn't an employee, the signer types them.
 */
/** A `date` column, as the calendar day it is: never shifted by the server's timezone. */
export const calendarDay = (v) => {
  if (!v) return null;
  if (typeof v === 'string') return v.slice(0, 10);
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? null
    : `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

export const EMPLOYEE_FIELDS = {
  EMPLOYEE_ID: (e) => (e.number != null ? String(e.number) : null),
  EMPLOYEE_CODE: (e) => e.employee_code,
  EMPLOYEE_NAME: (e) => e.full_name,
  FATHER_NAME: (e) => e.father_name,
  CNIC: (e) => e.cnic,
  EMAIL: (e) => e.email,
  DEPARTMENT: (e) => e.department_name,
  DESIGNATION: (e) => e.designation_name,
  JOINING_DATE: (e) => calendarDay(e.joining_date),
  // Grouped with thousands separators and no trailing ".00", because this is read on paper, not
  // added up. An offer letter says 185,000 — not 185000.00 and not 185,000.00.
  SALARY_PKR: (e) => (e.monthly_salary == null ? null : Number(e.monthly_salary).toLocaleString('en-US', { minimumFractionDigits: 0, maximumFractionDigits: 2 })),
  WORK_MODE: (e) => e.work_mode,
};
export const EMPLOYEE_FIELD_TYPES = Object.keys(EMPLOYEE_FIELDS);
export const IMAGE_FIELD_TYPES = ['SIGNATURE', 'INITIALS', 'THUMBPRINT', 'FINGERPRINT', 'LEFT_THUMBPRINT', 'RIGHT_THUMBPRINT', 'PROFILE_PHOTO'];
export const PRINT_FIELD_TYPES = ['THUMBPRINT', 'FINGERPRINT', 'LEFT_THUMBPRINT', 'RIGHT_THUMBPRINT'];

const PRINT_LABELS = {
  THUMBPRINT: 'Thumbprint Scan',
  FINGERPRINT: 'Fingerprint Scan',
  LEFT_THUMBPRINT: 'Left Thumbprint Scan',
  RIGHT_THUMBPRINT: 'Right Thumbprint Scan',
  PROFILE_PHOTO: 'Profile Photo',
};
export const printFieldLabel = (type) => PRINT_LABELS[type] || 'Thumbprint Scan';
export const TEXT_FIELD_TYPES = ['NAME', 'DATE', 'TEXT', ...EMPLOYEE_FIELD_TYPES];
export const FIELD_TYPES = [...IMAGE_FIELD_TYPES, 'DATE', 'NAME', 'TEXT', 'CHECKBOX', ...EMPLOYEE_FIELD_TYPES];

/** Treat blank strings and placeholder dashes/N/A from FlowHCM as empty (null). */
export function cleanEmployeeValue(v) {
  if (v == null) return null;
  const s = String(v).trim();
  if (!s || /^-+$/.test(s) || /^(n\/a|na|null|none)$/i.test(s)) return null;
  return s;
}

/** The employee's value for an employee field, or null. */
export const employeeValue = (type, employee) => (employee && EMPLOYEE_FIELDS[type] ? cleanEmployeeValue(EMPLOYEE_FIELDS[type](employee)) : null);
