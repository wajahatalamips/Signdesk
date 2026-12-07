-- No two employees may share an email (case-insensitive). Employees without one are unaffected.
CREATE UNIQUE INDEX employees_email_idx ON employees (lower(email)) WHERE email IS NOT NULL;
