/*
 * Field types.
 *   Image fields (stored as PNG): SIGNATURE, INITIALS, THUMBPRINT, FINGERPRINT.
 *   Text fields (stamped as text, have a font size): NAME, DATE, TEXT and the employee fields.
 *   Employee fields are filled in from the signer's employee record (the employee an agreement was
 *   uploaded for, or the employee with the signer's email) and can't be changed by the signer.
 *   For a signer who isn't an employee, the signer types them.
 */
export const EMPLOYEE_FIELDS = {
  EMPLOYEE_ID: (e) => (e.number != null ? String(e.number) : null),
  EMPLOYEE_CODE: (e) => e.employee_code,
  EMPLOYEE_NAME: (e) => e.full_name,
  FATHER_NAME: (e) => e.father_name,
  CNIC: (e) => e.cnic,
  EMAIL: (e) => e.email,
};
export const EMPLOYEE_FIELD_TYPES = Object.keys(EMPLOYEE_FIELDS);
export const IMAGE_FIELD_TYPES = ['SIGNATURE', 'INITIALS', 'THUMBPRINT', 'FINGERPRINT', 'LEFT_THUMBPRINT', 'RIGHT_THUMBPRINT'];
export const PRINT_FIELD_TYPES = ['THUMBPRINT', 'FINGERPRINT', 'LEFT_THUMBPRINT', 'RIGHT_THUMBPRINT'];

const PRINT_LABELS = {
  THUMBPRINT: 'Thumbprint',
  FINGERPRINT: 'Fingerprint',
  LEFT_THUMBPRINT: 'Left thumbprint',
  RIGHT_THUMBPRINT: 'Right thumbprint',
};
export const printFieldLabel = (type) => PRINT_LABELS[type] || 'Thumbprint';
export const TEXT_FIELD_TYPES = ['NAME', 'DATE', 'TEXT', ...EMPLOYEE_FIELD_TYPES];
export const FIELD_TYPES = [...IMAGE_FIELD_TYPES, 'DATE', 'NAME', 'TEXT', 'CHECKBOX', ...EMPLOYEE_FIELD_TYPES];

/** The employee's value for an employee field, or null. */
export const employeeValue = (type, employee) => (employee && EMPLOYEE_FIELDS[type] ? EMPLOYEE_FIELDS[type](employee) || null : null);
