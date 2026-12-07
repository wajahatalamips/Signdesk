-- Reverses 020_employee_signers.sql. Employee-linked signers keep their employee link; their signing
-- links then work outside the Signer app again.
ALTER TABLE recipients DROP COLUMN IF EXISTS signer_app_only;
