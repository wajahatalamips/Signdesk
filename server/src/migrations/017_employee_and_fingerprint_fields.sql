-- New field types: employee details (filled in from the signer's employee record) and Fingerprint.
ALTER TABLE fields DROP CONSTRAINT fields_type_check;
ALTER TABLE fields ADD CONSTRAINT fields_type_check CHECK (type IN (
  'SIGNATURE','INITIALS','THUMBPRINT','FINGERPRINT','DATE','NAME','TEXT','CHECKBOX',
  'EMPLOYEE_ID','EMPLOYEE_CODE','EMPLOYEE_NAME','FATHER_NAME','CNIC','EMAIL'));
ALTER TABLE template_fields DROP CONSTRAINT template_fields_type_check;
ALTER TABLE template_fields ADD CONSTRAINT template_fields_type_check CHECK (type IN (
  'SIGNATURE','INITIALS','THUMBPRINT','FINGERPRINT','DATE','NAME','TEXT','CHECKBOX',
  'EMPLOYEE_ID','EMPLOYEE_CODE','EMPLOYEE_NAME','FATHER_NAME','CNIC','EMAIL'));
