-- Signer app: employees sign in with CNIC + access code and see the documents waiting for them.
ALTER TABLE employees
  ADD COLUMN access_code_hash   text,
  ADD COLUMN access_code_set_at timestamptz,
  ADD COLUMN failed_logins      integer NOT NULL DEFAULT 0,
  ADD COLUMN locked_until       timestamptz;

-- Which employee a signer is. Set for agreements uploaded from the Employees page; other signers
-- are matched to employees by email when the app lists documents.
ALTER TABLE recipients ADD COLUMN employee_id uuid REFERENCES employees(id) ON DELETE SET NULL;
CREATE INDEX recipients_employee_idx ON recipients (employee_id) WHERE employee_id IS NOT NULL;
UPDATE recipients r SET employee_id = d.employee_id
  FROM documents d
 WHERE r.document_id = d.id AND d.employee_id IS NOT NULL
   AND (SELECT count(*) FROM recipients x WHERE x.document_id = d.id) = 1;

CREATE TABLE signer_sessions (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  employee_id  uuid NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  token_hash   text NOT NULL UNIQUE,          -- sha256 of the bearer token; the token itself is never stored
  created_at   timestamptz NOT NULL DEFAULT now(),
  last_used_at timestamptz NOT NULL DEFAULT now(),
  expires_at   timestamptz NOT NULL,
  ip           text,
  user_agent   text
);
CREATE INDEX signer_sessions_employee_idx ON signer_sessions (employee_id);
