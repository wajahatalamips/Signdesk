/*
 * The {{variables}} a sender can write into a prefilled text field. The names must match
 * server/src/services/variables.js; the server is what actually fills them in at signing time,
 * and it rejects a name it doesn't know when the document is saved.
 */
// In the order the studio's Dynamic Variables rail shows them: the ones an agreement normally
// names first. job_title and cnic_number are second names for designation and cnic; the server
// resolves both to the same employee record field, so neither can drift from the other.
export const VARIABLES = [
  ['employee_name', 'Full Name'],
  ['employee_id', 'Employee ID'],
  ['department', 'Department'],
  ['job_title', 'Job Title'],
  ['joining_date', 'Joining Date'],
  ['cnic_number', 'CNIC / National ID'],
  ['salary_pkr', 'Monthly Salary'],
  ['work_mode', 'Work Mode'],
  ['employee_code', 'Employee Code'],
  ['father_name', "Father's Name"],
  ['email', 'Email'],
  ['date', 'Date Signed'],
  ['signer_name', 'Signer Name'],
  ['document_title', 'Document Title'],
];

/** Variable name -> the employee field type that holds its value, where the two names differ. */
const ALIAS = { job_title: 'designation', cnic_number: 'cnic', monthly_salary: 'salary_pkr' };

const TOKEN = /\{\{\s*([a-zA-Z][a-zA-Z0-9_]*)\s*\}\}/g;

export const hasVariables = (text) => typeof text === 'string' && text.includes('{{') && TOKEN.test(text);

/**
 * A preview of the filled-in text, for the editor only. `values` is keyed by employee field type
 * (EMPLOYEE_NAME, DEPARTMENT, ...), as the "Preview as" profiles are. This mirrors the server's
 * tidy-up of the holes an empty variable leaves, so the editor shows roughly the stamped result.
 */
export function previewVariables(text, values = {}, extra = {}) {
  if (typeof text !== 'string' || !text.includes('{{')) return text;
  return text.replace(TOKEN, (whole, name) => {
    const key = name.toLowerCase();
    if (key in extra) return extra[key] ?? '';
    const type = (ALIAS[key] || key).toUpperCase();
    return type in values ? values[type] ?? '' : whole;
  })
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\s+([,.;:])/g, '$1')
    .replace(/([,;:])(\s*[,;:])+/g, '$1')
    .replace(/^[\s,;:.\u2013\u2014-]+|[\s,;:\u2013\u2014-]+$/g, '')
    .trim();
}
