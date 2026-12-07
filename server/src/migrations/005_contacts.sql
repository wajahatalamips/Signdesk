-- Each user's private address book of people they send documents to.
CREATE TABLE contacts (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id    uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name        text NOT NULL,
  email       text NOT NULL,
  phone       text,
  company     text,
  job_title   text,
  imported    boolean NOT NULL DEFAULT false,
  deleted_at  timestamptz,                -- soft delete: past documents keep their link
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);
-- One live contact per email per owner.
CREATE UNIQUE INDEX contacts_owner_email_idx ON contacts (owner_id, lower(email)) WHERE deleted_at IS NULL;
CREATE INDEX contacts_owner_name_idx ON contacts (owner_id, lower(name)) WHERE deleted_at IS NULL;

-- Signers can be linked to the contact they were picked from.
ALTER TABLE recipients ADD COLUMN contact_id uuid REFERENCES contacts(id) ON DELETE SET NULL;
