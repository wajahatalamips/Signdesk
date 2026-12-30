// Field types, their labels, and default sizes in PDF points (72 pt = 1 inch).
export const FIELD_TYPES = {
  SIGNATURE: { label: 'E-Signature', icon: '✍️', w: 170, h: 48 },
  INITIALS: { label: 'Initials', icon: '🔤', w: 70, h: 40 },
  THUMBPRINT: { label: 'Thumbprint Scan', icon: '👍', w: 62, h: 78 },
  LEFT_THUMBPRINT: { label: 'Left Thumbprint Scan', icon: '👍', w: 62, h: 78, digit: 'left thumb' },
  RIGHT_THUMBPRINT: { label: 'Right Thumbprint Scan', icon: '👍', w: 62, h: 78, digit: 'right thumb' },
  FINGERPRINT: { label: 'Fingerprint Scan', icon: '👆', w: 62, h: 78 },
  PROFILE_PHOTO: { label: 'Profile Photo', icon: '📷', w: 90, h: 110, group: 'profile' },
  NAME: { label: 'Full Name', icon: '👤', w: 160, h: 22 },
  DATE: { label: 'Date Signed', icon: '📅', w: 100, h: 22 },
  TEXT: { label: 'Custom Text', icon: '📝', w: 170, h: 22 },
  CHECKBOX: { label: 'Checkbox', icon: '☑', w: 18, h: 18 },
  // Employee details: filled in from the signer's employee record when they have one.
  EMPLOYEE_ID: { label: 'Employee ID', icon: '🆔', w: 70, h: 22, group: 'employee' },
  EMPLOYEE_CODE: { label: 'Employee Code', icon: '🔖', w: 110, h: 22, group: 'employee' },
  EMPLOYEE_NAME: { label: 'Employee Full Name', icon: '👤', w: 170, h: 22, group: 'employee' },
  FATHER_NAME: { label: "Father's Name", icon: '👨', w: 170, h: 22, group: 'employee' },
  CNIC: { label: 'CNIC / National ID', icon: '🪪', w: 130, h: 22, group: 'employee' },
  EMAIL: { label: 'Email', icon: '✉️', w: 190, h: 22, group: 'employee' },
  DEPARTMENT: { label: 'Department', icon: '🏢', w: 150, h: 22, group: 'employee' },
  DESIGNATION: { label: 'Job Title', icon: '💼', w: 150, h: 22, group: 'employee' },
  JOINING_DATE: { label: 'Joining Date', icon: '📅', w: 110, h: 22, group: 'employee' },
  SALARY_PKR: { label: 'Monthly Salary', icon: '💰', w: 110, h: 22, group: 'employee' },
  WORK_MODE: { label: 'Work Mode', icon: '🏠', w: 110, h: 22, group: 'employee' },
};

export const EMPLOYEE_FIELD_TYPES = Object.keys(FIELD_TYPES).filter((k) => FIELD_TYPES[k].group === 'employee');
export const isEmployeeField = (t) => FIELD_TYPES[t]?.group === 'employee';
export const PRINT_FIELD_TYPES = ['THUMBPRINT', 'LEFT_THUMBPRINT', 'RIGHT_THUMBPRINT', 'FINGERPRINT'];
export const isPrintField = (t) => PRINT_FIELD_TYPES.includes(t);

export const RECIPIENT_COLORS = ['#2563eb', '#db2777', '#16a34a', '#ea580c', '#7c3aed', '#0891b2', '#ca8a04', '#dc2626'];

export const STATUS_LABEL = {
  DRAFT: 'Draft',
  SENT: 'Awaiting Signature',
  COMPLETED: 'Completed',
  DECLINED: 'Declined',
  VOIDED: 'Voided',
  PENDING: 'Not Opened',
  VIEWED: 'Opened',
  SIGNED: 'Signed',
};

export const isImageField = (t) => t === 'SIGNATURE' || t === 'INITIALS' || t === 'PROFILE_PHOTO' || isPrintField(t);

// Fields stamped as text: they have a font size.
export const isTextField = (t) => t === 'NAME' || t === 'DATE' || t === 'TEXT' || isEmployeeField(t);
// Fields the sender can fill in ahead of time (DATE is always the signing date).
export const canPrefill = (t) => t === 'NAME' || t === 'TEXT';

export const ALIGNMENTS = [['left', 'Left'], ['center', 'Center'], ['right', 'Right']];
/** The size (pt) shrink-to-fit will not go below unless the field sets its own floor. */
export const FONT_MIN_DEFAULT = 4;

export const FONT_SIZE_MIN = 4;
export const FONT_SIZE_MAX = 72;
/** The size (pt) the server uses when no font size is set; it may shrink further to fit long text. */
export const autoFontSize = (heightPt) => Math.round(Math.min(14, heightPt * 0.7) * 2) / 2;

export function hexToRgba(hex, a) {
  const n = parseInt(hex.slice(1), 16);
  return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, ${a})`;
}
