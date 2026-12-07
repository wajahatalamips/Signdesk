-- Employees, and the agreements sent to them for signature.
CREATE TABLE employees (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  number        integer GENERATED ALWAYS AS IDENTITY UNIQUE,   -- short ID shown in the app
  employee_code text NOT NULL,
  full_name     text NOT NULL,
  father_name   text,
  cnic          text NOT NULL CHECK (cnic ~ '^[0-9]{5}-[0-9]{7}-[0-9]$'),
  created_by    uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX employees_code_idx ON employees (lower(employee_code));
CREATE UNIQUE INDEX employees_cnic_idx ON employees (cnic);

ALTER TABLE documents ADD COLUMN employee_id uuid REFERENCES employees(id) ON DELETE SET NULL;
CREATE INDEX documents_employee_idx ON documents (employee_id) WHERE employee_id IS NOT NULL;
