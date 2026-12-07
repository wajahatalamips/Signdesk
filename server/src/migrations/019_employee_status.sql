-- FlowHCM IsUserActive: 1 = active, 0 = inactive. Existing rows default to active.
ALTER TABLE employees
  ADD COLUMN status text NOT NULL DEFAULT 'active'
  CHECK (status IN ('active', 'inactive'));

CREATE INDEX employees_status_idx ON employees (status);
