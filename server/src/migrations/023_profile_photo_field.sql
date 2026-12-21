-- Profile photo field (captured by signer via camera/webcam or upload, stamped on the PDF).
ALTER TABLE fields DROP CONSTRAINT IF EXISTS fields_type_check;
ALTER TABLE fields ADD CONSTRAINT fields_type_check CHECK (type IN (
  'SIGNATURE', 'INITIALS', 'THUMBPRINT', 'FINGERPRINT', 'LEFT_THUMBPRINT', 'RIGHT_THUMBPRINT',
  'NAME', 'DATE', 'TEXT', 'CHECKBOX',
  'EMPLOYEE_ID', 'EMPLOYEE_CODE', 'EMPLOYEE_NAME', 'FATHER_NAME', 'CNIC', 'EMAIL',
  'PROFILE_PHOTO'
));

ALTER TABLE template_fields DROP CONSTRAINT IF EXISTS template_fields_type_check;
ALTER TABLE template_fields ADD CONSTRAINT template_fields_type_check CHECK (type IN (
  'SIGNATURE', 'INITIALS', 'THUMBPRINT', 'FINGERPRINT', 'LEFT_THUMBPRINT', 'RIGHT_THUMBPRINT',
  'NAME', 'DATE', 'TEXT', 'CHECKBOX',
  'EMPLOYEE_ID', 'EMPLOYEE_CODE', 'EMPLOYEE_NAME', 'FATHER_NAME', 'CNIC', 'EMAIL',
  'PROFILE_PHOTO'
));
