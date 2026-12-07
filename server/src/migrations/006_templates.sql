-- Reusable templates: a PDF plus fields assigned to roles (e.g. "Tenant", "Landlord").
-- Using a template copies everything into a new, independent document.
CREATE TABLE templates (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id      uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title         text NOT NULL,
  description   text,
  page_count    integer NOT NULL,
  file          text NOT NULL,
  file_sha256   text NOT NULL,
  signing_order boolean NOT NULL DEFAULT false,
  shared        boolean NOT NULL DEFAULT false,   -- other users can use (not edit) it
  use_count     integer NOT NULL DEFAULT 0,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX templates_owner_idx ON templates (owner_id, updated_at DESC);
CREATE INDEX templates_shared_idx ON templates (shared) WHERE shared;

CREATE TABLE template_roles (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  template_id uuid NOT NULL REFERENCES templates(id) ON DELETE CASCADE,
  name        text NOT NULL,
  sort_order  integer NOT NULL DEFAULT 1,
  color       text NOT NULL DEFAULT '#2563eb'
);
CREATE INDEX template_roles_template_idx ON template_roles (template_id, sort_order);

CREATE TABLE template_fields (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  template_id uuid NOT NULL REFERENCES templates(id) ON DELETE CASCADE,
  role_id     uuid NOT NULL REFERENCES template_roles(id) ON DELETE CASCADE,
  type        text NOT NULL CHECK (type IN ('SIGNATURE','INITIALS','THUMBPRINT','DATE','NAME','TEXT','CHECKBOX')),
  page        integer NOT NULL,
  x           double precision NOT NULL,
  y           double precision NOT NULL,
  width       double precision NOT NULL,
  height      double precision NOT NULL,
  required    boolean NOT NULL DEFAULT true,
  label       text
);
CREATE INDEX template_fields_template_idx ON template_fields (template_id);

-- Which template a document was created from (kept even if the template is deleted later, as text).
ALTER TABLE documents
  ADD COLUMN template_id uuid REFERENCES templates(id) ON DELETE SET NULL,
  ADD COLUMN template_title text;
ALTER TABLE recipients ADD COLUMN role_name text;
