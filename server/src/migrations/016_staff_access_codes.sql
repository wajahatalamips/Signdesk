-- Signer app: a staff member unlocks it for an employee with THEIR OWN access code (the employee
-- enters their CNIC; staff enter the code). Codes move from employees to user accounts.

-- Keyed hash (HMAC-SHA256) of the code: the app finds the staff member from the code alone, so it
-- must be searchable and unique. Without the server's secret the hashes can't be checked.
ALTER TABLE users
  ADD COLUMN access_code_hmac   text,
  ADD COLUMN access_code_set_at timestamptz;
CREATE UNIQUE INDEX users_access_code_idx ON users (access_code_hmac) WHERE access_code_hmac IS NOT NULL;

-- Employees no longer have codes. failed_logins / locked_until stay: wrong codes typed for an
-- employee's CNIC still lock that CNIC for a while.
ALTER TABLE employees DROP COLUMN access_code_hash, DROP COLUMN access_code_set_at;
UPDATE employees SET failed_logins = 0, locked_until = NULL;

-- Sessions record who unlocked them, and end when that account is deleted.
DELETE FROM signer_sessions;
ALTER TABLE signer_sessions ADD COLUMN unlocked_by uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE;
CREATE INDEX signer_sessions_unlocked_by_idx ON signer_sessions (unlocked_by);
