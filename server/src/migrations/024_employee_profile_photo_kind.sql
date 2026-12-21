-- Allow storing profile photo as an employee saved image (reused on future signings).
ALTER TABLE employee_biometric_impressions DROP CONSTRAINT IF EXISTS employee_biometric_impressions_kind_check;
ALTER TABLE employee_biometric_impressions ADD CONSTRAINT employee_biometric_impressions_kind_check CHECK (kind IN (
  'THUMBPRINT', 'FINGERPRINT', 'LEFT_THUMBPRINT', 'RIGHT_THUMBPRINT', 'PROFILE_PHOTO'
));
