-- Document types (Employee Agreement, NDA, ...) for templates and documents. Users can add their own.
CREATE TABLE document_types (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  key         text UNIQUE,                 -- set on built-in types the app refers to, e.g. EMPLOYEE_AGREEMENT
  name        text NOT NULL,
  created_by  uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX document_types_name_idx ON document_types (lower(name));

INSERT INTO document_types (key, name) VALUES
  ('EMPLOYEE_AGREEMENT', 'Employee Agreement'),
  (NULL, 'Offer Letter'),
  (NULL, 'Non-Disclosure Agreement'),
  (NULL, 'Contract'),
  (NULL, 'Policy Acknowledgement'),
  (NULL, 'Consent Form'),
  (NULL, 'Invoice');

ALTER TABLE templates ADD COLUMN type_id uuid REFERENCES document_types(id) ON DELETE SET NULL;
ALTER TABLE documents ADD COLUMN type_id uuid REFERENCES document_types(id) ON DELETE SET NULL;
CREATE INDEX documents_type_idx ON documents (type_id) WHERE type_id IS NOT NULL;

-- Agreements already uploaded for employees.
UPDATE documents SET type_id = (SELECT id FROM document_types WHERE key = 'EMPLOYEE_AGREEMENT') WHERE employee_id IS NOT NULL;
